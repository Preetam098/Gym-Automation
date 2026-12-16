import { headOnly } from '../owner/scopes.js';
import express from 'express';
import { ObjectId } from 'mongodb';
import { z } from 'zod';
import { HttpError } from '../n8n.js';
import { digest } from '../owner/auth.js';
import { parse,dateAfter } from '../owner/domain.js';
import { todayInIndia } from '../lifecycle.js';
import { inr,renderPdf } from '../phase3/documents.js';
import { assertOwner,categoryInput,dateRange,expenseInput,financeService,incomeInput,keyInput,money,movementInput,
  objectId,paymentInput,salaryInput,scheduleInput,settingsInput } from './service.js';
import { financeProjection } from './projection.js';

const reason=z.string().trim().min(5).max(240);
const date=z.iso.date().refine(value=>value>='2000-01-01'&&value<='2098-12-31');
const ref=z.string().trim().min(1).max(100);
const reverse=z.strictObject({date,reference:ref,reason});
const safeCsv=value=>{
  const text=String(value??'');
  return '"'+(/^[\s]*[=+@-]|^[\t\r\n]/.test(text)?"'"+text:text).replaceAll('"','""')+'"';
};
const table=(rows)=>rows.map(row=>row.map(safeCsv).join(',')).join('\r\n');
const downloadPdf=(res,name,bytes)=>res.set({'Content-Type':'application/pdf','X-Content-Type-Options':'nosniff',
  'Content-Disposition':'inline; filename="'+name+'.pdf"','Cache-Control':'no-store'}).send(bytes);
const formatDate=value=>new Intl.DateTimeFormat('en-IN',{dateStyle:'medium',timeStyle:'short',timeZone:'Asia/Kolkata'}).format(new Date(value));
const fieldsForSummary=stats=>[
  ['Verified member payments',inr(stats.membershipPaise)],['Other received income',inr(stats.otherIncomePaise)],
  ['Gross collections',inr(stats.grossPaise)],['Actual refunds',inr(stats.refundsPaise)],['Net receipts',inr(stats.netReceiptsPaise)],
  ['Paid expenses',inr(stats.expensesPaise)],['Recovered expense payments',inr(stats.recoveriesPaise)],
  ['Operating expenses, net of recoveries',inr(stats.operatingExpensesPaise)],['Equipment purchases',inr(stats.equipmentPaise)],
  ['Recorded gateway fees',inr(stats.gatewayFeesPaise)],['Salary spending',inr(stats.salaryPaise)],
  ['Net operating cash flow',inr(stats.netOperatingPaise)],['Net cash flow',inr(stats.netCashFlowPaise)],
  ['Overall net movement',inr(stats.overallMovementPaise)],
];
const owner=(req,_res,next)=>{assertOwner(req.owner);next();};
const whitelist=new Set(['application/pdf','image/png','image/jpeg']);
function attach(input){
  const {mime,data,name}=parse(z.strictObject({mime:z.enum([...whitelist]),name:z.string().trim().min(1).max(120),
    data:z.string().max(450000).regex(/^[A-Za-z0-9+/]+={0,2}$/)}),input);
  const bytes=Buffer.from(data,'base64');
  if(bytes.length<10||bytes.length>330000||bytes.toString('base64')!==data)throw new HttpError(400,'Upload a valid PDF, PNG or JPEG up to 330 KB.');
  const head=bytes.subarray(0,8);
  const valid=mime==='application/pdf'?head.subarray(0,5).toString()==='%PDF-':
    mime==='image/png'?head.equals(Buffer.from('89504e470d0a1a0a','hex')):head.subarray(0,3).equals(Buffer.from('ffd8ff','hex'));
  if(!valid)throw new HttpError(400,'The file type does not match its contents.');
  return {bytes,mime,name:name.replace(/[^a-zA-Z0-9._ -]/g,'_')};
}

export async function createFinance({db,store,users,now}){
  const service=await financeService({db,store,users,now});
  const projection=financeProjection(service,store);
  const {c}=service;
  const router=express.Router();
  const brand=async req=>{const {settings}=await store.load(req.owner.gymId,headOnly);return {...settings,name:settings.name||req.owner.gym.name};};
  router.use(async(req,res,next)=>{
    res.set('Cache-Control','no-store');
    if(!await service.available(req.owner))throw new HttpError(403,'Finance permission required.');
    next();
  });
  router.get('/categories',async(req,res)=>{const rows=await service.categories(req.owner.gymId);res.json(req.owner.role==='owner'?rows:rows.map(({_id,name,archived})=>({_id,name,archived})));});
  router.post('/categories',owner,async(req,res)=>res.status(201).json(await service.category(req.owner,null,parse(categoryInput,req.body))));
  router.put('/categories/:id',owner,async(req,res)=>res.json(await service.category(req.owner,req.params.id,parse(categoryInput,req.body))));
  router.get('/expenses',async(req,res)=>res.json(await service.listExpenses(req.owner,req.query)));
  router.post('/expenses',async(req,res)=>{
    const {key,...body}=req.body||{};
    res.status(201).json(await service.createExpense(req.owner,parse(expenseInput,body),parse(keyInput,key)));
  });
  router.get('/expenses/:id',async(req,res)=>res.json(service.publicExpense(req.owner,await service.getExpense(req.owner.gymId,req.params.id))));
  router.put('/expenses/:id',async(req,res)=>res.json(await service.editExpense(req.owner,req.params.id,parse(expenseInput,req.body))));
  router.post('/expenses/:id/decision/:action',async(req,res)=>{
    const action=parse(z.enum(['submit','approve','reject','reverse']),req.params.action);
    const input=action==='reverse'?parse(reverse,req.body):action==='reject'?parse(z.strictObject({reason}),req.body):{};
    res.json(await service.decide(req.owner,req.params.id,action,input));
  });
  router.post('/expenses/:id/pay',owner,async(req,res)=>res.json(await service.payExpense(req.owner,req.params.id,parse(paymentInput,req.body))));
  router.post('/expenses/:id/document',async(req,res)=>{
    const row=await service.getExpense(req.owner.gymId,req.params.id);
    service.publicExpense(req.owner,row);
    if(row.approval!=='Draft')throw new HttpError(409,'Attach the supporting bill while the expense is still a draft.');
    const info=attach(req.body);
    const doc={_id:new ObjectId(),gymId:req.owner.gymId,expenseId:row._id,...info,createdAt:service.now(),createdBy:req.owner.id};
    await c.documents.insertOne(doc);
    const link={id:doc._id,name:info.name,mime:info.mime};
    const changed=await c.expenses.updateOne({_id:row._id,gymId:req.owner.gymId,revision:row.revision,approval:'Draft'},
      {$set:{document:link,updatedAt:service.now()},$inc:{revision:1},$push:{audit:{action:'Supporting document attached',at:service.now(),
        actor:{id:req.owner.id,role:req.owner.role},documentId:doc._id}}});
    if(!changed.matchedCount){
      await c.documents.deleteOne({_id:doc._id,gymId:req.owner.gymId});
      throw new HttpError(409,'Expense changed. Reload and upload again.');
    }
    res.status(201).json(link);
  });
  router.get('/expenses/:id/document',async(req,res)=>{
    const row=await service.getExpense(req.owner.gymId,req.params.id);
    service.publicExpense(req.owner,row);
    const doc=await c.documents.findOne({_id:row.document?.id,gymId:req.owner.gymId,expenseId:row._id});
    if(!doc)throw new HttpError(404,'Supporting document not found.');
    res.set({'X-Content-Type-Options':'nosniff','Content-Type':doc.mime,
      'Content-Disposition':'attachment; filename="'+doc.name+'"'}).send(Buffer.from(doc.bytes.buffer));
  });
  router.get('/expenses/:id/receipt.pdf',owner,async(req,res)=>{
    const row=await service.getExpense(req.owner.gymId,req.params.id);
    if(!row.payments.length)throw new HttpError(409,'Record a payment before downloading an acknowledgement.');
    const lines=[['Expense ID',String(row._id)],['Title',row.title],['Category',row.categoryName],['Vendor',row.vendor],
      ['Status',row.approval],['Expense amount',inr(row.amountPaise)],['Total paid',inr(row.paidPaise)],
      ['Unpaid balance',inr(row.approval==='Reversed'?0:row.amountPaise-row.paidPaise)],
      ...row.payments.map(pay=>[formatDate(pay.at)+' · '+pay.type,inr(pay.amountPaise)+' · '+pay.mode+' · '+pay.reference])];
    if(row.reversal)lines.push(['Reversal',formatDate(row.reversal.at)+' · '+row.reversal.reason]);
    downloadPdf(res,'expense-acknowledgement',await renderPdf(row.salary?'Salary payment acknowledgement':'Expense payment record',await brand(req),lines));
  });

  router.get('/income',owner,async(req,res)=>{
    const gymId=req.owner.gymId;
    const range=dateRange(req.query,service.now());
    const data=await projection.journal(gymId,range.end);
    const rows=data.rows.filter(row=>row.at>=range.start&&['Membership','Other income','Refund'].includes(row.type))
      .sort((a,b)=>b.at-a.at).slice(0,300);
    res.json(rows);
  });
  router.post('/income',owner,async(req,res)=>res.status(201).json(await service.recordSimple(req.owner,c.income,parse(incomeInput,req.body))));
  router.post('/income/:id/reverse',owner,async(req,res)=>res.json(await service.reverseSimple(req.owner,c.income,req.params.id,parse(reverse,req.body))));
  router.get('/recurring',owner,async(req,res)=>res.json(await c.recurring.find({gymId:req.owner.gymId}).sort({next:1}).limit(200).toArray()));
  router.post('/recurring',owner,async(req,res)=>res.status(201).json(await service.schedule(req.owner,null,parse(scheduleInput,req.body))));
  router.put('/recurring/:id',owner,async(req,res)=>res.json(await service.schedule(req.owner,req.params.id,parse(scheduleInput,req.body))));
  router.post('/recurring/run',owner,async(req,res)=>{
    const {dryRun}=parse(z.strictObject({dryRun:z.boolean()}),req.body);
    res.json(await service.recurringRun(req.owner.gymId,dryRun,service.now()));
  });
  router.get('/salaries',owner,async(req,res)=>{
    const gymId=req.owner.gymId;
    const [profiles,staff,records]=await Promise.all([
      c.salaries.find({gymId}).limit(1000).toArray(),users.find({gymId,role:'staff'},{projection:{email:1,disabledAt:1}}).limit(1000).toArray(),
      service.listExpenses(req.owner,{salary:'1'}),
    ]);
    res.json({profiles,staff,records});
  });
  router.put('/salaries',owner,async(req,res)=>res.json(await service.setSalary(req.owner,parse(salaryInput,req.body))));
  router.post('/salaries/:id/generate',owner,async(req,res)=>{
    const input=parse(z.strictObject({month:z.string(),dryRun:z.boolean().default(false)}),req.body);
    res.json(await service.generateSalary(req.owner.gymId,objectId(req.params.id),input.month,input.dryRun));
  });
  router.get('/cashbook',owner,async(req,res)=>res.json(await projection.cashbook(req.owner.gymId,parse(date,req.query.day||todayInIndia(service.now())))));
  router.post('/cashbook/movement',owner,async(req,res)=>res.status(201).json(await service.recordSimple(req.owner,c.movements,parse(movementInput,req.body))));
  router.post('/cashbook/movement/:id/reverse',owner,async(req,res)=>res.json(await service.reverseSimple(req.owner,c.movements,req.params.id,parse(reverse,req.body))));
  router.get('/cashbook/closures',owner,async(req,res)=>res.json(await c.closures.find({gymId:req.owner.gymId}).sort({day:-1}).limit(100).toArray()));
  router.post('/cashbook/:day/close',owner,async(req,res)=>{
    const day=parse(date,req.params.day),gymId=req.owner.gymId,now=service.now();
    if(day>todayInIndia(now))throw new HttpError(400,'A future cashbook day cannot be closed.');
    const {countedPaise,explanation}=parse(z.strictObject({countedPaise:money,explanation:z.string().trim().max(250).default('')}),req.body);
    const current=await projection.cashbook(gymId,day);
    const old=current.closure;
    if(old?.status==='Closed')throw new HttpError(409,'Reopen this cashbook day before adjusting its closing count.');
    const differencePaise=countedPaise-current.expectedPaise;
    if(differencePaise&&explanation.length<5)throw new HttpError(400,'Explain the difference between counted and expected cash.');
    const snapshot={status:'Closed',openingPaise:current.openingPaise,expectedPaise:current.expectedPaise,countedPaise,differencePaise,
      explanation,closedAt:now,closedBy:req.owner.id};
    try {
      if(old?.history.length>=150)throw new HttpError(409,'This day reached its correction history limit.');
      const closed=await c.closures.findOneAndUpdate({gymId,day,status:old?'Open':{$exists:false}},
        {$set:snapshot,$push:{history:{action:'Closed',...snapshot}},$setOnInsert:{createdAt:now}},
        {upsert:!old,returnDocument:'after'});
      if(!closed)throw new HttpError(409,'Cashbook day changed. Reload before retrying.');
      res.json(closed);
    }catch(error){if(error.code===11000)throw new HttpError(409,'Cashbook day was already closed.');throw error;}
  });
  router.post('/cashbook/:day/reopen',owner,async(req,res)=>{
    const day=parse(date,req.params.day),gymId=req.owner.gymId,{reason:note}=parse(z.strictObject({reason}),req.body);
    const at=service.now();
    const opened=await c.closures.findOneAndUpdate({gymId,day,status:'Closed','history.149':{$exists:false}},
      {$set:{status:'Open',reopenedAt:at},$push:{history:{action:'Reopened',at,reason:note,by:req.owner.id}}},{returnDocument:'after'});
    if(!opened)throw new HttpError(409,'Cashbook day cannot be reopened.');
    res.json(opened);
  });
  router.get('/dashboard',owner,async(req,res)=>res.json(await projection.dashboard(req.owner.gymId,req.query)));
  router.get('/settings',owner,async(req,res)=>{
    const gymId=req.owner.gymId;
    res.json({...await service.settings(gymId),staffAccounts:await users.find({gymId,role:'staff',disabledAt:null},{projection:{email:1}}).limit(1000).toArray()});
  });
  router.put('/settings',owner,async(req,res)=>res.json(await service.config(req.owner,parse(settingsInput,req.body))));

  router.get('/analytics.csv',owner,async(req,res)=>{
    const range=dateRange(req.query,service.now());
    const {rows}=await projection.journal(req.owner.gymId,range.end);
    const data=projection.analyze(rows,range,{mode:req.query.mode,category:req.query.category});
    res.type('text/csv').attachment('gym-finance.csv').send(table([
      ['Type','IST time','Title','Category','Mode','Amount INR','Reference'],
      ...data.transactions.map(row=>[row.type,formatDate(row.at),row.title,row.category,row.mode,(row.amountPaise/100).toFixed(2),row.reference]),
    ]));
  });
  router.get('/analytics.pdf',owner,async(req,res)=>{
    const data=await projection.dashboard(req.owner.gymId,req.query);
    const lines=[['Filter (IST)',data.range.from+' to '+data.range.to],...fieldsForSummary(data.stats),
      ['Outstanding member dues',inr(data.memberDuePaise)],['Outstanding expense dues',inr(data.expenseDuePaise)],
      ...data.stats.expenseCategories.map(row=>[row.name,inr(row.amountPaise)])];
    downloadPdf(res,'gym-finance',await renderPdf('Finance analytics',await brand(req),lines));
  });
  router.get('/expenses.csv',owner,async(req,res)=>{
    const filter=service.expenseFilter(req.owner,req.query);
    const records=await c.expenses.find(filter,{projection:{audit:0}}).sort({date:-1}).toArray();
    res.type('text/csv').attachment('expenses.csv').send(table([
      ['ID','Title','Category','Vendor','Amount INR','Paid INR','Outstanding INR','Date','Due date','Approval'],
      ...records.map(row=>[row._id,row.title,row.categoryName,row.vendor,(row.amountPaise/100).toFixed(2),
        (row.paidPaise/100).toFixed(2),(row.approval==='Approved'?(row.amountPaise-row.paidPaise)/100:0).toFixed(2),row.date,row.dueDate,row.approval]),
    ]));
  });
  router.get('/expenses.pdf',owner,async(req,res)=>{
    const filter=service.expenseFilter(req.owner,req.query);
    const records=await c.expenses.find(filter,{projection:{audit:0}}).sort({date:-1}).limit(501).toArray();
    const lines=records.slice(0,500).map(row=>service.publicExpense(req.owner,row)).map(row=>[row.title+' · '+row.approval,
      row.categoryName+' · '+row.date+' · '+inr(row.amountPaise)+' · paid '+inr(row.paidPaise)+' · due '+inr(row.balancePaise)]);
    if(records.length>500)lines.push(['Export scope','First 500 expenses. Use CSV for the full selection.']);
    downloadPdf(res,'expenses',await renderPdf('Expense listing',await brand(req),lines));
  });

  async function report(gymId,window,state){
    const summary=await projection.report(gymId,window,state);
    const tracked={
      otherIncomePaise:summary.otherIncomePaise,totalBusinessCollectionPaise:summary.grossPaise,
      allBusinessRefundsPaise:summary.refundsPaise,netBusinessReceiptsPaise:summary.netReceiptsPaise,
      paidExpensesPaise:summary.expensesPaise,expenseRecoveriesPaise:summary.recoveriesPaise,netOperatingCashFlowPaise:summary.netOperatingPaise,
      gymNetCashFlowPaise:summary.netCashFlowPaise,overallCashMovementPaise:summary.overallMovementPaise,
      financeOutstandingMemberPaise:summary.pendingMemberPaise,pendingExpensePaymentsPaise:summary.pendingExpensePaise,
      upcomingExpensesPaise:summary.upcomingExpensePaise,expectedCashBalancePaise:summary.closingCashPaise,
      cashbookOpeningBalancePaise:summary.openingCashPaise,recordedGatewayFeesPaise:summary.gatewayFeesPaise,
    };
    const detail=window.period==='monthly'?[...fieldsForSummary(summary),
      ['Previous period income',inr(summary.previousGrossPaise??0)],['Previous period paid expenses',inr(summary.previousExpensesPaise??0)],
      ['Previous period net cash flow',inr(summary.previousNetPaise??0)],['Highest paid expense category',summary.highestCategory],
      ['Expiring terms in the window',summary.endingTerms],['Recorded paid renewals on those terms (up to 30 days)',summary.retainedTerms],
      ...summary.incomeCategories.map(row=>['Income · '+row.name,inr(row.amountPaise)]),
      ...summary.expenseCategories.map(row=>['Expense · '+row.name,inr(row.amountPaise)]),
    ]:[];
    return {tracked,detail};
  }
  async function tasks(gymId,task,dryRun,engine,at=service.now()){
    if(!await store.gym(gymId))return {skipped:'Gym unavailable'};
    if(task==='finance-recurring')return service.recurringRun(gymId,dryRun,at);
    const cfg=await service.settings(gymId);
    const today=todayInIndia(at);
    if(task==='finance-monthly'){
      const {dues,unpaid}=await projection.journal(gymId,new Date(+at+1));
      const amounts={memberPaise:dues.reduce((n,row)=>n+row.duePaise,0),expensePaise:unpaid.reduce((n,row)=>n+row.amountPaise,0)};
      if(!dryRun)await c.dues.updateOne({gymId,day:today},{$set:{...amounts,observedAt:at}},{upsert:true});
      if(!cfg.monthlyReports||!engine)return {recorded:!dryRun,monthly:'Disabled',...amounts};
      return {recorded:!dryRun,monthly:await engine.report(gymId,'monthly',dryRun,at,{financeSchedule:true})};
    }
    if(task==='finance-due'){
      const expenses=await c.expenses.find({gymId,approval:{$in:['Approved','Draft','Submitted']},
        $or:[{approval:'Approved'},{recurring:{$exists:true}}],dueDate:{$gte:dateAfter(today,-31),$lte:dateAfter(today,31)}}).limit(500).toArray();
      const rentKey=digest(JSON.stringify([gymId,'default-category','gym rent']));
      const list=expenses.filter(row=>row.amountPaise>row.paidPaise&&row.dueDate<=dateAfter(today,row.recurring?.reminderDays??cfg.reminderDays)&&
        (row.salary?cfg.salaryAlerts:row.categoryId===rentKey?cfg.rentAlerts:cfg.dueAlerts));
      let queued=0;
      if(engine&&!dryRun)for(const row of list){
        // Detailed amounts stay in Finance. External alerts use a brief instruction.
        const message=(row.salary?'A salary payment':row.categoryId===rentKey?'Rent':'An expense')+' is due '+row.dueDate+'. Open Finance to review.';
        queued+=await engine.enqueue(gymId,{event:'financeDue',sourceKey:'due:'+row._id+':'+row.dueDate,at,financeExpenseId:row._id,
          financeMessage:message},at);
      }
      return {eligible:list.length,queued,dryRun};
    }
    if(task==='finance-budget'){
      if(!cfg.budgetAlerts)return {skipped:'Budget alerts disabled'};
      const data=await projection.dashboard(gymId);
      const candidates=data.budgets.filter(row=>['Warning','Exceeded'].includes(row.status));
      let queued=0;
      if(engine&&!dryRun)for(const row of candidates){
        queued+=await engine.enqueue(gymId,{event:'financeBudget',sourceKey:'budget:'+today.slice(0,7)+':'+row.id+':'+row.status,
          at,financeMessage:row.name+' is '+row.status.toLowerCase()+' ('+row.percent+'%). Open Finance to review.'},at);
      }
      return {eligible:candidates.length,queued,dryRun};
    }
    throw new HttpError(404,'Unknown finance workflow.');
  }
  async function stillDue(gymId,job){
    if(!job.financeExpenseId)return true;
    const row=await c.expenses.findOne({_id:job.financeExpenseId,gymId});
    return Boolean(row&&row.approval!=='Reversed'&&row.approval!=='Rejected'&&row.paidPaise<row.amountPaise);
  }

  return {...service,projection,owner:router,report,tasks,stillDue};
}
