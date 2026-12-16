import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { MongoClient, ObjectId } from 'mongodb';
import { ownerStore, emptyTenant } from '../server/owner/store.js';
import { initLedger } from '../server/owner/normalized-store.js';
import { admit, changePayment, recordPayment, registerPlan } from '../server/owner/domain.js';
import { paymentDecisionScope } from '../server/owner/scopes.js';
import { todayInIndia } from '../server/lifecycle.js';

const directory = await mkdtemp(join(tmpdir(),'phase7-replica-'));
const nodes = [], directs = [];
let replica;
const awaitCondition = async check => {
  for(let i=0;i<120;i++) {
    const condition = await check().catch(()=>null);
    if(condition) return condition;
    await sleep(250);
  }
  throw new Error('Replica-set condition timed out.');
};
try {
  const sockets = await Promise.all(Array.from({length:3},async()=>{
    const socket=createServer().listen(0,'127.0.0.1');
    await once(socket,'listening');
    return socket;
  }));
  const hosts=sockets.map(socket=>'127.0.0.1:'+socket.address().port);
  await Promise.all(sockets.map(socket=>new Promise(resolve=>socket.close(resolve))));
  for(const [index,host] of hosts.entries()){
    const data=join(directory,String(index));
    await mkdir(data);
    nodes.push(spawn(process.env.GYM_PHASE2_MONGOD,['--dbpath',data,'--replSet','phase7failover','--bind_ip','127.0.0.1',
      '--port',host.split(':')[1],'--nounixsocket','--logpath',join(data,'mongod.log')],{stdio:'ignore'}));
    directs.push(new MongoClient('mongodb://'+host+'/?directConnection=true',{serverSelectionTimeoutMS:800}));
  }
  await awaitCondition(()=>Promise.all(directs.map(client=>client.db('admin').command({hello:1}))));
  await directs[0].db('admin').command({replSetInitiate:{_id:'phase7failover',settings:{electionTimeoutMillis:3000},
    members:hosts.map((host,_id)=>({_id,host}))}});
  const primaryIndex = async () => {
    const results = await Promise.all(directs.map(client=>client.db('admin').command({hello:1}).catch(()=>({}))));
    const index=results.findIndex(result=>result.isWritablePrimary&&result.setName==='phase7failover');
    return index<0 ? null : {index};
  };
  const initial=(await awaitCondition(primaryIndex)).index;
  replica = await new MongoClient('mongodb://'+hosts.join(',')+'/?replicaSet=phase7failover',{serverSelectionTimeoutMS:15000}).connect();
  const db=replica.db('gym_owner_staging_phase_seven_election');
  await initLedger(db);
  const gyms=db.collection('gyms'), workspace=db.collection('gymOperations');
  const store=ownerStore(workspace,gyms,{client:replica,db});
  const gymId=new ObjectId(), actor={id:'failover-fixture',gymId,role:'owner'};
  await store.createWorkspace(emptyTenant(gymId));
  const now=new Date(), today=todayInIndia(now);
  const payment=await store.change(gymId,state=>{
    const plan=registerPlan(state,{name:'Isolated failover plan',months:1,feePaise:100000,joiningFeePaise:0,active:true,partialEligible:false},actor,now).value;
    const member=admit(state,{name:'Synthetic Recovery',phone:'9001000123',email:'',consent:false,terms:true,joiningDate:today,
      planId:plan.id,requestId:'failover-intake'},actor,now,{source:'Owner Dashboard'}).value;
    return recordPayment(state,member.memberId,{membershipId:state.memberships[0].id,amountPaise:100000,
      method:'Cash',date:today,reference:'FAILOVER-VERIFY',requestId:'failover-pay',notes:''},actor,now);
  });
  await awaitCondition(async()=> {
    const state=await directs[initial].db('admin').command({replSetGetStatus:1});
    return state.members.filter(member=>member.stateStr==='SECONDARY').length===2;
  });
  const started=performance.now();
  await directs[initial].db('admin').command({replSetStepDown:20}).catch(error=>{
    if (!/not primary|interrupt|closed|network/i.test(error.message)) throw error;
  });
  const verify=()=>store.change(gymId,state=>changePayment(state,payment.id,'verify',actor,new Date()),paymentDecisionScope(payment.id));
  const [beforeReplay, afterReplay]=await Promise.all([verify(),verify()]);
  const elected=(await awaitCondition(async()=>{
    const primary=await primaryIndex();
    return primary?.index!==initial ? primary : null;
  })).index;
  const record=await store.load(gymId);
  assert.equal(beforeReplay.id,afterReplay.id);
  assert.equal(record.payments.length,1);
  assert.equal(record.payments[0].status,'Verified');
  assert.equal(record.payments[0].receiptFacts.remainingPaise,0);
  const result={status:'Pass',nodes:3,oldPrimary:initial,newPrimary:elected,elapsedMs:Math.round(performance.now()-started),
    verifiedPayments:1,note:'Two verification calls after primary step-down preserved one verified payment on the elected primary.'};
  await writeFile(process.env.GYM_PHASE7_RECOVERY,JSON.stringify(result,null,2)+'\n');
  console.log(result);
} finally {
  await replica?.close();
  await Promise.all(directs.map(client=>client.close()));
  await Promise.all(nodes.map(async process=>{
    if(process.exitCode===null&&process.signalCode===null){const exit=once(process,'exit');process.kill();await exit;}
  }));
  await rm(directory,{recursive:true,force:true});
}
