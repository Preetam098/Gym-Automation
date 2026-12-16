import { financeScope } from '../owner/scopes.js';
import { todayInIndia } from '../lifecycle.js';
import { dateAfter } from '../owner/domain.js';
import { cutoffAt, reportWindow } from '../phase3/documents.js';
import { dateRange } from './service.js';

const sum=(rows,fn=row=>row.amountPaise)=>rows.reduce((n,row)=>n+fn(row),0);
const dayOf=at=>todayInIndia(new Date(at));
const groups=(rows,key,amount=row=>row.amountPaise)=>{
  const list=new Map();
  for(const row of rows){
    const title=key(row)||'Other';
    list.set(title,(list.get(title)||0)+amount(row));
  }
  return Array.from(list,([name,amountPaise])=>({name,amountPaise})).sort((a,b)=>b.amountPaise-a.amountPaise||a.name.localeCompare(b.name));
};
const entry=(type,fields)=>({type,...fields});
export const outflows=new Set(['Refund','Expense','Bank deposit','Owner withdrawal','Opening decrease']);
export const inflows=new Set(['Membership','Other income','Expense recovery','Bank withdrawal','Owner contribution','Opening adjustment']);
const bankTransfers=new Set(['Bank deposit','Bank withdrawal','Opening adjustment']);
const ts=(value,cutoff)=>value&&new Date(value)<cutoff;

export function memberMoney(state,end){
  const members=new Map(state.members.map(m=>[m.id,m]));
  const terms=new Map(state.memberships.map(term=>[term.id,term]));
  const rows=[];
  const credits=new Map();
  for(const pay of state.payments){
    if(pay.simulated||!['Verified','Refunded'].includes(pay.status)||!ts(pay.verifiedAt,end))continue;
    const member=members.get(pay.memberId);
    const term=terms.get(pay.membershipId);
    const record={id:pay.id,title:member?.name||'Membership payment',reference:pay.reference,at:new Date(pay.verifiedAt),
      amountPaise:pay.amountPaise,mode:pay.method,category:'Membership',plan:pay.receiptFacts?.planName||term?.planName||'Other',
      admission:term?.renewal?'Renewal':'New admission',memberId:pay.memberId};
    rows.push(entry('Membership',record));
    credits.set(pay.membershipId,(credits.get(pay.membershipId)||0)+pay.amountPaise);
    if(ts(pay.refundedAt,end)){
      rows.push(entry('Refund',{...record,id:pay.id+':refund',at:new Date(pay.refundedAt)}));
      credits.set(pay.membershipId,credits.get(pay.membershipId)-pay.amountPaise);
    }
    if(Number.isSafeInteger(pay.gatewayFeePaise)&&pay.gatewayFeePaise>0&&ts(pay.gatewayFeeAt,end)){
      rows.push(entry('Gateway fee',{...record,id:pay.id+':fee',amountPaise:pay.gatewayFeePaise,at:new Date(pay.gatewayFeeAt)}));
    }
  }
  const dues=state.memberships.flatMap(term=>{
    const m=members.get(term.memberId);
    if(!m||ts(m.archivedAt,end)||ts(term.cancelledAt,end)||!ts(term.createdAt,end))return [];
    const duePaise=Math.max(0,term.totalPaise-(credits.get(term.id)||0));
    return duePaise?[{id:term.id,memberId:m.id,name:m.name,number:m.number,plan:term.planName,
      start:term.startsOn,expires:term.expiresOn,duePaise}]:[];
  });
  return {rows,dues,credits};
}

export function analyze(rows,range,filters={}){
  const trans=rows.filter(row=>row.at>=range.start&&row.at<range.end&&(!filters.mode||row.mode===filters.mode)&&
    (!filters.category||row.categoryId===filters.category||row.category===filters.category));
  const pick=type=>trans.filter(row=>row.type===type);
  const membership=pick('Membership'),manual=pick('Other income'),refunds=pick('Refund'),expenses=pick('Expense');
  const recoveries=pick('Expense recovery'),fees=pick('Gateway fee');
  const change=row=>inflows.has(row.type)?row.amountPaise:outflows.has(row.type)||row.type==='Gateway fee'?-row.amountPaise:0;
  const actual=row=>row.type==='Expense'&&row.kind==='Operating'||row.type==='Expense recovery'&&row.kind==='Operating';
  const netReceipts=sum(membership)+sum(manual)-sum(refunds);
  const operating=sum(expenses.filter(actual))-sum(recoveries.filter(actual));
  const grossOut=sum(expenses),recoveriesPaise=sum(recoveries);
  const savings=netReceipts-grossOut+recoveriesPaise-sum(fees);
  const overall=trans.reduce((n,row)=>n+(bankTransfers.has(row.type)?0:change(row)),0);
  const cash=trans.filter(row=>row.mode==='Cash');
  const cashNet=cash.reduce((acc,row)=>acc+change(row),0);
  const buckets=(key,list=trans)=>{
    const map=new Map();
    for(const row of list){
      const k=key(row), value=map.get(k)||{name:k,incomePaise:0,expensePaise:0,netPaise:0};
      if(['Membership','Other income'].includes(row.type))value.incomePaise+=row.amountPaise;
      if(row.type==='Refund')value.incomePaise-=row.amountPaise;
      if(row.type==='Expense'||row.type==='Gateway fee')value.expensePaise+=row.amountPaise;
      if(row.type==='Expense recovery')value.expensePaise-=row.amountPaise;
      value.netPaise=value.incomePaise-value.expensePaise;
      map.set(k,value);
    }
    return [...map.values()].sort((a,b)=>a.name.localeCompare(b.name));
  };
  return {
    membershipPaise:sum(membership),otherIncomePaise:sum(manual),grossPaise:sum(membership)+sum(manual),
    refundsPaise:sum(refunds),netReceiptsPaise:netReceipts,expensesPaise:grossOut,recoveriesPaise,operatingExpensesPaise:operating,
    netOperatingPaise:netReceipts-operating,netCashFlowPaise:savings,overallMovementPaise:overall,
    equipmentPaise:sum(expenses.filter(row=>row.kind==='Equipment')),gatewayFeesPaise:sum(fees),salaryPaise:sum(expenses.filter(row=>row.salary)),
    digitalCollectionPaise:sum([...membership,...manual].filter(row=>row.mode!=='Cash')),
    cashNetPaise:cashNet,cashReceivedPaise:sum(cash.filter(row=>['Membership','Other income'].includes(row.type))),
    cashExpensesPaise:sum(cash.filter(row=>row.type==='Expense')),
    cashRefundsPaise:sum(cash.filter(row=>row.type==='Refund')),cashRecoveredPaise:sum(cash.filter(row=>row.type==='Expense recovery')),
    cashDepositsPaise:sum(cash.filter(row=>row.type==='Bank deposit')),
    cashWithdrawalsPaise:sum(cash.filter(row=>row.type==='Bank withdrawal')),
    ownerCashContributionsPaise:sum(cash.filter(row=>row.type==='Owner contribution')),
    ownerCashWithdrawalsPaise:sum(cash.filter(row=>row.type==='Owner withdrawal')),
    openingAdjustmentPaise:sum(cash.filter(row=>row.type==='Opening adjustment')),
    daily:buckets(row=>dayOf(row.at)),monthly:buckets(row=>dayOf(row.at).slice(0,7)),
    paymentModes:groups([...membership,...manual],row=>row.mode),plans:groups(membership,row=>row.plan),
    admission:groups(membership,row=>row.admission),salaryByMonth:groups(expenses.filter(row=>row.salary),row=>dayOf(row.at).slice(0,7)),expenseCategories:groups(expenses,row=>row.category),
    incomeCategories:groups([...membership,...manual],row=>row.category),
    from:range.start,to:range.end,transactionCount:trans.length,
    transactions:trans.sort((a,b)=>b.at-a.at||String(a.id).localeCompare(String(b.id))),
  };
}

export function financeProjection(service,store){
  const {c,now}=service;
  async function journal(gymId,end,state){
    state||=await store.load(gymId,financeScope(end));
    const membership=memberMoney(state,end);
    const [expenses,income,movements]=await Promise.all([
      c.expenses.find({gymId,$or:[{approvedAt:{$lt:end}},{'payments.at':{$lt:end}}]},
        {projection:{audit:0,paymentRefs:0,requestHash:0}}).toArray(),
      c.income.find({gymId,at:{$lt:end}}).toArray(), c.movements.find({gymId,at:{$lt:end}}).toArray(),
    ]);
    const rows=[...membership.rows];
    const unpaid=[];
    for(const expense of expenses){
      const records=expense.payments.filter(pay=>pay.at<end);
      const reversed=ts(expense.reversal?.at,end);
      const common={category:expense.categoryName,categoryId:expense.categoryId,title:expense.title,expenseId:String(expense._id),
        kind:expense.kind,salary:Boolean(expense.salary)};
      for(const pay of records){
        rows.push(entry('Expense',{...common,id:pay.paymentId,mode:pay.mode,at:pay.at,amountPaise:pay.amountPaise,reference:pay.reference}));
        if(reversed)rows.push(entry('Expense recovery',{...common,id:pay.paymentId+':recover',mode:pay.mode,at:expense.reversal.at,
          amountPaise:pay.amountPaise,reference:expense.reversal.reference}));
      }
      const balance=expense.amountPaise-sum(records);
      if(!reversed&&balance>0)unpaid.push({...common,dueDate:expense.dueDate,amountPaise:balance,reminderDays:expense.recurring?.reminderDays});
    }
    for(const item of income){
      const row=entry('Other income',{id:String(item._id),title:item.category,category:item.category,at:item.at,mode:item.mode,
        amountPaise:item.amountPaise,reference:item.reference,description:item.description});
      rows.push(row);
      if(ts(item.reversal?.at,end))rows.push(entry('Refund',{...row,id:row.id+':refund',at:item.reversal.at,reference:item.reversal.reference}));
    }
    const cashMovements=movements.flatMap(row=>{
      const main=entry(row.type,{id:String(row._id),title:row.type,category:'Cashbook movements',at:row.at,mode:'Cash',
        amountPaise:row.amountPaise,reference:row.reference});
      if(!ts(row.reversal?.at,end))return [main];
      const inverse={'Bank deposit':'Bank withdrawal','Bank withdrawal':'Bank deposit','Owner contribution':'Owner withdrawal',
        'Owner withdrawal':'Owner contribution','Opening adjustment':'Opening decrease'}[row.type];
      return [main,entry(inverse,{...main,id:main.id+':reverse',type:inverse,title:row.type+' reversal',at:row.reversal.at,
        reference:row.reversal.reference})];
    });
    rows.push(...cashMovements);
    return {rows,dues:membership.dues,unpaid,credits:membership.credits,state};
  }
  async function report(gymId,window,state){
    const start=new Date(window.start),end=new Date(window.end);
    const {rows,unpaid,dues,credits,state:loaded}=await journal(gymId,end,state);
    const stats=analyze(rows,{start,end});
    const opening=analyze(rows,{start:new Date(0),end:start}).cashNetPaise;
    const day=dayOf(end);
    const horizon=dateAfter(day,7);
    const [scheduled,drafts]=await Promise.all([
      c.recurring.find({gymId,status:'Active',next:{$gte:day,$lte:horizon}},{projection:{expense:1,next:1,end:1}}).toArray(),
      c.expenses.find({gymId,approval:{$in:['Draft','Submitted']},recurring:{$exists:true},createdAt:{$lt:end},dueDate:{$gte:day,$lte:horizon}},
        {projection:{amountPaise:1}}).toArray(),
    ]);
    const scheduledPaise=sum(scheduled.filter(rule=>!rule.end||rule.end>=rule.next),rule=>rule.expense.amountPaise);
    const previous=window.period==='monthly'?analyze(rows,{start:new Date(reportWindow('monthly',new Date(+start+1000),window.cutoff).start),end:start}):null;
    const startDay=dayOf(start);
    const byMember=Map.groupBy(loaded.memberships,row=>row.memberId);
    const ending=loaded.memberships.filter(t=>ts(t.createdAt,end)&&!ts(t.cancelledAt,end)&&t.expiresOn>=startDay&&t.expiresOn<=day);
    const retained=ending.filter(term=>byMember.get(term.memberId).some(next=>next.renewal&&
      next.startsOn>=term.expiresOn&&next.startsOn<=dateAfter(term.expiresOn,30)&&(credits.get(next.id)||0)>0));
    return {...stats,transactions:undefined,openingCashPaise:opening,closingCashPaise:opening+stats.cashNetPaise,
      pendingMemberPaise:sum(dues,row=>row.duePaise),pendingExpensePaise:sum(unpaid),
      upcomingExpensePaise:sum(unpaid.filter(row=>row.dueDate>=day&&row.dueDate<=horizon))+scheduledPaise+sum(drafts),
      endingTerms:ending.length,retainedTerms:retained.length,previousGrossPaise:previous?.grossPaise,
      previousExpensesPaise:previous?.expensesPaise,previousNetPaise:previous?.netCashFlowPaise,
      highestCategory:stats.expenseCategories[0]?.name||'—'};
  }
  async function dashboard(gymId,query={}){
    const at=now(),today=dayOf(at),month=today.slice(0,7)+'-01';
    const range=dateRange(query,at);
    const until=new Date(Math.max(+range.end,+cutoffAt(dateAfter(today,1),'00:00')));
    const {rows,dues,unpaid}=await journal(gymId,until);
    const present=dateRange({from:today,to:today},at);
    const thisMonth=dateRange({from:month,to:today},at);
    const previousEnd=dateAfter(month,-1);
    const lastMonth=dateRange({from:previousEnd.slice(0,7)+'-01',to:previousEnd},at);
    const daily=analyze(rows,present),monthly=analyze(rows,thisMonth),previous=analyze(rows,lastMonth);
    const stats=analyze(rows,range,{mode:query.mode,category:query.category});
    const [cfg,categories,upcoming,duesTrend]=await Promise.all([
      service.settings(gymId),service.categories(gymId),c.recurring.countDocuments({gymId,status:'Active',next:{$gte:today,$lte:dateAfter(today,7)}}),
      c.dues.find({gymId,day:{$gte:range.from,$lte:range.to}},{projection:{_id:0,day:1,memberPaise:1,expensePaise:1}}).sort({day:1}).toArray(),
    ]);
    const paidMonth=monthly.transactions.filter(row=>row.type==='Expense'||row.type==='Expense recovery');
    const spent=list=>sum(list,row=>row.type==='Expense recovery'?-row.amountPaise:row.amountPaise);
    const budget=(id,name,limit,used)=>({id,name,limitPaise:limit,usedPaise:used,leftPaise:limit-used,
      percent:limit?Math.round(used/limit*100):0,status:!limit?'No budget':used>=limit?'Exceeded':used*100>=limit*cfg.warning?'Warning':'Within budget'});
    const budgets=[budget('all','Overall expense budget',cfg.monthlyBudgetPaise,spent(paidMonth)),
      ...categories.filter(row=>row.budgetPaise).map(row=>budget(row._id,row.name,row.budgetPaise,spent(paidMonth.filter(x=>x.categoryId===row._id))))];
    const balance=analyze(rows,{start:new Date(0),end:new Date(+at+1)}).cashNetPaise;
    return {range,stats:{...stats,transactions:stats.transactions.slice(0,150)},today:daily,month:monthly,
      previousMonth:{grossPaise:previous.grossPaise,expensesPaise:previous.expensesPaise,netCashFlowPaise:previous.netCashFlowPaise},
      memberDuePaise:sum(dues,row=>row.duePaise),expenseDuePaise:sum(unpaid),dues,unpaid,upcoming,cashBalancePaise:balance,budgets,duesTrend};
  }
  async function cashbook(gymId,day){
    const range=dateRange({from:day,to:day},now()),{rows}=await journal(gymId,range.end);
    const totals=analyze(rows,range);
    // Counted days are snapshots. The current expected value follows the underlying dated ledger.
    const openingPaise=analyze(rows,{start:new Date(0),end:range.start}).cashNetPaise;
    const closure=await c.closures.findOne({gymId,day});
    const expectedPaise=openingPaise+totals.cashNetPaise;
    return {day,openingPaise,expectedPaise,totals:{...totals,transactions:totals.transactions.filter(row=>row.mode==='Cash')},
      closure,driftPaise:closure?.status==='Closed'?expectedPaise-closure.expectedPaise:0};
  }

  return {journal,report,dashboard,cashbook,analyze};
}
