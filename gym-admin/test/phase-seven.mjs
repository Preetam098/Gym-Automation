import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ObjectId } from 'mongodb';
import { chromium } from 'playwright-core';
import { createApp, initCollection } from '../server/app.js';
import { createAttendance } from '../server/attendance/routes.js';
import { createFinance } from '../server/finance/routes.js';
import { createPhase3 } from '../server/phase3/routes.js';
import { createPhase4 } from '../server/phase4/routes.js';
import { createPhase7 } from '../server/phase7/routes.js';
import { phase7Tasks } from '../server/phase7/automation.js';
import { todayInIndia } from '../server/lifecycle.js';
import { n8nClient } from '../server/n8n.js';
import { createGymUser, digest } from '../server/owner/auth.js';
import { admit, changePayment, dateAfter, recordPayment, registerPlan } from '../server/owner/domain.js';
import { googleSync } from '../server/owner/google.js';
import { initLedger } from '../server/owner/normalized-store.js';
import { makeIntegrationRoutes, makeOwnerRoutes } from '../server/owner/routes.js';
import { emptyTenant, initOwnerCollections, ownerCollections, ownerStore } from '../server/owner/store.js';
import { openMongo, password } from './owner-fixtures.mjs';

const exec = promisify(execFile);
const out = process.env.GYM_PHASE7_OUT;
const mongo = await openMongo(process.env.GYM_PHASE2_MONGOD, { replicaSet: true });
let browser, server, n8n, privateDir;
const cases = [];
const realStart = new Date();
let clock = realStart;
const now = () => new Date(clock);
const today = todayInIndia(realStart);
const later = days => { clock = new Date(dateAfter(today, days) + 'T12:00:00+05:30'); };
const iso = (day, hour) => day + 'T' + hour + ':00:00+05:30';
const key = Buffer.alloc(32, 77).toString('base64');
const token = 'synthetic-phase-seven-integration-token-ONLY';
await mkdir(out, { recursive: true });

async function test(id, name, callback) {
  try {
    const evidence = await callback();
    cases.push({ id, name, status: 'Pass', ...(evidence ? { evidence } : {}) });
    console.log('PASS', id, name);
  } catch (error) {
    const evidence = error.message.slice(0, 520);
    cases.push({ id, name, status: 'Fail', evidence });
    console.log('FAIL', id, name, evidence);
  } finally { await writeFile(join(out, 'results.json'), JSON.stringify(cases, null, 2)); }
}
const block = (id, name, reason) => cases.push({ id, name, status: 'Blocked', evidence: reason });

try {
  const db = mongo.client.db('gym_owner_staging_phase_seven_qa');
  const gyms = db.collection('gyms');
  const collections = ownerCollections(db);
  await initCollection(gyms);
  await initOwnerCollections(collections);
  await initLedger(db);
  const store = ownerStore(collections.tenants, gyms, { db, client: mongo.client });
  const sync = googleSync({ store, gyms, client: null });
  const attendance = await createAttendance({ db, store, users: collections.users, key, staging: true, now });
  const finance = await createFinance({ db, store, users: collections.users, now });
  const phase3 = await createPhase3({ db, store, sync, encryptionKey: key, mode: 'mock', attendance, finance });
  const phase7 = await createPhase7({ db, store, users: collections.users, finance, notifications: phase3.notifications, now });
  phase3.bindPhase7(phase7);
  const phase4 = await createPhase4({ db, gyms, ...collections, store, sync, phase3, attendance, finance,
    phase7, staging: true, schedule: false });
  const gymId = new ObjectId(), otherId = new ObjectId();
  const slug = 'phase-seven-synthetic-automation-gym-01';
  for (const [id, name, email] of [[gymId, 'Synthetic Phase Seven Gym', 'owner@example.test'], [otherId, 'Synthetic Other Gym', 'other@example.test']]) {
    await gyms.insertOne({ _id: id, name, state: 'Ready', ownerEmail: email, phone: '+919000000000', publicSlug: id.equals(gymId) ? slug : slug + '-other' });
    const state = emptyTenant(id);
    Object.assign(state.settings, { name, registrationSource: 'built-in' });
    state.connection = { integrationHash: digest(token + (id.equals(gymId) ? '' : '-other')) };
    await store.createWorkspace(state);
    await createGymUser(collections.users, id, { email, password }, 'owner');
  }
  await createGymUser(collections.users, gymId, { email: 'trainer@example.test', password }, 'staff');
  const staffId = String((await collections.users.findOne({ email: 'trainer@example.test' }))._id);
  const actor = { gymId, id: 'fixture', role: 'owner' };
  const plan = (await store.change(gymId, state => registerPlan(state, {
    name: 'Monthly Demo', months: 1, feePaise: 100000, joiningFeePaise: 0, active: true, partialEligible: false,
  }, actor, realStart))).id;
  let next = 0;
  function person(name, number = ++next) {
    return { requestId: 'phase-seven-' + number, name, phone: '900100' + String(number).padStart(4,'0'),
      email: 'member' + number + '@example.test', joiningDate: today, planId: plan, terms: true, consent: false };
  }
  async function seed(name, paid = true) {
    return store.change(gymId, state => {
      const input = person(name);
      const memberId = admit(state, input, actor, realStart, { source: 'Owner Dashboard' }).value.memberId;
      const term = state.memberships.at(-1);
      let payment;
      if (paid) {
        payment = recordPayment(state, memberId, { membershipId: term.id, amountPaise: term.totalPaise,
          date: today, method: 'Cash', reference: 'SYNTHETIC-' + next, requestId: 'receipt-' + next, notes: '' }, actor, realStart).value;
        changePayment(state, payment.id, 'verify', actor, realStart);
      } else term.cancelledAt = realStart.toISOString();
      return { value: { memberId, termId: term.id, phone: input.phone, originalExpiry: term.expiresOn, paymentId: payment?.id } };
    });
  }
  const regular = await seed('Synthetic Existing Member');
  const primary = await seed('Synthetic Primary Member', false);
  const linked = await seed('Synthetic Family Member', false);
  await attendance.c.config.insertOne({ _id: gymId, enabled: true });
  const app = createApp({ gyms, n8n: n8nClient({ mode: 'demo' }), admin: { username: 'test', password }, dist: process.env.GYM_PHASE7_BUILD,
    owner: { tenants: collections.tenants, attendance, phase3, phase4,
      routes: makeOwnerRoutes({ ...collections, store, sync, phase3, phase4, phase7, attendance, finance, secureCookies: false }),
      integrations: makeIntegrationRoutes({ store, sync, phase3 }) } });
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch({ headless: true, executablePath: process.env.GYM_PHASE2_CHROMIUM, args: ['--no-sandbox'] });
  const owner = await browser.newPage({ viewport: { width: 1440, height: 945 } });
  owner.setDefaultTimeout(6000);
  const staff = await browser.newPage();
  const other = await browser.newPage();
  async function login(page, email) {
    await page.goto(base + '/owner#dashboard');
    await page.getByLabel('Email address', { exact: true }).fill(email);
    await page.getByLabel('Password', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByRole('button', { name: 'Sign out' }).waitFor();
  }
  await login(owner, 'owner@example.test');
  await login(staff, 'trainer@example.test');
  await login(other, 'other@example.test');
  async function api(path, body, status = 200, page = owner) {
    const url = base + '/api/owner' + path;
    const opts = { headers: { 'X-Gym-Owner':'1' }, ...(body === undefined ? {} : { data: body }) };
    const response = body === undefined ? await page.request.get(url, opts) : await page.request.post(url, opts);
    const text = await response.text();
    assert.equal(response.status(), status, path + ' ' + text.slice(0, 200));
    return text ? JSON.parse(text) : null;
  }
  const post = (path, body, status, page) => api('/phase7' + path, body, status, page);
  const get = path => post(path);
  const detail = id => api('/members/' + id);
  async function pay(memberId, membershipId, amountPaise, tag) {
    const body = { membershipId, amountPaise, method: 'Cash', date: today, reference: tag, requestId: tag, notes: '' };
    const payment = await api('/members/' + memberId + '/payments', body, 201);
    return api('/payments/' + payment.id + '/decision', { action: 'verify' });
  }
  async function shot(path, title, file, viewport) {
    if (viewport) await owner.setViewportSize(viewport);
    await owner.goto(base + '/owner#' + path);
    await owner.getByRole('heading', { name: title, exact: true }).first().waitFor();
    await owner.locator(path === 'retention' ? '.p7-metrics article' : '.p7-layout tbody tr').first().waitFor();
    await owner.screenshot({ path: join(out, file + '.png'), animations: 'disabled', fullPage: true });
    return file + '.png';
  }
  const freezeRule = { enabled:true, plans:[plan], minDays:1, maxDays:7, maxFreezes:3, totalDays:14, feePaise:0,
    autoResume:true, requireApproval:true, reasons:['Medical','Vacation'] };
  const freezeBody = { memberId:regular.memberId, membershipId:regular.termId, start:today, end:dateAfter(today,2), reason:'Medical' };
  let freeze, future, discounted, trial, lead, group, trainerPackage, session;
  const offer = (code, extra) => ({code, name:code + ' demo', description:'Synthetic offer', kind:'fixed', value:15000, maxDiscountPaise:0,
    minimumPaise:0, plans:[plan], startsOn:today, endsOn:dateAfter(today,7), maxUses:10, perMember:1, newOnly:false, renewal:true, active:true, ...extra});
  const retention = { enabled:true, events:['birthday','membershipWinback','trialCompleted','leadFollowup','membershipResumed',
    'referralReward','couponExpiry','freezeConfirmed','freezeEnding','membershipAnniversary','trialUpcoming','trialEnding'], winbackDays:[7,15,30] };
  await test('01','Freeze active membership through owner browser', async () => {
    await post('/freeze-policy',freezeRule);
    await owner.goto(base+'/owner#freeze-requests');
    const form=owner.locator('section.ow-panel').filter({has:owner.getByRole('heading',{name:'Request a membership freeze',exact:true})});
    await form.getByLabel('Member',{exact:true}).selectOption(regular.memberId);
    await form.getByLabel('Membership',{exact:true}).selectOption(regular.termId);
    await form.getByLabel('Last frozen day').fill(freezeBody.end);
    await form.getByLabel('Reason',{exact:true}).selectOption('Medical');
    await form.getByRole('button',{name:'Request freeze'}).click();
    await owner.getByRole('button',{name:'approve',exact:true}).click();
    await owner.getByRole('button',{name:'Resume membership',exact:true}).waitFor();
    [freeze]=await get('/freezes');
    assert.equal((await detail(regular.memberId)).membership.status,'Frozen');
    return shot('frozen','Frozen Memberships','freeze');
  });
  await test('02','Reject invalid freeze period',()=>post('/freezes',{...freezeBody,end:dateAfter(today,30)},409));
  await test('04','Prevent overlapping freeze',()=>post('/freezes',freezeBody,409));
  await test('08','Frozen member attendance rejection',()=>api('/attendance/visit/in',{memberId:regular.memberId},409));
  await test('09','Frozen reminder suppression',async()=>{
    const jobs=await phase3.notifications.generate(gymId,'preview',true,now());
    assert.ok(!jobs.some(row=>row.memberId===regular.memberId && /expiry|followup/.test(row.event)));
  });
  await test('06','Early resume records actual days',async()=>{
    later(1);
    const row=await post('/freezes/'+freeze.id,{action:'resume'});
    assert.equal(row.actualDays,1);
    assert.equal((await detail(regular.memberId)).membership.expiresOn,dateAfter(regular.originalExpiry,1));
  });
  await test('03','Future freeze scheduling',async()=>{
    clock=realStart;
    future=await post('/freezes',{...freezeBody,start:dateAfter(today,2),end:dateAfter(today,4)});
    await post('/freezes/'+future.id,{action:'approve'});
    assert.equal((await detail(regular.memberId)).membership.status,'Active');
  });
  await test('05','Automatic resume',async()=>{
    later(5);
    try { assert.equal((await phase7.run(gymId,'membership-freezes')).processed,1); }
    finally { clock=realStart; }
  });
  await test('07','Correct total extension and retry protection',async()=>{
    assert.equal((await detail(regular.memberId)).membership.expiresOn,dateAfter(regular.originalExpiry,4));
    await post('/freezes/'+future.id,{action:'resume'});
    assert.equal((await detail(regular.memberId)).membership.expiresOn,dateAfter(regular.originalExpiry,4));
  });
  await test('10','Fixed coupon and original price',async()=>{
    await post('/coupons',offer('FIXED'));
    discounted=await post('/admissions',{input:person('Synthetic Discount Member'),coupon:'FIXED'});
    const term=(await detail(discounted.memberId)).membership;
    assert.deepEqual([term.originalPricePaise,term.discountPaise,term.totalPaise],[100000,15000,85000]);
    return shot('coupons','Coupons','coupons');
  });
  await test('11','Percentage coupon preview applies maximum',async()=>{
    await post('/coupons',offer('PERCENT',{kind:'percent',value:25,maxDiscountPaise:17000}));
    assert.equal((await post('/coupons/preview',{code:'PERCENT',planId:plan,renewal:false})).reduction,17000);
  });
  await test('12','Expired coupon rejected',async()=>{
    await post('/coupons',offer('PAST',{startsOn:dateAfter(today,-9),endsOn:dateAfter(today,-1)}));
    await post('/admissions',{input:person('Expired Offer'),coupon:'PAST'},409);
  });
  await test('13','Coupon total usage limit',async()=>{
    await post('/coupons',offer('SINGLE',{maxUses:1}));
    await post('/admissions',{input:person('First Use'),coupon:'SINGLE'});
    await post('/admissions',{input:person('Second Use'),coupon:'SINGLE'},409);
  });
  await test('14','Concurrent coupon redemption cannot exceed capacity',async()=>{
    await post('/coupons',offer('RACE',{maxUses:1}));
    const results=await Promise.all([1,2].map(async ()=>owner.request.post(base+'/api/owner/phase7/admissions',
      {headers:{'X-Gym-Owner':'1'},data:{input:person('Concurrent Offer'),coupon:'RACE'}})));
    assert.deepEqual(results.map(response=>response.status()).sort(),[200,409]);
    assert.equal(await db.collection('couponRedemptions').countDocuments({gymId,code:'RACE'}),1);
  });
  await test('15','Receipt uses agreed discounted price',async()=>{
    const row=await pay(discounted.memberId,discounted.membershipId,85000,'discounted-payment');
    assert.equal(row.receiptFacts.discountPaise,15000);
    assert.equal(row.receiptFacts.totalPaise,85000);
    assert.ok((await api('/phase3/receipts')).some(receipt=>receipt.paymentId===row.id));
  });
  let referral, referred, referralPayment;
  await test('16','Public referral link registration',async()=>{
    await post('/referral-policy',{enabled:true,referrer:{kind:'days',value:5},customer:{kind:'fixed',value:10000},minimumPaise:0,
      plans:[plan],maximum:5,validityDays:30,approval:false});
    referral=await post('/referrals/code',{memberId:regular.memberId});
    assert.match(referral.link,/^\/join\/.+\?ref=/);
    const input=person('Synthetic Referred Visitor');
    const response=await owner.request.post(base+'/api/public/join/'+slug,{headers:{'X-Gym-Public':'1'},data:{...input,referral:referral.code}});
    assert.equal(response.status(),202,await response.text());
    [referred]=await get('/referrals');
    return shot('referrals','Referrals','referral-program');
  });
  await test('17','Existing identity cannot refer itself',()=>post('/admissions',{input:{...person('Same Person'),phone:regular.phone},referral:referral.code},409));
  await test('18','Verified paid referral issues a reward',async()=>{
    referralPayment=await pay(referred.memberId,referred.termId,90000,'verified-referral');
    await phase7.run(gymId,'referral-rewards');
    assert.equal((await get('/rewards'))[0].status,'Applied');
  });
  await test('19','Repeated reward job stays idempotent',async()=>{
    await phase7.run(gymId,'referral-rewards');
    assert.equal((await get('/rewards')).length,1);
  });
  await test('20','Refund marks applied reward for reversal review',async()=>{
    await api('/payments/'+referralPayment.id+'/decision',{action:'refund'});
    await phase7.run(gymId,'referral-rewards');
    assert.equal((await get('/rewards'))[0].status,'Reversal review');
  });
  let trialInput;
  await test('21','Trial has a separate non-income state',async()=>{
    await post('/trial-policy',{enabled:true,attendance:true,maxDays:7});
    trialInput=person('Synthetic Trial Visitor');
    trial=await post('/admissions',{input:trialInput,trialDays:3});
    const term=(await detail(trial.memberId)).membership;
    assert.equal(term.status,'Trial');
    assert.equal(term.totalPaise,0);
    return shot('trials','Trial Members','trial-members');
  });
  await test('22','Trial QR attendance',async()=>{
    const card=await attendance.cardRecord(gymId,trial.memberId,actor,'rotate');
    await attendance.visit(gymId,{code:card.code},actor,'qr','in');
    await attendance.visit(gymId,{memberId:trial.memberId},actor,'manual','out');
  });
  await test('23','Expired trial attendance rejected',async()=>{
    later(3);
    try { await assert.rejects(attendance.visit(gymId,{memberId:trial.memberId},actor,'manual','in'),/Check-in blocked: Expired/); }
    finally { clock=realStart; }
  });
  await test('24','Trial becomes paid after payment verification',async()=>{
    const term=await post('/members/'+trial.memberId+'/renew',{input:{planId:plan,joiningDate:today,requestId:'trial-conversion'},trialId:trial.membershipId});
    await pay(trial.memberId,term.id,100000,'trial-paid-conversion');
    await phase7.run(gymId,'membership-trials');
    assert.ok((await get('/trials'))[0].convertedAt);
    assert.equal((await detail(trial.memberId)).membership.status,'Active');
  });
  await test('25','Duplicate trial identity rejected',()=>post('/admissions',{input:{...trialInput,requestId:'attempt-again'},trialDays:3},409));
  await test('26','Family group links existing identities',async()=>{
    group=await post('/groups',{primaryId:primary.memberId,linkedIds:[linked.memberId],maximum:4,name:'Synthetic Family',pricePaise:175000,start:today,months:1});
    return shot('families','Family Memberships','family-membership');
  });
  await test('27','One verified shared payment activates the group',async()=>{
    await pay(primary.memberId,group.primaryTermId,175000,'family-payment');
    assert.equal((await detail(linked.memberId)).membership.status,'Active');
    assert.equal((await detail(linked.memberId)).payments.length,0);
  });
  await test('28','Individual family member can check in',async()=>{
    await attendance.visit(gymId,{memberId:linked.memberId},actor,'manual','in');
    await attendance.visit(gymId,{memberId:linked.memberId},actor,'manual','out');
  });
  await test('29','Group renewal follows the old billing period',async()=>{
    const row=await post('/groups/'+group.id+'/renew',{primaryId:primary.memberId,linkedIds:[linked.memberId],
      maximum:4,name:'Synthetic Family',pricePaise:175000,start:today,months:1});
    assert.equal(row.startsOn,dateAfter(group.expiresOn,1));
  });
  await test('30','Existing staff trainer assignment and package',async()=>{
    await post('/trainers',{staffId,name:'Synthetic Trainer',designation:'Personal Trainer',profile:'Test availability',
      opensAt:'06:00',closesAt:'22:00',weekdays:[0,1,2,3,4,5,6]});
    trainerPackage=await post('/training-packages',{memberId:regular.memberId,trainerId:staffId,
      name:'Test PT Package',sessions:2,feePaise:27000,expiresOn:dateAfter(today,14)});
    return shot('trainers','Trainers','trainer-management');
  });
  const trainingDate=dateAfter(today,2);
  await test('31','Schedule trainer appointment',async()=>{ session=await post('/training-packages/'+trainerPackage.id+'/schedule',
    {start:iso(trainingDate,'09'),end:iso(trainingDate,'10')}); });
  await test('32','Reject trainer or member scheduling conflict',()=>post('/training-packages/'+trainerPackage.id+'/schedule',
    {start:iso(trainingDate,'09'),end:iso(trainingDate,'10')},409));
  await test('33','Completing a session consumes exactly one',async()=>{
    later(3);
    await post('/training-sessions/'+session.id,{action:'complete'});
    await post('/training-sessions/'+session.id,{action:'complete'});
    assert.equal((await get('/training-packages'))[0].completed,1);
    clock=realStart;
  });
  await test('34','PT fee appears once in the existing income ledger',async()=>{
    const body={date:today,reference:'SYNTHETIC-PT-CASH',mode:'Cash'};
    await post('/training-packages/'+trainerPackage.id+'/collect',body);
    await post('/training-packages/'+trainerPackage.id+'/collect',body);
    assert.equal(await finance.c.income.countDocuments({gymId,category:'Personal training',amountPaise:27000}),1);
  });
  const leadBody={name:'Synthetic Lead',phone:'9001999999',email:'test-lead@example.test',interestedPlan:plan,source:'Walk-in',
    assignedStaff:staffId,nextFollowup:today,status:'Interested',notes:'Asked for a tour',consent:false,lostReason:''};
  await test('35','Create lead through owner browser form',async()=>{
    await owner.goto(base+'/owner#leads');
    await owner.getByLabel('Lead name',{exact:true}).fill(leadBody.name);
    await owner.getByLabel('Phone',{exact:true}).fill(leadBody.phone);
    await owner.getByLabel('Email',{exact:true}).fill(leadBody.email);
    await owner.getByLabel('Next follow-up',{exact:true}).fill(today);
    await owner.getByRole('button',{name:'Save lead',exact:true}).click();
    await owner.getByText(leadBody.name,{exact:true}).waitFor();
    [lead]=await get('/leads');
    await owner.screenshot({path:join(out,'lead-management.png'),fullPage:true});
    await owner.getByRole('button',{name:'Kanban board'}).click();
    await owner.getByRole('heading',{name:'New',exact:true}).waitFor();
    await owner.screenshot({path:join(out,'kanban.png'),fullPage:true});
    return 'lead-management.png, kanban.png';
  });
  await test('36','Lead assignment and staff interaction note',async()=>{
    await post('/leads/'+lead.id,leadBody);
    assert.equal((await post('/leads',undefined,200,staff))[0].assignedStaff,staffId);
    await post('/leads/'+lead.id+'/note',{text:'Synthetic call recorded'},200,staff);
    assert.ok((await get('/leads/'+lead.id+'/activities')).some(row=>row.type==='Note'));
  });
  await test('37','Lead follow-up is an owner in-app task',async()=>{
    await post('/retention-policy',retention);
    await phase7.run(gymId,'lead-followups');
    assert.equal(await phase3.c.jobs.countDocuments({gymId,event:'leadFollowup',channel:'app'}),1);
    assert.equal(await phase3.c.jobs.countDocuments({gymId,event:'leadFollowup',channel:{$ne:'app'}}),0);
  });
  let conversion;
  await test('38','Lead conversion creates one linked admission',async()=>{
    conversion=await post('/leads/'+lead.id+'/convert',{planId:plan,joiningDate:today});
    assert.equal((await detail(conversion.memberId)).name,leadBody.name);
  });
  await test('39','Lead conversion replay returns the original member',async()=>{
    assert.equal((await post('/leads/'+lead.id+'/convert',{planId:plan,joiningDate:today})).memberId,conversion.memberId);
    assert.equal(await store.ledger.tables.members.countDocuments({gymId,'data.phone':'+919001999999'}),1);
  });
  await test('40','Birthday automation uses explicitly enabled template',async()=>{
    await phase3.c.templates.updateOne({ gymId, event:'birthday' },{ $set:{template:{channels:{app:true,smtp:false,whatsapp:false}}} },{upsert:true});
    await store.change(gymId,state=>{ const row=state.members.find(item=>item.id===regular.memberId);
      row.dob='1990'+today.slice(4); row.notificationPreferences={promotional:true}; });
    await phase7.run(gymId,'customer-anniversaries');
    assert.equal(await phase3.c.jobs.countDocuments({gymId,event:'birthday',memberId:regular.memberId}),1);
  });
  await test('41','Win-back selects the configured day',async()=>{
    await phase3.c.templates.updateOne({gymId,event:'membershipWinback'},{$set:{template:{channels:{app:true,smtp:false,whatsapp:false}}}},{upsert:true});
    await store.change(gymId,state=>{ state.memberships.find(term=>term.id===regular.termId).expiresOn=dateAfter(today,-15); });
    await phase7.run(gymId,'customer-winback');
    assert.equal(await phase3.c.jobs.countDocuments({gymId,event:'membershipWinback',memberId:regular.memberId}),1);
  });
  await test('42','Marketing opt-out skips previously queued greeting',async()=>{
    await store.change(gymId,state=>{ state.members.find(row=>row.id===regular.memberId).notificationPreferences.promotional=false; });
    await phase3.notifications.dispatch(gymId,false);
    assert.equal((await phase3.c.jobs.findOne({gymId,event:'birthday',memberId:regular.memberId})).status,'Skipped');
  });
  await test('43','Rejoining prevents win-back scheduling',async()=>{
    await store.change(gymId,state=>{ const row=state.members.find(member=>member.id===regular.memberId);
      row.notificationPreferences.promotional=true; state.memberships.find(term=>term.id===regular.termId).expiresOn=dateAfter(today,30); });
    await phase7.run(gymId,'customer-winback');
    assert.equal(await phase3.c.jobs.countDocuments({gymId,event:'membershipWinback',memberId:regular.memberId}),1);
  });
  await test('44','Follow-up retry does not duplicate tasks',async()=>{
    await phase7.run(gymId,'lead-followups');
    assert.equal(await phase3.c.jobs.countDocuments({gymId,event:'leadFollowup'}),1);
  });
  await test('45','Finance collects PT fee and reconciles verified ledger',async()=>{
    const head=await store.ledger.get(gymId);
    const payments=await store.ledger.tables.payments.find({gymId,generation:head.ledger.generation,'data.status':'Verified','data.date':today}).toArray();
    const dashboard=await api('/dashboard');
    assert.equal(dashboard.stats.collection,payments.reduce((sum,row)=>sum+row.data.amountPaise,0));
    assert.equal((await api('/dashboard/context')).finance.net,dashboard.stats.collection+27000);
  });
  await test('46','Cross-gym coupon and lead isolation',async()=>{
    assert.deepEqual(await post('/coupons',undefined,200,other),[]);
    await post('/leads/'+lead.id+'/activities',undefined,404,other);
  });
  await test('47','Staff cannot issue coupons or read unassigned activity',async()=>{
    await post('/coupons',offer('STAFF'),403,staff);
    assert.ok((await post('/leads',undefined,200,staff)).every(row=>row.assignedStaff===staffId));
  });
  await test('48','Desktop and mobile retention panels and real browser screenshots',async()=>{
    await shot('retention','Retention','retention-dashboard');
    await shot('leads','Leads','mobile-leads',{width:390,height:844});
    assert.ok(await owner.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+2));
    await shot('coupons','Coupons','mobile-coupons');
  });
  await test('56','Shared roster removal and history preserve the earlier paid cycle', async () => {
    const current=(await get('/groups'))[0];
    assert.ok(current.cycle!==group.cycle);
    await post('/groups/'+group.id+'/roster',{linkedIds:[]});
    const history=await get('/groups/'+group.id+'/history');
    assert.equal(history.cycles.length,2);
    assert.equal(history.roster.length,1);
    assert.ok((await detail(linked.memberId)).history.some(term=>term.groupCycle===group.cycle && term.status==='Active'));
  });
  await test('57','Trainer revenue reports received finance entries exactly once', async () => {
    const [revenue]=await get('/training-revenue');
    assert.equal(revenue._id,staffId);
    assert.equal(revenue.amountPaise,27000);
  });
  await test('58','Optional freeze fee uses the verified finance ledger', async () => {
    await post('/freeze-policy',{...freezeRule,feePaise:5000,requireApproval:false});
    const item=await post('/freezes',{...freezeBody,end:today});
    const body={date:today,reference:'SYNTHETIC-FREEZE-FEE',mode:'Cash'};
    await post('/freezes/'+item.id+'/collect',body);
    await post('/freezes/'+item.id+'/collect',body);
    assert.equal(await finance.c.income.countDocuments({gymId,category:'Other income',amountPaise:5000}),1);
  });
  await test('59','Retention metrics reconcile leads and paid trial conversion', async () => {
    const insights=await get('/insights');
    assert.equal(insights['Lead conversion rate'],'100%');
    assert.equal(insights['Trial conversion rate'],'100%');
  });
  await test('55','Protected W01 read-only comparison',async()=>{
    assert.match(await readFile(process.env.GYM_PHASE7_W01_PROOF,'utf8'),/^PASS/);
  });
  if(process.env.GYM_PHASE7_N8N === 'true') {
    await test('WF-21–27','Execute seven imported n8n workflows in isolation',async()=>{
      privateDir=await mkdtemp(join(tmpdir(),'phase7-n8n-'));
      for(let i=21;i<=27;i++){
        const doc=JSON.parse(await readFile(new URL('../../phase-7-workflows/WF-'+i+'.json',import.meta.url)));
        assert.equal(doc.active,false);
        const cfg=doc.nodes.find(node=>node.name==='Configure staging gym and dry run');
        cfg.parameters.jsCode=cfg.parameters.jsCode.replace('http://gym-admin:4173',base)
          .replace('REPLACE_WITH_STAGING_GYM_ID',String(gymId)).replace('dryRun:true','dryRun:false');
        const http=doc.nodes.find(node=>node.name==='Call authenticated gym API');
        Object.assign(http.parameters,{authentication:'none',sendHeaders:true,headerParameters:{parameters:[{name:'Authorization',value:'Bearer '+token}]}});
        await writeFile(join(privateDir,'wf-'+i+'.json'),JSON.stringify(doc),{mode:0o600});
      }
      n8n=(await exec('docker',['run','-d','--rm','--pull','never','--network','host','--user','0',
        '-e','N8N_DIAGNOSTICS_ENABLED=false','-e','N8N_VERSION_NOTIFICATIONS_ENABLED=false',
        '-e','N8N_RUNNERS_BROKER_PORT='+String(Number(new URL(base).port)-1000),'-v',privateDir+':/fixtures:ro',
        '--entrypoint','sh','docker.n8n.io/n8nio/n8n:3.5.6','-c','sleep 600'],{timeout:30000})).stdout.trim();
      await exec('docker',['exec',n8n,'n8n','import:workflow','--separate','--input=/fixtures'],{timeout:90000});
      for(let i=21;i<=27;i++){
        const { stdout } = await exec('docker',['exec',n8n,'n8n','execute','--id=GymPhaseSevenWF'+i],{timeout:60000,maxBuffer:2_000_000});
        assert.match(stdout, new RegExp(phase7Tasks[i-21]), 'Workflow response ' + i);
        assert.match(stdout, /"dryRun"\s*:\s*false/, 'Workflow result ' + i);
      }
      assert.equal(phase7Tasks.length,7);
      return 'All seven n8n CLI executions completed against disposable HTTP and Mongo services.';
    });
  } else block('WF-21–27','Actual n8n execution','GYM_PHASE7_N8N was disabled.');
} finally {
  await writeFile(join(out,'results.json'),JSON.stringify(cases,null,2));
  if (n8n) await exec('docker',['rm','-f',n8n],{timeout:15000}).catch(()=>{});
  if (privateDir) await rm(privateDir,{recursive:true,force:true});
  await browser?.close();
  if(server) await new Promise(resolve=>server.close(resolve));
  await mongo.close();
}
if(cases.some(row=>row.status==='Fail')) process.exitCode=1;
