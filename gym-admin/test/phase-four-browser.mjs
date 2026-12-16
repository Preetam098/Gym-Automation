import { initLedger } from '../server/owner/normalized-store.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import PNG from 'pngjs';
import jsQR from 'jsqr';
import { ObjectId } from 'mongodb';
import { createApp, initCollection } from '../server/app.js';
import { n8nClient } from '../server/n8n.js';
import { createGymUser } from '../server/owner/auth.js';
import { emptyTenant, initOwnerCollections, ownerCollections, ownerStore } from '../server/owner/store.js';
import { makeIntegrationRoutes, makeOwnerRoutes } from '../server/owner/routes.js';
import { googleSync } from '../server/owner/google.js';
import { createPhase3 } from '../server/phase3/routes.js';
import { createPhase4 } from '../server/phase4/routes.js';
import { dateAfter } from '../server/owner/domain.js';
import { todayInIndia } from '../server/lifecycle.js';
import { openMongo, password } from './owner-fixtures.mjs';

const { GYM_PHASE2_MONGOD, GYM_PHASE2_CHROMIUM, GYM_PHASE4_BUILD, GYM_PHASE4_OUT }=process.env;
assert.ok(GYM_PHASE2_MONGOD&&GYM_PHASE2_CHROMIUM&&GYM_PHASE4_BUILD&&GYM_PHASE4_OUT);
await mkdir(GYM_PHASE4_OUT,{recursive:true});
const status=[];
const evidence=[];
const capture=(page,name)=>page.screenshot({path:join(GYM_PHASE4_OUT,name),fullPage:true,animations:'disabled'}).then(()=>evidence.push(name));
async function check(id,scenario,action) {
  try {const actual=await action();status.push({id,scenario,status:'Pass',actual});console.log(id,'Pass',actual||'');}
  catch(error){status.push({id,scenario,status:'Fail',actual:String(error.message).replace(/#[-_\w]{43}/g,'[private link]').slice(0,650)});console.log(id,'Fail',status.at(-1).actual);}
  finally{await writeFile(join(GYM_PHASE4_OUT,'results.json'),JSON.stringify({status,evidence},null,2));}
}
const today=todayInIndia(new Date());
const normalized = process.env.GYM_QA_NORMALIZED === '1';
const mongo=await openMongo(GYM_PHASE2_MONGOD, { replicaSet: normalized });
let browser,server,timer;
try {
  const db=mongo.client.db('gym_owner_staging_phase4qa'),gyms=db.collection('gyms'),cols=ownerCollections(db);
  await initCollection(gyms);await initOwnerCollections(cols);
  if (normalized) await initLedger(db);
  const store=ownerStore(cols.tenants,gyms,normalized ? { client: mongo.client, db } : undefined);
  const sync=googleSync({store,gyms,client:null});
  const phase3=await createPhase3({db,store,sync,mode:'mock',encryptionKey:Buffer.alloc(32,27).toString('base64')});
  // Simulate one failure in the tenant write, without editing any provisioned record.
  const insertWorkspace=cols.tenants.updateOne.bind(cols.tenants);
  let fixtureFailure=true;
  cols.tenants.updateOne=async(query,update,...options)=>{
    if(fixtureFailure&&update.$setOnInsert?.settings?.name==='Iron House Test Gym'){
      fixtureFailure=false;
      throw Error('Synthetic intermittent database write failure.');
    }
    return insertWorkspace(query,update,...options);
  };
  const oldId=new ObjectId();
  await gyms.insertOne({_id:oldId,name:'Pre-existing staging gym',ownerEmail:'legacy@example.test',state:'Draft'});
  await cols.tenants.insertOne(emptyTenant(oldId));
  await createGymUser(cols.users,oldId,{email:'legacy@example.test',password},'owner');
  const phase4=await createPhase4({db,gyms,store,...cols,phase3,sync,staging:true,schedule:true});
  const app=createApp({gyms,n8n:n8nClient({mode:'demo'}),admin:{username:'stage-admin',password},dist:GYM_PHASE4_BUILD,
    owner:{tenants:cols.tenants,phase3,phase4,routes:makeOwnerRoutes({store,...cols,sync,phase3,phase4,secureCookies:false}),
      integrations:makeIntegrationRoutes({store,sync,phase3})}});
  server=await new Promise(resolve=>{const listener=app.listen(0,'127.0.0.1',()=>resolve(listener));});
  timer=setInterval(()=>phase4.tick().catch(()=>{}),2400);
  const base='http://127.0.0.1:'+server.address().port;
  browser=await chromium.launch({executablePath:GYM_PHASE2_CHROMIUM,headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});
  const admin=await browser.newPage({viewport:{width:1440,height:1000},httpCredentials:{username:'stage-admin',password},acceptDownloads:true});
  const admin2=await browser.newPage({viewport:{width:1440,height:1000},httpCredentials:{username:'stage-admin',password}});
  const owner=await browser.newPage({viewport:{width:1440,height:1000},acceptDownloads:true});
  const customer=await browser.newPage({viewport:{width:1260,height:900}});
  const errors=[];
  for(const page of [admin,admin2,owner,customer]){
    page.setDefaultTimeout(6500);
    page.on('pageerror',e=>errors.push(e.message));
  }
  const button=(page,name)=>page.getByRole('button',{name,exact:true});
  const click=(page,name)=>button(page,name).click();
  const fill=(page,label,value)=>page.getByLabel(label,{exact:true}).fill(value);
  const select=(page,label,value)=>page.getByLabel(label,{exact:true}).selectOption({label:value});
  const heading=(page,name)=>page.getByRole('heading',{name,exact:true}).first().waitFor();
  const navigate=(page,section)=>page.getByRole('navigation',{name:'Gym navigation'}).getByRole('link',{name:section,exact:true}).click();
  const show=(page,text)=>page.getByText(text,{exact:true}).first().waitFor();
  const credentials=async(page,email,pw=password)=>{
    await page.goto(base+'/owner');
    const signOut=page.getByRole('button',{name:'Sign out',exact:true});
    const login=page.getByLabel('Email address',{exact:true});
    const workplace=page.locator('.ow-topbar');
    await workplace.or(login).first().waitFor();
    if(await workplace.isVisible()){
      const toggle=page.getByRole('button',{name:'Toggle navigation',exact:true});
      if(await toggle.isVisible()&&await toggle.getAttribute('aria-expanded')==='false') await toggle.click();
      await signOut.click();
    }
    await fill(page,'Email address',email);await fill(page,'Password',pw);await click(page,'Sign in');
    await page.getByRole('navigation',{name:'Gym navigation'}).waitFor();
  };
  const api=(page,path,method='GET',data)=>page.request.fetch(base+path,{method,headers:{'X-Gym-Admin':'1','X-Gym-Public':'1','X-Gym-Owner':'1'},...(data?{data}:{})});
  const standard={name:'PowerFit Test Gym',owner:'Rahul Sharma',email:'owner1@example.com',city:'Indore',state:'Madhya Pradesh',pin:'452001',plan:'Standard',phone:'9000060011'};
  const basic={name:'Iron House Test Gym',owner:'Amit Kumar',email:'owner2@example.com',city:'Jaipur',state:'Rajasthan',pin:'302001',plan:'Basic',phone:'9000060022'};
  const premium={name:'Elite Fitness Test Gym',owner:'Priya Sharma',email:'owner3@example.com',city:'Delhi',state:'Delhi',pin:'110001',plan:'Premium',phone:'9000060033'};
  const results={};

  async function start(page,gym,shots=false){
    await page.goto(base+'/#onboard');await heading(page,'Add New Gym');
    for(const [label,value] of [['Gym name',gym.name],['Business email',gym.email],['Business phone',gym.phone],
      ['Street address','1 Synthetic Avenue'],['City',gym.city],['State',gym.state],['PIN code',gym.pin]])await fill(page,label,value);
    if(shots)await capture(page,'02-add-new-gym-wizard.png');
    await click(page,'Continue');await heading(page,'Owner information');
    await fill(page,'Owner full name',gym.owner);await fill(page,'Owner email',gym.email);await fill(page,'Owner mobile',gym.phone);
    await click(page,'Continue');await heading(page,'SaaS subscription');
    await select(page,'SaaS plan',gym.plan);
    await fill(page,'Start date',today);await fill(page,'Next billing date',dateAfter(today,30));
    await click(page,'Continue');await heading(page,'Business settings');
    await click(page,'Add default membership plan');await fill(page,'Plan 1 name','Starter Monthly');
    await click(page,'Continue');await heading(page,'Integrations');
    if(gym===basic) await select(page,'Google registration mode','Prepare new Google resources');
    await click(page,'Continue');await heading(page,'Review and create');
  }
  async function finish(page,gym){
    await click(page,'Create Gym');
    await heading(page,'Provisioning progress');
    const link=page.getByRole('link',{name:'View gym details',exact:true});
    if(gym===basic) {
      await show(page,'Provisioning could not finish. Retry after the service recovers.');
      const retry=button(page,'Retry setup');
      await retry.waitFor();await retry.click();
    }
    await link.waitFor();
    const details=await link.getAttribute('href');
    results[gym.name]={job:page.url().split('/').at(-1),id:details.split('/').at(-1)};
    return results[gym.name];
  }
  async function detail(page,gym){await page.goto(base+'/#gym/'+results[gym.name].id);await heading(page,gym.name);}
  async function invite(page,kind='activation'){
    await click(page,'Generate '+kind+' link');
    return page.getByLabel('Private owner link',{exact:true}).inputValue();
  }
  async function useLink(page,link,pw=password,shot=false){
    await page.goto(link);
    const field=page.getByLabel('New password',{exact:true});
    await field.waitFor();
    if(shot)await capture(page,'04-owner-activation.png');
    await fill(page,'New password',pw);await fill(page,'Confirm password',pw);await click(page,'Save password');
    await page.getByRole('link',{name:'Sign in to owner dashboard',exact:true}).waitFor();
  }

  await check('P4-01','Super Admin portfolio and existing gym',async()=>{
    await admin.goto(base+'/#overview');await heading(admin,'Overview');await show(admin,'Pre-existing staging gym');
    await capture(admin,'01-super-admin-overview.png');
    const legacy=await browser.newPage();
    try{await credentials(legacy,'legacy@example.test');assert.equal(await legacy.getByRole('link',{name:'Setup checklist',exact:true}).count(),0);}
    finally{await legacy.close();}
    return 'Actual dashboard metrics and an existing owner account on a legacy Draft gym remain available.';
  });
  await check('P4-02','Browser wizard, gym provisioning and owner placeholder',async()=>{
    await start(admin,standard,true);const row=await finish(admin,standard);
    const gym=await gyms.findOne({name:standard.name});
    assert.equal(gym._id.toString(),row.id);
    const account=await cols.users.findOne({email:standard.email});
    assert.ok(account.needsSetup);assert.equal(account.password,undefined);
    assert.equal((await store.load(gym._id)).plans.length,1);
    await capture(admin,'03-provisioning-progress.png');
    const repeat=await api(admin,'/api/phase4-admin/drafts/'+row.job+'/run','POST',{});
    assert.equal((await repeat.json()).gymId,row.id);
    assert.equal(await gyms.countDocuments({name:standard.name}),1);
    return 'Browser workflow created one gym, prepared owner and plan automatically, and replay returned the same gym.';
  });
  await check('P4-03','Concurrent browser onboarding and retry a failed required step',async()=>{
    await Promise.all([start(admin,basic),start(admin2,premium)]);
    await Promise.all([finish(admin,basic),finish(admin2,premium)]);
    const all=await gyms.find({'phase4.jobId':{$exists:true}}).toArray();
    assert.equal(all.length,3);
    for(const gym of all){
      assert.equal(await cols.users.countDocuments({gymId:gym._id,role:'owner'}),1);
      assert.ok((await store.load(gym._id)).connection.integrationHash);
    }
    const job=await db.collection('gymOnboarding').findOne({gymId:new ObjectId(results[basic.name].id)});
    assert.equal(job.steps[7].status,'Requires Configuration');
    return 'Two simultaneous browser submissions remained isolated; a simulated workspace write failure recovered with no duplicates.';
  });
  await check('P4-04','Activation rotation, single use and secure browser activation',async()=>{
    await detail(admin,standard);await capture(admin,'10-gym-details.png');
    const first=await invite(admin);
    await click(admin,'Hide link');
    const second=await invite(admin);
    assert.notEqual(first,second);
    await owner.goto(first);await owner.getByRole('alert').waitFor();
    await useLink(owner,second,password,true);await owner.goto(second);await owner.getByRole('alert').waitFor();
    const snapshot=await cols.users.findOne({email:standard.email});
    assert.equal(snapshot.setup,undefined);assert.equal(snapshot.needsSetup,false);assert.ok(snapshot.password.key);
    return 'A second invite invalidated the first; the second activated the account exactly once.';
  });
  await check('P4-05','First login checklist and create a plan',async()=>{
    await credentials(owner,standard.email);
    await heading(owner,'Welcome to '+standard.name);
    await capture(owner,'05-first-login-checklist.png');
    await click(owner,'Start Using Dashboard');await heading(owner,'Dashboard');
    await capture(owner,'06-gym-owner-dashboard.png');
    await navigate(owner,'Membership Plans');await click(owner,'Create plan');
    const dialog=owner.getByRole('dialog');
    await fill(dialog,'Plan name','Owner Monthly');await fill(dialog,'Duration (months)','1');await fill(dialog,'Plan fee (INR)','1000');
    await click(dialog,'Save');await dialog.waitFor({state:'hidden'});
    return 'The owner completed first-login setup and added a ₹1,000 membership plan in the dashboard.';
  });
  let memberId;
  await check('P4-06','Registration QR and isolated customer registration',async()=>{
    await navigate(owner,'Registration QR');await click(owner,'Generate QR');
    const pic=owner.getByAltText('Registration QR for '+standard.name);
    await pic.waitFor();
    const image=await owner.request.get(base+'/api/owner/registration.png');
    const png=PNG.PNG.sync.read(await image.body());
    const url=jsQR(new Uint8ClampedArray(png.data),png.width,png.height).data;
    assert.ok(url.startsWith(base+'/join/'));
    await capture(owner,'08-registration-qr-poster.png');
    const event=owner.waitForEvent('download');await owner.getByRole('link',{name:'Download PDF',exact:true}).click();
    await (await event).saveAs(join(GYM_PHASE4_OUT,'registration-poster.pdf'));
    await customer.goto(url);await heading(customer,'Join '+standard.name);
    await capture(customer,'07-public-registration.png');
    await fill(customer,'Full name','Phase Four Customer');await fill(customer,'WhatsApp number','9000060999');await fill(customer,'Email address','phase4-customer@example.test');
    await customer.getByLabel('Membership plan',{exact:true}).selectOption({label:'Owner Monthly · ₹1,000.00'});
    await customer.getByLabel("I accept the gym's registration terms and agree to be contacted about this request.").check();
    await click(customer,'Submit registration');
    await customer.getByRole('status').getByText(/registration was received/).waitFor();
    const state=await store.load(new ObjectId(results[standard.name].id));
    assert.equal(state.members.length,1);assert.equal(state.members[0].source,'Public Registration');
    memberId=state.members[0].id;
    return 'Decoded QR opened the correct gym registration. A separate unauthenticated browser registered one customer.';
  });
  await check('P4-07','Owner verifies cash, receipt generated, statistics and report reconcile',async()=>{
    await navigate(owner,'Members');
    await owner.getByRole('button',{name:/Phase Four Customer/}).click();
    await click(owner,'Record payment');const dialog=owner.getByRole('dialog');
    await fill(dialog,'Amount (INR)','1000');
    await fill(dialog,'Transaction reference','P4-CASH-1000');
    await click(dialog,'Save');await dialog.waitFor({state:'hidden'});
    await click(owner,'Verify');await click(dialog,'Confirm');await dialog.waitFor({state:'hidden'});
    const id=new ObjectId(results[standard.name].id);
    const state=await store.load(id);
    assert.equal(state.payments[0].status,'Verified');
    await show(owner,'Paid');
    await navigate(owner,'Payment Receipts');const row=owner.getByRole('row').filter({hasText:'Phase Four Customer'});
    await row.waitFor();
    const receipt=await db.collection('gymReceipts').findOne({gymId:id,memberId});
    assert.ok(receipt);
    const event=owner.waitForEvent('download');await row.getByRole('link',{name:'Download PDF',exact:true}).click();
    const dl=await event;await dl.saveAs(join(GYM_PHASE4_OUT,'receipt.pdf'));
    assert.equal((await readFile(join(GYM_PHASE4_OUT,'receipt.pdf'))).subarray(0,5).toString(),'%PDF-');
    await navigate(owner,'Dashboard');await show(owner,'₹1,000.00');
    await navigate(owner,'Reports');await click(owner,'Preview report');await owner.locator('.p3-stats').waitFor();
    const report=await (await api(owner,'/api/owner/phase3/reports/daily/preview')).json();
    assert.equal(report.data.totalMembers,1);assert.equal(report.data.active,1);
    const verified=state.payments[0].verifiedAt;
    assert.equal(report.data.cashPaise,verified>=report.start&&verified<report.end?100000:0);
    return 'Verified ₹1,000, activated membership, browser downloaded a valid PDF and report matched the verification window.';
  });
  await check('P4-08','Revocation, expiry and unauthenticated route protections',async()=>{
    await detail(admin,basic);
    const link=await invite(admin);
    await click(admin,'Revoke link');
    await customer.goto(link);await customer.getByRole('alert').waitFor();
    const newLink=await invite(admin);
    const uid=(await cols.users.findOne({email:basic.email}))._id;
    // Inject an expired clock fixture after the normal core onboarding case has finished.
    await cols.users.updateOne({_id:uid},{$set:{'setup.expiresAt':new Date(0)}});
    await customer.goto(newLink);await customer.getByRole('alert').waitFor();
    assert.equal((await api(customer,'/api/owner/phase3/receipts')).status(),401);
    return 'A revoked link and an expired token failed in the browser. Anonymous receipt access was denied.';
  });
  await check('P4-09','Basic feature gate and cross-gym isolation',async()=>{
    await detail(admin,basic);const link=await invite(admin);await useLink(customer,link);await credentials(customer,basic.email);
    assert.equal((await api(customer,'/api/owner/phase3/payment-intents','POST',{})).status(),403);
    const other=await (await api(customer,'/api/owner/members')).json();
    assert.equal(other.length,0);
    const mine=await (await api(owner,'/api/owner/members')).json();
    assert.equal(mine[0].id,memberId);
    assert.equal((await api(customer,'/api/owner/members/'+memberId)).status(),404);
    return 'Basic denied a restricted payment API, and another gym could not read the PowerFit member.';
  });
  await check('P4-10','SaaS lifecycle trial extension, suspend and resume, billing history',async()=>{
    await detail(admin,standard);await click(admin,'Extend trial');await fill(admin,'Extra trial days','5');await click(admin,'Save changes');
    await admin.getByRole('status').getByText('Saved.',{exact:true}).waitFor();
    await click(admin,'Suspend gym');await click(admin,'Confirm');await show(admin,'Suspended');
    assert.equal((await api(owner,'/api/owner/me')).status(),401);
    await click(admin,'Resume gym');await click(admin,'Confirm');await show(admin,'Trial');
    await click(admin,'Record payment and renew');await fill(admin,'Payment reference','P4-SAAS-SYNTHETIC-001');await click(admin,'Save changes');
    await show(admin,'Recorded');
    const ledger=await db.collection('saasSubscriptionPayments').findOne({gymId:new ObjectId(results[standard.name].id)});
    assert.equal(ledger.status,'Recorded');assert.equal(ledger.amountPaise,199900);
    assert.equal((await store.load(new ObjectId(results[standard.name].id))).payments[0].amountPaise,100000);
    await admin.goto(base+'/#saas-plans');await heading(admin,'Subscription Plans');
    await capture(admin,'09-subscription-management.png');
    return 'Trial extended, suspension invalidated the session, resume restored access and SaaS payments stayed separate.';
  });
  await check('P4-11','Automation scheduling and unavailable Google',async()=>{
    await detail(admin,premium);
    const googleResponse=await api(admin,'/api/phase4-admin/gyms/'+results[premium.name].id+'/google','POST',{
      sheetId:'SyntheticFixtureWorkbook0123',signupFormId:'SyntheticFixtureSignupForm0123',enquiryFormId:'SyntheticFixtureEnquiryForm0123',
      signupUrl:'https://docs.google.com/forms/d/e/1FAIpQLStagingFixturePhaseFour0001/viewform',
    });
    assert.equal(googleResponse.status(),503);
    const health=db.collection('gymSharedAutomation');
    const id=new ObjectId(results[premium.name].id);
    const before=await health.findOne({_id:id});
    for(let i=0;i<25;i++){
      const current=await health.findOne({_id:id});
      if(current?.lastSuccess&&(!before?.lastSuccess||current.lastSuccess>before.lastSuccess))break;
      await new Promise(resolve=>setTimeout(resolve,200));
    }
    const row=await health.findOne({_id:id});
    assert.ok(row.lastSuccess&&(!before?.lastSuccess||row.lastSuccess>before.lastSuccess));
    assert.equal(row.tasks.intake.status,'Skipped');assert.equal(row.tasks.expiry.status,'Completed');
    await admin.goto(base+'/#automation-health');await heading(admin,'Automation Health');
    await admin.getByRole('row').filter({hasText:premium.name}).getByRole('button',{name:'Inspect tasks',exact:true}).click();
    await show(admin,'expiry');await capture(admin,'11-automation-health.png');
    return 'Recurring scheduler tick reprocessed the isolated gym. Google credentials were unavailable and its tasks were skipped.';
  });
  await check('P4-12','Mobile wizard, public page and browser stability',async()=>{
    await admin.setViewportSize({width:375,height:850});
    await admin.goto(base+'/#onboard');await heading(admin,'Add New Gym');
    assert.ok(await admin.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+2));
    await capture(admin,'12-mobile-onboarding.png');
    await customer.setViewportSize({width:375,height:820});
    const gym=await gyms.findOne({name:premium.name});
    await customer.goto(base+'/join/'+gym.publicSlug);await heading(customer,'Join '+premium.name);
    assert.ok(await customer.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+2));
    assert.deepEqual(errors,[]);
    return 'Wizard and public join page fit at 375px. No uncaught browser exceptions.';
  });
  await check('P4-13','Expired subscription access and restore without changing member records',async()=>{
    const id=new ObjectId(results[premium.name].id);
    await db.collection('gyms').updateOne({_id:id},{$set:{'saas.trialUntil':'','saas.nextBillingDate':dateAfter(today,-8)}});
    await detail(admin,premium);await show(admin,'Expired');
    const expired=await api(customer,'/api/public/join/'+(await gyms.findOne({_id:id})).publicSlug);
    assert.equal(expired.status(),404);
    await click(admin,'Extend trial');await fill(admin,'Extra trial days','3');await click(admin,'Save changes');await show(admin,'Trial');
    return 'An expired gym was unavailable publicly; authorized extension recovered its existing workspace.';
  });
  await check('P4-14','Admin copies reset link and reset invalidates active owner session',async()=>{
    await credentials(owner,standard.email);
    const reset=await api(customer,'/api/public/forgot','POST',{email:standard.email});assert.equal(reset.status(),202);
    await detail(admin,standard);await admin.getByText(/Password reset requested/).waitFor();
    const link=await invite(admin,'reset');
    await useLink(customer,link,password+' Updated');
    assert.equal((await api(owner,'/api/owner/me')).status(),401);
    await credentials(customer,standard.email,password+' Updated');
    return 'Forgot accepted without disclosure; private reset updated credentials and invalidated the older session.';
  });
  await check('P4-15','Customer duplicate goes to review without creating a second member',async()=>{
    const gym=await gyms.findOne({_id:new ObjectId(results[standard.name].id)});
    const before=await store.load(gym._id);
    await customer.goto(base+'/join/'+gym.publicSlug);
    await fill(customer,'Full name','Phase Four Customer');
    await fill(customer,'WhatsApp number','9000060999');
    await fill(customer,'Email address','phase4-customer@example.test');
    await select(customer,'Membership plan','Owner Monthly · ₹1,000.00');
    await customer.getByLabel("I accept the gym's registration terms and agree to be contacted about this request.").check();
    await click(customer,'Submit registration');
    await customer.getByRole('status').getByText(/registration was received/).waitFor();
    const after=await store.load(gym._id);
    assert.equal(after.members.length,before.members.length);
    assert.equal(after.reviews.length,before.reviews.length+1);
    return 'Duplicate used the existing owner review queue, with the same non-disclosing public confirmation.';
  });
  await check('P4-16','Browser rejects reusing an existing owner email for another gym',async()=>{
    await start(admin,{...standard,name:'Duplicate Owner Fixture'});
    await click(admin,'Create Gym');
    await heading(admin,'Provisioning progress');
    await show(admin,'This owner email already has a gym login.');
    assert.equal(await cols.users.countDocuments({email:standard.email}),1);
    assert.equal(await gyms.countDocuments({name:'Duplicate Owner Fixture'}),0);
    return 'No extra gym or owner was allocated after the duplicate-email conflict.';
  });
  for(const [fixture,index] of [[basic,17],[premium,18]]) {
    await check('P4-'+index,'Core owner, QR, registration and verified cash for '+fixture.name,async()=>{
      if(fixture===premium){await detail(admin,fixture);await useLink(customer,await invite(admin));}
      await credentials(owner,fixture.email);
      await navigate(owner,'Setup checklist');await click(owner,'Start Using Dashboard');await heading(owner,'Dashboard');
      await navigate(owner,'Membership Plans');
      await click(owner,'Create plan');
      const modal=owner.getByRole('dialog');
      await fill(modal,'Plan name','Contact Monthly');await fill(modal,'Duration (months)','1');await fill(modal,'Plan fee (INR)','1000');
      await click(modal,'Save');await modal.waitFor({state:'hidden'});
      await navigate(owner,'Registration QR');await click(owner,'Generate QR');
      await owner.getByAltText('Registration QR for '+fixture.name).waitFor();
      const png=PNG.PNG.sync.read(await (await owner.request.get(base+'/api/owner/registration.png')).body());
      const url=jsQR(new Uint8ClampedArray(png.data),png.width,png.height).data;
      const gymId=new ObjectId(results[fixture.name].id);
      assert.ok(url.endsWith((await gyms.findOne({_id:gymId})).publicSlug));
      await customer.goto(url);
      const name='Synthetic Member '+index;
      await fill(customer,'Full name',name);
      await fill(customer,'WhatsApp number','90000609'+index);
      await select(customer,'Membership plan','Contact Monthly · ₹1,000.00');
      await customer.getByLabel("I accept the gym's registration terms and agree to be contacted about this request.").check();
      await click(customer,'Submit registration');
      await customer.getByRole('status').getByText(/registration was received/).waitFor();
      await navigate(owner,'Members');
      await owner.getByRole('button',{name:new RegExp(name)}).click();
      await click(owner,'Record payment');
      await fill(modal,'Amount (INR)','1000');await fill(modal,'Transaction reference','P4-CASH-'+index);
      await click(modal,'Save');await modal.waitFor({state:'hidden'});
      await click(owner,'Verify');await click(modal,'Confirm');await modal.waitFor({state:'hidden'});
      await show(owner,'Paid');
      await navigate(owner,'Payment Receipts');
      await owner.getByRole('row').filter({hasText:name}).getByRole('link',{name:'Download PDF',exact:true}).waitFor();
      assert.equal((await store.load(gymId)).members.length,1);
      assert.equal(await db.collection('gymReceipts').countDocuments({gymId}),1);
      await navigate(owner,'Reports');
      await click(owner,'Preview report');await owner.locator('.p3-stats').waitFor();
      const report=await (await api(owner,'/api/owner/phase3/reports/daily/preview')).json();
      assert.equal(report.data.active,1);assert.equal(report.data.totalMembers,1);
      return 'Checklist, plan, QR, isolated public admission, verified cash, private receipt link and owner report passed.';
    });
  }
  if(process.env.GYM_PHASE4_N8N==='true') await check('P4-19','Actual isolated n8n WF-13 and cross-gym token rejection',async()=>{
    const exec=promisify(execFile);
    const folder=await mkdtemp(join(tmpdir(),'phase4-n8n-'));
    let container;
    try{
      const name=results[standard.name].id;
      const other=results[basic.name].id;
      const endpoint='/api/phase4-admin/gyms/'+name+'/automation-token';
      const {token}=await (await api(admin,endpoint,'POST',{})).json();
      const invalid=await fetch(base+'/api/automations/gym/'+other+'/health',{method:'POST',
        headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({dryRun:false})});
      assert.equal(invalid.status,401);
      const draft=JSON.parse(await readFile(new URL('../../phase-3-workflows/WF-13.json',import.meta.url),'utf8'));
      assert.equal(draft.active,false);
      const configure=draft.nodes.find(row=>row.name==='Configure staging gym and dry run');
      configure.parameters.jsCode=configure.parameters.jsCode.replace('http://gym-admin:4173',base)
        .replace('REPLACE_WITH_STAGING_GYM_ID',name).replace('dryRun:true','dryRun:false');
      const http=draft.nodes.find(row=>row.name==='Call authenticated gym API');
      // The synthetic token only exists in this disposable, owner-readable test input.
      Object.assign(http.parameters,{authentication:'none',sendHeaders:true,
        headerParameters:{parameters:[{name:'Authorization',value:'Bearer '+token}]}});
      await writeFile(join(folder,'workflow.json'),JSON.stringify(draft),{mode:0o600});
      container=(await exec('docker',['run','-d','--rm','--pull','never','--network','host','--user','0',
        '-e','N8N_DIAGNOSTICS_ENABLED=false','-e','N8N_VERSION_NOTIFICATIONS_ENABLED=false',
        '-e','N8N_RUNNERS_BROKER_PORT='+String(Number(new URL(base).port)-1000),'-v',folder+':/fixtures:ro',
        '--entrypoint','sh','docker.n8n.io/n8nio/n8n:3.5.6','-c','sleep 240'],{timeout:20000})).stdout.trim();
      await exec('docker',['exec',container,'n8n','import:workflow','--input=/fixtures/workflow.json'],{timeout:35000});
      await exec('docker',['exec',container,'n8n','execute','--id='+draft.id],{timeout:35000,maxBuffer:2_000_000});
      const heartbeat=await db.collection('gymAutomationLogs').findOne({gymId:new ObjectId(name),action:'Authenticated n8n heartbeat'});
      assert.ok(heartbeat);
      return 'Actual WF-13 execution wrote a heartbeat for the new gym. The same token was denied for a different gym.';
    }catch(error){
      if(error instanceof assert.AssertionError)throw error;
      throw Error('Isolated n8n CLI could not import or execute the workflow.');
    }finally{
      if(container) await exec('docker',['rm','-f',container],{timeout:12000}).catch(()=>{});
      await rm(folder,{force:true,recursive:true});
    }
  });
  else status.push({id:'P4-19',scenario:'Actual isolated n8n WF-13',status:'Blocked',actual:'The optional isolated n8n runtime was unavailable in this run.'});
  await check('P4-20','Explicit invitation email uses only the simulated SMTP transport',async()=>{
    const ownerId=new ObjectId(results[premium.name].id);
    const config={adapter:'mock',host:'smtp.gmail.com',port:587,username:'phase4@example.test',
      password:'synthetic-phase4-mail-password',senderEmail:'phase4@example.test',senderName:'Phase Four',encryption:'STARTTLS'};
    for(const [tail,method,data] of [['','PUT',config],['/test','POST',{}],['/enable','POST',{}]]){
      const response=await api(owner,'/api/owner/phase3/integrations/smtp'+tail,method,data);
      assert.equal(response.status(),200);
    }
    await detail(admin,premium);
    const account=await cols.users.findOne({gymId:ownerId,role:'owner'});
    assert.equal(account.needsSetup,false);
    await click(admin,'Send owner email');
    const sending=admin.waitForResponse(response=>response.url().endsWith('/invite')&&response.request().method()==='POST',{timeout:6500});
    await click(admin,'Confirm');
    const response=await sending;
    const body=await response.json();
    assert.equal(response.status(),200,body.error||'Mock invitation failed.');
    assert.equal(body.simulated,true);
    await show(admin,'Email simulated.');
    assert.ok(await db.collection('saasActivity').findOne({gymId:ownerId,action:'Owner invitation email simulated'}));
    assert.equal(await admin.getByLabel('Private owner link',{exact:true}).count(),0);
    return 'The authorized admin UI action used the simulated relay, recorded a redacted audit event, and shared no link in the UI.';
  });
  await writeFile(join(GYM_PHASE4_OUT,'results.json'),JSON.stringify({status,evidence},null,2));
  if(status.some(row=>row.status==='Fail')) process.exitCode=1;
} finally {
  clearInterval(timer);
  if(browser) await browser.close();
  await phase4Cleanup();
  async function phase4Cleanup() {
    if(server) await new Promise(resolve=>server.close(resolve));
    await mongo.close();
  }
}
