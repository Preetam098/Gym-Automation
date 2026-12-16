import { ObjectId } from 'mongodb';
import { z } from 'zod';
import { HttpError } from '../n8n.js';
import { digest } from '../owner/auth.js';
import { addMonths, dateAfter, parse, termView } from '../owner/domain.js';
import { todayInIndia } from '../lifecycle.js';
import { cutoffAt } from '../phase3/documents.js';

export const modes=['Cash','UPI','Bank Transfer','Debit Card','Credit Card','Other'];
export const incomeTypes=['Personal training','Supplement sales','Merchandise','Locker rental','Other income'];
export const expenseKinds=['Operating','Equipment'];
export const movements=['Bank deposit','Bank withdrawal','Owner contribution','Owner withdrawal','Opening adjustment'];
export const frequencies=['Daily','Weekly','Monthly','Quarterly','Yearly'];
export const defaultCategories=['Gym Rent','Staff Salary','Electricity','Water','Internet','Equipment Purchase','Equipment Maintenance',
  'Housekeeping','Marketing','Software Subscription','Office Supplies','Insurance','Miscellaneous'];
export const defaults={staff:[],monthlyBudgetPaise:0,warning:80,reminderDays:3,dueAlerts:true,salaryAlerts:true,rentAlerts:true,budgetAlerts:true,monthlyReports:true};
export const financeTasks=['finance-recurring','finance-due','finance-budget','finance-monthly'];
const DATE = z.iso.date().refine(value=>value>='2000-01-01'&&value<='2098-12-31');
export const money=z.int().min(0).max(1_000_000_000);
const text = max=>z.string().trim().min(1).max(max);
const opt = max=>z.string().trim().max(max).default('');
export const keyInput=z.string().regex(/^[a-zA-Z0-9_-]{8,100}$/);
export const expenseInput=z.strictObject({title:text(120),categoryId:text(90),vendor:opt(100),amountPaise:money.min(1),date:DATE,
  dueDate:DATE,kind:z.enum(expenseKinds),description:opt(480)});
export const categoryInput=z.strictObject({name:text(70),budgetPaise:money,archived:z.boolean()});
export const scheduleInput=z.strictObject({expense:expenseInput.omit({date:true,dueDate:true}),frequency:z.enum(frequencies),start:DATE,
  end:z.union([DATE,z.literal('')]),reminderDays:z.int().min(0).max(31),status:z.enum(['Active','Paused','Stopped'])});
export const salaryInput=z.strictObject({staffId:z.string().regex(/^[a-f0-9]{24}$/),name:text(100),designation:text(100),monthlyPaise:money.min(1),
  joining:DATE,dueDay:z.int().min(1).max(31),bonusPaise:money,deductionsPaise:money,active:z.boolean()});
export const incomeInput=z.strictObject({category:z.enum(incomeTypes),amountPaise:money.min(1),mode:z.enum(modes),date:DATE,reference:text(100),description:opt(480),key:keyInput});
export const movementInput=z.strictObject({type:z.enum(movements),amountPaise:money.min(1),date:DATE,reference:text(100),description:opt(480),key:keyInput});
export const paymentInput=z.strictObject({amountPaise:money.min(1),mode:z.enum(modes),date:DATE,reference:text(100),key:keyInput,
  type:z.enum(['Payment','Advance']).default('Payment')});
export const settingsInput=z.strictObject({staff:z.array(z.string().regex(/^[a-f0-9]{24}$/)).max(1000),monthlyBudgetPaise:money,
  warning:z.int().min(1).max(99),reminderDays:z.int().min(0).max(31),dueAlerts:z.boolean(),salaryAlerts:z.boolean(),
  rentAlerts:z.boolean(),budgetAlerts:z.boolean(),monthlyReports:z.boolean()});
export const objectId = raw => {
  if(!/^[0-9a-f]{24}$/i.test(raw||''))throw new HttpError(404,'Finance record not found.');
  return new ObjectId(raw);
};
const eventId=(...parts)=>digest(JSON.stringify(parts));
const paymentDue = row => row.approval==='Approved' ? row.amountPaise-row.paidPaise : 0;
const paymentState = row => row.paidPaise===row.amountPaise?'Paid':row.paidPaise?'Partially Paid':'Unpaid';
const cleanRef=value=>value.replace(/\s+/g,'').toUpperCase();
const daysInMonth=(yyyyMm)=>new Date(Date.UTC(Number(yyyyMm.slice(0,4)),Number(yyyyMm.slice(5,7)),0)).getUTCDate();
const startOfMonth=day=>day.slice(0,7)+'-01';
const previousOfMonth=day=>dateAfter(startOfMonth(day),-1);
const dateIndex=day=>Date.parse(day+'T00:00:00Z');
const total=(rows,field='amountPaise')=>rows.reduce((sum,row)=>sum+(row[field]||0),0);
const inWindow=(at,from,to)=>at>=from&&at<to;
const asActor=actor=>({id:actor.id,role:actor.role});
const statuses=['Draft','Submitted','Approved','Rejected','Reversed'];
const payrollMonth=z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])$/);
export const assertOwner = actor => {
  if(actor.role!=='owner')throw new HttpError(403,'Only the gym owner can access this finance operation.');
};

export function dateRange(query,now=new Date()){
  const day=todayInIndia(now);
  const from=parse(DATE,query.from||startOfMonth(day)),to=parse(DATE,query.to||day);
  if(from>to||dateIndex(to)-dateIndex(from)>366*86400000)throw new HttpError(400,'Select a date range of up to 367 days.');
  return {from,to,start:cutoffAt(from,'00:00'),end:cutoffAt(dateAfter(to,1),'00:00')};
}

export function occurrence(rule,ordinal){
  if(rule.frequency==='Daily'||rule.frequency==='Weekly') return dateAfter(rule.start,ordinal*(rule.frequency==='Daily'?1:7));
  return addMonths(rule.start,ordinal*{Monthly:1,Quarterly:3,Yearly:12}[rule.frequency]);
}

export function paymentTime(day, now) {
  if(day>todayInIndia(now))throw new HttpError(400,'Payment or receipt date cannot be in the future.');
  return day===todayInIndia(now)?now:cutoffAt(day,'12:00');
}

export async function financeService({db,store,users,now=()=>new Date()}){
  const c=Object.fromEntries(Object.entries({
    expenses:'gymExpenses',categories:'gymExpenseCategories',recurring:'gymRecurringExpenses',income:'gymOtherIncome',
    salaries:'gymSalaryProfiles',movements:'gymCashbookEntries',closures:'gymCashbookClosures',
    documents:'gymExpenseDocuments',config:'gymFinanceSettings',dues:'gymFinanceDuesSnapshots',
  }).map(([field,name])=>[field,db.collection(name)]));
  await Promise.all([
    c.expenses.createIndex({gymId:1,date:-1}),c.expenses.createIndex({gymId:1,approval:1,dueDate:1}),
    c.expenses.createIndex({gymId:1,requestKey:1},{unique:true}),
    c.expenses.createIndex({gymId:1,paymentRefs:1},{unique:true,partialFilterExpression:{paymentRefs:{$exists:true}}}),
    c.expenses.createIndex({gymId:1,'payments.at':1}),c.expenses.createIndex({gymId:1,'reversal.at':1}),
    c.categories.createIndex({gymId:1,nameKey:1},{unique:true}),
    c.recurring.createIndex({gymId:1,status:1,next:1}),
    c.income.createIndex({gymId:1,key:1},{unique:true}),c.income.createIndex({gymId:1,referenceKey:1},{unique:true}),
    c.income.createIndex({gymId:1,at:1}),c.income.createIndex({gymId:1,'reversal.at':1}),
    c.salaries.createIndex({gymId:1,staffId:1},{unique:true}),
    c.movements.createIndex({gymId:1,key:1},{unique:true}),c.movements.createIndex({gymId:1,referenceKey:1},{unique:true}),
    c.movements.createIndex({gymId:1,at:1}),
    c.movements.createIndex({gymId:1,type:1},{unique:true,partialFilterExpression:{type:'Opening adjustment'},name:'single_opening_balance'}),
    c.closures.createIndex({gymId:1,day:-1},{unique:true}),
    c.documents.createIndex({gymId:1,expenseId:1}),c.dues.createIndex({gymId:1,day:1},{unique:true}),
  ]);
  async function settings(gymId){
    const row=await c.config.findOne({_id:gymId});
    return Object.fromEntries(Object.entries(defaults).map(([name,fallback])=>[name,row?.[name]??fallback]));
  }
  async function available(actor){return actor.role==='owner'||(await settings(actor.gymId)).staff.includes(actor.id);}
  async function config(actor,value){
    assertOwner(actor);
    const ids=[...new Set(value.staff)].map(objectId);
    if(await users.countDocuments({_id:{$in:ids},gymId:actor.gymId,role:'staff',disabledAt:null})!==ids.length){
      throw new HttpError(400,'Choose active staff from this gym.');
    }
    await c.config.updateOne({_id:actor.gymId},{$set:{...value,staff:ids.map(String),updatedAt:now(),updatedBy:actor.id}},{upsert:true});
    return settings(actor.gymId);
  }
  async function categories(gymId){
    await c.categories.bulkWrite(defaultCategories.map(name=>{
      const nameKey=name.toLowerCase();
      const _id=eventId(gymId,'default-category',nameKey);
      return {updateOne:{filter:{_id,gymId},update:{$setOnInsert:{gymId,name,nameKey,budgetPaise:0,archived:false,default:true,createdAt:now()}},upsert:true}};
    }),{ordered:false}).catch(error=>{if(error.code!==11000)throw error;});
    return c.categories.find({gymId}).sort({name:1}).toArray();
  }
  async function category(actor,id,input){
    assertOwner(actor);
    await categories(actor.gymId);
    const nameKey=input.name.toLowerCase();
    const fields={...input,nameKey,updatedAt:now(),updatedBy:actor.id};
    try {
      if(id){
        const saved=await c.categories.findOneAndUpdate({_id:id,gymId:actor.gymId},{$set:fields},{returnDocument:'after'});
        if(!saved)throw new HttpError(404,'Category not found.');
        return saved;
      }
      const item={_id:eventId(actor.gymId,'category',new ObjectId()),gymId:actor.gymId,...fields,createdAt:now()};
      await c.categories.insertOne(item);
      return item;
    }catch(error){if(error.code===11000)throw new HttpError(409,'A category with that name already exists.');throw error;}
  }
  const getExpense=async(gymId,id)=>{
    const row=await c.expenses.findOne({_id:objectId(id),gymId});
    if(!row)throw new HttpError(404,'Expense not found.');
    return row;
  };
  async function readCategory(gymId,id,old){
    const cat=await c.categories.findOne({_id:id,gymId});
    if(!cat||cat.archived&&id!==old)throw new HttpError(400,'Choose an active expense category.');
    return cat;
  }
  function newAudit(action,actor,fields={}){return {action,actor:asActor(actor),at:now(),...fields};}
  const expose=row=>({...row,paymentStatus:paymentState(row),balancePaise:paymentDue(row)});
  function visible(actor,row){
    return actor.role==='owner'||(!row.salary&&row.createdBy?.id===actor.id);
  }
  function publicExpense(actor,row){
    if(!visible(actor,row))throw new HttpError(404,'Expense not found.');
    if(actor.role==='owner')return expose(row);
    const {payments,paymentRefs,audit,reversal,approvedBy,requestHash,...allowed}=row;
    return expose(allowed);
  }
  async function createExpense(actor,input,requestKey,extra={}){
    const gymId=actor.gymId, at=now(), requestHash=eventId(input,extra);
    if(input.dueDate<input.date)throw new HttpError(400,'Due date must be on or after the expense date.');
    const existing=await c.expenses.findOne({gymId,requestKey});
    if(existing){
      if(existing.requestHash!==requestHash||existing.createdBy.id!==actor.id)throw new HttpError(409,'This expense request was already used.');
      return publicExpense(actor,existing);
    }
    const cat=await readCategory(gymId,input.categoryId);
    const row={_id:new ObjectId(),gymId,...input,categoryName:cat.name,requestKey,requestHash,approval:extra.approved?'Approved':'Draft',
      paidPaise:0,payments:[],createdBy:asActor(actor),createdAt:at,updatedAt:at,revision:0,
      ...(extra.salary?{salary:extra.salary}:{}),...(extra.recurring?{recurring:extra.recurring}:{}),
      ...(extra.approved?{approvedBy:asActor(actor),approvedAt:at}:{}),audit:[newAudit('Created',actor)]};
    try{await c.expenses.insertOne(row);}
    catch(error){
      if(error.code!==11000)throw error;
      const duplicate=await c.expenses.findOne({gymId,requestKey});
      if(!duplicate||duplicate.requestHash!==requestHash||duplicate.createdBy.id!==actor.id)throw new HttpError(409,'This expense request was already used.');
      return publicExpense(actor,duplicate);
    }
    return publicExpense(actor,row);
  }
  async function mutation(row,next,audit,extra={}){
    if(row.audit.length>=400)throw new HttpError(409,'This expense reached its correction and payment history limit.');
    const {push={},...remaining}=extra;
    try{
      const saved=await c.expenses.findOneAndUpdate({_id:row._id,gymId:row.gymId,revision:row.revision},
        {$set:{...next,updatedAt:now()},$inc:{revision:1},$push:{audit,...push},...remaining},{returnDocument:'after'});
      if(!saved)throw new HttpError(409,'Expense changed. Reload before retrying.');
      return expose(saved);
    }catch(error){if(error.code===11000)throw new HttpError(409,'This payment reference was already recorded.');throw error;}
  }
  async function editExpense(actor,id,input){
    const row=await getExpense(actor.gymId,id);
    if(!visible(actor,row))throw new HttpError(404,'Expense not found.');
    if(row.approval!=='Draft')throw new HttpError(409,'Only draft expenses can be edited.');
    if(input.dueDate<input.date)throw new HttpError(400,'Due date must be on or after the expense date.');
    const cat=await readCategory(actor.gymId,input.categoryId,row.categoryId);
    return publicExpense(actor,await mutation(row,{...input,categoryName:cat.name},newAudit('Draft edited',actor)));
  }
  async function decide(actor,id,action,input){
    const row=await getExpense(actor.gymId,id);
    if(!visible(actor,row))throw new HttpError(404,'Expense not found.');
    if(action!=='submit')assertOwner(actor);
    const to={submit:'Submitted',approve:'Approved',reject:'Rejected',reverse:'Reversed'}[action];
    if(row.approval===to)return publicExpense(actor,row);
    const from={submit:['Draft'],approve:['Draft','Submitted'],reject:['Draft','Submitted'],reverse:['Approved']}[action];
    if(!from.includes(row.approval))throw new HttpError(409,'This expense cannot take that action.');
    const next={approval:to};
    if(action==='approve'){next.approvedBy=asActor(actor);next.approvedAt=now();}
    if(action==='reverse'){
      if(row.paidPaise>0&&(!input.reference||!input.date))throw new HttpError(400,'Record the actual recovery reference and date for a paid expense.');
      const at=input.date?paymentTime(input.date,now()):now();
      if(row.payments.some(payment=>payment.at>at))throw new HttpError(400,'Reversal cannot predate a payment.');
      next.reversal={at,reference:input.reference||'',reason:input.reason,recordedBy:asActor(actor)};
    }
    return publicExpense(actor,await mutation(row,next,newAudit(to,actor,{reason:input.reason,reference:input.reference})));
  }
  async function payExpense(actor,id,body){
    assertOwner(actor);
    const hash=eventId(body);
    for(let attempt=0;attempt<4;attempt++){
      const row=await getExpense(actor.gymId,id);
      const existing=row.payments.find(payment=>payment.key===body.key);
      if(existing){
        if(existing.hash!==hash)throw new HttpError(409,'Payment request was used for different details.');
        return expose(row);
      }
      if(row.paymentRefs?.includes(body.mode+':'+cleanRef(body.reference)))throw new HttpError(409,'This payment reference was already recorded.');
      if(row.approval!=='Approved')throw new HttpError(409,'Approve the expense before recording a payment.');
      if(body.type==='Advance'&&!row.salary)throw new HttpError(400,'Advances apply only to salary.');
      if(body.amountPaise>paymentDue(row))throw new HttpError(409,'Payment exceeds the unpaid balance.');
      if(body.date<row.date&&!row.salary)throw new HttpError(400,'Payment cannot predate the expense.');
      const at=paymentTime(body.date,now());
      if(row.payments.length>=250)throw new HttpError(409,'This expense reached its payment record limit.');
      const record={...body,paymentId:String(new ObjectId()),at,hash,recordedBy:asActor(actor)};
      try {
        return await mutation(row,{paidPaise:row.paidPaise+body.amountPaise},newAudit('Payment recorded',actor,{paymentId:record.paymentId,amountPaise:body.amountPaise}),
          {push:{payments:record},$addToSet:{paymentRefs:body.mode+':'+cleanRef(body.reference)}});
      }catch(error){
        if(error.message!=='Expense changed. Reload before retrying.')throw error;
      }
    }
    throw new HttpError(409,'Concurrent payments changed this expense. Reload and try again.');
  }
  function expenseFilter(actor,query={}){
    const gymId=actor.gymId, filter={gymId};
    if(actor.role==='staff'){filter['createdBy.id']=actor.id;filter.salary={$exists:false};}
    if(query.salary==='1'&&actor.role==='owner')filter.salary={$exists:true};
    if(query.salary==='0')filter.salary={$exists:false};
    if(query.status&&statuses.includes(query.status))filter.approval=query.status;
    if(query.from||query.to){const range=dateRange(query,now());filter.date={$gte:range.from,$lte:range.to};}
    if(query.category)filter.categoryId=String(query.category).slice(0,100);
    const q=String(query.q||'').trim().slice(0,100);
    if(q){
      const match=new RegExp(Array.from(q,ch=>'\\^$.*+?()[]{}|'.includes(ch)?'\\'+ch:ch).join(''),'i');
      filter.$or=[{title:match},{vendor:match},{categoryName:match}];
    }
    return filter;
  }
  async function listExpenses(actor,query={}){
    const filter=expenseFilter(actor,query);
    if(query.before)filter._id={$lt:objectId(query.before)};
    const rows=await c.expenses.find(filter).sort({_id:-1}).limit(101).toArray();
    return {rows:rows.slice(0,100).map(row=>publicExpense(actor,row)),next:rows.length>100?String(rows[99]._id):null};
  }
  async function recordSimple(actor,collection,body,session){
    assertOwner(actor);
    const gymId=actor.gymId,at=paymentTime(body.date,now());
    const requestHash=eventId(body);
    const referenceKey=(body.mode||body.type)+':'+cleanRef(body.reference);
    const row={...body,gymId,at,requestHash,referenceKey,recordedBy:asActor(actor),createdAt:now()};
    try{await collection.insertOne(row,{session});}
    catch(error){
      if(error.code!==11000)throw error;
      if(session) throw new HttpError(409,'This financial reference was already recorded.');
      const old=await collection.findOne({gymId,key:body.key});
      if(!old||old.requestHash!==requestHash)throw new HttpError(409,body.type==='Opening adjustment'?'Opening cash was already recorded. Use an audited cashbook movement for corrections.':'This financial reference was already recorded.');
      return old;
    }
    return row;
  }
  async function reverseSimple(actor,collection,id,body){
    assertOwner(actor);
    const gymId=actor.gymId,_id=objectId(id);
    const row=await collection.findOne({_id,gymId});
    if(!row)throw new HttpError(404,'Financial record not found.');
    if(row.reversal)return row;
    const at=paymentTime(body.date,now());
    if(at<row.at)throw new HttpError(400,'Reversal cannot predate the original transaction.');
    return collection.findOneAndUpdate({_id,gymId,reversal:{$exists:false}},{$set:{reversal:{at,reason:body.reason,reference:body.reference,
      recordedBy:asActor(actor)},updatedAt:now()}},{returnDocument:'after'});
  }
  async function schedule(actor,id,input){
    assertOwner(actor);
    const gymId=actor.gymId,at=now();
    if(input.end&&input.end<input.start)throw new HttpError(400,'End date must be after the start date.');
    await readCategory(gymId,input.expense.categoryId);
    if(id){
      const row=await c.recurring.findOne({_id:objectId(id),gymId});
      if(!row)throw new HttpError(404,'Recurring expense not found.');
      if(row.status==='Stopped'&&input.status!=='Stopped')throw new HttpError(409,'Create a new rule after stopping this one.');
      if(row.ordinal&&(input.start!==row.start||input.frequency!==row.frequency))throw new HttpError(409,'Stop and replace this rule to change its schedule.');
      const saved=await c.recurring.findOneAndUpdate({_id:row._id,gymId,revision:row.revision},{$set:{...input,next:occurrence(input,row.ordinal),updatedAt:at,
        updatedBy:actor.id},$inc:{revision:1}},{returnDocument:'after'});
      if(!saved)throw new HttpError(409,'Recurring expense changed. Reload and try again.');
      return saved;
    }
    const row={gymId,...input,ordinal:0,next:input.start,revision:0,createdAt:at,updatedAt:at,createdBy:actor.id};
    await c.recurring.insertOne(row);
    return row;
  }
  async function setSalary(actor,input){
    assertOwner(actor);
    const gymId=actor.gymId,staffId=objectId(input.staffId);
    if(input.deductionsPaise>=input.monthlyPaise+input.bonusPaise)throw new HttpError(400,'Salary payable must be positive.');
    if(!await users.findOne({_id:staffId,gymId,role:'staff'}))throw new HttpError(404,'Staff account not found in this gym.');
    return c.salaries.findOneAndUpdate({gymId,staffId},{$set:{...input,staffId,updatedAt:now(),updatedBy:actor.id},
      $setOnInsert:{createdAt:now()}},{upsert:true,returnDocument:'after'});
  }
  async function generateSalary(gymId,staffId,month,dryRun){
    const period=parse(payrollMonth,month), row=await c.salaries.findOne({gymId,staffId,active:true});
    if(!row)throw new HttpError(404,'Active salary profile not found.');
    const today=todayInIndia(now());
    if(period>today.slice(0,7)||period<row.joining.slice(0,7))throw new HttpError(400,'Choose a valid salary month.');
    const cat=(await categories(gymId)).find(value=>value._id===eventId(gymId,'default-category','staff salary'));
    const date=period+'-01';
    const dueDate=period+'-'+String(Math.min(row.dueDay,daysInMonth(period))).padStart(2,'0');
    const requestKey='salary:'+staffId+':'+period;
    const existing=await c.expenses.findOne({gymId,requestKey});
    if(existing)return expose(existing);
    if(dryRun)return {dryRun:true,dueDate,amountPaise:row.monthlyPaise+row.bonusPaise-row.deductionsPaise};
    return createExpense({gymId,id:'finance-salary',role:'owner'}, {title:'Salary · '+row.name+' · '+period,categoryId:cat._id,
      vendor:row.name,description:row.designation,amountPaise:row.monthlyPaise+row.bonusPaise-row.deductionsPaise,date,dueDate,kind:'Operating'},
      requestKey,{approved:true,salary:{staffId,month:period,monthlyPaise:row.monthlyPaise,bonusPaise:row.bonusPaise,
        deductionsPaise:row.deductionsPaise,name:row.name}});
  }
  async function recurringRun(gymId,dryRun,at){
    const day=todayInIndia(at),rules=await c.recurring.find({gymId,status:'Active',next:{$lte:day}}).limit(200).toArray();
    let created=0,errors=[];
    for(const row of rules){
      let next=row.next,ordinal=row.ordinal,revision=row.revision;
      for(let i=0;i<60&&next<=day&&(!row.end||next<=row.end);i++){
        const key='recurring:'+row._id+':'+next;
        try{
          let inserted=false;
          if(!dryRun){
            const old=await c.expenses.findOne({gymId,requestKey:key});
            if(!old)await createExpense({gymId,id:'finance-recurring',role:'owner'}, {...row.expense,date:next,dueDate:next},
              key,{recurring:{id:row._id,day:next,reminderDays:row.reminderDays}});
            inserted=!old;
          }else created++;
          ordinal++;
          next=occurrence(row,ordinal);
          if(!dryRun){
            const saved=await c.recurring.updateOne({_id:row._id,gymId,revision,status:'Active'},{$set:{next,ordinal,updatedAt:at,
              ...(row.end&&next>row.end?{status:'Stopped'}:{})},$inc:{revision:1}});
            if(!saved.matchedCount)break;
            if(inserted)created++;
            revision++;
          }
        }catch(error){errors.push(error instanceof HttpError?error.message:'Recurring expense could not be generated.');break;}
      }
    }
    const payroll=await c.salaries.find({gymId,active:true,joining:{$lte:day}}).limit(1000).toArray();
    for(const row of payroll){
      try{await generateSalary(gymId,row.staffId,day.slice(0,7),dryRun);}
      catch(error){errors.push(error instanceof HttpError?error.message:'Salary could not be generated.');}
    }
    if(errors.length&&!dryRun)throw new HttpError(409,errors.length+' finance generation item(s) need attention. '+errors[0]);
    return {rules:rules.length,occurrences:created,salaryProfiles:payroll.length,dryRun,errors};
  }

  return {c,now,settings,available,config,categories,category,getExpense,publicExpense,createExpense,editExpense,decide,payExpense,
    listExpenses,expenseFilter,recordSimple,reverseSimple,schedule,setSalary,generateSalary,recurringRun};
}
