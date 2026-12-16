import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { writeFile } from 'node:fs/promises';
import { ObjectId } from 'mongodb';
import { openMongo } from './owner-fixtures.mjs';
import { dashboard, dateAfter, getMember, indexMemberships } from '../server/owner/domain.js';
import { initLedger, ledgerScope, wrapRow } from '../server/owner/normalized-store.js';
import { ownerStore, emptyTenant } from '../server/owner/store.js';
import { dashboardScope } from '../server/owner/scopes.js';
import { todayInIndia } from '../server/lifecycle.js';

function beforeDashboard(state, now) {
  const today = todayInIndia(now), index = indexMemberships(state);
  const members = state.members.filter(row => !row.archivedAt).map(row => getMember(state, row, today, index, false));
  const byStatus = status => members.filter(row => row.membership?.status === status).length;
  const expiring = members.filter(row => row.membership?.status === 'Active' && row.membership.expiresOn <= dateAfter(today, 7))
    .sort((a, b) => a.membership.expiresOn.localeCompare(b.membership.expiresOn));
  const dues = members.flatMap(row => row.history.filter(term => term.status !== 'Cancelled' && term.duePaise > 0)
    .map(term => ({ memberId: row.id, number: row.number, name: row.name, ...term })));
  const todaysPayments = state.payments.filter(row => row.status === 'Verified' && row.date === today);
  return { today, stats: {
    total: members.length, active: byStatus('Active'), pending: byStatus('Pending'), expired: byStatus('Expired'),
    scheduled: byStatus('Scheduled'), admissions: members.filter(row => todayInIndia(new Date(row.registeredAt)) === today).length,
    renewals: state.memberships.filter(row => row.renewal && todayInIndia(new Date(row.createdAt)) === today).length,
    collection: todaysPayments.reduce((sum, row) => sum + row.amountPaise, 0),
    dues: dues.reduce((sum, row) => sum + row.duePaise, 0), expiring: expiring.length,
  }, recent: members.slice(-5).reverse().map(row => ({ ...row, payments: state.payments.filter(payment => payment.memberId === row.id) })),
  payments: state.payments.slice(-5).reverse(), expiring, dues,
  reviews: state.reviews.filter(row => row.status === 'Pending').length };
}
const mongo=await openMongo(process.env.GYM_PHASE2_MONGOD,{replicaSet:true});
let server;
try {
  const db=mongo.client.db('gym_owner_staging_phase_seven_benchmark');
  await initLedger(db);
  const store=ownerStore(db.collection('gymOperations'),db.collection('gyms'),{client:mongo.client,db});
  const gymId=new ObjectId();
  const now=new Date(), today=todayInIndia(now);
  await store.createWorkspace(emptyTenant(gymId,now));
  const head=await store.ledger.get(gymId);
  const scope=ledgerScope(head);
  const dataset={members:[],memberships:[],payments:[]};
  for(let index=0;index<5000;index++){
    const memberId='benchmark-member-'+index, termId='benchmark-term-'+index;
    const expiry=index%8===0?dateAfter(today,-2):index%3===0?dateAfter(today,3):dateAfter(today,30);
    dataset.members.push({id:memberId,name:'Synthetic Member '+index,number:'TEST-'+index,registeredAt:now.toISOString(),phone:'9001'+String(index).padStart(6,'0')});
    dataset.memberships.push({id:termId,memberId,planName:'Benchmark plan',startsOn:dateAfter(today,-20),expiresOn:expiry,
      totalPaise:100000,createdAt:now.toISOString()});
    if(index%7!==0) dataset.payments.push({id:'bench-payment-'+index,memberId,membershipId:termId,
      status:'Verified',date:today,amountPaise:100000});
  }
  for(const [field,values] of Object.entries(dataset)) await store.ledger.tables[field].insertMany(values.map((row,index)=>wrapRow(field,scope,row,index+1)));
  const snapshot=await store.load(gymId,dashboardScope);
  assert.deepEqual(dashboard(snapshot,now),beforeDashboard(snapshot,now));
  server=createServer(async(req,res)=>{
    const data=await store.load(gymId,dashboardScope);
    const compute=req.url==='/before'?beforeDashboard:dashboard;
    res.end(JSON.stringify(compute(data,now)));
  }).listen(0,'127.0.0.1');
  await once(server,'listening');
  const base='http://127.0.0.1:'+server.address().port;
  const samples={before:[],after:[],computeBefore:[],computeAfter:[]};
  for(let sample=0;sample<18;sample++){
    for(const version of sample%2?['after','before']:['before','after']){
      const start=performance.now();
      const res=await fetch(base+'/'+version);
      await res.arrayBuffer();
      if(sample>=3) samples[version].push(performance.now()-start);
    }
    for(const [label,fn] of [['computeBefore',beforeDashboard],['computeAfter',dashboard]]){
      const start=performance.now();
      fn(snapshot,now);
      if(sample>=3) samples[label].push(performance.now()-start);
    }
  }
  const result={ members:5000,payments:dataset.payments.length,parity:true,samples:15,environment:'Same isolated MongoDB, JSON response and loopback socket' };
  for(const [name,values] of Object.entries(samples)){
    values.sort((a,b)=>a-b);
    result[name]={p50Ms:+values[7].toFixed(2),p95Ms:+values[14].toFixed(2)};
  }
  await writeFile(process.env.GYM_PHASE7_BENCHMARK,JSON.stringify(result,null,2)+'\n');
  console.log(result);
} finally {
  if(server)await new Promise(resolve=>server.close(resolve));
  await mongo.close();
}
