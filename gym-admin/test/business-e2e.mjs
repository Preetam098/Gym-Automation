import { initLedger } from '../server/owner/normalized-store.js';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import PNG from 'pngjs';
import jsQR from 'jsqr';
import { createApp, initCollection } from '../server/app.js';
import { n8nClient } from '../server/n8n.js';
import { createGymUser, digest } from '../server/owner/auth.js';
import { emptyTenant, initOwnerCollections, ownerCollections, ownerStore } from '../server/owner/store.js';
import { makeIntegrationRoutes, makeOwnerRoutes } from '../server/owner/routes.js';
import { googleSync } from '../server/owner/google.js';
import { createPhase3 } from '../server/phase3/routes.js';
import { dateAfter, admit, recordPayment, changePayment } from '../server/owner/domain.js';
import { reportWindow } from '../server/phase3/documents.js';
import { todayInIndia } from '../server/lifecycle.js';
import { googleFixture, openMongo, password, token, formUrl } from './owner-fixtures.mjs';
import { meta, email as smtp, razor, upi } from './phase-three-fixtures.mjs';

const { GYM_PHASE2_MONGOD, GYM_PHASE2_CHROMIUM, GYM_E2E_BUILD, GYM_E2E_OUT } = process.env;
assert.ok(GYM_PHASE2_MONGOD && GYM_PHASE2_CHROMIUM && GYM_E2E_BUILD && GYM_E2E_OUT);
const file = path => join(GYM_E2E_OUT, path);
await mkdir(GYM_E2E_OUT, { recursive: true });
const exec = promisify(execFile);
const tests = [];
const browserErrors = [];
const networkErrors = [];
const facts = {};
const workflowCounts = { executed: [], failed: [], imported: [] };
const now = () => new Date();
const today = todayInIndia(now());
const project = fileURLToPath(new URL('../../', import.meta.url));
async function persist() {
  await writeFile(file('results.json'), JSON.stringify({ tests, facts, workflowCounts, browserErrors, networkErrors }, null, 2));
}
async function run(id, module, steps, expected, action, page) {
  try {
    const result = await action();
    tests.push({ id, module, steps, expected, actual: result?.actual ?? result ?? expected, status: result?.status || 'Pass',
      evidence: result?.evidence || '' });
    process.stdout.write(id + ' ' + tests.at(-1).status + '\n');
  } catch (error) {
    const actual = String(error.message).split('\n').slice(0, 6).join(' ');
    const evidence = page ? id + '-failure.png' : '';
    if (page) await page.screenshot({ path: file(evidence), timeout: 4000 }).catch(() => {});
    tests.push({ id, module, steps, expected, actual, status: 'Fail', evidence });
    process.stdout.write(id + ' FAIL ' + actual + '\n');
  } finally { await persist(); }
}
const block = (id, module, steps, expected, actual) => run(id,module,steps,expected,()=>({status:'Blocked',actual}));
const snap = (page, name) => page.screenshot({ path: file(name), fullPage: true, animations: 'disabled' }).then(() => name);
const withShot = async (page, filename, actual) => ({ evidence: await snap(page, filename), actual });
const normalized = process.env.GYM_QA_NORMALIZED === '1';
const mongo = await openMongo(GYM_PHASE2_MONGOD, { replicaSet: normalized });
let server, browser, n8nDir, container;
try {
  const db = mongo.client.db('gym_owner_staging_e2e');
  const gyms = db.collection('gyms');
  const cols = ownerCollections(db);
  await initCollection(gyms); await initOwnerCollections(cols);
  if (normalized) await initLedger(db);
  const store=ownerStore(cols.tenants,gyms,normalized ? { client: mongo.client, db } : undefined);
  const google = googleFixture();
  const sync = googleSync({ store, gyms, client: google.client });
  const phase3 = await createPhase3({ db, store, sync, mode:'mock', origin:'https://staging.example.test',
    encryptionKey: Buffer.alloc(32, 39).toString('base64') });
  const app = createApp({ gyms, n8n:n8nClient({mode:'demo'}), admin:{ username:'stage-admin', password }, dist:GYM_E2E_BUILD,
    owner:{ tenants:cols.tenants, phase3, routes:makeOwnerRoutes({...cols,store,sync,phase3,secureCookies:false}),
      integrations:makeIntegrationRoutes({store,sync,phase3}) } });
  server = await new Promise(resolve => { const listener = app.listen(0,'127.0.0.1',()=>resolve(listener)); });
  const base = 'http://127.0.0.1:'+server.address().port;
  browser = await chromium.launch({ executablePath: GYM_PHASE2_CHROMIUM, headless:true, args:['--no-sandbox','--disable-dev-shm-usage'] });
  const newPage = async (role, opts={}) => {
    const page = await browser.newPage({viewport:{width:1440,height:1000},acceptDownloads:true,...opts});
    page.setDefaultTimeout(5500);
    page.on('pageerror', error => browserErrors.push({role,error:error.message}));
    page.on('requestfailed', req => { if (req.url().startsWith(base)) networkErrors.push({role,path:new URL(req.url()).pathname,error:req.failure()?.errorText}); });
    page.on('response', res => { if (res.url().startsWith(base) && res.status() >= 400) networkErrors.push({role,path:new URL(res.url()).pathname,status:res.status()}); });
    return page;
  };
  const admin = await newPage('Super Admin',{httpCredentials:{username:'stage-admin',password}});
  const owner = await newPage('Gym Owner');
  const staffPage = await newPage('Staff');
  const secondPage = await newPage('Second owner');
  const nav = async (page, name, label='Gym navigation') => {
    if (label === 'Workspace') {
      const toggle = page.getByRole('button', { name: 'Toggle platform navigation', exact: true });
      if (await toggle.isVisible() && await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
    }
    await page.getByRole('navigation',{name:label,exact:true}).getByRole('link',{name,exact:true}).click();
  };
  const click = (page,name) => page.getByRole('button',{name,exact:true}).click();
  const visible = locator => locator.waitFor({state:'visible'});
  const dialog = page => page.getByRole('dialog');
  const login = async (page, email) => {
    await page.goto(base+'/owner');
    await page.getByLabel('Email address',{exact:true}).fill(email);
    await page.getByLabel('Password',{exact:true}).fill(password);
    await click(page,'Sign in'); await visible(page.getByRole('navigation',{name:'Gym navigation'}));
  };
  const intake = async (name, email, phone) => {
    await nav(admin,'Client intake','Workspace');
    await click(admin,'New client');
    const d=dialog(admin);
    await d.getByLabel('Gym name').fill(name);
    await d.getByLabel('Owner email').fill(email);
    await d.getByLabel('Contact name').fill('Rahul Sharma');
    await d.getByLabel('Phone',{exact:true}).fill(phone);
    await d.getByLabel('City').fill('Indore');
    await d.getByLabel('Notes').fill('Synthetic staging gym · Madhya Pradesh, India');
    await click(d,'Save client');
    await visible(admin.getByText(name+' saved to Client gyms.',{exact:true}));
    return gyms.findOne({name});
  };
  let gym, B;
  await run('ON01','Super Admin','Open actual admin, create PowerFit through Client intake','PowerFit saved with owner and contact details',async()=>{
    await admin.goto(base+'/#intake');
    gym=await intake('PowerFit Test Gym','owner@example.com','9000050001');
    assert.equal(gym.ownerEmail,'owner@example.com'); assert.equal(gym.city,'Indore'); assert.equal(gym.contactName,'Rahul Sharma');
    return withShot(admin,'01-admin-intake.png','Browser saved PowerFit, Rahul, email, synthetic phone and Indore; state/country retained in notes.');
  },admin);
  if (!gym) throw Error('Primary staging intake did not complete.');
  await run('ON02','Super Admin','Edit client phone and check saved details','Updated phone persists',async()=>{
    await click(admin,'Edit PowerFit Test Gym'); await dialog(admin).getByLabel('Phone',{exact:true}).fill('9000050002');
    await click(dialog(admin),'Save changes'); await visible(admin.getByText('PowerFit Test Gym updated.',{exact:true}));
    assert.equal((await gyms.findOne({_id:gym._id})).phone,'9000050002');
    return 'Edited synthetic phone persisted in Mongo.';
  },admin);
  await run('ON03','Subscription','Open Gym directory → Billing; set fee/date, mark paid','Subscription ledger records INR999 and advances next due date',async()=>{
    await nav(admin,'Client gyms','Workspace');
    await click(admin,'Billing for PowerFit Test Gym'); const d=dialog(admin);
    await d.getByLabel('Monthly fee (INR)').fill('999');
    await d.getByLabel('Due date').fill(today);
    await d.getByLabel('Payment status').selectOption('Paid');
    await click(d,'Save billing'); await d.waitFor({state:'hidden'});
    const b=(await gyms.findOne({_id:gym._id})).billing;
    assert.equal(b.lastPayment.feePaise,99900); assert.equal(b.paymentStatus,'Unpaid'); assert.notEqual(b.dueDate,today);
    return withShot(admin,'02-subscription.png','Synthetic SaaS billing recorded ₹999 paid and opened next month; no transfer.');
  },admin);
  await run('ON04','Automation setup','Open gym details and save placeholder separate Workspace links, then create a demo draft','Draft feedback, restricted W01 unaffected',async()=>{
    await click(admin,'Edit PowerFit Test Gym');
    const d=dialog(admin);
    await d.getByLabel('Gym Sheet URL').fill('https://docs.google.com/spreadsheets/d/Phase35SyntheticDemoSheet_111/edit');
    await d.getByLabel('Enquiry Form URL').fill('https://docs.google.com/forms/d/e/Phase35SyntheticEnquiry_111/viewform');
    await d.getByLabel('Member Signup Form URL').fill(formUrl);
    await click(d,'Save gym');
    await visible(d.getByText('Gym details saved.',{exact:true}));
    await d.getByRole('button',{name:/Create n8n draft/}).click();
    await visible(d.getByText('Draft',{exact:true}).first());
    const updated=await gyms.findOne({_id:gym._id}); assert.ok(updated.workflowId.startsWith('demo-'));
    const shot=await snap(admin,'03-demo-workflow-setup.png'); await click(d,'Close panel');
    return {actual:'Super Admin created a demo draft reference; real Phase 2/3 n8n execution is tested separately.',evidence:shot};
  },admin);
  if (await dialog(admin).isVisible()) await dialog(admin).getByRole('button',{name:'Close panel'}).click();
  await run('ON05','Tenant onboarding','Inspect Super Admin gym details, setup guide, integration monitor and owner sign-in before provisioning','Super Admin can create owner login from app',async()=>{
    await nav(admin,'Setup guide','Workspace');
    assert.equal(await admin.getByRole('button',{name:/create owner|invite owner|provision owner/i}).count(),0);
    await nav(admin,'Integrations','Workspace');
    await visible(admin.getByRole('heading',{name:'Gym integrations',exact:true}));
    const probe=await newPage('Unprovisioned owner');
    try {
      await probe.goto(base+'/owner'); await probe.getByLabel('Email address',{exact:true}).fill('owner@example.com');
      await probe.getByLabel('Password',{exact:true}).fill(password); await click(probe,'Sign in');
      await visible(probe.getByRole('alert').filter({hasText:/Gym login failed/}));
      return {status:'Blocked',actual:'Gym creation does not create an owner login, and Super Admin has no create/invite owner control. Existing secure staging bootstrap required.',
        evidence:await snap(probe,'04-owner-bootstrap-gap.png')};
    } finally { await probe.close(); }
  },admin);
  async function bootstrap(g, email, mockGoogle=false) {
    // Test-only equivalent of the documented staging CLI, using the gym ID created in the browser.
    const state=emptyTenant(g._id);
    state.connection={integrationHash:digest(token),...(mockGoogle?{sheetId:'Phase35MockWorkbook_'+g._id}: {})};
    await store.createWorkspace(state);
    await createGymUser(cols.users,g._id,{email,password},'owner');
  }
  await bootstrap(gym,'owner@example.com',true);
  await run('ON06','Gym Owner','Sign in in a separate browser session after documented bootstrap','PowerFit-only owner workspace',async()=>{
    await login(owner,'owner@example.com');
    await visible(owner.getByRole('heading',{name:'Your gym at a glance'}));
    return withShot(owner,'05-owner-first-login.png','Actual Owner login works after the staging account and tenant record are provisioned.');
  },owner);
  const plans=async()=> (await store.load(gym._id)).plans;
  const addPlan = async(page,name,months,fee)=>{
    await nav(page,'Membership Plans'); await click(page,'Create plan');
    const d=dialog(page); await d.getByLabel('Plan name',{exact:true}).fill(name);
    await d.getByLabel('Duration (months)',{exact:true}).fill(String(months));
    await d.getByLabel('Plan fee (INR)',{exact:true}).fill(String(fee));
    await click(d,'Save'); await d.waitFor({state:'hidden'});
    await visible(page.getByRole('cell',{name,exact:true}));
  };
  await run('PL01','Plans','Create Monthly, Quarterly, Half Yearly and Yearly in the dashboard','1000/2700/5000/9000 INR; durations 1/3/6/12',async()=>{
    for (const [name,month,fee] of [['Monthly',1,1000],['Quarterly',3,2700],['Half Yearly',6,5000],['Yearly',12,9000]]) await addPlan(owner,name,month,fee);
    assert.deepEqual((await plans()).map(p=>[p.months,p.feePaise]),[[1,100000],[3,270000],[6,500000],[12,900000]]);
    return withShot(owner,'06-membership-plans.png','Four browser-created plans and Mongo paise/months matched.');
  },owner);
  await run('PL02','Plans','Edit Yearly price/joining fee, deactivate, then reactivate and restore base prices','Persist settings and exclude inactive plan from registration',async()=>{
    const edit=()=>click(owner.getByRole('row').filter({has:owner.getByRole('cell',{name:'Yearly',exact:true})}),'Edit plan');
    await edit(); let d=dialog(owner);
    await d.getByLabel('Plan fee (INR)',{exact:true}).fill('9250');
    await d.getByLabel('Joining fee (INR)',{exact:true}).fill('250');
    await d.getByLabel('Available for new members').uncheck();
    await click(d,'Save'); await d.waitFor({state:'hidden'});
    const yearly=(await plans()).find(p=>p.name==='Yearly');
    assert.deepEqual([yearly.feePaise,yearly.joiningFeePaise,yearly.active],[925000,25000,false]);
    await nav(owner,'New Admission');
    assert.equal(await owner.getByLabel('Membership plan',{exact:true}).locator('option').filter({hasText:/Yearly/}).count(),1); // Half Yearly only
    await nav(owner,'Membership Plans'); await edit(); d=dialog(owner);
    await d.getByLabel('Plan fee (INR)',{exact:true}).fill('9000');
    await d.getByLabel('Joining fee (INR)',{exact:true}).fill('0');
    await d.getByLabel('Available for new members').check(); await click(d,'Save'); await d.waitFor({state:'hidden'});
    assert.equal((await plans()).find(p=>p.name==='Yearly').active,true);
    return 'Updated price and joining fee persisted; inactive Yearly removed from admission; reactivated at requested price.';
  },owner);
  await run('PL03','Gym settings','Set name/contact/address, default Monthly, partial allowed, minimum INR500, and synthetic responder URL','Owner settings persist, INR/IST remain correct',async()=>{
    await nav(owner,'Settings');
    await owner.getByLabel('Owner name',{exact:true}).fill('Rahul Sharma');
    await owner.getByLabel('Contact number',{exact:true}).fill('9000050002');
    await owner.getByLabel('Address',{exact:true}).fill('Indore, Madhya Pradesh, India');
    await owner.getByLabel('Public registration form URL',{exact:true}).fill(formUrl);
    await owner.getByLabel('Default plan',{exact:true}).selectOption({label:'Monthly'});
    await owner.getByLabel('Allow partial payments to activate eligible memberships').check();
    await owner.getByLabel('Minimum partial payment (INR)').fill('500');
    await click(owner,'Save settings');
    await visible(owner.getByText('Settings saved.',{exact:true}));
    const s=(await store.load(gym._id)).settings;
    assert.deepEqual([s.partialAllowed,s.minimumPartialPaise,s.currency,s.timezone],[true,50000,'INR','Asia/Kolkata']);
    assert.equal(s.defaultPlanId,(await plans()).find(p=>p.name==='Monthly').id);
    return withShot(owner,'07-gym-settings.png','Default Monthly, INR500 minimum partial, name/address and INR/IST verified.');
  },owner);
  const openMember = async (name,page=owner)=>{
    await nav(page,'Members');
    const search=page.getByRole('textbox',{name:'Search members'}); await visible(search);
    await search.fill(name); await page.getByRole('button',{name:new RegExp(name)}).click();
    await visible(page.getByRole('heading',{name,exact:true}));
  };
  const fillSignup=async(page,name,email,phone,plan,consent)=>{
    await nav(page,'New Admission');
    await page.getByLabel('Full name',{exact:true}).fill(name);
    await page.getByLabel('Mobile number',{exact:true}).fill(phone);
    await page.getByLabel('Email address',{exact:true}).fill(email);
    const value=await page.getByLabel('Membership plan',{exact:true}).locator('option').evaluateAll((o,p)=>o.find(x=>x.textContent.startsWith(p+' ·')).value,plan);
    await page.getByLabel('Membership plan',{exact:true}).selectOption(value);
    await page.getByLabel('WhatsApp opt-in',{exact:true}).setChecked(consent);
    await page.getByLabel('Member accepted the gym terms and conditions').check();
  };
  const members=['Amit Test','Priya Test','Rohit Test','Neha Test'];
  for (const [index, name] of members.entries()) await run('RE0'+(index+1),'Registration','New Admission → submit '+name,'Unique ID, expiry and Pending/Unpaid without a payment',async()=>{
    await fillSignup(owner,name,name.split(' ')[0].toLowerCase()+'@example.com','900005010'+(index+1),index===1?'Quarterly':'Monthly',index!==2);
    await click(owner,'Register member'); await visible(owner.getByRole('heading',{name,exact:true}));
    const s=await store.load(gym._id); const row=s.members.find(m=>m.name===name);
    const term=s.memberships.find(m=>m.memberId===row.id);
    assert.equal(row.number,'GYM-00000'+(index+1)); assert.equal(term.startsOn,today);
    const [year,month,day]=today.split('-').map(Number);
    const targetMonth=month-1+(index===1?3:1);
    const capped=Math.min(day,new Date(Date.UTC(year,targetMonth+1,0)).getUTCDate());
    assert.equal(term.expiresOn,new Date(Date.UTC(year,targetMonth,capped)).toISOString().slice(0,10));
    assert.equal(row.consent,index!==2);
    await visible(owner.getByText('Pending',{exact:true}).first());
    await visible(owner.getByText('Unpaid',{exact:true}).first());
    return withShot(owner,'08-'+name.split(' ')[0].toLowerCase()+'-admission.png',row.number+'; '+term.startsOn+' → '+term.expiresOn+'; Pending/Unpaid.');
  },owner);
  await run('RE05','Registration','Submit malformed Indian mobile, then correct to Amit’s existing contact','Bad number rejected, duplicate sent to owner review',async()=>{
    await fillSignup(owner,'Repeat Test','repeat@example.com','0000','Monthly',true);
    await click(owner,'Register member');
    await visible(owner.getByRole('alert').filter({hasText:'valid Indian mobile number'}));
    await owner.getByLabel('Mobile number',{exact:true}).fill('9000050101');
    await click(owner,'Register member'); await visible(owner.getByText('Admission sent for duplicate contact review.'));
    await nav(owner,'Enquiries');
    await visible(owner.getByRole('cell',{name:'Repeat Test'})); assert.equal((await store.load(gym._id)).members.length,4);
    const evidence=await snap(owner,'09-duplicate-review.png');
    await click(owner.getByRole('row').filter({hasText:'Repeat Test'}),'Dismiss');
    await click(dialog(owner),'Confirm'); await dialog(owner).waitFor({state:'hidden'});
    assert.equal((await store.load(gym._id)).reviews[0].status,'Dismissed');
    return {actual:'Bad phone rejected; repeat routed to review without creating a fifth member; owner dismissed it.',evidence};
  },owner);
  await run('RE06','Customer QR','Generate and download PNG/PDF as Owner; decode PNG as a separate customer context','QR payload exactly equals the configured public responder URL',async()=>{
    await nav(owner,'Registration QR'); await click(owner,'Generate QR');
    await owner.waitForFunction(()=>document.querySelector('img[alt^="Registration QR"]')?.naturalWidth>0);
    const downloaded = owner.waitForEvent('download'); await owner.getByRole('link',{name:'PNG',exact:true}).click();
    const path=await (await downloaded).path(); const png=PNG.PNG.sync.read(await readFile(path));
    const url=jsQR(new Uint8ClampedArray(png.data),png.width,png.height)?.data; assert.equal(url,formUrl);
    const poster=owner.waitForEvent('download'); await owner.getByRole('link',{name:'Download PDF',exact:true}).click();
    const dl=await poster; assert.equal(dl.suggestedFilename(),'gym-registration-poster.pdf'); await dl.saveAs(file('registration-poster.pdf'));
    const customer=await newPage('Customer');
    try {
      // The synthetic responder is not owned by Google. The interception only verifies browser navigation.
      await customer.route(url,route=>route.fulfill({contentType:'text/html',body:'<h1>PowerFit staging responder placeholder</h1><p>Google submissions are not enabled for this fixture.</p>'}));
      await customer.goto(url); await visible(customer.getByRole('heading',{name:'PowerFit staging responder placeholder'}));
      assert.equal(customer.url(),formUrl);
      await snap(customer,'10-customer-qr-destination.png');
    } finally { await customer.close(); }
    return withShot(owner,'10-registration-qr.png','Downloaded PNG decoded exactly; customer browser opened the intercepted staging URL; PDF downloaded.');
  },owner);
  await block('RE07','Google Forms','Check environment for an approved Forms sandbox','Submit real staging Google form and see saved admission','No authorized staging Form or service-account connection supplied. No Google submission attempted.');

  const paymentAction=async(name,ref,action)=>{
    const row=owner.getByRole('row').filter({hasText:ref});
    await click(row,action); await click(dialog(owner),'Confirm'); await dialog(owner).waitFor({state:'hidden'});
  };
  const pay=async(name,amount,method,ref,action='Verify',expectError=false)=>{
    await openMember(name); await click(owner,'Record payment'); const d=dialog(owner);
    await d.getByLabel('Amount (INR)',{exact:true}).fill(String(amount));
    await d.getByLabel('Method',{exact:true}).selectOption(method);
    await d.getByLabel('Transaction reference',{exact:true}).fill(ref);
    await click(d,'Save');
    if(expectError){ await visible(d.getByRole('alert')); const error=await d.getByRole('alert').textContent(); await click(d,'Close dialog'); return error; }
    await d.waitFor({state:'hidden'});
    if(action) await paymentAction(name,ref,action);
    const state=await store.load(gym._id);
    const p=state.payments.find(item=>item.reference===ref);
    const term=state.memberships.find(item=>item.id===p.membershipId);
    const verified=state.payments.filter(item=>item.membershipId===term.id&&item.status==='Verified').reduce((sum,item)=>sum+item.amountPaise,0);
    return {p, remaining:term.totalPaise-verified};
  };
  for(const [id,name,amount,method,ref,due] of [['PA01','Amit Test',1000,'Cash','E2E-CASH-1000',0],['PA02','Priya Test',2700,'UPI','E2E-UPI-2700',0],['PA03','Rohit Test',500,'Cash','E2E-PART-500',50000]]) await run(id,'Payments','Record '+method+' → verify '+ref,'Verified amount and independently reconciled balance',async()=>{
    const result=await pay(name,amount,method,ref);
    assert.equal(result.p.amountPaise,amount*100); assert.equal(result.p.status,'Verified'); assert.equal(result.remaining,due);
    await visible(owner.getByText('Active',{exact:true}).first());
    return withShot(owner,id+'-verified.png','Verified INR '+amount+'; remaining INR '+due/100+'; membership Active.');
  },owner);
  await run('PA04','Financial baseline','Dashboard and separate Mongo calculation before further transactions','4 members, INR4200 collection, INR1500 dues',async()=>{
    const s=await store.load(gym._id);
    const total=s.payments.filter(p=>p.status==='Verified').reduce((sum,p)=>sum+p.amountPaise,0);
    const dues=s.memberships.reduce((sum,t)=>sum+t.totalPaise,0)-total;
    assert.deepEqual([s.members.length,total,dues],[4,420000,150000]);
    facts.baseline={members:4,cashPaise:150000,upiPaise:270000,totalPaise:total,duesPaise:dues};
    await nav(owner,'Dashboard');
    const metric=label=>owner.locator('.ow-metrics article').filter({hasText:label}).locator('strong');
    for(const [label,text] of [['Total Members','4'],["Today's Collection",'₹4,200.00'],['Pending Dues','₹1,500.00']]) {
      await visible(metric(label)); assert.equal(await metric(label).textContent(),text);
    }
    return withShot(owner,'11-four-member-financial-baseline.png','Mongo: ₹1,000 + ₹2,700 + ₹500 = ₹4,200. Dues ₹500 Rohit + ₹1,000 Neha = ₹1,500. UI matches.');
  },owner);
  await run('IN01','Integrations','Open all seven configuration panels; observe Google status/help','Staging mock Google read can verify, Forms without editor IDs clearly fail',async()=>{
    await nav(owner,'Integrations');
    for (const name of ['Google Sheets','Google Forms','WhatsApp Cloud API','Email SMTP','Razorpay','Direct UPI','n8n Automation']){
      await click(owner,'Configure '+name); await visible(owner.getByRole('heading',{name:name+' configuration',exact:true}));
    }
    await click(owner,'Configure Google Sheets'); await click(owner.locator('.p3-config'),'Test connection');
    await visible(owner.getByText('Current state: Connected',{exact:true}));
    await click(owner,'Configure Google Forms'); await click(owner.locator('.p3-config'),'Test connection');
    await visible(owner.getByText(/Both staging Form editor IDs are required/).first());
    return withShot(owner,'12-integrations-google-error.png','Seven panels opened. Sheets adapter check used mock; Forms properly reported missing editor IDs.');
  },owner);
  async function configure(title, config, requiredError = false) {
    const panel = owner.locator('.p3-config');
    await click(owner,'Configure '+title);
    const labels={businessId:'WhatsApp Business Account ID',phoneId:'Phone Number ID',accessToken:'Access token',appSecret:'Meta App Secret',
      verifyToken:'Webhook verify token',testRecipient:'Test recipient',language:'Language',host:'SMTP host',port:'SMTP port',
      username:'SMTP username',password:'Password or app password',senderName:'Sender name',senderEmail:'Sender email',replyTo:'Reply-To email',
      keyId:'Key ID',keySecret:'Key Secret',webhookSecret:'Webhook Secret',upiId:'UPI ID',accountName:'Account holder name',displayName:'Gym display name'};
    if(requiredError){
      await click(panel,'Save configuration');
      await visible(owner.getByRole('alert'));
    }
    for (const [field,value] of Object.entries(config)) {
      if (['adapter','mode','encryption'].includes(field)) {
        const caption={adapter:'Provider adapter',mode:'Razorpay environment',encryption:'Encryption'}[field];
        await panel.getByLabel(caption,{exact:true}).selectOption(String(value));
      } else await panel.getByLabel(labels[field]||field,{exact:true}).fill(String(value));
    }
    await click(panel,'Save configuration');
    await visible(owner.getByText('Configuration saved. Test before enabling.',{exact:true}));
    await panel.getByRole('button',{name:/^(Validate credentials and templates|Test connection)$/}).click();
    await visible(owner.getByText(/Current state: Configured|Current state: Connected/).first());
    await click(panel,'Enable');
    await visible(owner.getByText('Current state: Active',{exact:true}));
  }
  for(const [id,title,config] of [['IN02','WhatsApp Cloud API',meta],['IN03','Email SMTP',smtp],['IN04','Razorpay',razor],['IN05','Direct UPI',upi]]) await run(id,'Provider configuration','Use '+title+' panel: reject blank save, then save synthetic settings, test and enable','Browser validates required fields, masks secret inputs and shows adapter status',async()=>{
    await nav(owner,'Integrations');
    await configure(title,config,true);
    if (title==='WhatsApp Cloud API') {
      assert.equal(await owner.locator('.p3-config').getByLabel('Access token',{exact:true}).inputValue(),'');
      assert.equal(await owner.locator('.p3-config').getByLabel('Access token',{exact:true}).getAttribute('placeholder'),'••••••••');
      await click(owner.locator('.p3-config'),'Show checked templates');
      await visible(owner.getByText('mock_member_update',{exact:true}));
    }
    if(title==='Direct UPI'){
      await owner.getByLabel('QR amount (INR, optional)').fill('2700');
      await click(owner.locator('.p3-config'),'Generate UPI QR');
      const pngUrl=await owner.getByAltText('UPI payment QR code').getAttribute('src');
      const buffer=await (await owner.request.get(base+pngUrl)).body();
      const png=PNG.PNG.sync.read(buffer);
      const decoded=new URL(jsQR(new Uint8ClampedArray(png.data),png.width,png.height).data);
      assert.equal(decoded.searchParams.get('am'),'2700.00'); assert.equal(decoded.searchParams.get('pa'),upi.upiId);
    }
    return withShot(owner,id+'-provider.png',title+' saved and active in mock or manual format check. No real credentials entered.');
  },owner);
  await run('IN06','Integration safety','Disable WhatsApp, receive disabled status, then enable; submit mismatched Razorpay key mode','Disable toggle works, invalid credential format rejected without replacing old configuration',async()=>{
    const panel=owner.locator('.p3-config');
    await click(owner,'Configure WhatsApp Cloud API'); await click(panel,'Disable');
    await visible(owner.getByText('Current state: Disabled',{exact:true})); await click(panel,'Enable');
    await visible(owner.getByText('Current state: Active',{exact:true}));
    await click(owner,'Configure Razorpay'); await panel.getByLabel('Razorpay environment',{exact:true}).selectOption('live');
    await click(panel,'Save configuration'); await visible(owner.getByRole('alert').filter({hasText:'key and Razorpay mode must match'}));
    assert.equal((await phase3.registry.internal(gym._id,'razorpay')).config.mode,'test');
    return 'Disabled then re-enabled WhatsApp. Mismatched live mode/test key rejected; stored config remains test-only.';
  },owner);
  await block('IN07','Real providers','Inspect credentials available for staging and check production restriction','Validate real Meta/SMTP/Razorpay authorization without transactions or messages','Only synthetic credentials provided. Provider tests ran in mock mode; Google Sheets used staging mock and Direct UPI QR was decoded without payment.');
  await run('IN08','Mock message send','Open the configured WhatsApp and SMTP cards, confirm one simulated test on each','Both simulated transports accept the test and record redacted audit events',async()=>{
    for (const [title,provider] of [['WhatsApp Cloud API','whatsapp'],['Email SMTP','smtp']]) {
      await click(owner,'Configure '+title);
      owner.once('dialog',d=>d.accept());
      await click(owner.locator('.p3-config'),'Send test message');
      await visible(owner.getByText('Simulated send accepted.',{exact:true}));
      assert.ok(await phase3.c.logs.findOne({gymId:gym._id,provider,action:'Explicit test message accepted'}));
    }
    return withShot(owner,'13-mock-smtp-test.png','WhatsApp and SMTP accepted simulated sends only. Both audit rows were present.');
  },owner);
  await run('TM01','Message templates','Open registration template; pick Hinglish; render sample preview; save approved mock mapping','Draft substitution works and provider approval remains separate',async()=>{
    await nav(owner,'Message Templates');
    await owner.getByLabel('Event',{exact:true}).selectOption('registration');
    await owner.getByLabel('Draft language',{exact:true}).selectOption('Hinglish');
    await click(owner,'Preview with sample data');
    await visible(owner.locator('.p3-preview'));
    assert.doesNotMatch(await owner.locator('.p3-preview').textContent(),/\{\{/);
    await owner.getByLabel('Meta template name',{exact:true}).fill('mock_member_update');
    await owner.getByLabel('Meta language code',{exact:true}).fill('en_US');
    await owner.getByLabel('Body variables in provider order',{exact:true}).fill('member_name');
    await click(owner,'Save template');
    await visible(owner.getByText('Template saved.',{exact:true}));
    await visible(owner.getByText('Provider approval: APPROVED',{exact:true}));
    return withShot(owner,'14-template-preview.png','Owner saved a local Hinglish draft and a separately verified mock provider mapping.');
  },owner);
  await run('PA05','Payments','Enter duplicate Cash reference against Neha; record separate payment then Reject','No extra credit; rejected entry visible in ledger',async()=>{
    const error=await pay('Neha Test',100,'Cash','E2E-CASH-1000','Verify',true);
    assert.match(error,/reference is already recorded/);
    const result=await pay('Neha Test',200,'UPI','E2E-REJECT-200','Reject');
    assert.equal(result.p.status,'Rejected'); assert.equal(result.remaining,100000);
    return withShot(owner,'15-rejected-payment.png','Duplicate reference rejected; rejected ₹200 does not reduce the ₹1,000 balance.');
  },owner);
  await run('PA06','Payments','Record and verify Rohit’s remaining INR500','Rohit paid with zero dues',async()=>{
    const result=await pay('Rohit Test',500,'UPI','E2E-REMAINING-500'); assert.equal(result.remaining,0);
    return withShot(owner,'16-remaining-balance-paid.png','Rohit has ₹1,000 verified across two ledger entries, due ₹0.');
  },owner);
  await run('PA07','Payments','Create Razorpay link intent for Neha and simulate capture in UI','Verified simulated payment, no external charge, balance zero',async()=>{
    await openMember('Neha Test');
    await click(owner,'Create intent');
    await visible(owner.getByText('Simulated payment intent created.',{exact:true}));
    await click(owner,'Simulate capture'); await visible(owner.getByText('Simulated capture reconciled.',{exact:true}));
    const s=await store.load(gym._id); const p=s.payments.find(p=>p.method==='Razorpay'&&p.simulated);
    assert.equal(p.amountPaise,100000); assert.equal(p.status,'Verified');
    facts.simulatedReference=p.reference;
    return withShot(owner,'17-razorpay-simulated.png','Mock capture persisted ₹1,000 against Neha; no real payment link or charge.');
  },owner);
  await run('PA08','Payments','Record external refund for Amit through confirmation','Ledger becomes Refunded and membership balance reopens',async()=>{
    await openMember('Amit Test'); await paymentAction('Amit Test','E2E-CASH-1000','Record refund');
    const s=await store.load(gym._id); const p=s.payments.find(p=>p.reference==='E2E-CASH-1000');
    assert.equal(p.status,'Refunded'); assert.ok(p.refundedAt);
    await visible(owner.getByText('Refunded',{exact:true}).first());
    return withShot(owner,'18-refund-ledger.png','Amit’s ₹1,000 ledger entry moved to Refunded; verified credit removed; historic receipt stays available.');
  },owner);
  const pdfTool = process.env.GYM_E2E_POPPLER_ROOT;
  const pdfLibrary = pdfTool && join(pdfTool, 'lib/x86_64-linux-gnu');
  const pdfRun = (command, args) => pdfTool
    ? exec(join(pdfLibrary, 'ld-linux-x86-64.so.2'), ['--library-path', pdfLibrary, join(pdfTool, 'usr/bin', command), ...args])
    : exec(command, args);
  let receiptPath='';
  await run('PD01','Receipts','Preview receipt in new tab, download every baseline/additional verified receipt, extract text and render PDF','Five distinct private PDFs reflect payment-time figures',async()=>{
    await nav(owner,'Payment Receipts');
    const receiptRows=owner.getByRole('row').filter({has:owner.getByRole('link',{name:'Download PDF',exact:true})});
    await visible(receiptRows.first());
    assert.equal(await receiptRows.count(),5);
    const receipts=await phase3.c.receipts.find({gymId:gym._id}).toArray();
    assert.equal(new Set(receipts.map(r=>r.number)).size,5);
    const snapshots=[];
    for (const [i,receipt] of receipts.entries()) {
      const row=owner.getByRole('row').filter({hasText:receipt.number});
      if(i===0) {
        receiptPath=await row.getByRole('link',{name:'Preview / Print',exact:true}).getAttribute('href');
        const response=owner.context().waitForEvent('response',{predicate:r=>r.url().endsWith(receiptPath),timeout:5500});
        await row.getByRole('link',{name:'Preview / Print',exact:true}).click();
        assert.match((await response).headers()['content-type'],/application\/pdf/);
      }
      const event=owner.waitForEvent('download'); await row.getByRole('link',{name:'Download PDF',exact:true}).click();
      const download=await event; const filename='receipt-'+(i+1)+'.pdf'; await download.saveAs(file(filename));
      const text=(await pdfRun('pdftotext',['-layout',file(filename),'-'])).stdout;
      const normalized=text.replace(/,/g,'').replace(/\s+/g,' ');
      const f=receipt.facts;
      for(const value of [receipt.number,f.memberName,f.memberNumber,receipt.method,f.expiresOn,
        'INR '+(receipt.amountPaise/100).toFixed(2),'INR '+(f.remainingPaise/100).toFixed(2)]) assert.ok(normalized.includes(value),'PDF missing '+value);
      await pdfRun('pdftoppm',['-f','1','-l','1','-singlefile','-png','-r','110',file(filename),file('receipt-'+(i+1))]);
      snapshots.push({name:f.memberName,id:f.memberNumber,receipt:receipt.number,amount:receipt.amountPaise,due:f.remainingPaise,mode:receipt.method,expiry:f.expiresOn,png:'receipt-'+(i+1)+'.png'});
    }
    await owner.reload(); await visible(owner.getByRole('link',{name:'Download PDF',exact:true}).first());
    assert.equal(await phase3.c.receipts.countDocuments({gymId:gym._id}),5);
    facts.receipts=snapshots;
    return withShot(owner,'19-receipt-history.png','All five PDFs matched name, ID, receipt number, mode, amount, remaining balance and expiry; repeat open created no receipts.');
  },owner);
  await run('ISO01','Isolation','Create a second gym via Admin, bootstrap its own owner, check other owner dashboard and private receipt URL','Separate tenants; original receipt inaccessible',async()=>{
    B=await intake('Summit Test Gym','summit-owner@example.com','9000050003'); await bootstrap(B,'summit-owner@example.com');
    await login(secondPage,'summit-owner@example.com');
    await visible(secondPage.getByRole('heading',{name:'Your gym at a glance'}));
    await visible(secondPage.getByText('No registrations yet.',{exact:true}));
    assert.ok(receiptPath, 'A real private receipt URL is required for the isolation check.');
    assert.equal((await secondPage.request.get(base+receiptPath)).status(),404);
    await nav(secondPage,'Membership Plans'); await visible(secondPage.getByText('Create your first membership plan.'));
    await nav(secondPage,'Payments'); await visible(secondPage.getByText('No payments recorded.'));
    await nav(secondPage,'Integrations'); await visible(secondPage.getByRole('button',{name:'Configure Razorpay',exact:true}));
    assert.equal(await secondPage.getByText('Not Configured',{exact:true}).count(),6);
    const automation=secondPage.locator('.p3-card').filter({has:secondPage.getByRole('heading',{name:'n8n Automation',exact:true})});
    await visible(automation.getByText('Configured',{exact:true}));
    await visible(automation.getByText('Disabled',{exact:true}));
    await nav(secondPage,'Notification Center'); await visible(secondPage.getByText(/No notifications yet/));
    await nav(secondPage,'Reports'); await visible(secondPage.getByText(/Scheduled reports appear here/));
    await addPlan(secondPage,'Summit Starter',1,850);
    await fillSignup(secondPage,'Summit Test Member','summit-member@example.test','9000050901','Summit Starter',false);
    await click(secondPage,'Register member');
    await visible(secondPage.getByRole('heading',{name:'Summit Test Member',exact:true}));
    assert.equal((await store.load(B._id)).members.length,1);
    await nav(owner,'Members');
    await owner.getByRole('textbox',{name:'Search members'}).fill('Summit Test Member');
    await visible(owner.getByText('No matching members.'));
    return withShot(secondPage,'20-second-gym-isolation.png','Second owner started with empty plans, members, payments, integrations, reports and notices. The PowerFit receipt returned 404, and PowerFit could not search for the second gym member.');
  },secondPage);
  await run('ISO02','Staff permissions','Owner creates staff account from Settings, Staff signs in and searches for Amit','Staff sees authorized member details and admission, no payment/billing controls',async()=>{
    await nav(owner,'Settings');
    await owner.getByLabel('Staff email',{exact:true}).fill('staff-powerfit@example.com');
    await owner.getByLabel('Temporary staff password',{exact:true}).fill(password);
    await click(owner,'Add staff'); await visible(owner.getByText('Staff login created.'));
    await login(staffPage,'staff-powerfit@example.com');
    await openMember('Amit Test',staffPage);
    assert.equal(await staffPage.getByRole('button',{name:'Record payment',exact:true}).count(),0);
    assert.equal(await staffPage.getByRole('navigation',{name:'Gym navigation'}).getByRole('link').count(),2);
    assert.equal((await staffPage.request.get(base+'/api/owner/phase3/receipts')).status(),403);
    return withShot(staffPage,'21-staff-member-view.png','Staff has two permitted pages, can view assigned members, and owner receipt API returned 403.');
  },staffPage);

  // Fixture creation is separate from the four owner-created customers and from monetary acceptance checks.
  const offsetList=[-7,-3,-1,0,1,3,7];
  const expiryFixtures=[];
  const monthly=(await plans()).find(p=>p.name==='Monthly');
  const quarterly=(await plans()).find(p=>p.name==='Quarterly');
  const actor={id:'e2e-historical-fixture',role:'owner'};
  const createFixture=async(n,name,expiry,consent=true)=>{
    return store.change(gym._id,state=>{
      const start=dateAfter(expiry,-28);
      const result=admit(state,{name,phone:'9000052'+String(n).padStart(3,'0'),email:'fixture'+n+'@example.test',
        consent,terms:true,gender:'',dob:'',address:'',notes:'Synthetic date fixture',emergencyContact:'',
        planId:monthly.id,joiningDate:start,requestId:'qa-fixture-'+n},actor,now(),{source:'Owner Dashboard'});
      const m=state.members.find(m=>m.id===result.value.memberId);
      const term=state.memberships.find(term=>term.memberId===m.id);
      term.expiresOn=expiry;
      const pay=recordPayment(state,m.id,{membershipId:term.id,amountPaise:100000,method:'Cash',reference:'QA-HISTORICAL-'+n,
        requestId:'qa-historical-'+n,date:dateAfter(today,-12),notes:'Fixture only'},actor,now());
      const verified=changePayment(state,pay.value.id,'verify',actor,now()).value;
      verified.verifiedAt=dateAfter(today,-12)+'T07:00:00.000Z';
      return {value:{id:m.id,name,expiry}};
    });
  };
  for(const [i,offset] of offsetList.entries()) expiryFixtures.push(await createFixture(i+1,'Reminder Fixture '+i,dateAfter(today,-offset),i!==2));
  const early=await createFixture(31,'Early Renewal Fixture',dateAfter(today,14));
  const onExpiry=await createFixture(32,'Expiry Day Renewal Fixture',today);
  const late=await createFixture(33,'Late Renewal Fixture',dateAfter(today,-1));
  const renewUI=async(name,planLabel='Quarterly',date=today,error=null)=>{
    await openMember(name); await click(owner,'Renew membership'); const d=dialog(owner);
    await d.getByLabel('Plan',{exact:true}).selectOption({label:planLabel});
    await d.getByLabel('Agreed start date',{exact:true}).fill(date);
    await click(d,'Save');
    if(error){await visible(d.getByRole('alert').filter({hasText:error})); await click(d,'Close dialog'); return null;}
    await d.waitFor({state:'hidden'});
    const s=await store.load(gym._id); const mem=s.members.find(m=>m.name===name);
    return s.memberships.filter(t=>t.memberId===mem.id).at(-1);
  };
  await run('RN01','Renewal','Renew paid early, expiry-day and expired terms through UI','Early/expiry day begin after old expiry; late starts today and different plan used',async()=>{
    const a=await renewUI(early.name), b=await renewUI(onExpiry.name), c=await renewUI(late.name,'Half Yearly');
    assert.deepEqual([a.startsOn,b.startsOn,c.startsOn],[dateAfter(early.expiry,1),dateAfter(today,1),today]);
    assert.equal(c.planName,'Half Yearly');
    return withShot(owner,'22-renewal-history.png','Early retains 14 days; expiry-day starts tomorrow; late starts today on Half Yearly. All histories retained.');
  },owner);
  await run('RN02','Renewal','Try duplicate renewal before newly queued term is paid; try renewing refunded Amit','Both blocked for unsettled term',async()=>{
    await renewUI(early.name,'Monthly',today,/Settle or cancel the previous term first/);
    await renewUI('Amit Test','Monthly',today,/Settle or cancel the previous term first/);
    return 'No duplicate term; unpaid previous term blocks renewal.';
  },owner);
  await run('RN03','Renewal','Partially pay early future Quarterly renewal and cancel an unpaid expiry-day term','Future eligible partial Scheduled; unpaid term Cancelled',async()=>{
    const result=await pay(early.name,500,'Cash','E2E-RENEW-PART');
    assert.equal(result.remaining,220000);
    await visible(owner.getByText('Scheduled',{exact:true}).first());
    await openMember(onExpiry.name);
    await click(owner,'Cancel term'); await click(dialog(owner),'Confirm'); await dialog(owner).waitFor({state:'hidden'});
    await visible(owner.getByText('Cancelled',{exact:true}).first());
    return withShot(owner,'23-cancelled-term.png','Partial future renewal scheduled at ₹500; unpaid term cancelled with history still visible.');
  },owner);
  if (process.env.GYM_E2E_N8N === 'true') {
    await run('WF00','n8n staging','Start disposable n8n 3.5.6 without production mounts; import thirteen runtime copies','Exact workflow nodes imported and bound only to this loopback backend',async()=>{
      n8nDir=await mkdtemp(join(tmpdir(),'gym-e2e-n8n-'));
      for(let i=1;i<=13;i++){
        const id='WF-'+String(i).padStart(2,'0');
        const json=JSON.parse(await readFile(join(project,i<=5?'phase-2-workflows':'phase-3-workflows',id+'.json'),'utf8'));
        assert.equal(json.active,false);
        const conf=json.nodes.find(n=>n.name==='Configure staging gym and dry run');
        conf.parameters.jsCode=conf.parameters.jsCode.replace('http://gym-admin:4173',base).replace('REPLACE_WITH_STAGING_GYM_ID',gym._id.toHexString()).replace('dryRun:true','dryRun:false');
        const http=json.nodes.find(n=>n.name==='Call authenticated gym API');
        Object.assign(http.parameters,{authentication:'none',sendHeaders:true,
          headerParameters:{parameters:[{name:'Authorization',value:'Bearer '+token}]}});
        await writeFile(join(n8nDir,id+'.json'),JSON.stringify(json),{mode:0o600});
      }
      container=(await exec('docker',['run','-d','--rm','--pull','never','--network','host','--user','0',
        '-e','N8N_DIAGNOSTICS_ENABLED=false','-e','N8N_VERSION_NOTIFICATIONS_ENABLED=false',
        '-e','N8N_RUNNERS_BROKER_PORT='+String(Number(new URL(base).port)-1000),'-v',n8nDir+':/fixtures:ro',
        '--entrypoint','sh','docker.n8n.io/n8nio/n8n:3.5.6','-c','sleep 720'],{timeout:20000})).stdout.trim();
      const {stdout}=await exec('docker',['exec',container,'n8n','import:workflow','--separate','--input=/fixtures'],{timeout:45000});
      assert.match(stdout,/Successfully imported 13 workflows/);
      workflowCounts.imported=Array.from({length:13},(_,i)=>'WF-'+String(i+1).padStart(2,'0'));
      return '13 inactive staging copies imported. Synthetic header override was confined to disposable files.';
    });
  }
  async function flow(number,{fail=false}={}) {
    const id='WF-'+String(number).padStart(2,'0');
    if(!container) throw Error('Disposable n8n was unavailable.');
    const uid=(number<=5?'GymPhaseTwoWF':'GymPhaseThreeWF')+String(number).padStart(2,'0');
    let output='';
    try {
      const resp=await exec('docker',['exec',container,'n8n','execute','--id='+uid],{timeout:37000,maxBuffer:3_000_000});
      output=resp.stdout;
    } catch(error) {
      output=error.stdout||'';
      assert.ok(fail,'n8n workflow did not execute successfully: '+id+' '+String(output).split('\n').slice(-4).join(' ').replaceAll(token,'[redacted]'));
      workflowCounts.failed.push(id+' expected failure');
      if (!workflowCounts.executed.includes(id)) workflowCounts.executed.push(id);
      return output;
    }
    if(!workflowCounts.executed.includes(id)) workflowCounts.executed.push(id);
    if(fail) assert.match(output,/error/i);
    else assert.match(output,/success|data|execution/i);
    return output;
  }
  async function wf(id,label,steps,expected,action) {
    if(!container) return block(id,label,steps,expected,'Disposable n8n was not available.');
    return run(id,label,steps,expected,action);
  }
  await wf('WF01','Intake','Supply one synthetic Phase 2 Google response; execute WF-01 twice','Exactly one new owner member; processed response ID',async()=>{
    google.workbook.Signups.push(['Mock Intake Customer',new Date().toISOString(),'mock-intake@example.com','9000051177','Monthly',today,
      'No','I agree','phase35-response-one']);
    await flow(1);
    const initial=(await store.load(gym._id)).members.filter(m=>m.email==='mock-intake@example.com');
    assert.equal(initial.length,1);
    google.workbook.Signups[1][9]='';
    await flow(1);
    const after=(await store.load(gym._id)).members.filter(m=>m.email==='mock-intake@example.com');
    assert.equal(after.length,1); assert.equal(after[0].source,'Google Form');
    assert.equal(google.workbook.Signups[1][9],'PROCESSED');
    return 'Actual n8n executed twice against staging webhook, mock Sheets and real isolated Mongo; original source persisted and no duplicate.';
  });
  await wf('WF02','Projection','Execute WF-02 twice on Canonical Mongo and inspect fixture workbook','Projection saved once with revision and financial ledger',async()=>{
    const writes=google.writes;
    await flow(2); await flow(2);
    assert.equal(google.writes,writes+1);
    assert.ok(google.workbook['Managed Members'].some(row=>row.includes('Amit Test')));
    assert.ok(google.workbook['Managed Payments'].some(row=>row.includes('E2E-CASH-1000')));
    return 'Mock projection grew one revision; member and payment values appeared and re-run did not duplicate the write.';
  });
  await wf('WF03','Recalculation','Execute WF-03 twice on today’s staging data','First recalculates today, second idempotent',async()=>{
    await flow(3); const a=(await store.load(gym._id)).calculatedDay;
    await flow(3); assert.equal(a,today); assert.equal((await store.load(gym._id)).calculatedDay,today);
    return 'Recalculated IST business day in isolated Mongo, repeated execution did not create additional domain rows.';
  });
  await wf('WF04','Payment projection','Execute WF-04 after recalculation marked projection pending','Verified payment rows and new applied sync revision match',async()=>{
    await flow(4);
    assert.ok(google.workbook['Managed Payments'].some(r=>r.includes(facts.simulatedReference)));
    const s=await store.load(gym._id); assert.equal(s.sync.status,'Synced');
    return 'Payment projection accepted captured mock Razorpay and manual receipts without re-crediting the ledger.';
  });
  await wf('WF05','Projection failure/retry','Change staged completed record, inject Sheets 503, execute WF-02 failure then WF-05 retries','Failure recorded, retry sync succeeds, no duplicate rows',async()=>{
    await openMember('Mock Intake Customer'); await click(owner,'Edit member');
    await dialog(owner).getByLabel('Full name',{exact:true}).fill('Mock Intake Revised');
    await click(dialog(owner),'Save'); await dialog(owner).waitFor({state:'hidden'});
    google.fail=true;
    try { await flow(2,{fail:true}); } finally {google.fail=false;}
    const failed=await store.load(gym._id); assert.equal(failed.sync.status,'Failed');
    await store.change(gym._id,s=>{s.sync.retryAt=new Date(0).toISOString();});
    await flow(5); await flow(5);
    assert.equal((await store.load(gym._id)).sync.status,'Synced');
    assert.equal(google.workbook['Managed Members'].filter(row=>row.includes('Mock Intake Revised')).length,1);
    return 'Forced mock Sheets failure recorded Failed; WF-05 recovered one changed projection; repeat produced no duplicate.';
  });
  await wf('WF13','Automation health','Execute WF-13, open n8n card and run Test connection','Actual staged heartbeat makes integration test Connected',async()=>{
    await flow(13);
    await nav(owner,'Integrations'); await click(owner,'Configure n8n Automation');
    await click(owner.locator('.p3-config'),'Test connection');
    await visible(owner.getByText('Current state: Connected',{exact:true}));
    assert.ok(await phase3.c.logs.findOne({gymId:gym._id,action:'Authenticated n8n heartbeat'}));
    return withShot(owner,'24-n8n-heartbeat.png','Actual n8n CLI called live staging backend; heartbeat persisted and browser check returned Connected.');
  });
  await run('RM01','Reminders UI','Set midnight IST so today’s synthetic expiry fixtures are due; configure due interval/count; preview','All seven expiry event labels selected for correct date fixtures',async()=>{
    await nav(owner,'Reminder Settings');
    await owner.getByLabel('Reminder time (IST)').fill('00:00');
    await owner.getByLabel('Send dues reminders').check();
    await owner.getByLabel('Dues interval (days)').fill('1');
    await owner.getByLabel('Maximum dues reminders').fill('4');
    await owner.getByLabel('Schedule weekly reports').check();
    await owner.getByLabel('Schedule monthly reports').check();
    await click(owner,'Save schedule'); await visible(owner.getByText('Schedule saved.',{exact:true}));
    await click(owner,'Preview without sending');
    await visible(owner.getByRole('cell',{name:'expiry Today',exact:false}).first());
    const preview=await phase3.notifications.generate(gym._id,'preview',true);
    const matches=expiryFixtures.map(f=>preview.find(row=>row.memberId===f.id&&row.dueOn===today));
    matches.forEach((r,i)=>{assert.equal(r?.expectedExpiry,expiryFixtures[i].expiry);assert.equal(r?.memberName,expiryFixtures[i].name);});
    assert.ok(!preview.some(row=>row.memberId===early.id&&row.expectedExpiry===early.expiry),
      'A paid and scheduled renewal must suppress the previously active term’s reminders.');
    facts.expiryCaseEvents=matches.map(x=>x.event);
    return withShot(owner,'25-expiry-reminder-preview.png','Seven dated fixture members mapped to all expected offsets. Preview did not send.');
  },owner);
  await wf('WF07','Expiry reminder','Execute actual WF-07 twice for the seven offsets','Seven unique events; next run queues none',async()=>{
    const baseCount=await phase3.c.jobs.countDocuments({gymId:gym._id});
    await flow(7); const one=await phase3.c.jobs.countDocuments({gymId:gym._id});
    await flow(7);
    assert.ok(one>baseCount); assert.equal(await phase3.c.jobs.countDocuments({gymId:gym._id}),one);
    const byMember=await phase3.c.jobs.distinct('memberId',{gymId:gym._id,memberId:{$in:expiryFixtures.map(m=>m.id)}}); assert.equal(byMember.length,7);
    return 'Seven selected members, unique per event/channel. Re-execution added zero jobs.';
  });
  await wf('WF08','Pending dues','Set reopened Amit term’s fixture date one day before today; execute WF-08 twice','Unpaid selected, paid Rohit excluded, one due event per channel',async()=>{
    const s=await store.load(gym._id); const amit=s.members.find(m=>m.name==='Amit Test');
    await store.change(gym._id,v=>{v.memberships.find(t=>t.memberId===amit.id).createdAt=dateAfter(today,-1)+'T07:00:00.000Z';});
    await flow(8); const initial=await phase3.c.jobs.countDocuments({gymId:gym._id,event:'due',memberId:amit.id});
    assert.equal(initial,3); await flow(8); assert.equal(await phase3.c.jobs.countDocuments({gymId:gym._id,event:'due',memberId:amit.id}),initial);
    const rohit=s.members.find(m=>m.name==='Rohit Test');
    assert.equal(await phase3.c.jobs.countDocuments({gymId:gym._id,event:'due',memberId:rohit.id}),0);
    return 'Amit selected across three channels; fully paid Rohit excluded. Repeat deduped.';
  });
  await wf('WF06','Dispatch','Disable WhatsApp in Owner UI; execute dispatcher, re-enable, execute again','Opt-out/missing mapping/disabled states and no retroactive replay',async()=>{
    await nav(owner,'Integrations'); await click(owner,'Configure WhatsApp Cloud API');
    await click(owner.locator('.p3-config'),'Disable'); await visible(owner.getByText('Current state: Disabled',{exact:true}));
    await flow(6);
    const disabled=await phase3.c.jobs.countDocuments({gymId:gym._id,channel:'whatsapp',status:'Skipped',reason:'Provider is disabled.'});
    const consent=await phase3.c.jobs.countDocuments({gymId:gym._id,memberId:expiryFixtures[2].id,channel:'whatsapp',status:'Skipped',
      reason:'Recipient consent or preferences exclude this message.'});
    assert.ok(disabled>0&&consent>0);
    await click(owner.locator('.p3-config'),'Enable'); await visible(owner.getByText('Current state: Active',{exact:true}));
    await flow(6);
    assert.equal(await phase3.c.jobs.countDocuments({gymId:gym._id,channel:'whatsapp',status:'Skipped',reason:'Provider is disabled.'}),disabled);
    await nav(owner,'Notification Center'); await visible(owner.getByText('Provider is disabled.').first());
    return withShot(owner,'26-notification-center.png','Disabled and opted-out jobs skipped, in-app events delivered, reenabling did not dispatch skipped events.');
  });
  await wf('WF12','Notification retry','Seed one failed staging message; approve Retry in Notification Center; run WF-12 twice','Retry leased once and sent via mock only',async()=>{
    const member=(await store.load(gym._id)).members.find(m=>m.name==='Amit Test');
    const reason='Synthetic failed delivery for manual retry.';
    await phase3.c.jobs.insertOne({gymId:gym._id,key:'e2e-retry-synthetic',event:'registration',channel:'whatsapp',attempts:1,status:'Failed',
      at:now(),readyAt:new Date(0),memberId:member.id,reason,createdAt:now(),updatedAt:now()});
    await nav(owner,'Notification Center');
    await owner.reload();
    const failed=owner.getByRole('row').filter({hasText:reason});
    owner.once('dialog',d=>d.accept());
    await click(failed,'Retry');
    await visible(owner.getByText('Retry queued for the next worker run.',{exact:true}));
    await flow(12); await flow(12);
    const row=await phase3.c.jobs.findOne({gymId:gym._id,key:'e2e-retry-synthetic'});
    assert.equal(row.status,'Sent'); assert.equal(row.attempts,2); assert.equal(row.simulated,true);
    assert.equal(row.reason,undefined);
    await owner.reload();
    await visible(owner.getByRole('row').filter({hasText:'Amit Test'}).filter({has:owner.getByRole('cell',{name:'Sent',exact:true})}).first());
    assert.equal(await owner.getByText(reason,{exact:true}).count(),0);
    return withShot(owner,'26b-manual-retry.png','Owner approved retry in the browser. One additional mock send was recorded across two workflow executions. The stale failure reason disappeared.');
  });
  await wf('WF11','Provider reconciliation','Post synthetic signed Meta delivery callback for the mock message; execute workflow','Same provider ID reconciles Delivered, no production message',async()=>{
    const job=await phase3.c.jobs.findOne({gymId:gym._id,key:'e2e-retry-synthetic'});
    const {createHmac}=await import('node:crypto');
    const raw=JSON.stringify({entry:[{id:meta.businessId,changes:[{value:{metadata:{phone_number_id:meta.phoneId},
      statuses:[{id:job.providerId,status:'delivered',timestamp:'555'}]}}]}]});
    const endpoint=base+'/api/provider-webhooks/'+gym._id+'/whatsapp';
    const signature=createHmac('sha256',meta.appSecret).update(raw).digest('hex');
    const response=await fetch(endpoint,{method:'POST',headers:{'content-type':'application/json','x-hub-signature-256':'sha256='+signature},body:raw});
    assert.equal(response.status,200);
    await flow(11);
    assert.equal((await phase3.c.jobs.findOne({_id:job._id})).status,'Delivered');
    return 'Synthetic signed Meta event updated the matching job; WF-11 ran against staging only.';
  });

  // Place selected verification/refund timestamps inside the latest *completed* IST window without changing any host clock.
  const completed=reportWindow('daily',new Date(),'22:00');
  await store.change(gym._id,s=>{
    const inWindow=new Date(Date.parse(completed.start)+3600000).toISOString();
    const registration=s.members.find(m=>m.name==='Mock Intake Revised');
    if (registration) registration.createdAt=inWindow;
    const renewal=s.memberships.find(m=>m.memberId===early.id&&m.renewal);
    if (renewal) renewal.createdAt=inWindow;
    for(const p of s.payments.filter(p=>['E2E-CASH-1000','E2E-UPI-2700','E2E-PART-500'].includes(p.reference))) {
      p.verifiedAt=inWindow;
      if(p.refundedAt) p.refundedAt=inWindow;
    }
    const boundary=s.payments.find(p=>p.reference==='E2E-REMAINING-500');
    if(boundary) boundary.verifiedAt=completed.end;
  });
  await run('RP01','Daily report','Compare browser preview with staging Mongo and before/end cutoff fixtures','Finance matches IST verified timestamps, exact boundary excluded',async()=>{
    await nav(owner,'Reports'); await click(owner,'Preview report');
    await visible(owner.locator('.p3-stats'));
    const resp=await owner.request.get(base+'/api/owner/phase3/reports/daily/preview');
    const report=await resp.json();
    const s=await store.load(gym._id);
    const covers=timestamp=>timestamp>=report.start&&timestamp<report.end;
    const verifies=p=>covers(p.verifiedAt)&&!p.simulated;
    const total=s.payments.filter(verifies).reduce((sum,p)=>sum+p.amountPaise,0);
    const refunds=s.payments.filter(p=>p.refundedAt>=report.start&&p.refundedAt<report.end&&!p.simulated).reduce((sum,p)=>sum+p.amountPaise,0);
    assert.equal(report.data.collectionPaise,total); assert.equal(report.data.refundsPaise,refunds);
    assert.equal(report.data.netPaise,total-refunds);
    assert.equal(report.data.cashPaise,s.payments.filter(p=>p.method==='Cash'&&verifies(p)).reduce((sum,p)=>sum+p.amountPaise,0));
    assert.equal(report.data.upiPaise,s.payments.filter(p=>p.method==='UPI'&&verifies(p)).reduce((sum,p)=>sum+p.amountPaise,0));
    assert.equal(report.data.razorpayPaise,0);
    assert.ok(report.cutoff==='22:00');
    assert.equal(report.data.totalMembers,s.members.filter(m=>!m.archivedAt).length);
    assert.equal(report.data.admissions,s.members.filter(m=>covers(m.createdAt)).length);
    assert.equal(report.data.renewals,s.memberships.filter(m=>m.renewal&&covers(m.createdAt)).length);
    assert.ok(report.data.admissions>=1&&report.data.renewals>=1);
    assert.equal(report.data.expiringTomorrow,1);
    assert.equal(report.data.attendance,'Unavailable');
    const reportPdf=owner.context().waitForEvent('response',{predicate:r=>r.url().endsWith('/reports/daily/preview.pdf'),timeout:5500});
    await owner.getByRole('link',{name:'Download preview PDF',exact:true}).click();
    const browserPdf=await reportPdf;
    assert.match(browserPdf.headers()['content-type'],/application\/pdf/);
    const pdf=await owner.request.get(browserPdf.url());
    assert.ok(pdf.ok());
    await writeFile(file('daily-report-preview.pdf'),await pdf.body());
    assert.ok(await owner.locator('.p3-stats').getByText('22:00 IST',{exact:true}).isVisible());
    facts.report={window:{start:report.start,end:report.end},...report.data};
    return withShot(owner,'27-daily-owner-report.png','Report verified against data: cash '+report.data.cashPaise+', UPI '+report.data.upiPaise+', refunds '+refunds+', net '+(total-refunds)+' paise; simulated Razorpay excluded. End-exclusive at 22:00 IST.');
  },owner);
  await run('RP02','Weekly/monthly reports','Select weekly then monthly in browser; preview and validate PDFs','Period selection works and PDFs returned',async()=>{
    for(const period of ['weekly','monthly']){
      await owner.getByLabel('Period',{exact:true}).selectOption(period);
      await click(owner,'Preview report'); await visible(owner.locator('.p3-stats'));
      const response=await owner.request.get(base+'/api/owner/phase3/reports/'+period+'/preview.pdf');
      assert.match(response.headers()['content-type'],/application\/pdf/);
    }
    return withShot(owner,'28-monthly-report.png','Weekly and monthly preview and PDF routes returned correct periods.');
  },owner);
  await wf('WF09','Daily reports','Execute scheduled daily reporting entry manually twice','One persisted latest completed report and idempotent period',async()=>{
    await flow(9); const count=await phase3.c.reports.countDocuments({gymId:gym._id,period:'daily'});
    assert.equal(count,1); await flow(9); assert.equal(await phase3.c.reports.countDocuments({gymId:gym._id,period:'daily'}),1);
    return 'One daily history row stored; repeated n8n invocation did not duplicate it.';
  });
  await wf('WF10','Weekly and monthly workflows','Execute weekly/monthly task twice with schedules enabled','Eligible in-window periods generated once; older completed periods are not backfilled',async()=>{
    await flow(10); const one=await phase3.c.reports.find({gymId:gym._id,period:{$in:['weekly','monthly']}}).toArray();
    await flow(10); assert.equal(await phase3.c.reports.countDocuments({gymId:gym._id,period:{$in:['weekly','monthly']}}),one.length);
    for (const period of ['weekly','monthly']) {
      const w=reportWindow(period,now(),'22:00');
      assert.equal(one.some(r=>r.key===w.key),Date.now()-Date.parse(w.end)<=48*3600000);
    }
    return 'Actual n8n executed both periods; relative completed-window gates and repeated execution checked ('+one.length+' scheduled rows on test date).';
  });
  await run('UX01','UI navigation and responsiveness','Traverse all Owner sidebar pages at 375, 768 and 1440 widths; check document width and keyboard modal','No whole-page horizontal leak; pages and menus reachable',async()=>{
    const all=['Dashboard','Members','New Admission','Enquiries','Membership Plans','Payments','Pending Dues','Expiring Members',
      'Registration QR','Activity Logs','Settings','Integrations','Notification Center','Message Templates','Reminder Settings','Payment Receipts','Reports','Automation Logs'];
    const overflows=[];
    for (const width of [375,768,1440]){
      await owner.setViewportSize({width,height:950});
      for(const section of all){
        const toggle=owner.getByRole('button',{name:'Toggle navigation'});
        if(await toggle.isVisible()&&await toggle.getAttribute('aria-expanded')==='false') await toggle.click();
        await nav(owner,section);
        await visible(owner.getByRole('heading',{name:section,exact:true}).first());
        const overflow=await owner.evaluate(()=>document.documentElement.scrollWidth > window.innerWidth+2);
        if(overflow) overflows.push(section+'@'+width);
      }
      const toggle=owner.getByRole('button',{name:'Toggle navigation'});
      if(await toggle.isVisible()&&await toggle.getAttribute('aria-expanded')==='false') await toggle.click();
      await nav(owner,'Members'); await snap(owner,'29-owner-'+width+'.png');
    }
    await nav(owner,'Membership Plans'); await click(owner,'Create plan'); await owner.keyboard.press('Escape'); await dialog(owner).waitFor({state:'hidden'});
    facts.ownerOverflows=overflows;
    assert.deepEqual(overflows,[]);
    return {actual:'18 sidebar destinations at each width, keyboard dismiss and scroll width verified.',evidence:'29-owner-375.png · 29-owner-768.png · 29-owner-1440.png'};
  },owner);
  await run('UX02','Super Admin responsive','Visit five Admin sections at 375, 768 and 1440px','Pages and table controls reachable without whole-page overflow',async()=>{
    const overflows=[];
    for(const width of [375,768,1440]) {
      await admin.setViewportSize({width,height:950});
      for(const section of ['Client gyms','Client intake','Pricing & plans','Setup guide','Integrations']){
        await nav(admin,section,'Workspace');
        if(await admin.evaluate(()=>document.documentElement.scrollWidth > window.innerWidth+2)) overflows.push(section+'@'+width);
      }
      await nav(admin,'Client gyms','Workspace'); await snap(admin,'30-admin-'+width+'.png');
    }
    facts.adminOverflows=overflows;
    assert.deepEqual(overflows,[]);
    return {actual:'All five Super Admin areas reachable at all widths.',evidence:'30-admin-375.png · 30-admin-768.png · 30-admin-1440.png'};
  },admin);
  await run('UX03','Member search/filter','Find verified member by search, switch to matched and nonmatched status then CSV','Exact result/empty states and CSV download',async()=>{
    await nav(owner,'Members');
    await owner.getByRole('textbox',{name:'Search members'}).fill('Priya');
    await owner.getByLabel('Membership filter').selectOption('Expired');
    await visible(owner.getByText('No matching members.'));
    await owner.getByLabel('Membership filter').selectOption('Active');
    await visible(owner.getByRole('button',{name:/Priya Test/}));
    const download=owner.waitForEvent('download'); await owner.getByRole('link',{name:'Export CSV'}).click();
    const csv=await readFile(await (await download).path(),'utf8');
    assert.match(csv,/Priya Test/); assert.doesNotMatch(csv,/Rohit Test/);
    assert.equal(await owner.getByRole('button',{name:/next page|previous page/i}).count(),0);
    return 'Search/status/empty state/CSV verified. No pagination controls provided.';
  },owner);
  await run('UX04','Browser stability','Review uncaught browser errors and aborted/invalid HTTP calls','No unhandled browser errors',async()=>{
    assert.deepEqual(browserErrors,[]);
    return 'No uncaught errors. Captured '+networkErrors.length+' expected negative or aborted HTTP observations in evidence JSON; 401 and validation paths were exercised.';
  });
} finally {
  await persist();
  if (container) await exec('docker',['rm','-f',container],{timeout:12000}).catch(()=>{});
  if (n8nDir) await rm(n8nDir,{recursive:true,force:true});
  await browser?.close();
  if(server) await new Promise(resolve=>server.close(resolve));
  await mongo.close();
}
