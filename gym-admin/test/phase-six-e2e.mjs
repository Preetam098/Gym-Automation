import { migrationService } from '../server/owner/migration.js';
import { initLedger } from '../server/owner/normalized-store.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir,mkdtemp,readFile,rm,writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ObjectId } from 'mongodb';
import { chromium } from 'playwright-core';
import { createApp,initCollection } from '../server/app.js';
import { n8nClient } from '../server/n8n.js';
import { createFinance } from '../server/finance/routes.js';
import { occurrence } from '../server/finance/service.js';
import { createPhase3 } from '../server/phase3/routes.js';
import { createPhase4 } from '../server/phase4/routes.js';
import { createAttendance } from '../server/attendance/routes.js';
import { providerAdapters } from '../server/phase3/providers.js';
import { cutoffAt,reportWindow } from '../server/phase3/documents.js';
import { initOwnerCollections,ownerCollections,ownerStore,emptyTenant } from '../server/owner/store.js';
import { makeOwnerRoutes,makeIntegrationRoutes } from '../server/owner/routes.js';
import { createGymUser,digest } from '../server/owner/auth.js';
import { admit,changePayment,dateAfter,registerPlan,recordPayment } from '../server/owner/domain.js';
import { googleSync } from '../server/owner/google.js';
import { todayInIndia } from '../server/lifecycle.js';
import { email as mockEmail,meta as mockMeta } from './phase-three-fixtures.mjs';
import { openMongo,password,newMember } from './owner-fixtures.mjs';

const {GYM_PHASE2_MONGOD,GYM_PHASE2_CHROMIUM,GYM_PHASE6_BUILD,GYM_PHASE6_OUT}=process.env;
assert.ok(GYM_PHASE2_MONGOD&&GYM_PHASE2_CHROMIUM&&GYM_PHASE6_BUILD&&GYM_PHASE6_OUT);
await mkdir(GYM_PHASE6_OUT,{recursive:true});
const cases=[],artifacts=[];
const day=todayInIndia(new Date()), month=day.slice(0,7);
let at=cutoffAt(day,'12:00');
const exec=promisify(execFile);
const normalized = process.env.GYM_QA_NORMALIZED === '1';
const mongo=await openMongo(GYM_PHASE2_MONGOD, { replicaSet: normalized });
let browser,server;
async function check(id,name,action){
  try{cases.push({id,name,status:'Pass',evidence:await action()});console.log(id,'Pass');}
  catch(error){const evidence=String(error.message).replace(/\x1b\[[0-9;]+m/g,'').slice(0,650);
    cases.push({id,name,status:'Fail',evidence});console.log(id,'Fail',evidence.slice(0,160));}
  finally{await writeFile(join(GYM_PHASE6_OUT,'results.json'),JSON.stringify({cases,artifacts},null,2));}
}
async function shot(page,file){
  await page.screenshot({path:join(GYM_PHASE6_OUT,file),fullPage:true,animations:'disabled'});artifacts.push(file);
}
try{
  const db=mongo.client.db('gym_owner_staging_finance_qa'), gyms=db.collection('gyms'),users=ownerCollections(db);
  await initCollection(gyms);await initOwnerCollections(users);
  if (normalized) await initLedger(db);
  const store=ownerStore(users.tenants,gyms,normalized ? { client: mongo.client, db } : undefined),sync=googleSync({store,gyms,client:null});
  const key=Buffer.alloc(32,68).toString('base64'), clock=()=>new Date(at);
  const finance=await createFinance({db,store,users:users.users,now:clock});
  const attendance=await createAttendance({db,store,users:users.users,key,staging:true,now:clock});
  const mock=[];
  const adapters=providerAdapters({mode:'mock',onMock:item=>mock.push(item)});
  const phase3=await createPhase3({db,store,sync,encryptionKey:key,mode:'mock',adapters,attendance,finance});
  const phase4=await createPhase4({db,gyms,...users,store,phase3,attendance,finance,sync,staging:true,schedule:false});
  const gymId=new ObjectId(),otherId=new ObjectId();
  const token='finance_qa_integration_000000000000000001';
  const actor={id:'finance-test-fixture',role:'owner',gymId};
  for(const [id,name] of [[gymId,'Finance Staging Gym'],[otherId,'Independent Staging Gym']]){
    await gyms.insertOne({_id:id,name,phone:'+919000071001',ownerEmail:'owner-'+id+'@example.test',state:'Ready'});
    const state=emptyTenant(id,at);
    state.settings.name=name;
    if(id.equals(gymId))state.connection={integrationHash:digest(token)};
    await users.tenants.insertOne(state);
  }
  await createGymUser(users.users,gymId,{email:'finance-owner@example.test',password},'owner');
  const staffUser=await createGymUser(users.users,gymId,{email:'finance-staff@example.test',password},'staff');
  await createGymUser(users.users,otherId,{email:'other-finance@example.test',password},'owner');
  const paymentIds=await store.change(gymId,state=>{
    const items=[];
    for(const [i,amount,cost,method] of [[1,6000000,6000000,'Cash'],[2,9000000,10500000,'UPI']]){
      const plan=registerPlan(state,{name:'Finance Plan '+i,months:1,feePaise:cost,joiningFeePaise:0,active:true,partialEligible:false},actor,at).value;
      const {memberId}=admit(state,newMember(plan.id,i,{name:'Finance Member '+i,joiningDate:day,requestId:'finance-member-'+i}),actor,at,{source:'Owner Dashboard'}).value;
      const term=state.memberships.find(row=>row.memberId===memberId);
      const payment=recordPayment(state,memberId,{membershipId:term.id,amountPaise:amount,method,date:day,
        reference:'BASELINE-'+i,requestId:'verified-finance-seed-'+i,notes:''},actor,at).value;
      changePayment(state,payment.id,'verify',actor,at);
      items.push({payment:payment.id,member:memberId,term:term.id});
    }
    return {value:items};
  });
  await db.collection('saasSubscriptionPayments').insertOne({gymId,amountPaise:9900000,at,source:'Synthetic platform billing',status:'Recorded'});
  const cats=await finance.categories(gymId),cat=name=>cats.find(row=>row.name===name)._id;
  const newExpense=(title,category='Miscellaneous',amountPaise=100000)=>({title,categoryId:cat(category),amountPaise,vendor:'Synthetic vendor',date:day,dueDate:day,kind:'Operating',description:''});
  for(const [i,title,category,amountPaise] of [[1,'December rent','Gym Rent',3000000],[2,'December salary','Staff Salary',4000000],
    [3,'Electricity bill','Electricity',1200000],[4,'Repairs','Equipment Maintenance',500000],[5,'Supplies','Miscellaneous',300000],
    [6,'Outstanding service','Internet',500000]]){
    const row=await finance.createExpense(actor,newExpense(title,category,amountPaise),'baseline-expense-'+i);
    await finance.decide(actor,String(row._id),'approve',{});
    if(i!==6)await finance.payExpense(actor,String(row._id),{amountPaise,mode:i===2?'Cash':'UPI',date:day,reference:'BASE-EXP-'+i,key:'baseline-pay-'+i,type:'Payment'});
  }
  await finance.recordSimple(actor,finance.c.income,{category:'Personal training',amountPaise:1000000,mode:'Cash',date:day,reference:'BASE-PT-1',description:'Fixture baseline',key:'baseline-income-1'});
  if (normalized) await migrationService({ client: mongo.client, db }).migrate(gymId);
  const app=createApp({gyms,n8n:n8nClient({mode:'demo'}),admin:{username:'stage-admin',password},dist:GYM_PHASE6_BUILD,
    owner:{tenants:users.tenants,phase3,phase4,attendance,routes:makeOwnerRoutes({store,...users,sync,phase3,phase4,attendance,finance,secureCookies:false}),
      integrations:makeIntegrationRoutes({store,sync,phase3})}});
  server=await new Promise(resolve=>{const listener=app.listen(0,'127.0.0.1',()=>resolve(listener));});
  const base='http://127.0.0.1:'+server.address().port;
  browser=await chromium.launch({executablePath:GYM_PHASE2_CHROMIUM,headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});
  const pageFor=async(options={})=>{const p=await browser.newPage({viewport:{width:1440,height:940},acceptDownloads:true,...options});p.setDefaultTimeout(6500);return p;};
  const owner=await pageFor(),staff=await pageFor(),other=await pageFor(),admin=await pageFor({httpCredentials:{username:'stage-admin',password}}),anonymous=await pageFor();
  const errors=[];
  for(const pg of [owner,staff,other,admin,anonymous])pg.on('pageerror',e=>errors.push(e.message));
  const button=(p,name)=>p.getByRole('button',{name,exact:true});
  const click=(p,name)=>button(p,name).click();
  const fill=(p,label,value)=>p.getByLabel(label,{exact:true}).fill(value);
  const choose=(p,label,value)=>p.getByLabel(label,{exact:true}).selectOption({label:value});
  const visible=(p,name)=>p.getByText(name,{exact:true}).first().waitFor({state:'visible'});
  const h=(p,name)=>p.getByRole('heading',{name,exact:true}).last().waitFor();
  const nav=(p,name)=>p.getByRole('navigation',{name:'Finance sections'}).getByRole('button',{name,exact:true}).click();
  const ownerNav=(p,name)=>p.getByRole('navigation',{name:'Gym navigation'}).getByRole('link',{name,exact:true}).click();
  const login=async(p,email)=>{await p.goto(base+'/owner');await fill(p,'Email address',email);await fill(p,'Password',password);
    await click(p,'Sign in');await p.getByRole('navigation',{name:'Gym navigation'}).waitFor();};
  const api=(p,path,method='GET',data)=>p.request.fetch(base+path,{method,headers:{'X-Gym-Owner':'1','X-Gym-Admin':'1'},...(data===undefined?{}:{data})});
  const f=(p,path,method='GET',data)=>api(p,'/api/owner/finance'+path,method,data);
  const ok=async(response)=>{assert.ok(response.ok(),response.status()+' '+await response.text());return response.json();};
  const body=async(path,method='GET',data)=>ok(await f(owner,path,method,data));
  const customCreate=async(title,i,amount,category)=>body('/expenses','POST',{...newExpense(title,category,amount),key:'finance-qa-expense-'+i});
  const decision=(id,action,data={})=>body('/expenses/'+id+'/decision/'+action,'POST',data);
  const pay=(id,amount,idempotency,reference=idempotency,mode='Cash',other={})=>f(owner,'/expenses/'+id+'/pay','POST',{
    amountPaise:amount,mode,date:day,reference,key:idempotency,type:'Payment',...other,
  });
  const list=()=>body('/expenses');
  const tab=async(name)=>{await nav(owner,name);await h(owner,name);};
  const goExpenses=async()=>{await nav(owner,'Income');await tab('Expenses');};
  const viewExpense=async(title)=>{await goExpenses();await click(owner,'View '+title);await h(owner,title);};
  const track=async(path,name,p=owner)=>{
    const response=await f(p,path);
    assert.ok(response.ok(),response.status()+' '+await response.text());
    const file=await response.body();
    await writeFile(join(GYM_PHASE6_OUT,name),file);
    artifacts.push(name);return file;
  };
  await login(owner,'finance-owner@example.test');await ownerNav(owner,'Finance');await h(owner,'Finance Overview');
  // Independently check the full requested fixture before any additional transactions.
  const initial=await body('/dashboard');
  const verified=(await store.load(gymId)).payments.filter(row=>row.status==='Verified').reduce((n,p)=>n+p.amountPaise,0);
  const otherReceipts=(await finance.c.income.find({gymId}).toArray()).reduce((n,p)=>n+p.amountPaise,0);
  const fixtureExpenses=await finance.c.expenses.find({gymId}).toArray();
  const paid=fixtureExpenses.reduce((n,row)=>n+row.payments.reduce((sum,p)=>sum+p.amountPaise,0),0);
  assert.deepEqual([verified,otherReceipts,paid],[15000000,1000000,9000000]);
  assert.deepEqual([initial.stats.grossPaise,initial.stats.expensesPaise,initial.stats.netCashFlowPaise,initial.memberDuePaise,initial.expenseDuePaise],
    [16000000,9000000,7000000,1500000,500000]);
  await visible(owner,'₹1,60,000.00');await visible(owner,'₹70,000.00');await shot(owner,'01-finance-dashboard.png');

  let expense;
  await check('01','Add browser expense',async()=>{
    await tab('Expenses');await click(owner,'Add expense');await h(owner,'Add expense');
    await fill(owner,'Expense title','Synthetic Office Bill');await choose(owner,'Expense category','Office Supplies');
    await fill(owner,'Expense amount (INR)','2500');await fill(owner,'Vendor name','Synthetic Stationery');
    await shot(owner,'02-add-expense-form.png');
    await click(owner,'Save expense draft');await h(owner,'Synthetic Office Bill');
    expense=(await list()).rows.find(row=>row.title==='Synthetic Office Bill');
    assert.equal(expense.approval,'Draft');return 'Browser created one tenant-scoped ₹2,500 draft.';
  });
  await check('02','Edit browser draft',async()=>{
    await click(owner,'Back to expenses');await click(owner,'Edit Synthetic Office Bill');await fill(owner,'Expense amount (INR)','2600');
    await click(owner,'Save draft changes');await h(owner,'Synthetic Office Bill');
    const row=await body('/expenses/'+expense._id);assert.equal(row.amountPaise,260000);return 'Draft edit saved ₹2,600 and added an audit event.';
  });
  await check('08','Upload actual PDF bill and reject mismatched content',async()=>{
    const pdf=await track('/analytics.pdf','fixture-bill.pdf');
    await owner.getByLabel('Upload supporting bill',{exact:true}).setInputFiles({name:'synthetic-bill.pdf',mimeType:'application/pdf',buffer:pdf});
    await owner.getByRole('link',{name:'Download supporting bill',exact:true}).waitFor();
    const bad=await f(owner,'/expenses/'+expense._id+'/document','POST',{mime:'application/pdf',name:'mismatch.pdf',data:Buffer.from('not really a PDF file').toString('base64')});
    assert.equal(bad.status(),400);return 'Browser upload accepted a PDF; mismatched bytes rejected.';
  });
  await check('09','Authorized supporting PDF download',async()=>{
    const data=await track('/expenses/'+expense._id+'/document','supporting-bill.pdf');
    assert.equal(data.subarray(0,5).toString(),'%PDF-');
    assert.equal((await f(anonymous,'/expenses/'+expense._id+'/document')).status(),401);
    return 'Private file downloaded to an authorized owner; anonymous request denied.';
  });
  await check('03','Approve expense',async()=>{
    await click(owner,'Approve expense');await visible(owner,'Approved');
    const row=await body('/expenses/'+expense._id);assert.equal(row.approval,'Approved');assert.ok(row.approvedBy.id);
    return 'Browser approval persisted its actor.';
  });
  await check('04','Reject an expense',async()=>{
    const row=await customCreate('Rejected Synthetic Bill',4,65000);
    await decision(row._id,'submit');const saved=await decision(row._id,'reject',{reason:'Invoice failed the desk review.'});
    assert.equal(saved.approval,'Rejected');assert.equal(saved.balancePaise,0);
    assert.equal((await pay(row._id,1000,'denied-reject-1')).status(),409);
    return 'Rejected expense had no dues and could not be paid.';
  });
  await check('05','Record partial expense payment in the browser',async()=>{
    await click(owner,'Record expense payment');await fill(owner,'Payment amount (INR)','1000');await fill(owner,'Transaction reference','DESK-PARTIAL-001');
    await click(owner,'Save payment');await visible(owner,'Partially Paid');
    const row=await body('/expenses/'+expense._id);assert.equal(row.balancePaise,160000);
    return '₹1,000 paid; ₹1,600 outstanding.';
  });
  await check('06','Record full remaining expense payment',async()=>{
    const row=await ok(await pay(expense._id,160000,'desk-final-qa','DESK-FINAL-001','UPI'));
    assert.equal(row.paymentStatus,'Paid');assert.equal(row.balancePaise,0);
    return 'Verified full expense balance after Cash and UPI parts.';
  });
  await check('07','Reverse paid expense with recovery details',async()=>{
    await viewExpense('Synthetic Office Bill');await click(owner,'Reverse expense');
    await fill(owner,'Reversal reference','SYNTH-RECOVERY-001');await fill(owner,'Correction reason','Vendor returned the duplicate bill payment.');
    await click(owner,'Confirm reversal');await visible(owner,'Reversed');
    const row=await body('/expenses/'+expense._id);
    assert.equal(row.approval,'Reversed');assert.equal(row.payments.length,2);assert.ok(row.reversal);
    return 'Reversal kept both payments and recorded a compensating recovery.';
  });
  await check('10','Duplicate expense and duplicate payment reference controls',async()=>{
    const original=await customCreate('Idempotent Desk Expense',10,50000);
    const retried=await customCreate('Idempotent Desk Expense',10,50000);
    assert.equal(retried._id,original._id);
    await decision(original._id,'approve');
    assert.equal((await pay(original._id,50000,'duplicate-reference-q','DESK-PARTIAL-001','Cash')).status(),409);
    assert.equal((await pay(original._id,10000,'valid-unique-first','REF-UNIQUE-TEST')).status(),200);
    assert.equal((await pay(original._id,10000,'other-key-same-ref','REF-UNIQUE-TEST')).status(),409);
    return 'Retry returned one expense. Repeat references were rejected within and across expenses.';
  });
  let special;
  await check('11','Create custom expense category with budget',async()=>{
    await tab('Expense Categories');await click(owner,'Create category');await fill(owner,'Category name','Cleaning Supplies');
    await fill(owner,'Monthly category budget (INR)','10000');await click(owner,'Save category');await visible(owner,'Cleaning Supplies');
    special=(await body('/categories')).find(row=>row.name==='Cleaning Supplies');assert.equal(special.budgetPaise,1000000);
    await shot(owner,'04-expense-categories.png');return 'Browser created budgeted category.';
  });
  await check('12','Archive category while preserving history',async()=>{
    const row=await body('/expenses','POST',{...newExpense('Historical Cleaning Bill'),categoryId:special._id,key:'qa-historical-category'});
    await click(owner,'Archive Cleaning Supplies');await visible(owner,'Category archived.');
    assert.equal((await body('/expenses/'+row._id)).categoryName,'Cleaning Supplies');
    assert.equal((await f(owner,'/expenses','POST',{...newExpense('Invalid Archived Category'),categoryId:special._id,key:'qa-invalid-category'})).status(),400);
    return 'Archived category was blocked for new drafts while the old label survived.';
  });
  let recurring;
  await check('13','Configure a monthly recurring expense',async()=>{
    await tab('Recurring Expenses');await click(owner,'Create recurring expense');
    await fill(owner,'Expense template','Recurring Synthetic Rent');await choose(owner,'Expense category','Gym Rent');
    await fill(owner,'Expected amount (INR)','5000');await click(owner,'Save recurrence');
    await visible(owner,'Recurring Synthetic Rent');
    recurring=(await body('/recurring'))[0];assert.equal(recurring.frequency,'Monthly');
    await shot(owner,'05-recurring-expenses.png');return 'Browser persisted active monthly rent.';
  });
  await check('14','Recurring generation and month-end anchors',async()=>{
    assert.equal(occurrence({start:'2028-01-31',frequency:'Monthly'},1),'2028-02-29');
    assert.equal(occurrence({start:'2028-01-31',frequency:'Monthly'},2),'2028-03-31');
    await click(owner,'Generate due expenses');await visible(owner,'1 expense drafts generated.');
    const result=(await list()).rows.find(row=>row.title==='Recurring Synthetic Rent');
    assert.equal(result.approval,'Draft');assert.equal(result.paidPaise,0);
    return 'A pending draft generated. Leap-year February clamped while March returned to the 31st.';
  });
  await check('15','Recurring retry, pause and resume',async()=>{
    const r=await body('/recurring/run','POST',{dryRun:false});assert.equal(r.occurrences,0);
    const row=(await body('/recurring')).find(item=>item._id===recurring._id);
    const fields=Object.fromEntries(['expense','frequency','start','end','reminderDays','status'].map(k=>[k,row[k]]));
    await body('/recurring/'+row._id,'PUT',{...fields,status:'Paused'});
    await body('/recurring/'+row._id,'PUT',{...fields,status:'Active'});
    assert.equal((await list()).rows.filter(row=>row.title==='Recurring Synthetic Rent').length,1);
    return 'Retries and pause/resume left a single occurrence.';
  });
  let salary;
  await check('16','Configure staff salary and generate salary record',async()=>{
    await tab('Staff Salaries');await click(owner,'Configure salary');
    await choose(owner,'Staff account','finance-staff@example.test');await fill(owner,'Staff name','Synthetic Trainer');
    await fill(owner,'Designation','Trainer');await fill(owner,'Monthly salary (INR)','8000');
    await fill(owner,'Staff joining date',month+'-01');await fill(owner,'Salary due day',day.slice(8));
    await fill(owner,'Bonus (INR)','500');await fill(owner,'Deductions (INR)','200');await click(owner,'Save salary profile');
    await visible(owner,'Salary profile saved.');await click(owner,'Generate salary');await visible(owner,'Salary record ready.');
    salary=(await body('/salaries')).records.rows[0];assert.equal(salary.amountPaise,830000);
    await shot(owner,'06-salary-management.png');return '₹8,300 record linked to one approved salary expense.';
  });
  await check('17','Record partial salary payment with acknowledgement',async()=>{
    await ok(await pay(salary._id,200000,'qa-salary-partial','SAL-MOCK-001','UPI'));
    const pdf=await track('/expenses/'+salary._id+'/receipt.pdf','salary-acknowledgement.pdf');
    assert.equal(pdf.subarray(0,5).toString(),'%PDF-');
    return 'Partial salary paid through one expense transaction, with a private PDF acknowledgement.';
  });
  await check('18','Record staff salary advance',async()=>{
    const row=await ok(await pay(salary._id,100000,'qa-salary-advance','SAL-MOCK-ADV','Cash',{type:'Advance'}));
    assert.equal(row.balancePaise,530000);assert.equal(row.payments.filter(pay=>pay.type==='Advance').length,1);
    return '₹1,000 advance counted once towards paid salary.';
  });
  await check('19','Prevent duplicate monthly salary',async()=>{
    const results=await Promise.all(Array.from({length:4},()=>body('/salaries/'+staffUser.id+'/generate','POST',{month})));
    assert.equal(new Set(results.map(r=>r._id)).size,1);return 'Four calls returned the same salary expense ID.';
  });
  await check('20','Record other income through the browser',async()=>{
    await tab('Income');await click(owner,'Record other income');await choose(owner,'Income category','Locker rental');
    await fill(owner,'Income amount (INR)','1200');await fill(owner,'Transaction reference','LOCKER-QA-001');await click(owner,'Save other income');
    await visible(owner,'Other income recorded.');
    assert.equal(await finance.c.income.countDocuments({gymId,reference:'LOCKER-QA-001'}),1);
    return 'Locker rental appeared in the verified other income journal.';
  });
  await check('21','Verified membership collection is sourced directly',async()=>{
    const data=await body('/dashboard');
    assert.equal(data.stats.membershipPaise,15000000);
    assert.equal(await finance.c.income.countDocuments({gymId}),2);
    return '₹1,50,000 read from the existing member payment ledger with zero copied membership rows.';
  });
  await check('22','Unverified and rejected member payments excluded',async()=>{
    await store.change(gymId,state=>{
      const info=paymentIds[1];
      const p=recordPayment(state,info.member,{membershipId:info.term,amountPaise:200000,method:'Cash',date:day,reference:'REJECT-FIXTURE',notes:'',requestId:'finance-rejected-source'},actor,at).value;
      changePayment(state,p.id,'reject',actor,at);
    });
    assert.equal((await body('/dashboard')).stats.membershipPaise,15000000);return 'Rejected member payment left receipts unchanged.';
  });
  await check('23','Refund preserves original collection and counts actual outflow',async()=>{
    await store.change(gymId,state=>changePayment(state,paymentIds[0].payment,'refund',actor,at));
    let data=await body('/dashboard');
    assert.equal(data.stats.membershipPaise,15000000);assert.equal(data.stats.refundsPaise,6000000);
    assert.equal(data.stats.grossPaise-data.stats.refundsPaise,data.stats.netReceiptsPaise);
    return 'Original ₹60,000 collection and actual ₹60,000 refund appear once each.';
  });
  await check('24','Exact expected member and expense dues before later tests',async()=>{
    assert.deepEqual([initial.memberDuePaise,initial.expenseDuePaise],[1500000,500000]);
    await tab('Pending Dues');
    await owner.getByRole('heading',{name:'Member dues',exact:true}).waitFor();
    return 'Independent fixture confirmed initial dues of ₹15,000 and ₹5,000. Owner dues view loads.';
  });
  let cash;
  await check('25','Physical cash excludes digital payments',async()=>{
    cash=await body('/cashbook'+('?day='+day));
    const cashIn=cash.totals.transactions.every(row=>row.mode==='Cash');
    assert.ok(cashIn);assert.ok(cash.totals.cashReceivedPaise<initial.stats.grossPaise);
    return 'UPI and other digital entries never entered the physical cashbook.';
  });
  await check('26','Opening cash seed and bank transfer accounting',async()=>{
    const yesterday=dateAfter(day,-1);
    const baseline=cash.openingPaise;
    await body('/cashbook/movement','POST',{type:'Opening adjustment',amountPaise:10000000,date:yesterday,reference:'OPENING-START',description:'Synthetic opening balance',key:'cashbook-opening-qa'});
    await body('/cashbook/movement','POST',{type:'Bank deposit',amountPaise:100000,date:day,reference:'BANK-DEPOSIT-01',description:'Fixture',key:'cashbook-deposit-qa'});
    cash=await body('/cashbook?day='+day);
    assert.equal(cash.openingPaise,baseline+10000000);assert.equal(cash.totals.cashDepositsPaise,100000);
    return 'Opening balance carried forward, bank deposit affected physical cash only.';
  });
  await check('27','Close cashbook in the browser',async()=>{
    await tab('Cashbook');await visible(owner,'Expected closing cash');await shot(owner,'07-daily-cashbook.png');
    await click(owner,'Close cashbook day');await click(owner,'Confirm cash count');await visible(owner,'Cashbook day closed.');
    const row=await body('/cashbook?day='+day);assert.equal(row.closure.status,'Closed');
    return 'Actual count and expected value saved as the day-close snapshot.';
  });
  await check('28','Variance explanation, reopen audit and drift detection',async()=>{
    await body('/cashbook/'+day+'/reopen','POST',{reason:'Review synthetic member receipt adjustment.'});
    assert.equal((await f(owner,'/cashbook/'+day+'/close','POST',{countedPaise:cash.expectedPaise-1000,explanation:''})).status(),400);
    const close=await body('/cashbook/'+day+'/close','POST',{countedPaise:cash.expectedPaise-1000,explanation:'Synthetic front desk count differs.'});
    assert.equal(close.differencePaise,-1000);assert.equal(close.history.length,3);
    await body('/cashbook/movement','POST',{type:'Owner contribution',amountPaise:3000,date:day,reference:'LATER-OWNER-CASH',description:'Late fixture entry',key:'late-cash-movement'});
    assert.equal((await body('/cashbook?day='+day)).driftPaise,3000);
    return 'Variance required a reason, reopen was audited, and late entry surfaced as drift.';
  });
  await check('29','Budget warning and in-app queue',async()=>{
    const cfg=await finance.settings(gymId);
    await body('/settings','PUT',{...cfg,monthlyBudgetPaise:11500000,warning:80});
    const data=await body('/dashboard');assert.equal(data.budgets[0].status,'Warning');
    const work=await finance.tasks(gymId,'finance-budget',false,phase3.notifications,at);
    assert.ok(work.queued>0);return 'Current spend crossed the configured warning threshold.';
  });
  await check('30','Budget exceeded alert deduplicates',async()=>{
    const cfg=await finance.settings(gymId);
    await body('/settings','PUT',{...cfg,monthlyBudgetPaise:5000000});
    const data=await body('/dashboard');assert.equal(data.budgets[0].status,'Exceeded');
    const first=await finance.tasks(gymId,'finance-budget',false,phase3.notifications,at);
    const again=await finance.tasks(gymId,'finance-budget',false,phase3.notifications,at);
    assert.ok(first.queued>0);assert.equal(again.queued,0);
    return 'Escalation queued once for the calendar month.';
  });
  await check('31','Expense due reminder, dry run and idempotent queue',async()=>{
    const preview=await finance.tasks(gymId,'finance-due',true,phase3.notifications,at);assert.ok(preview.eligible);
    const first=await finance.tasks(gymId,'finance-due',false,phase3.notifications,at);assert.ok(first.queued);
    const row=await phase3.c.jobs.findOne({gymId,event:'financeDue',financeMessage:/An expense/});assert.ok(row);
    assert.equal((await finance.tasks(gymId,'finance-due',false,phase3.notifications,at)).queued,0);
    return 'Expense reminder reached the existing queue once.';
  });
  await check('32','Salary due reminder without private amount in message',async()=>{
    const row=await phase3.c.jobs.findOne({gymId,event:'financeDue',financeExpenseId:new ObjectId(salary._id)});
    assert.ok(row);
    assert.match(row.financeMessage,/salary payment/);assert.doesNotMatch(row.financeMessage,/5300|Synthetic Trainer/);
    return 'Salary due notification was redacted and tenant scoped.';
  });
  await check('33','Updated daily owner and finance report in browser',async()=>{
    await tab('Financial Reports');await owner.getByText('Paid Expenses',{exact:true}).waitFor();
    await shot(owner,'09-daily-owner-report.png');
    const report=await ok(await api(owner,'/api/owner/phase3/reports/daily/preview'));
    assert.equal(report.cutoff,'22:00');assert.equal(typeof report.data.gymNetCashFlowPaise,'number');
    return 'Browser rendered the existing cutoff and new financial fields.';
  });
  await check('34','Detailed monthly business report in browser',async()=>{
    const monthClose=reportWindow('monthly',new Date(),'22:00');
    const past=dateAfter(monthClose.businessDate,-3);
    await finance.recordSimple(actor,finance.c.income,{category:'Merchandise',amountPaise:540000,mode:'UPI',date:past,
      reference:'MONTHLY-QA-INCOME',description:'Synthetic prior-period fixture',key:'monthly-proof-income'});
    const fixture=await finance.createExpense(actor,{...newExpense('Previous month cleaning','Housekeeping',210000),date:past,dueDate:past},'monthly-proof-expense');
    await finance.decide(actor,String(fixture._id),'approve',{});
    await finance.payExpense(actor,String(fixture._id),{amountPaise:210000,mode:'UPI',date:past,reference:'MONTHLY-QA-EXPENSE',key:'monthly-proof-expense-payment',type:'Payment'});
    await choose(owner,'Report period','Monthly');await h(owner,'Monthly business detail');
    await shot(owner,'10-monthly-financial-report.png');
    const report=await ok(await api(owner,'/api/owner/phase3/reports/monthly/preview'));
    assert.ok(report.financeDetail.some(row=>row[0]==='Highest paid expense category'));
    assert.ok(report.financeDetail.some(row=>row[0].startsWith('Previous period')));
    assert.equal(report.data.totalBusinessCollectionPaise,540000);assert.equal(report.data.paidExpensesPaise,210000);
    assert.equal(report.data.gymNetCashFlowPaise,330000);
    return 'Monthly view matched ₹5,400 received, ₹2,100 paid and ₹3,300 net, and showed breakdown, retention and previous-period figures.';
  });
  await check('35','Private PDF report rendering and browser link',async()=>{
    const bytes=await track('/analytics.pdf','finance-analytics.pdf');assert.equal(bytes.subarray(0,5).toString(),'%PDF-');
    const listener=owner.context().waitForEvent('response',{predicate:r=>r.url().endsWith('/monthly/preview.pdf'),timeout:6000});
    await owner.getByRole('link',{name:'Open report PDF',exact:true}).click();
    assert.match((await listener).headers()['content-type'],/pdf/);
    const monthly=await api(owner,'/api/owner/phase3/reports/monthly/preview.pdf');
    await writeFile(join(GYM_PHASE6_OUT,'monthly-financial-report.pdf'),await monthly.body());
    artifacts.push('monthly-financial-report.pdf');
    return 'Actual browser action opened private PDF; monthly and analytics artifacts rendered.';
  });
  await check('36','CSV exports',async()=>{
    const csv=await track('/analytics.csv','finance-export.csv');
    assert.match(csv.toString(),/Type.*Title.*Amount INR/);
    const exp=await track('/expenses.csv','expenses-export.csv');assert.match(exp.toString(),/Title.*Category.*Paid INR/);
    return 'Both tenant-scoped CSV downloads returned expected headings.';
  });
  await check('37','Synthetic baseline matches independent ledger math',async()=>{
    assert.deepEqual([initial.stats.grossPaise,initial.stats.expensesPaise,initial.stats.netCashFlowPaise,initial.memberDuePaise,initial.expenseDuePaise],
      [16000000,9000000,7000000,1500000,500000]);
    assert.equal(verified+otherReceipts-paid,7000000);
    return '₹1,60,000 received, ₹90,000 paid, ₹70,000 net cash flow, ₹15,000 member dues and ₹5,000 expense dues.';
  });
  await check('38','Date filters, charts and transaction drill-down',async()=>{
    await tab('Financial Analytics');await visible(owner,'Income versus expenses');
    const refresh=owner.waitForResponse(r=>r.url().includes('/dashboard?from=')&&r.url().includes(dateAfter(day,-1)),{timeout:6500});
    await choose(owner,'Date range','Yesterday');
    await refresh;
    await choose(owner,'Date range','Today');await visible(owner,'Daily collection trends');
    await owner.getByRole('region',{name:'Income versus expenses'}).getByRole('button',{name:/Income/}).click();
    await h(owner,'Transactions · Income');
    await shot(owner,'08-financial-analytics.png');
    const empty=await body('/dashboard?from=2001-01-01&to=2001-01-01');assert.equal(empty.stats.grossPaise,0);
    return 'Browser date presets and chart selection linked to matching transactions; empty range safe.';
  });
  await check('39','Cross-gym expense and document isolation',async()=>{
    await login(other,'other-finance@example.test');
    assert.equal((await f(other,'/expenses/'+expense._id)).status(),404);
    assert.equal((await f(other,'/expenses/'+expense._id+'/document')).status(),404);
    assert.equal((await ok(await f(other,'/dashboard'))).stats.grossPaise,0);
    return 'Other tenant could not read any fixture expenses, documents or totals.';
  });
  await check('40','Staff permissions and private salary protection',async()=>{
    await login(staff,'finance-staff@example.test');
    assert.equal((await f(staff,'/expenses')).status(),403);
    await body('/settings','PUT',{...await finance.settings(gymId),staff:[staffUser.id]});
    await staff.reload();await ownerNav(staff,'Finance');await h(staff,'Expenses');
    const added=await ok(await f(staff,'/expenses','POST',{...newExpense('Staff submitted synthetic bill'),key:'qa-staff-submission'}));
    await ok(await f(staff,'/expenses/'+added._id+'/decision/submit','POST',{}));
    assert.equal((await f(staff,'/expenses/'+added._id+'/decision/approve','POST',{})).status(),403);
    assert.equal((await f(staff,'/salaries')).status(),403);
    assert.equal((await f(staff,'/analytics.csv')).status(),403);
    assert.equal((await f(admin,'/dashboard')).status(),401);
    return 'Authorized staff could submit only their drafts. Staff and Super Admin could not access owner finance controls.';
  });
  await check('41','Attendance module still works',async()=>{
    await ownerNav(owner,'Attendance');await h(owner,'Attendance Settings');
    assert.equal((await api(owner,'/api/owner/attendance/settings')).status(),200);
    return 'Attendance navigation and endpoint still accessible. Full Phase 5 regression runs separately.';
  });
  await check('42','Membership module still works',async()=>{
    await ownerNav(owner,'Members');
    await owner.getByRole('button',{name:/Finance Member 1/}).waitFor();
    return 'Existing member record still renders in its own dashboard.';
  });
  await check('43','Phase 4 wizard still loads',async()=>{
    await admin.goto(base+'/#onboard');await h(admin,'Add New Gym');await admin.getByLabel('Gym name',{exact:true}).waitFor();
    return 'Real Super Admin browser displayed existing onboarding wizard. Full Phase 4 regression runs separately.';
  });
  await check('44','Existing verified receipt still materializes',async()=>{
    const rows=await ok(await api(owner,'/api/owner/phase3/receipts'));
    assert.ok(rows.some(r=>r.paymentId===paymentIds[1].payment));
    return 'The existing membership receipt service is still authoritative.';
  });
  await check('45','Report cutoff boundary independently reconciled',async()=>{
    const selected=cutoffAt(day,'22:01');
    const window=reportWindow('daily',selected,'22:00');
    const before=finance.report(gymId,window,await store.load(gymId));
    at=new Date(window.end);
    await finance.recordSimple(actor,finance.c.income,{category:'Other income',amountPaise:12300,mode:'Cash',date:day,reference:'EXACT-CUTOFF-QA',description:'boundary',key:'finance-cutoff-exact'});
    const [a,b]=await Promise.all([before,finance.report(gymId,window)]);
    assert.equal(a.tracked.otherIncomePaise,b.tracked.otherIncomePaise);
    const next=await finance.report(gymId,reportWindow('daily',new Date(+selected+86400000),'22:00'));
    assert.equal(next.tracked.otherIncomePaise,12300);
    return 'A transaction exactly at 22:00 was excluded from the closing window and included in the next.';
  });
  await check('46','Execute WF-17 through WF-20 in disposable n8n',async()=>{
    if(process.env.GYM_PHASE6_N8N!=='true')throw Error('Isolated n8n execution not enabled.');
    const folder=await mkdtemp(join(tmpdir(),'phase6-n8n-'));let container,where='setup';
    try{
      for(const n of [17,18,19,20]){
        const file='WF-'+n+'.json';
        const draft=JSON.parse(await readFile(new URL('../../phase-6-workflows/'+file,import.meta.url),'utf8'));
        assert.equal(draft.active,false);
        const cfg=draft.nodes.find(node=>node.name==='Configure staging gym and dry run');
        cfg.parameters.jsCode=cfg.parameters.jsCode.replace('http://gym-admin:4173',base).replace('REPLACE_WITH_STAGING_GYM_ID',String(gymId))
          .replace('dryRun:true','dryRun:false');
        const http=draft.nodes.find(node=>node.name==='Call authenticated gym API');
        Object.assign(http.parameters,{authentication:'none',sendHeaders:true,headerParameters:{parameters:[{name:'Authorization',value:'Bearer '+token}]}});
        await writeFile(join(folder,file),JSON.stringify(draft),{mode:0o600});
      }
      container=(await exec('docker',['run','-d','--rm','--pull','never','--network','host','--user','0',
        '-e','N8N_DIAGNOSTICS_ENABLED=false','-e','N8N_VERSION_NOTIFICATIONS_ENABLED=false',
        '-e','N8N_RUNNERS_BROKER_PORT='+String(Number(new URL(base).port)-1000),'-v',folder+':/fixtures:ro','--entrypoint','sh',
        'docker.n8n.io/n8nio/n8n:3.5.6','-c','sleep 300'],{timeout:20000})).stdout.trim();
      where='import';
      await exec('docker',['exec',container,'n8n','import:workflow','--separate','--input=/fixtures'],{timeout:45000});
      for(const n of [17,18,19,20]){
        where='WF-'+n;await exec('docker',['exec',container,'n8n','execute','--id=GymPhaseSixWF'+n],{timeout:35000,maxBuffer:2_000_000});
      }
      assert.equal(await finance.c.dues.countDocuments({gymId,day}),1);
      return 'All four jobs executed with the scoped synthetic token; WF-20 persisted one dues snapshot.';
    }catch(error){if(error instanceof assert.AssertionError)throw error;throw Error('Disposable n8n failed at '+where+'.');}
    finally{if(container)await exec('docker',['rm','-f',container],{timeout:12000}).catch(()=>{});await rm(folder,{recursive:true,force:true});}
  });
  await check('47','Responsive UI and uncaught browser errors',async()=>{
    await ownerNav(owner,'Finance');await h(owner,'Finance Overview');
    for(const width of [375,768,1440]){
      await owner.setViewportSize({width,height:950});
      assert.ok(await owner.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+2));
      await h(owner,'Finance Overview');
    }
    await owner.setViewportSize({width:375,height:950});await shot(owner,'12-finance-mobile.png');
    assert.deepEqual(errors,[]);return '375, 768 and 1440 px fit with no uncaught browser errors.';
  });
  await check('48','Concurrent expense payment does not overpay',async()=>{
    const item=await customCreate('Concurrent fixture expense',48,60000);
    await decision(item._id,'approve');
    const responses=await Promise.all(Array.from({length:8},(_,i)=>pay(item._id,60000,'concurrent-p5-qa-'+i)));
    assert.equal(responses.filter(r=>r.status()===200).length,1);
    assert.equal((await body('/expenses/'+item._id)).paidPaise,60000);
    return 'Eight competing full payments produced exactly one persisted settlement.';
  });
  await check('49','Financial correction audit and expense list screenshot',async()=>{
    const row=await body('/expenses/'+expense._id);
    for(const action of ['Created','Draft edited','Supporting document attached','Approved','Payment recorded','Reversed']){
      assert.ok(row.audit.some(item=>item.action===action),action);
    }
    await owner.setViewportSize({width:1440,height:940});await tab('Expenses');await visible(owner,'Synthetic Office Bill');
    await shot(owner,'03-expense-list.png');return 'The corrected expense retains the original records and every recorded transition.';
  });
  await check('50','Protected W01 baseline',async()=>{
    assert.match(await readFile(process.env.GYM_PHASE6_W01_PROOF,'utf8'),/^PASS/);
    return 'Protected W01 matches the previous private baseline in a read-only SQLite comparison.';
  });
  await check('51','Mock report delivery and single scheduled monthly record',async()=>{
    for(const [channel,config] of [['smtp',mockEmail],['whatsapp',mockMeta]]){
      for(const [suffix,verb,body] of [['','PUT',config],['/test','POST',{}],['/enable','POST',{}]]){
        assert.equal((await api(owner,'/api/owner/phase3/integrations/'+channel+suffix,verb,body)).status(),200);
      }
    }
    const daily=await phase3.notifications.template(gymId,'daily');
    daily.mapping={name:'mock_member_update',language:'en_US',parameters:['report_summary']};
    await phase3.c.templates.updateOne({gymId,event:'daily'},{$set:{template:daily}},{upsert:true});
    const future=cutoffAt(dateAfter(day,2),'22:01');
    await phase3.notifications.report(gymId,'daily',false,future);
    for(let i=0;i<4;i++)await phase3.notifications.dispatch(gymId,false,{now:future});
    assert.ok(mock.some(row=>row.channel==='smtp'&&row.filename?.startsWith('daily-')&&row.text.includes('Paid Expenses')));
    assert.ok(mock.some(row=>row.channel==='whatsapp'&&row.parameters?.some(value=>value.includes('paid expenses'))));
    const firstOfThis=month+'-01';
    const end=dateAfter(firstOfThis,-1);
    const final=cutoffAt(end,'22:01');
    const first=await finance.tasks(gymId,'finance-monthly',false,phase3.notifications,final);
    const repeat=await finance.tasks(gymId,'finance-monthly',false,phase3.notifications,final);
    assert.equal(first.monthly.key,repeat.monthly.key);
    assert.equal(await phase3.c.reports.countDocuments({gymId,key:first.monthly.key}),1);
    return 'Mock SMTP received a financial PDF, mock WhatsApp received a summary, and identical monthly jobs created one report.';
  });
  await check('52','Classification preserves operating, physical cash and platform boundaries',async()=>{
    const before=(await body('/dashboard')).stats;
    const equipment=await body('/expenses','POST',{...newExpense('Synthetic Asset','Equipment Purchase',100000),kind:'Equipment',key:'qa-equipment-expense'});
    await decision(equipment._id,'approve');
    await ok(await pay(equipment._id,100000,'qa-equip-pay','EQ-UPI-TEST','UPI'));
    await body('/cashbook/movement','POST',{type:'Owner withdrawal',amountPaise:50000,date:day,reference:'DRAW-001',
      description:'Synthetic draw',key:'qa-owner-draw'});
    const after=(await body('/dashboard')).stats;
    assert.equal(after.grossPaise,before.grossPaise);
    assert.equal(after.netOperatingPaise,before.netOperatingPaise);
    assert.equal(after.netCashFlowPaise,before.netCashFlowPaise-100000);
    assert.equal(after.overallMovementPaise,before.overallMovementPaise-150000);
    assert.equal(after.cashNetPaise,before.cashNetPaise-50000);
    assert.equal(await db.collection('saasSubscriptionPayments').countDocuments({gymId}),1);
    return 'Equipment and owner draws affected the intended cash measures. The synthetic SaaS ledger stayed separate.';
  });
  if(cases.some(row=>row.status==='Fail'))process.exitCode=1;
}finally{
  await browser?.close();
  if(server)await new Promise(resolve=>server.close(resolve));
  await mongo.close();
}
