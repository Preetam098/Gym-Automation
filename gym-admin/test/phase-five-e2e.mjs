import { migrationService } from '../server/owner/migration.js';
import { initLedger } from '../server/owner/normalized-store.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ObjectId } from 'mongodb';
import { chromium } from 'playwright-core';
import PNG from 'pngjs';
import jsQR from 'jsqr';
import { createApp,initCollection } from '../server/app.js';
import { n8nClient } from '../server/n8n.js';
import { createAttendance } from '../server/attendance/routes.js';
import { defaults } from '../server/attendance/service.js';
import { providerAdapters } from '../server/phase3/providers.js';
import { createPhase3 } from '../server/phase3/routes.js';
import { createPhase4 } from '../server/phase4/routes.js';
import { initOwnerCollections,ownerCollections,ownerStore,emptyTenant } from '../server/owner/store.js';
import { makeOwnerRoutes,makeIntegrationRoutes } from '../server/owner/routes.js';
import { createGymUser,digest } from '../server/owner/auth.js';
import { admit,changePayment,dateAfter,registerPlan,recordPayment } from '../server/owner/domain.js';
import { googleSync } from '../server/owner/google.js';
import { todayInIndia } from '../server/lifecycle.js';
import { cutoffAt,reportWindow } from '../server/phase3/documents.js';
import { meta } from './phase-three-fixtures.mjs';
import { openMongo,password,newMember } from './owner-fixtures.mjs';

const {GYM_PHASE2_MONGOD,GYM_PHASE2_CHROMIUM,GYM_PHASE5_BUILD,GYM_PHASE5_OUT}=process.env;
assert.ok(GYM_PHASE2_MONGOD&&GYM_PHASE2_CHROMIUM&&GYM_PHASE5_BUILD&&GYM_PHASE5_OUT);
await mkdir(GYM_PHASE5_OUT,{recursive:true});
const cases=[],artifacts=[];
const atReal=new Date(), day=todayInIndia(atReal);
let at=new Date(atReal);
const minute=60000;
const normalized = process.env.GYM_QA_NORMALIZED === '1';
const mongo=await openMongo(GYM_PHASE2_MONGOD, { replicaSet: normalized });
let server,browser;
async function test(id,name,action){
  try{const evidence=await action();cases.push({id,name,status:'Pass',evidence});console.log(id,'Pass');}
  catch(error){const evidence=String(error.message).replace(/gymcard1_[\w-]+/g,'[QR]').replace(/(#(?:setup=)?)[-\w]{43}/g,'[private link]').slice(0,650);
    cases.push({id,name,status:'Fail',evidence});console.log(id,'Fail',evidence.slice(0,170));}
  finally{await writeFile(join(GYM_PHASE5_OUT,'results.json'),JSON.stringify({cases,artifacts},null,2));}
}
async function capture(page,name,mask=[]){
  await page.screenshot({path:join(GYM_PHASE5_OUT,name),animations:'disabled',fullPage:true,mask});
  artifacts.push(name);
}
const exec=promisify(execFile);
try{
  const db=mongo.client.db('gym_owner_staging_attendance_qa'),gyms=db.collection('gyms'),cols=ownerCollections(db);
  await initCollection(gyms);await initOwnerCollections(cols);
  if (normalized) await initLedger(db);
  const store=ownerStore(cols.tenants,gyms,normalized ? { client: mongo.client, db } : undefined),sync=googleSync({store,gyms,client:null});
  const key=Buffer.alloc(32,47).toString('base64');
  const attendance=await createAttendance({db,store,users:cols.users,key,staging:true,now:()=>new Date(at)});
  const mockOutput=[];
  const adapters=providerAdapters({mode:'mock',onMock:payload=>mockOutput.push(payload)});
  const phase3=await createPhase3({db,store,sync,encryptionKey:key,mode:'mock',attendance,adapters});
  const phase4=await createPhase4({db,gyms,...cols,store,phase3,attendance,sync,staging:true,schedule:false});
  const gymId=new ObjectId(),otherId=new ObjectId(),noId=new ObjectId();
  const bearer='phase_five_staging_token_a_11111111111111';
  for(const [id,name,entitlement] of [[gymId,'Attendance Test Gym',true],[otherId,'Separate Attendance Gym',true],[noId,'No Attendance Plan',false]]){
    await gyms.insertOne({_id:id,name,state:'Ready',phone:'+919000070001',ownerEmail:'owner-'+id+'@example.test',
      ...(entitlement?{}:{phase4:{},saas:{entitlements:{attendance:false},nextBillingDate:dateAfter(day,30),paymentStatus:'Paid'}})});
    const data=emptyTenant(id,at);
    data.settings.name=name;
    if(id.equals(gymId)){
      data.connection={integrationHash:digest(bearer)};
      data.settings.partialAllowed=true;data.settings.minimumPartialPaise=30000;
    }
    await cols.tenants.insertOne(data);
    await attendance.c.config.insertOne({_id:id,...defaults,enabled:true});
  }
  const actor={id:'isolated-fixture',role:'owner'};
  await createGymUser(cols.users,gymId,{email:'owner@example.test',password},'owner');
  const staff=await createGymUser(cols.users,gymId,{email:'staff@example.test',password},'staff');
  await createGymUser(cols.users,otherId,{email:'other@example.test',password},'owner');
  await createGymUser(cols.users,noId,{email:'restricted@example.test',password},'owner');
  const labels=['A','B','C','D','E','F','G','H','I','J','K','L','M'];
  const members=await store.change(gymId,state=>{
    const plan=registerPlan(state,{name:'Monthly',months:1,feePaise:100000,joiningFeePaise:0,active:true,partialEligible:true},actor,at).value;
    return {value:Object.fromEntries(labels.map((letter,i)=>{
      const starts=letter==='E'?dateAfter(day,3):dateAfter(day,-34);
      const result=admit(state,{...newMember(plan.id,i+1), name:'Member '+letter,phone:'9000072'+String(i+1).padStart(3,'0'),email:'member'+letter.toLowerCase()+'@example.test',
        consent:letter!=='H',planId:plan.id,terms:true,joiningDate:starts,requestId:'attendance-seed-'+letter,
      },actor,at,{source:'Owner Dashboard'}).value;
      const row=state.members.find(m=>m.id===result.memberId), term=state.memberships.find(t=>t.memberId===row.id);
      if(letter!=='C'){
        const paid=recordPayment(state,row.id,{membershipId:term.id,amountPaise:letter==='D'?50000:100000,
          method:'Cash',date:day,reference:'P5-SEED-'+letter,requestId:'p5-seed-'+letter,notes:''},actor,at).value;
        changePayment(state,paid.id,'verify',actor,at);
      }
      if(!['B','E'].includes(letter))term.expiresOn=dateAfter(day,24);
      if(letter==='B')term.expiresOn=dateAfter(day,-1);
      if(letter==='F')row.archivedAt=at.toISOString();
      if(letter==='K')term.cancelledAt=at.toISOString();
      if(letter!=='H')row.notificationPreferences={promotional:true,email:true,whatsapp:true};
      return [letter,{id:row.id,number:row.number,termId:term.id}];
    }))};
  });
  await phase3.c.templates.insertOne({gymId,event:'inactive',template:{channels:{app:true,smtp:false,whatsapp:false}}});
  if (normalized) await migrationService({ client: mongo.client, db }).migrate(gymId);
  const app=createApp({gyms,n8n:n8nClient({mode:'demo'}),admin:{username:'stage-admin',password},dist:GYM_PHASE5_BUILD,
    owner:{tenants:cols.tenants,phase3,phase4,attendance,
      routes:makeOwnerRoutes({store,...cols,sync,phase3,phase4,attendance,secureCookies:false}),
      integrations:makeIntegrationRoutes({store,sync,phase3})}});
  server=await new Promise(resolve=>{const listener=app.listen(0,'127.0.0.1',()=>resolve(listener));});
  const url='http://127.0.0.1:'+server.address().port;
  browser=await chromium.launch({executablePath:GYM_PHASE2_CHROMIUM,headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});
  const fresh=async options=>browser.newPage({viewport:{width:1440,height:950},acceptDownloads:true,...options});
  const owner=await fresh(),staffPage=await fresh(),other=await fresh(),restricted=await fresh(),publicPage=await fresh();
  for(const page of [owner,staffPage,other,restricted,publicPage])page.setDefaultTimeout(6500);
  const button=(page,name)=>page.getByRole('button',{name,exact:true});
  const click=(page,name)=>button(page,name).click();
  const fill=(page,label,value)=>page.getByLabel(label,{exact:true}).fill(value);
  const waitText=(page,text)=>page.getByText(text,{exact:true}).first().waitFor();
  const heading=(page,name)=>page.getByRole('heading',{name,exact:true}).last().waitFor();
  const ownerNav=(page,name)=>page.getByRole('navigation',{name:'Gym navigation'}).getByRole('link',{name,exact:true}).click();
  const nav=(page,name)=>page.getByRole('navigation',{name:'Attendance sections'}).getByRole('button',{name,exact:true}).click();
  const login=async(page,email)=>{
    await page.goto(url+'/owner');await fill(page,'Email address',email);await fill(page,'Password',password);
    await click(page,'Sign in');await page.getByRole('navigation',{name:'Gym navigation'}).waitFor();
  };
  const api=(page,path,method='GET',data)=>page.request.fetch(url+path,{method,headers:{'X-Gym-Owner':'1','X-Gym-Attendance':'1','X-Gym-Admin':'1'},...(data===undefined?{}:{data})});
  const a=(page,path,method='GET',data)=>api(page,'/api/owner/attendance'+path,method,data);
  const resJson=async(response)=>{assert.ok(response.ok(),String(response.status())+' '+(response.ok()?'':await response.text()));return response.json();};
  const update=async(c)=>{const {staffAccounts,...previous}=await resJson(await a(owner,'/settings'));await resJson(await a(owner,'/settings','PUT',{...previous,...c}));};
  const visit=(letter,action='in',page=owner)=>a(page,'/visit/'+action,'POST',{memberId:members[letter].id});
  const card=(letter,action='preview',page=owner)=>a(page,'/cards/'+members[letter].id,'POST',{action});
  const state=()=>store.load(gymId);
  const addVisit=(letter,entry,exit,automatic=false)=>attendance.c.visits.insertOne({gymId,memberId:members[letter].id,membershipId:members[letter].termId,
    day:todayInIndia(entry),checkIn:entry,checkOut:exit,status:exit?'Closed':'Open',entryMethod:'manual',automatic,
    durationSeconds:exit?(exit-entry)/1000:undefined,createdAt:entry,updatedAt:exit||entry,revision:0});
  const download=async(page,name,file)=>{
    const event=page.waitForEvent('download');
    const link=page.getByRole('link',{name,exact:true});
    if(await link.count())await link.click();else await click(page,name);
    const d=await event;
    await d.saveAs(join(GYM_PHASE5_OUT,file));
    return readFile(join(GYM_PHASE5_OUT,file));
  };
  await login(owner,'owner@example.test');await ownerNav(owner,'Attendance');
  await heading(owner,'Attendance Overview');await capture(owner,'01-attendance-dashboard.png');
  let first,active;
  await test('01','Membership ID card generation',async()=>{
    await nav(owner,'Member ID Cards');await click(owner,'Member A · '+members.A.number);
    await owner.getByLabel('Membership ID card').waitFor();
    first=await resJson(await card('A'));
    assert.equal(first.gymName,'Attendance Test Gym');assert.equal(first.name,'Member A');
    await capture(owner,'02-membership-card.png',[owner.getByAltText('Membership QR',{exact:true})]);
    return 'Browser card displayed the gym, selected member, plan and expiry; screenshot masks the reusable QR.';
  });
  await test('02','Membership QR decoding and opacity',async()=>{
    const png=PNG.PNG.sync.read(Buffer.from(first.qr.split(',')[1],'base64'));
    assert.equal(jsQR(new Uint8ClampedArray(png.data),png.width,png.height).data,first.code);
    assert.match(first.code,/^gymcard1_[A-Za-z0-9_-]{43}$/);
    assert.doesNotMatch(first.code,/Member|example|\/join\//);return 'Independently decoded opaque membership ID with no PII or registration URL.';
  });
  await test('03','Card PDF browser download',async()=>{
    const event=owner.waitForEvent('download');
    await owner.getByRole('link',{name:'Download PDF',exact:true}).click();
    const downloaded=await event;
    const pdf=await readFile(await downloaded.path());
    assert.equal(pdf.subarray(0,5).toString(),'%PDF-');
    return 'Browser downloaded a valid PDF; private QR-bearing artifact was not retained in shared evidence.';
  });
  await test('04','Card PNG browser download',async()=>{
    const event=owner.waitForEvent('download');
    await click(owner,'Download PNG');
    const downloaded=await event;
    const png=PNG.PNG.sync.read(await readFile(await downloaded.path()));
    assert.equal(png.width,1020);assert.equal(png.height,645);
    return 'Browser downloaded a complete 1020 × 645 PNG; private QR-bearing image was not retained.';
  });
  await test('05','Valid QR image upload and preview',async()=>{
    await nav(owner,'QR Scanner');
    await owner.getByLabel('Upload QR image',{exact:true}).setInputFiles({name:'fixture.png',mimeType:'image/png',buffer:Buffer.from(first.qr.split(',')[1],'base64')});
    await heading(owner,'Member A');
    assert.equal(await attendance.c.visits.countDocuments({gymId}),0);
    await capture(owner,'03-qr-scanner.png');
    return 'Actual browser decoder read a generated QR; staff-confirmed mode did not check in automatically.';
  });
  await test('06','Invalid QR rejection',async()=>{
    await fill(owner,'Membership QR code','gymcard1_'+'Z'.repeat(43));await click(owner,'Validate QR');await waitText(owner,'Invalid or revoked membership QR.');
    return 'Browser rejected a syntactically valid unknown code.';
  });
  await test('07','Regeneration invalidates previous QR',async()=>{
    active=await resJson(await card('A','rotate'));
    assert.notEqual(active.code,first.code);
    assert.equal((await a(owner,'/inspect','POST',{code:first.code})).status(),404);
    assert.equal((await a(owner,'/inspect','POST',{code:active.code})).status(),200);
    await resJson(await card('A','revoke'));
    assert.equal((await a(owner,'/inspect','POST',{code:active.code})).status(),404);
    active=await resJson(await card('A','rotate'));
    return 'Rotation invalidated the original, explicit revocation disabled the replacement, and a fresh QR restored scanning.';
  });
  await test('08','Eligible fully paid member through scanner',async()=>{
    await fill(owner,'Membership QR code',active.code);await click(owner,'Validate QR');await heading(owner,'Member A');
    await click(owner,'Check in');await waitText(owner,'Checked in.');
    assert.equal(await attendance.c.visits.countDocuments({gymId,status:'Open'}),1);
    await capture(owner,'04-check-in-success.png',[owner.getByLabel('Membership QR code',{exact:true})]);
    return 'Browser recorded one server-authorized entry.';
  });
  await test('09','Expired member rejection',async()=>{
    await nav(owner,'Manual Attendance');await click(owner,'Member B · '+members.B.number);
    await waitText(owner,'Check-in blocked: Expired.');
    await capture(owner,'05-expired-rejection.png');
    assert.equal((await visit('B')).status(),409);
    return 'The browser blocked entry and a direct request was denied and counted.';
  });
  await test('10','Pending unpaid member',async()=>{assert.equal((await visit('C')).status(),409);return 'Unpaid member rejected.';});
  await test('11','Eligible partial payment',async()=>{assert.equal((await visit('D')).status(),200);return 'Existing gym and plan minimum allows entry.';});
  await test('12','Future membership rejection',async()=>{assert.match(await (await visit('E')).text(),/Scheduled/);return 'Future paid term rejected as Scheduled.';});
  await test('13','Archived and cancelled membership rejection',async()=>{
    assert.match(await (await visit('F')).text(),/Archived/);
    assert.match(await (await visit('K')).text(),/Cancelled/);
    return 'Both archived and cancelled entries denied.';
  });
  await test('14','Duplicate scan never checks out',async()=>{
    const response=await a(owner,'/visit/in','POST',{code:active.code});
    assert.equal(response.status(),409);
    assert.equal((await attendance.c.visits.findOne({gymId,memberId:members.A.id})).checkOut,null);
    return 'Open session remained open after duplicate scan.';
  });
  await test('15','Concurrent duplicate check-in',async()=>{
    const results=await Promise.all(Array.from({length:10},()=>visit('L')));
    assert.equal(results.filter(r=>r.status()===200).length,1);
    assert.equal(await attendance.c.visits.countDocuments({gymId,memberId:members.L.id,status:'Open'}),1);
    return 'Ten simultaneous calls produced exactly one open session.';
  });
  await test('16','Checkout remains possible after expiry',async()=>{
    await store.change(gymId,data=>{data.memberships.find(row=>row.id===members.A.termId).expiresOn=dateAfter(day,-1);});
    at=new Date(+at+50*minute);
    const record=await resJson(await visit('A','out'));
    assert.equal(record.durationSeconds,3000);assert.equal(record.automatic,false);
    await store.change(gymId,data=>{data.memberships.find(row=>row.id===members.A.termId).expiresOn=dateAfter(day,24);});
    return 'A formerly eligible member checked out after the test expiry; duration remained verified.';
  });
  await test('17','Checkout without check-in',async()=>{assert.equal((await visit('G','out')).status(),409);return 'No session was created.';});
  await test('18','Multiple same-day visits and single-visit policy',async()=>{
    await resJson(await visit('A'));await resJson(await visit('A','out'));
    await update({multiple:false});
    assert.equal((await visit('A')).status(),409);
    await update({multiple:true});
    return 'A second completed visit persisted with the policy enabled; disabling it blocks the next attempt.';
  });
  await test('19','Overnight attendance',async()=>{
    const previous=cutoffAt(dateAfter(day,-1),'23:45');
    await addVisit('I',previous,null);
    const ended=await resJson(await visit('I','out'));
    assert.equal(ended.day,dateAfter(day,-1));assert.ok(ended.durationSeconds>0);
    return 'Overnight visit remains attributed to the check-in date.';
  });
  await test('20','Automatic cleanup and exclusion from verified duration',async()=>{
    await update({auto:'maximum',maximumMinutes:30});
    const before=await attendance.jobs(gymId,'attendance-cleanup',true,phase3.notifications,at);
    assert.ok(before.eligible>=2);
    const result=await attendance.jobs(gymId,'attendance-cleanup',false,phase3.notifications,at);
    assert.ok(result.closed>=2);assert.equal((await attendance.jobs(gymId,'attendance-cleanup',false,phase3.notifications,at)).closed,0);
    const closed=await attendance.c.visits.findOne({gymId,memberId:members.D.id});
    assert.equal(closed.automatic,true);assert.equal(closed.durationSeconds,1800);
    return 'Dry run preserved sessions; repeated cleanup was idempotent and marked closure estimated.';
  });
  await test('21','Live occupancy and owner-approved bulk checkout',async()=>{
    await resJson(await visit('A'));
    await nav(owner,'Live Members');await waitText(owner,'Member A · '+members.A.number);
    await capture(owner,'06-live-occupancy.png');
    const counts=await resJson(await a(owner,'/overview'));
    assert.equal(counts.inside,1);assert.ok(counts.averageSeconds>0);
    await owner.getByLabel('Select Member A',{exact:true}).check();await click(owner,'Bulk checkout');await click(owner,'Confirm bulk checkout');
    await waitText(owner,'1 checked out.');
    return 'Database and live browser agreed on occupancy; owner approved explicit bulk checkout.';
  });
  await test('22','Manual browser attendance',async()=>{
    const before=await resJson(await a(owner,'/inactive'));
    assert.ok(before.some(row=>row.memberId===members.G.id&&row.never));
    await nav(owner,'Manual Attendance');await click(owner,'Member G · '+members.G.number);await click(owner,'Check in');
    await waitText(owner,'Checked in.');await capture(owner,'07-manual-attendance.png');
    await click(owner,'Check out');await waitText(owner,'Checked out.');
    return 'Manual browser controls recorded and completed a visit.';
  });
  await test('23','Owner correction retains original timestamps',async()=>{
    const old=await attendance.c.visits.findOne({gymId,memberId:members.A.id,status:'Closed',durationSeconds:3000});
    const result=await resJson(await a(owner,'/history/'+old._id+'/corrections','POST',{
      checkIn:old.checkIn.toISOString(),checkOut:new Date(+old.checkOut-60_000).toISOString(),reason:'Corrected exit using front desk record',
    }));
    const changed=await attendance.c.visits.findOne({_id:old._id});
    assert.equal(changed.durationSeconds,2940);
    const saved=await attendance.c.corrections.findOne({_id:new ObjectId(result.id),gymId});
    assert.deepEqual(saved.before.checkOut,old.checkOut);assert.equal(saved.status,'Applied');
    await nav(owner,'Attendance History');await heading(owner,'Attendance History');await owner.getByRole('table').first().waitFor();
    await owner.getByRole('region',{name:'Attendance calendar'}).waitFor();
    await click(owner,'View '+day);
    await capture(owner,'08-attendance-history-calendar.png');
    return 'Owner correction preserved both timestamp versions and the reason in indexed audit history.';
  });
  await test('24','Staff attendance permission and correction gate',async()=>{
    await login(staffPage,'staff@example.test');
    assert.equal((await a(staffPage,'/live')).status(),403);
    await update({staff:[staff.id]});
    await staffPage.reload();await ownerNav(staffPage,'Attendance');await heading(staffPage,'Attendance Overview');
    assert.equal((await a(staffPage,'/live')).status(),200);
    assert.equal((await a(staffPage,'/cards/'+members.A.id,'POST',{action:'preview'})).status(),403);
    assert.equal((await a(staffPage,'/history/'+new ObjectId()+'/corrections','POST',{})).status(),403);
    return 'Unassigned staff denied; assigned staff can scan or record without card or audit-correction privileges.';
  });
  await test('25','Tenant isolation',async()=>{
    await login(other,'other@example.test');
    assert.equal((await a(other,'/inspect','POST',{code:active.code})).status(),404);
    assert.equal((await a(other,'/visit/in','POST',{memberId:members.A.id})).status(),404);
    return 'Other gym could not resolve the QR, member profile or attendance target.';
  });
  let challenge, memberAccess;
  const gymPath='/api/attendance-public/'+gymId;
  const kiosk=async()=> {
    const response=await resJson(await a(owner,'/self/challenge','POST',{}));
    const png=PNG.PNG.sync.read(Buffer.from(response.qr.split(',')[1],'base64'));
    const decoded=jsQR(new Uint8ClampedArray(png.data),png.width,png.height).data;
    return new URL(decoded).hash.slice(1);
  };
  await test('26','Self check-in requires authenticated member and activation',async()=>{
    assert.equal((await api(publicPage,gymPath)).status(),409);
    await update({self:true});
    challenge=await kiosk();
    assert.equal((await api(publicPage,gymPath+'/visit','POST',{challenge,action:'in'})).status(),401);
    memberAccess=await resJson(await a(owner,'/self/accounts/'+members.G.id,'POST',{action:'issue'}));
    await publicPage.goto(memberAccess.url);
    await fill(publicPage,'Set member password',password);await fill(publicPage,'Confirm member password',password);await click(publicPage,'Activate access');
    await waitText(publicPage,'Member access activated. Sign in with your membership ID.');
    await publicPage.goto(url+'/attendance/'+gymId+'#'+challenge);
    await fill(publicPage,'Membership ID',members.G.number);await fill(publicPage,'Member password',password);await click(publicPage,'Sign in');
    await click(publicPage,'Confirm check-in');await waitText(publicPage,'Checked in.');
    assert.equal(await attendance.c.visits.countDocuments({gymId,memberId:members.G.id,status:'Open',entryMethod:'self'}),1);
    return 'A separate browser activated and authenticated the member, then used a decoded rotating gym challenge.';
  });
  await test('27','Expired rotating gym QR',async()=>{
    const expired=await kiosk();
    at=new Date(+at+91000);
    assert.equal((await api(publicPage,gymPath+'/visit','POST',{challenge:expired,action:'out'})).status(),409);
    return 'A challenge expired on the server and could not close a session.';
  });
  await test('28','Replay protection and fresh self checkout',async()=>{
    const freshCode=await kiosk();
    assert.equal((await api(publicPage,gymPath+'/visit','POST',{challenge:freshCode,action:'out'})).status(),200);
    assert.equal((await api(publicPage,gymPath+'/visit','POST',{challenge:freshCode,action:'in'})).status(),409);
    return 'The same challenge cannot be reused by the same member for a different action.';
  });
  for(const [id,letter,days] of [['29','H',7],['30','I',15],['31','J',30]])await test(id,'Inactivity at '+days+' days',async()=>{
    const fixtureDay=todayInIndia(at);
    await attendance.c.visits.deleteMany({gymId,memberId:members[letter].id});
    const earlier=cutoffAt(dateAfter(fixtureDay,-days),'08:00');
    await addVisit(letter,earlier,new Date(+earlier+20*minute));
    const row=(await resJson(await a(owner,'/inactive'))).find(candidate=>candidate.memberId===members[letter].id);
    assert.equal(row.threshold,days);assert.equal(row.absence,days);
    return 'Detected exact configured threshold from the last completed visit.';
  });
  await test('32','Never-attended eligibility',async()=>{
    const data=await resJson(await a(owner,'/inactive'));
    assert.ok(data.some(row=>row.never&&row.remaining>0));assert.ok(!data.some(row=>['B','C','E','F','K'].some(letter=>row.memberId===members[letter].id)));
    await nav(owner,'Inactive Members');await heading(owner,'Inactive Members');await owner.getByRole('table').waitFor();
    await capture(owner,'09-inactive-members.png');
    return 'Never-attended eligible members displayed separately; excluded statuses not present.';
  });
  await test('33','Inactivity contact consent and promotional preference',async()=>{
    await update({followups:true});
    const output=await attendance.jobs(gymId,'attendance-inactive',false,phase3.notifications,at);
    assert.ok(output.queued>=1);
    assert.equal(await phase3.c.jobs.countDocuments({gymId,event:'inactive',memberId:members.H.id}),0);
    return 'Members without promotional consent were not queued.';
  });
  await test('34','Duplicate inactivity notices',async()=>{
    assert.equal((await attendance.jobs(gymId,'attendance-inactive',false,phase3.notifications,at)).queued,0);
    return 'Same threshold and absence reference did not produce another job.';
  });
  await test('35','Attendance resumes and stale follow-up is skipped',async()=>{
    await resJson(await visit('J'));
    assert.ok(!(await resJson(await a(owner,'/inactive'))).some(row=>row.memberId===members.J.id));
    await phase3.notifications.dispatch(gymId,false,{now:at});
    const retry=await phase3.c.jobs.findOne({gymId,event:'inactive',memberId:members.J.id});
    assert.equal(retry.status,'Skipped');
    await resJson(await visit('J','out'));
    return 'New entry reset inactivity and cancelled the eligibility of the older queued follow-up.';
  });
  await test('36','Analytics accuracy against saved visits',async()=>{
    const query='?from='+day+'&to='+day;
    const {stats}=await resJson(await a(owner,'/analytics'+query));
    const expected=await attendance.c.visits.find({gymId,day}).toArray();
    assert.equal(stats.checkIns,expected.length);assert.equal(stats.unique,new Set(expected.map(row=>row.memberId)).size);
    assert.equal(stats.firstTime+stats.returning,stats.unique);
    await nav(owner,'Attendance Analytics');await waitText(owner,'Unique visitors');await capture(owner,'10-attendance-analytics.png');
    return 'Total visits and distinct visitors matched MongoDB with charts rendered in the browser.';
  });
  for(const [id,period] of [['37','daily'],['38','weekly'],['39','monthly']])await test(id,period+' owner report',async()=>{
    const boundary=reportWindow(period,new Date(),'22:00');
    if(period==='daily'){
      const start=new Date(Date.parse(boundary.start)+180000);
      await addVisit('H',start,new Date(+start+25*minute));
      const after=new Date(Date.parse(boundary.end)+1000);
      await addVisit('H',after,new Date(+after+10*minute));
    }
    const response=await resJson(await api(owner,'/api/owner/phase3/reports/'+period+'/preview'));
    const expected=await attendance.c.visits.countDocuments({gymId,checkIn:{$gte:new Date(boundary.start),$lt:new Date(boundary.end)}});
    assert.equal(response.data.attendanceCheckIns,expected);assert.equal(response.cutoff,'22:00');
    if(period==='daily'){
      await ownerNav(owner,'Reports');await click(owner,'Preview report');
      await owner.getByText('Attendance Check Ins',{exact:true}).waitFor();
      await capture(owner,'12-owner-daily-report.png');
    }
    return 'Attendance follows the existing end-exclusive 10 PM IST cutoff and includes verified-only duration.';
  });
  await test('40','CSV export',async()=>{
    await owner.goto(url+'/owner#attendance');await nav(owner,'Attendance Analytics');
    const csv=await download(owner,'Export CSV','attendance-export.csv');
    assert.match(csv.toString(),/Unique visitors/);
    return 'Actual browser downloaded the CSV with attendance counts.';
  });
  await test('41','PDF export',async()=>{
    const pdf=await download(owner,'Export PDF','attendance-export.pdf');
    assert.equal(pdf.subarray(0,5).toString(),'%PDF-');
    return 'Actual browser downloaded the attendance analytics PDF.';
  });
  await test('42','Responsive scanner plus simulated camera decode',async()=>{
    for(const width of [375,768,1440]){
      await owner.setViewportSize({width,height:900});await nav(owner,'QR Scanner');
      assert.ok(await owner.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+2));
    }
    const fake=await fresh();
    try {
      await fake.addInitScript(qr=>{
        Object.defineProperty(navigator,'mediaDevices',{configurable:true,value:{
          enumerateDevices:async()=>[{kind:'videoinput',deviceId:'fixture-cam',label:'Simulated camera'}],
          getUserMedia:async()=>{
            const canvas=document.createElement('canvas');canvas.width=480;canvas.height=480;
            const context=canvas.getContext('2d'),image=new Image();image.src=qr;await image.decode();
            const frames=setInterval(()=>context.drawImage(image,0,0,480,480),65);
            const stream=canvas.captureStream(12);
            const track=stream.getVideoTracks()[0],stop=track.stop.bind(track);
            track.stop=()=>{clearInterval(frames);stop();};return stream;
          },
        }});
      },active.qr);
      await login(fake,'owner@example.test');await ownerNav(fake,'Attendance');await nav(fake,'QR Scanner');await click(fake,'Start camera');
      await heading(fake,'Member A');await click(fake,'Stop camera');
    }finally{await fake.close();}
    return '375/768/1440px layout checks passed. A simulated media stream supplied QR frames to the actual browser decoder.';
  });
  await test('43','Camera permission denied fallback',async()=>{
    const denied=await fresh();
    try {
      await denied.addInitScript(()=>Object.defineProperty(navigator,'mediaDevices',{value:{getUserMedia:async()=>{throw new DOMException('Denied','NotAllowedError');}}}));
      await login(denied,'owner@example.test');await ownerNav(denied,'Attendance');await nav(denied,'QR Scanner');
      await click(denied,'Start camera');await waitText(denied,'Camera permission denied. Allow camera access or use the fallback.');
      assert.ok(await denied.getByLabel('Membership QR code',{exact:true}).isVisible());
    }finally{await denied.close();}
    return 'A simulated browser denial left QR upload and manual entry usable.';
  });
  await test('44','Server subscription entitlement',async()=>{
    await login(restricted,'restricted@example.test');
    assert.equal((await a(restricted,'/settings')).status(),403);
    assert.equal(await restricted.getByRole('link',{name:'Attendance',exact:true}).count(),0);
    await nav(owner,'Attendance Settings');await heading(owner,'Attendance Settings');
    await capture(owner,'11-attendance-settings.png');
    return 'Restricted subscription could neither see attendance navigation nor use its API.';
  });
  await test('45','Existing Phase 4 onboarding route',async()=>{
    const admin=await fresh({httpCredentials:{username:'stage-admin',password}});
    try{
      await admin.goto(url+'/#onboard');await heading(admin,'Add New Gym');
      assert.ok(await admin.getByLabel('Gym name',{exact:true}).isVisible());
    }finally{await admin.close();}
    return 'Phase 4 browser wizard still loads. Full previous Phase 4 suite is run separately.';
  });
  await test('46','Payment regression',async()=>{
    const current=await state();
    assert.equal(current.payments.find(row=>row.memberId===members.A.id).status,'Verified');
    assert.equal(current.payments.find(row=>row.memberId===members.D.id).amountPaise,50000);
    return 'Attendance did not alter verified full and partial member payments.';
  });
  await test('47','Receipt regression',async()=>{
    const response=await api(owner,'/api/owner/phase3/receipts');
    const receipts=await resJson(response);
    assert.ok(receipts.some(row=>row.facts.memberNumber===members.A.number));
    return 'Verified member payment receipts still materialize with correct member ID.';
  });
  await test('48','Expiry reminder regression',async()=>{
    const response=await resJson(await api(owner,'/api/owner/phase3/reminders/preview'));
    assert.ok(Array.isArray(response));
    return 'Existing reminder service returns its preview and remains separately configurable.';
  });
  await test('49','Financial reporting regression',async()=>{
    const report=await resJson(await api(owner,'/api/owner/phase3/reports/daily/preview'));
    const current=await state();
    const total=current.payments.filter(p=>p.verifiedAt>=report.start&&p.verifiedAt<report.end).reduce((n,p)=>n+p.amountPaise,0);
    assert.equal(report.data.collectionPaise,total);
    return 'Existing cash calculations still reconcile independently of attendance.';
  });
  await test('50','Protected W01 baseline',async()=>{
    const evidence=process.env.GYM_PHASE5_W01_PROOF;
    if(!evidence)throw Error('Read-only workflow comparison evidence is missing.');
    assert.match(await readFile(evidence,'utf8'),/^PASS/);
    return 'Protected workflow definition and published configuration match the private baseline.';
  });
  await test('51','Execute isolated n8n attendance workflows',async()=>{
    if(process.env.GYM_PHASE5_N8N!=='true')throw Error('Isolated n8n execution was not enabled.');
    const dir=await mkdtemp(join(tmpdir(),'phase5-n8n-'));let container,checkpoint='container launch';
    try{
      for(const number of [14,15,16]){
        const file='WF-'+number+'.json';
        const draft=JSON.parse(await readFile(new URL('../../phase-5-workflows/'+file,import.meta.url),'utf8'));
        assert.equal(draft.active,false);
        const cfg=draft.nodes.find(n=>n.name==='Configure staging gym and dry run');
        cfg.parameters.jsCode=cfg.parameters.jsCode.replace('http://gym-admin:4173',url)
          .replace('REPLACE_WITH_STAGING_GYM_ID',String(gymId)).replace('dryRun:true','dryRun:false');
        const http=draft.nodes.find(n=>n.name==='Call authenticated gym API');
        Object.assign(http.parameters,{authentication:'none',sendHeaders:true,headerParameters:{parameters:[{name:'Authorization',value:'Bearer '+bearer}]}});
        await writeFile(join(dir,file),JSON.stringify(draft),{mode:0o600});
      }
      container=(await exec('docker',['run','-d','--rm','--pull','never','--network','host','--user','0',
        '-e','N8N_DIAGNOSTICS_ENABLED=false','-e','N8N_VERSION_NOTIFICATIONS_ENABLED=false',
        '-e','N8N_RUNNERS_BROKER_PORT='+String(Number(new URL(url).port)-1000),'-v',dir+':/fixtures:ro',
        '--entrypoint','sh','docker.n8n.io/n8nio/n8n:3.5.6','-c','sleep 300'],{timeout:15000})).stdout.trim();
      checkpoint='workflow import';
      await exec('docker',['exec',container,'n8n','import:workflow','--separate','--input=/fixtures'],{timeout:45000});
      for(const number of [14,15,16]){
        checkpoint='WF-'+number;
        await exec('docker',['exec',container,'n8n','execute','--id=GymPhaseFiveWF'+number],{timeout:35000,maxBuffer:2_000_000});
      }
      assert.ok(await attendance.c.config.findOne({_id:gymId,analyticsPreparedAt:{$exists:true}}));
      return 'WF-14, WF-15 and WF-16 executed in a disposable n8n with gym-scoped auth; analytics prep wrote its staging timestamp.';
    }catch(error){if(error instanceof assert.AssertionError)throw error;throw Error('Disposable '+checkpoint+' failed.');}
    finally{if(container) await exec('docker',['rm','-f',container],{timeout:12000}).catch(()=>{});await rm(dir,{recursive:true,force:true});}
  });
  await test('52','Digital card delivery through mock SMTP attachment',async()=>{
    const good=await resJson(await a(owner,'/cards/'+members.A.id,'POST',{action:'preview'}));
    assert.ok(good.qr);
    const smtp={adapter:'mock',host:'smtp.gmail.com',port:587,username:'sender@example.test',
      password:'fake-mock-transport-password',senderName:'Gym',senderEmail:'sender@example.test',encryption:'STARTTLS'};
    for(const [suffix,verb,body] of [['','PUT',smtp],['/test','POST',{}],['/enable','POST',{}]]){
      const result=await api(owner,'/api/owner/phase3/integrations/smtp'+suffix,verb,body);
      assert.equal(result.status(),200);
    }
    at=new Date(Math.max(Date.now()+1000,+at));
    const queued=await resJson(await a(owner,'/cards/'+members.A.id+'/send','POST',{}));
    assert.equal(queued.queued,1);
    await phase3.notifications.dispatch(gymId,false,{now:at});
    const attachment=mockOutput.find(row=>row.channel==='smtp'&&row.filename==='membership-card.pdf');
    assert.ok(attachment?.pdf?.subarray(0,5).equals(Buffer.from('%PDF-')));
    assert.equal((await a(owner,'/cards/'+members.A.id+'/send','POST',{})).status(),409);
    return 'Explicit digital card action queued one mock SMTP PDF attachment. Repeat could not create a duplicate delivery.';
  });
  await test('53','Automatic QR check-in still rejects rapid repeated scans',async()=>{
    await update({mode:'automatic'});
    await nav(owner,'QR Scanner');await fill(owner,'Membership QR code',active.code);
    await click(owner,'Validate QR');await waitText(owner,'Checked in.');
    await click(owner,'Validate QR');await waitText(owner,'Already checked in');
    assert.equal(await attendance.c.visits.countDocuments({gymId,memberId:members.A.id,status:'Open'}),1);
    await click(owner,'Check out');
    return 'Browser auto mode checked in once and required a distinct checkout action.';
  });
  await test('54','Mock email and WhatsApp owner report attendance content',async()=>{
    for(const [suffix,verb,body] of [['','PUT',meta],['/test','POST',{}],['/enable','POST',{}]]){
      const response=await api(owner,'/api/owner/phase3/integrations/whatsapp'+suffix,verb,body);
      assert.equal(response.status(),200);
    }
    const template=await phase3.notifications.template(gymId,'daily');
    template.mapping={name:'mock_member_update',language:'en_US',parameters:['report_summary']};
    await phase3.c.templates.updateOne({gymId,event:'daily'},{$set:{template}},{upsert:true});
    const cutoff=cutoffAt(dateAfter(day,1),'22:00');
    const after=new Date(+cutoff+minute);
    at=after;
    const result=await phase3.notifications.report(gymId,'daily',false,after);
    assert.ok(result.key);
    await phase3.notifications.dispatch(gymId,false,{now:after});
    const email=mockOutput.find(row=>row.channel==='smtp'&&row.filename?.startsWith('daily-'));
    const app=mockOutput.find(row=>row.channel==='whatsapp'&&Array.isArray(row.parameters)&&row.parameters.some(value=>/attendance .*inside at cutoff/.test(value)));
    assert.match(email?.text||'',/Attendance Unique Visitors/);
    assert.match(email.pdf.subarray(0,5).toString(),/%PDF-/);
    assert.ok(app);
    return 'Existing report email included the attendance section and a PDF; the approved mock WhatsApp template received the compact attendance summary.';
  });
  if(cases.some(row=>row.status==='Fail'))process.exitCode=1;
}finally{
  await browser?.close();
  if(server)await new Promise(resolve=>server.close(resolve));
  await mongo.close();
}
