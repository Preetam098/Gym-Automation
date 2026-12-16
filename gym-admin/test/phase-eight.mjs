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
import { createPhase8, portalTasks } from '../server/phase8/routes.js';
import { upi, razor, email, meta } from './phase-three-fixtures.mjs';
import { randomUUID } from 'node:crypto';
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
const out = process.env.GYM_PHASE8_OUT;
const mongo = await openMongo(process.env.GYM_PHASE2_MONGOD, { replicaSet: true });
let browser, server, n8n, privateDir;
const cases = [];
const realStart = new Date();
let clock = realStart;
const now = () => new Date(clock);
const today = todayInIndia(realStart);
const later = days => { clock = new Date(dateAfter(today, days) + 'T12:00:00+05:30'); };
const iso = (day, hour) => new Date(day + 'T' + hour + ':00+05:30').toISOString();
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
  const db = mongo.client.db('gym_owner_staging_phase_eight_qa');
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
  const portal=await createPhase8({db,store,attendance,phase3,phase7,now});
  phase3.bindPortal(portal);
  const phase4 = await createPhase4({ db, gyms, ...collections, store, sync, phase3, attendance, finance,
    phase7, portal, staging: true, schedule: false });
  const gymId = new ObjectId(), otherId = new ObjectId();
  const slug = 'phase-eight-synthetic-member-gym-01';
  for (const [id, name, email] of [[gymId, 'Momentum Fitness Test Gym', 'owner@example.test'], [otherId, 'Synthetic Other Gym', 'other@example.test']]) {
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
  const dues = await seed('Synthetic Dues Member', false);
  await store.change(gymId,state=>{delete state.memberships.find(row=>row.id===dues.termId).cancelledAt;return {value:true};});
  await store.change(gymId,state=>{state.settings.environment='staging';return {value:true};});
  await attendance.c.config.insertOne({ _id: gymId, enabled: true, self:true });
  const app = createApp({ gyms, n8n: n8nClient({ mode: 'demo' }), admin: { username: 'test', password }, dist: process.env.GYM_PHASE8_BUILD,
    owner: { tenants: collections.tenants, attendance, phase3, phase4, portal,
      routes: makeOwnerRoutes({ ...collections, store, sync, phase3, phase4, phase7, portal, attendance, finance, secureCookies: false }),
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
  const m = await browser.newPage({viewport:{width:390,height:844}});
  m.setDefaultTimeout(5000);
  const appErrors=[];
  m.on('pageerror',error=>appErrors.push(error.name));
  const memberNumber=(await api('/members/'+regular.memberId)).number;
  const duesNumber=(await api('/members/'+dues.memberId)).number;
  const loginPath=base+'/member/login?gym='+slug;
  const pagePath=screen=>base+'/member/'+screen+'?gym='+slug;
  const memberPath=path=>base+'/api/member/'+slug+path;
  async function call(path,method='GET',data,status=200,page=m){
    const response=await page.request.fetch(memberPath(path),{method,headers:{'X-Gym-Member':'1'},data});
    const type=response.headers()['content-type']||'';
    const body=type.includes('json')?await response.json():await response.body();
    assert.equal(response.status(),status,path+' '+(Buffer.isBuffer(body)?'':body.error||''));
    return body;
  }
  function ownerLink(id,action='issue'){return api('/portal/accounts/'+id,{action});}
  async function activate(page,link,pass=password){
    await page.goto(link);
    await page.getByLabel('New password',{exact:true}).fill(pass);
    await page.getByLabel('Confirm password',{exact:true}).fill(pass);
    await page.getByRole('button',{name:'Save password'}).click();
    await page.getByText('Password saved. You can now sign in.').waitFor();
  }
  async function memberLogin(page,number,pass=password){
    await page.goto(loginPath);
    await page.getByLabel('Membership ID',{exact:true}).fill(number);
    await page.getByLabel('Password',{exact:true}).fill(pass);
    await page.getByRole('button',{name:'Sign in',exact:true}).click();
    await page.getByRole('heading',{name:/^Hi,/}).waitFor();
  }
  async function screen(path,title,page=m){
    await page.goto(pagePath(path));
    await page.getByRole('heading',{name:title,exact:true}).first().waitFor();
    await page.locator('.mp-skeleton').first().waitFor({state:'hidden'});
    assert.equal(await page.getByRole('alert').count(),0);
  }
  async function capture(name,page=m){
    await page.screenshot({path:join(out,name+'.png'),animations:'disabled',fullPage:true,
      mask:[page.locator('img[alt*="QR"]'),page.getByLabel('Private single-use link',{exact:true})]});
    return name+'.png';
  }
  let link;
  const stagingGym=await store.gym(gymId);
  await test('01','Owner enables portal through the browser',async()=>{
    await owner.goto(base+'/owner#member-portal');
    await owner.getByLabel('Enable member portal',{exact:true}).check();
    await owner.getByRole('button',{name:'Save portal settings'}).click();
    await owner.getByText('Member portal settings saved.').waitFor();
    assert.equal((await api('/portal')).settings.enabled,true);
    return capture('owner-portal',owner);
  });
  await test('02','Owner creates a private single-use link through the browser',async()=>{
    await owner.getByLabel('Member',{exact:true}).selectOption(regular.memberId);
    await owner.getByRole('button',{name:'Generate or reissue link'}).click();
    link=await owner.getByLabel('Private single-use link').inputValue();
    assert.match(link,/#.{43}$/);
    const stored=await attendance.c.accounts.findOne({gymId,memberId:regular.memberId});
    assert.equal(stored.link.hash,digest(new URL(link).hash.slice(1)));
    assert.equal(stored.password,undefined);
  });
  await test('03','Browser activation uses existing member identity',async()=>{
    await m.goto(link);await m.getByRole('heading',{name:'Set your password'}).waitFor();
    await capture('activation');
    await activate(m,link);
    assert.equal(await attendance.c.accounts.countDocuments({gymId,memberId:regular.memberId}),1);
    assert.equal((await attendance.c.accounts.findOne({gymId,memberId:regular.memberId})).link,undefined);
    return 'activation.png';
  });
  await test('04','Expired activation rejected',async()=>{
    const {url}=await ownerLink(dues.memberId);
    await attendance.c.accounts.updateOne({gymId,memberId:dues.memberId},{$set:{'link.expiresAt':new Date(+now()-1000)}});
    await call('/activate','POST',{token:new URL(url).hash.slice(1),password,confirmation:password},400);
    await ownerLink(dues.memberId,'disable');
    await ownerLink(dues.memberId,'restore');
    const replacement=await ownerLink(dues.memberId);
    assert.notEqual(replacement.url,url);
  });
  await test('05','Activation cannot be reused',()=>call('/activate','POST',{token:new URL(link).hash.slice(1),password,confirmation:password},400).then(()=>undefined));
  await test('06','Browser login sets a secure-pattern HTTP-only session',async()=>{
    await m.goto(loginPath);await m.getByRole('heading',{name:'Member sign in'}).waitFor();
    await capture('login');await memberLogin(m,memberNumber);
    const cookies=await m.context().cookies();
    assert.ok(cookies.some(row=>row.name==='gym_member_portal'&&row.httpOnly&&row.sameSite==='Strict'));
    return 'login.png';
  });
  await test('07','Browser logout removes access',async()=>{
    await m.getByRole('button',{name:'Sign out',exact:true}).click();
    await m.getByRole('heading',{name:'Member sign in'}).waitFor();
    await call('/dashboard','GET',undefined,401);
  });
  await test('08','Password reset invalidates existing sessions and old password',async()=>{
    await memberLogin(m,memberNumber);
    const lost=await browser.newPage();
    const replacement=password+' updated';
    const reset=await ownerLink(regular.memberId,'reset');
    await activate(lost,reset.url,replacement);
    await call('/dashboard','GET',undefined,401);
    await call('/login','POST',{number:memberNumber,password},401);
    await memberLogin(m,memberNumber,replacement);
    await lost.close();
  });
  await test('09','Dashboard reconciles actual member and payment records',async()=>{
    const result=await call('/dashboard');
    assert.equal(result.current.id,regular.termId);
    assert.equal(result.current.paidPaise,100000);
    assert.equal(result.due,0);
    assert.equal(result.member.number,memberNumber);
    await screen('dashboard','Hi, Synthetic.');
    return capture('dashboard-mobile');
  });
  await test('10','Digital QR is visible to its authenticated member',async()=>{
    await screen('card','Digital membership card');
    await m.getByAltText('Personal membership QR',{exact:true}).waitFor();
    const data=await call('/card');
    assert.ok(data.qr.startsWith('data:image/png'));
    assert.ok(!data.code);
    return capture('digital-card');
  });
  await test('11','Revoked card cannot be inspected by scanner',async()=>{
    const current=await api('/attendance/cards/'+regular.memberId,{action:'preview'});
    await api('/attendance/cards/'+regular.memberId,{action:'revoke'});
    assert.equal((await call('/card')).qr,null);
    await api('/attendance/inspect',{code:current.code},404);
    await api('/attendance/cards/'+regular.memberId,{action:'rotate'});
  });
  await test('12','Browser downloads a real PDF card and PNG',async()=>{
    await screen('card','Digital membership card');
    let event=m.waitForEvent('download');
    await m.getByRole('link',{name:'Download PDF',exact:true}).click();
    const dl=await event;await dl.saveAs(join(out,'card-private.pdf'));
    const bytes=await readFile(join(out,'card-private.pdf'));
    assert.equal(bytes.subarray(0,5).toString(),'%PDF-');
    await rm(join(out,'card-private.pdf'));
    event=m.waitForEvent('download');
    await m.getByRole('button',{name:'Download PNG',exact:true}).click();
    assert.equal((await event).suggestedFilename(),'membership-card.png');
  });
  await test('15','Authenticated rotating QR checks in through existing attendance UI',async()=>{
    const {qr}=await api('/attendance/self/challenge',{});
    const {default:jsQR}=await import('jsqr');
    const {PNG}=await import('pngjs');
    const png=PNG.sync.read(Buffer.from(qr.split(',')[1],'base64'));
    const url=jsQR(new Uint8ClampedArray(png.data),png.width,png.height).data;
    const response=await m.request.post(base+'/api/attendance-public/'+slug+'/visit',
      {headers:{'X-Gym-Attendance':'1'},data:{challenge:new URL(url).hash.slice(1),action:'in'}});
    assert.equal(response.status(),200,await response.text());
    assert.equal((await call('/attendance')).open.status,'Open');
  });
  await test('16','Duplicate check-in is rejected in the shared attendance service',async()=>{
    await api('/attendance/visit/in',{memberId:regular.memberId},409);
    await api('/attendance/visit/out',{memberId:regular.memberId});
  });
  await test('13','Attendance history matches verified database session',async()=>{
    const row=(await call('/attendance')).rows[0];
    assert.equal(row.status,'Closed');assert.ok(row.checkOut);assert.equal(row.automatic,false);
  });
  await test('14','Month calendar highlights recorded visit',async()=>{
    await screen('attendance','Attendance');
    await m.getByLabel(Number(today.slice(-2))+' attended',{exact:true}).waitFor();
    return capture('attendance-calendar');
  });
  await test('17','Member sends attendance correction for owner review',async()=>{
    const row=(await call('/attendance')).rows[0];
    await call('/attendance/correction','POST',{session:row._id,reason:'Synthetic checkout time review'});
    assert.ok((await api('/portal')).requests.some(row=>row.type==='Attendance correction'));
    assert.equal((await call('/attendance')).rows[0].checkOut,row.checkOut);
  });
  await test('18','Payments show verified ledger records',async()=>{
    await screen('payments','Payments');
    assert.equal((await call('/dashboard')).payments[0].id,regular.paymentId);
    return capture('payment-history');
  });
  await test('19','Private verified receipt opens and downloads',async()=>{
    const [receipt]=await call('/receipts');
    assert.equal(receipt.id,regular.paymentId);
    await screen('receipts','Receipts');
    const event=m.waitForEvent('download');
    await m.getByRole('link',{name:'Download',exact:true}).click();
    const dl=await event;await dl.saveAs(join(out,'payment-receipt.pdf'));
    assert.equal((await readFile(join(out,'payment-receipt.pdf'))).subarray(0,5).toString(),'%PDF-');
    return 'payment-receipt.pdf';
  });
  const member2=await browser.newPage({viewport:{width:390,height:844}});
  await test('20','Outstanding dues reconcile for second account',async()=>{
    const {url}=await ownerLink(dues.memberId);await activate(member2,url);await memberLogin(member2,duesNumber);
    assert.equal((await call('/dashboard','GET',undefined,200,member2)).due,100000);
  });
  async function configure(provider,config){
    const registry=phase3.registry;
    await registry.save(gymId,provider,config,actor);
    await registry.connect(gymId,provider,actor);
    await registry.toggle(gymId,provider,'enable',actor);
  }
  let upiPayment;
  await test('21','Exact UPI amount is derived on the server and remains pending',async()=>{
    await configure('upi',upi);
    await member2.goto(pagePath('payments')+'&term='+dues.termId);
    await member2.getByAltText('Gym Direct UPI QR').waitFor();
    await member2.getByLabel('UPI transaction reference').fill('SYNTHETIC-UPI-8831');
    await member2.getByRole('button',{name:'Submit UPI reference'}).click();
    await member2.getByText('Reference submitted. Owner verification is pending.').waitFor();
    const data=await call('/dashboard','GET',undefined,200,member2);
    upiPayment=data.payments[0];
    assert.equal(upiPayment.status,'Pending');assert.equal(upiPayment.amountPaise,100000);assert.equal(data.due,100000);
  });
  await test('22','Owner verifies submitted reference through the canonical ledger',async()=>{
    await api('/payments/'+upiPayment.id+'/decision',{action:'verify'});
    assert.equal((await call('/dashboard','GET',undefined,200,member2)).due,0);
  });
  await test('24','Early renewal previews after the existing term',async()=>{
    const result=await call('/renew/preview','POST',{planId:plan});
    assert.equal(result.startsOn,dateAfter(regular.originalExpiry,1));
  });
  await test('25','Late renewal previews starting today',async()=>{
    const term=await store.change(gymId,state=>{const row=state.memberships.find(row=>row.id===dues.termId);row.expiresOn=dateAfter(today,-1);return {value:row};});
    assert.equal(term.expiresOn,dateAfter(today,-1));
    const result=await call('/renew/preview','POST',{planId:plan},200,member2);
    assert.equal(result.startsOn,today);
  });
  const coupon={code:'PORTAL10',name:'Portal renewal offer',description:'Synthetic staging offer',kind:'percent',value:10,maxDiscountPaise:0,
    minimumPaise:0,plans:[plan],startsOn:today,endsOn:dateAfter(today,4),maxUses:2,perMember:1,newOnly:false,renewal:true,active:true};
  let renewal;
  await test('26','Member redeems eligible coupon and stores exact discounted price',async()=>{
    await api('/phase7/coupons',coupon);
    await screen('renew','Renew membership');
    await m.getByLabel('Membership plan').selectOption(plan);
    await m.getByLabel('Coupon code').fill(coupon.code);
    await m.getByRole('button',{name:'Preview renewal'}).click();
    await m.getByText('Renewal preview ready.').waitFor();
    await capture('renewal');
    await m.getByRole('button',{name:'Submit renewal request'}).click();
    await m.getByRole('link',{name:'View and pay dues'}).waitFor();
    renewal=(await call('/dashboard')).history.find(row=>row.renewal);
    assert.equal(renewal.totalPaise,90000);assert.equal(renewal.discountPaise,10000);
    return 'renewal.png';
  });
  await test('27','Another renewal cannot create duplicate future coverage',async()=>{
    await call('/renew/preview','POST',{planId:plan},409);
    assert.equal((await call('/dashboard')).history.filter(row=>row.renewal).length,1);
  });
  await test('23','Isolated mock Razorpay verifies server-owned intent',async()=>{
    await configure('razorpay',razor);
    const result=await call('/payments/razorpay','POST',{membershipId:renewal.id,requestId:randomUUID()});
    assert.equal(result.simulated,true);
    await call('/payments/razorpay/'+result.id,'POST',{simulate:true},404,member2);
    const verified=await call('/payments/razorpay/'+result.id,'POST',{simulate:true});
    assert.equal(verified.status,'Verified');assert.equal(verified.simulated,true);
  });
  let freeze;
  const freezePolicy={enabled:true,plans:[plan],minDays:1,maxDays:10,maxFreezes:3,totalDays:15,feePaise:0,autoResume:true,requireApproval:false,reasons:['Vacation']};
  const freezeInput={membershipId:regular.termId,start:today,end:dateAfter(today,2),reason:'Vacation'};
  await test('28','Member freeze preview and request require owner even when staff policy auto-approves',async()=>{
    await api('/phase7/freeze-policy',freezePolicy);
    await screen('freeze','Membership freeze');
    const form=m.locator('form').first();
    await form.getByLabel('First frozen day').fill(today);
    await form.getByLabel('Last frozen day').fill(dateAfter(today,2));
    await form.getByRole('button',{name:'Preview freeze'}).click();
    await m.getByRole('button',{name:'Submit freeze request'}).waitFor();
    await capture('freeze-request');
    await m.getByRole('button',{name:'Submit freeze request'}).click();
    await m.getByText('Request updated.').waitFor();
    freeze=(await call('/freezes')).rows[0];
    assert.equal(freeze.status,'Requested');
    return 'freeze-request.png';
  });
  await test('29','Owner approval changes actual eligibility',async()=>{
    await api('/phase7/freezes/'+freeze.id,{action:'approve',reason:'Synthetic approval'});
    assert.equal((await call('/dashboard')).current.status,'Frozen');
  });
  await test('31','Early resume request waits for owner review',async()=>{
    await call('/freezes/'+freeze.id,'POST',{action:'resume'});
    const row=(await api('/portal')).requests.find(row=>row.type==='Early resume');
    await api('/portal/requests/'+row._id,{status:'Approved',reason:'Synthetic early resume'});
    assert.equal((await call('/freezes')).rows[0].status,'Resumed');
  });
  await test('30','Owner rejection with reason appears to member',async()=>{
    const row=await call('/freezes','POST',{...freezeInput,start:dateAfter(today,1)});
    await api('/phase7/freezes/'+row.id,{action:'reject',reason:'Synthetic rejection reason'});
    assert.equal((await call('/freezes')).rows.find(item=>item.id===row.id).reviewReason,'Synthetic rejection reason');
  });
  await test('32','Generate a referral link through portal',async()=>{
    await api('/phase7/referral-policy',{enabled:true,referrer:{kind:'days',value:7},customer:{kind:'fixed',value:0},minimumPaise:5000,
      plans:[plan],maximum:20,validityDays:90,approval:false});
    await screen('referrals','Refer and earn');
    await m.getByRole('button',{name:'Generate referral code'}).click();
    await m.getByAltText('Referral registration QR').waitFor();
    assert.match((await call('/referrals')).link,/\?ref=/);
    return capture('referrals');
  });
  await test('33','Rewards display member-scoped fields',async()=>{
    await phase7.c.referralRewards.insertOne({gymId,memberId:regular.memberId,id:randomUUID(),termId:'qa',side:'referrer',
      perk:{kind:'days',value:7},status:'Available',validThrough:dateAfter(today,14),createdAt:now()});
    await screen('referrals','Refer and earn');
    await m.getByText('7 bonus days').waitFor();
    assert.equal((await call('/referrals','GET',undefined,200,member2)).rewards.length,0);
    return capture('referrals');
  });
  let packageRow, session;
  const appointmentDay=dateAfter(today,1);
  const sessionInput={start:iso(appointmentDay,'08:00'),end:iso(appointmentDay,'09:00')};
  await test('34','Book training against an assigned package',async()=>{
    await api('/phase7/trainers',{staffId,name:'Demo Trainer',designation:'Coach',profile:'Synthetic trainer',opensAt:'07:00',closesAt:'16:00',weekdays:[0,1,2,3,4,5,6]});
    packageRow=await api('/phase7/training-packages',{memberId:regular.memberId,trainerId:staffId,name:'Strength Fundamentals',feePaise:0,
      sessions:4,expiresOn:dateAfter(today,60)});
    await screen('training','Personal training');
    await m.getByText('Book a session',{exact:true}).click();
    await m.getByLabel('Start (IST)').fill(appointmentDay+'T08:00');
    await m.getByLabel('End (IST)').fill(appointmentDay+'T09:00');
    await m.getByRole('button',{name:'Book session',exact:true}).click();
    await m.getByText('Training schedule updated.').waitFor();
    session=(await call('/training')).rows[0];
    return capture('training');
  });
  await test('36','Conflicting session prevented and other member cannot book this package',async()=>{
    await call('/training/'+packageRow.id+'/book','POST',sessionInput,409);
    await call('/training/'+packageRow.id+'/book','POST',sessionInput,404,member2);
  });
  await test('35','Member cancellation updates only own session',async()=>{
    await call('/training/'+session.id+'/cancel','POST',{},404,member2);
    await call('/training/'+session.id+'/cancel','POST',{});
    assert.equal((await call('/training')).rows[0].status,'Cancelled');
  });
  await test('37','Offers respect the member redemption limit',async()=>{
    assert.equal((await call('/offers')).some(row=>row.code===coupon.code),false);
    await screen('offers','Member offers',member2);
    await member2.getByText('Portal renewal offer · 10% off').waitFor();
    return capture('offers',member2);
  });
  await test('38','Notifications display existing queue events and member read state',async()=>{
    await phase3.notifications.generate(gymId,'events',false,now());
    await phase3.notifications.dispatch(gymId,false,{now:now()});
    await portal.run(gymId,'portal-requests',false);
    await screen('notifications','Notifications');
    const notices=await call('/notifications');
    assert.ok(notices.find(row=>row.title==='Freeze rejected'));
    assert.ok(notices.find(row=>row.title==='Renewal requested'));
    await m.getByRole('button',{name:'Mark all as read'}).click();
    await m.getByText('Marked all as read.').waitFor();
    assert.ok((await call('/notifications')).every(row=>row.read));
    return capture('notifications');
  });
  await test('39','Marketing opt-out is audited independently of operational consent',async()=>{
    const value={email:true,whatsapp:true,promotional:false,offers:false,birthday:false};
    await call('/preferences','PATCH',value);
    const row=await db.collection('portalConsent').findOne({gymId,memberId:regular.memberId});
    assert.deepEqual(row.preferences,value);assert.equal(row.source,'member portal');
    assert.equal((await call('/dashboard')).whatsappConsent,true);
  });
  await test('40','Member updates safe profile fields through browser',async()=>{
    await screen('profile','My profile');
    await m.getByLabel('Address',{exact:true}).fill('Synthetic address');
    await m.getByLabel('Emergency contact',{exact:true}).fill('Synthetic emergency contact');
    await m.getByRole('button',{name:'Save profile'}).click();
    await m.getByText('Saved.',{exact:true}).waitFor();
    assert.equal((await call('/dashboard')).member.address,'Synthetic address');
    return capture('profile');
  });
  await test('41','Unknown profile fields cannot modify role, member ID or balance',async()=>{
    await call('/profile','PATCH',{address:'a',emergencyContact:'b',role:'owner',memberId:dues.memberId},400);
    await call('/payments/upi','POST',{membershipId:renewal.id,reference:'TEST12345',amountPaise:1,requestId:randomUUID()},400);
    await api('/portal',undefined,403,staff);
  });
  await test('42','Members cannot access another account’s term, receipt, or portal data',async()=>{
    await call('/receipts/'+regular.paymentId+'.pdf','GET',undefined,404,member2);
    await call('/payment-options/'+dues.termId,'GET',undefined,404,m);
    assert.equal((await call('/dashboard','GET',undefined,200,member2)).member.number,duesNumber);
    assert.equal((await call('/notifications','GET',undefined,200,member2)).some(row=>row.title==='Freeze rejected'),false);
  });
  await test('43','Cross-gym URL is rejected with another gym’s session',async()=>{
    const config=(await api('/portal',undefined,200,other)).settings;
    await other.request.put(base+'/api/owner/portal/settings',{headers:{'X-Gym-Owner':'1'},data:{...config,enabled:true}});
    const response=await m.request.get(base+'/api/member/'+slug+'-other/dashboard');
    assert.equal(response.status(),401);
  });
  await test('44','Disabled account loses access and owner can restore it',async()=>{
    await ownerLink(dues.memberId,'disable');
    await call('/dashboard','GET',undefined,401,member2);
    await call('/login','POST',{number:duesNumber,password},401,member2);
    await ownerLink(dues.memberId,'restore');
    await memberLogin(member2,duesNumber);
  });
  await test('45','Manifest and production-sized icons load on member route',async()=>{
    await screen('install','Install the member app');
    const manifest=await m.locator('link[rel=manifest]').getAttribute('href');
    const response=await m.request.get(base+manifest);
    const contents=await response.json();
    assert.equal(contents.display,'standalone');assert.equal(contents.start_url,'/member/dashboard?gym='+slug);
    for(const icon of contents.icons)assert.equal((await m.request.get(base+icon.src)).status(),200);
    return capture('installation');
  });
  await test('46','Service worker cache contains only allowlisted public assets',async()=>{
    await m.evaluate(async()=>{await navigator.serviceWorker.ready;});
    await m.reload();await m.getByRole('heading',{name:'Install the member app'}).waitFor();
    assert.ok(await m.evaluate(()=>Boolean(navigator.serviceWorker.controller)));
    const cached=await m.evaluate(async()=>Promise.all((await caches.keys()).map(async key=>(await (await caches.open(key)).keys()).map(request=>request.url))));
    const urls=cached.flat();
    assert.ok(urls.some(url=>url.endsWith('offline.html')));
    assert.ok(urls.every(url=>/\/(assets|member-pwa)\//.test(url)));
  });
  await test('47','Offline navigation falls back without session data',async()=>{
    await m.context().setOffline(true);
    try{
      await m.goto(pagePath('dashboard'));
      await m.getByRole('heading',{name:'You’re offline'}).waitFor();
      assert.equal(await m.getByText(memberNumber).count(),0);
    }finally{await m.context().setOffline(false);}
  });
  await test('48','Mobile and tablet widths have no horizontal overflow',async()=>{
    for(const width of [320,375,390,430,768]){
      await m.setViewportSize({width,height:844});
      await screen('dashboard','Hi, Synthetic.');
      assert.ok(await m.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),String(width));
      if(width===320||width===768)await capture('dashboard-'+width);
    }
    return 'dashboard-320.png, dashboard-768.png';
  });
  await test('49','Desktop and local theme render without browser runtime errors',async()=>{
    await m.setViewportSize({width:1440,height:900});await screen('dashboard','Hi, Synthetic.');
    await m.getByRole('button',{name:'Use dark theme'}).click();
    assert.equal(await m.locator('.mp').getAttribute('data-theme'),'dark');
    await m.getByRole('button',{name:'Use light theme'}).click();
    assert.deepEqual(appErrors,[]);
    return capture('dashboard-desktop');
  });
  await test('extra','Reschedule is atomic and retains the original session ID',async()=>{
    const first=await call('/training/'+packageRow.id+'/book','POST',sessionInput);
    const after=await call('/training/'+first.id+'/reschedule','POST',{start:iso(appointmentDay,'11:00'),end:iso(appointmentDay,'12:00')});
    assert.equal(first.id,after.id);
    assert.equal(after.start,new Date(iso(appointmentDay,'11:00')).toISOString());
  });
  await test('delivery','Explicit member email and WhatsApp invitations use mock adapters',async()=>{
    await configure('smtp',email);
    await configure('whatsapp',meta);
    await phase3.c.templates.insertOne({gymId,event:'portalAccess',template:{...await phase3.notifications.template(gymId,'portalAccess'),
      mapping:{name:'mock_member_update',language:meta.language,parameters:['portal_link']}}});
    const mail=await api('/portal/accounts/'+regular.memberId,{action:'reset',delivery:'smtp'});
    assert.equal(mail.deliveryStatus,'Simulated delivery');
    const whatsapp=await api('/portal/accounts/'+regular.memberId,{action:'reset',delivery:'whatsapp'});
    assert.equal(whatsapp.deliveryStatus,'Simulated delivery');
    assert.notEqual(mail.url,whatsapp.url);
    const logs=await phase3.c.logs.find({gymId,action:'Member access link reset'}).toArray();
    assert.ok(logs.every(row=>!JSON.stringify(row).includes('#')));
    await ownerLink(regular.memberId,'revoke');
    await call('/activate','POST',{token:new URL(whatsapp.url).hash.slice(1),password,confirmation:password},400);
  });
  await test('deposit','Portal exposes only the owner-configured exact deposit',async()=>{
    await store.change(gymId,state=>{
      state.settings.partialAllowed=true;
      state.settings.minimumPartialPaise=35000;
      const row=state.memberships.find(row=>row.id===dues.termId);
      row.partialEligible=true;
      const payment=state.payments.find(row=>row.id===upiPayment.id);
      payment.status='Refunded';
      return {value:true};
    });
    const options=await call('/payment-options/'+dues.termId+'?choice=deposit','GET',undefined,200,member2);
    assert.equal(options.amountPaise,35000);
    const result=await call('/payments/upi','POST',{membershipId:dues.termId,reference:'SYNTHETIC-DEPOSIT-5517',requestId:randomUUID(),choice:'deposit'},200,member2);
    assert.equal(result.amountPaise,35000);assert.equal(result.status,'Pending');
  });
  await test('slots','Trainer availability returns open slots without other bookings',async()=>{
    const results=await call('/training/'+packageRow.id+'/slots?date='+appointmentDay);
    assert.ok(results.some(row=>row.start===iso(appointmentDay,'10:00')));
    assert.ok(!results.some(row=>row.start===iso(appointmentDay,'11:00')));
    assert.ok(results.every(row=>Object.keys(row).length===2));
    await call('/training/'+packageRow.id+'/slots?date='+appointmentDay,'GET',undefined,404,member2);
  });
  await test('entitlement','Explicit SaaS restriction disables member portal for owner and member',async()=>{
    await gyms.updateOne({_id:gymId},{$set:{'saas.entitlements.memberPortal':false,serviceState:'Active'}});
    try{
      await call('/dashboard','GET',undefined,404);
      await api('/portal',undefined,403);
    }finally{await gyms.updateOne({_id:gymId},{$unset:{saas:1,serviceState:1}});}
  });
  if(process.env.GYM_PHASE8_N8N==='true'){
    await test('WF-28–31','Import and execute all new jobs in a disposable n8n instance',async()=>{
      privateDir=await mkdtemp(join(tmpdir(),'phase8-n8n-'));
      for(let i=28;i<=31;i++){
        const doc=JSON.parse(await readFile(new URL('../../phase-8-workflows/WF-'+i+'.json',import.meta.url)));
        assert.equal(doc.active,false);
        const cfg=doc.nodes.find(node=>node.name==='Configure staging gym and dry run');
        cfg.parameters.jsCode=cfg.parameters.jsCode.replace('http://gym-admin:4173',base)
          .replace('REPLACE_WITH_STAGING_GYM_ID',String(gymId)).replace('dryRun:true','dryRun:false');
        Object.assign(doc.nodes.find(node=>node.name==='Call authenticated gym API').parameters,
          {authentication:'none',sendHeaders:true,headerParameters:{parameters:[{name:'Authorization',value:'Bearer '+token}]}});
        await writeFile(join(privateDir,'wf-'+i+'.json'),JSON.stringify(doc),{mode:0o600});
      }
      n8n=(await exec('docker',['run','-d','--rm','--pull','never','--network','host','--user','0',
        '-e','N8N_DIAGNOSTICS_ENABLED=false','-e','N8N_VERSION_NOTIFICATIONS_ENABLED=false','-e','N8N_RUNNERS_BROKER_PORT='+String(Number(new URL(base).port)-1000),
        '-v',privateDir+':/fixtures:ro','--entrypoint','sh','docker.n8n.io/n8nio/n8n:3.5.6','-c','sleep 600'],{timeout:30000})).stdout.trim();
      await exec('docker',['exec',n8n,'n8n','import:workflow','--separate','--input=/fixtures'],{timeout:90000});
      const outcomes=[];
      for(let i=28;i<=31;i++){
        const {stdout}=await exec('docker',['exec',n8n,'n8n','execute','--id=GymPhaseEightWF'+i],{timeout:60000,maxBuffer:2_000_000});
        assert.match(stdout,new RegExp(portalTasks[i-28]));assert.match(stdout,/"dryRun"\s*:\s*false/);
        assert.match(stdout,/"(?:eligible|expired)"\s*:\s*\d+/);
        outcomes.push({id:'WF-'+i,status:'Executed',dryRun:false,task:portalTasks[i-28]});
      }
      await writeFile(join(out,'workflows.json'),JSON.stringify(outcomes,null,2));
      return 'workflows.json';
    });
  }else block('WF-28–31','Actual n8n execution','Isolated n8n CLI unavailable.');
} finally {
  await writeFile(join(out,'results.json'),JSON.stringify(cases,null,2));
  if(n8n)await exec('docker',['rm','-f',n8n],{timeout:15000}).catch(()=>{});
  if(privateDir)await rm(privateDir,{recursive:true,force:true});
  await browser?.close();
  if(server)await new Promise(resolve=>server.close(resolve));
  await mongo.close();
}
if(cases.some(row=>row.status==='Fail'))process.exitCode=1;
