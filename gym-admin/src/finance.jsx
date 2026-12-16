import React, { useEffect, useState } from 'react';
import { BarChart3, FileText, Plus, Wallet } from 'lucide-react';
import './finance.css';

const root='/api/owner/finance';
const views=['Finance Overview','Income','Expenses','Expense Categories','Recurring Expenses','Staff Salaries','Cashbook','Pending Dues','Financial Analytics','Financial Reports','Finance Settings'];
const modes=['Cash','UPI','Bank Transfer','Debit Card','Credit Card','Other'];
const incomeTypes=['Personal training','Supplement sales','Merchandise','Locker rental','Other income'];
const movementTypes=['Opening adjustment','Bank deposit','Bank withdrawal','Owner contribution','Owner withdrawal'];
const statuses=['Draft','Submitted','Approved','Rejected','Reversed'];
const rupees=new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR'});
const dateFormat=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'});
const ist=new Intl.DateTimeFormat('en-IN',{timeZone:'Asia/Kolkata',dateStyle:'medium',timeStyle:'short'});
const money=value=>rupees.format((value??0)/100);
const today=()=>dateFormat.format(new Date());
const shift=(day,n)=>{const date=new Date(day+'T00:00:00Z');date.setUTCDate(date.getUTCDate()+n);return date.toISOString().slice(0,10);};
const stamp=value=>value?ist.format(new Date(value)):'—';
const makeKey=()=>Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,'0')).join('');
const params=(data)=>'?'+new URLSearchParams(Object.entries(data).filter(([,v])=>v!==undefined&&v!==null&&v!==''));
const draft=()=>({title:'',categoryId:'',vendor:'',amountPaise:0,date:today(),dueDate:today(),kind:'Operating',description:''});
async function api(path,method='GET',body,override){
  const response=await fetch((override||root)+path,{method,headers:{'X-Gym-Owner':'1','Content-Type':'application/json'},
    ...(body===undefined?{}:{body:JSON.stringify(body)})});
  const data=await response.json().catch(()=>({}));
  if(!response.ok)throw Error(data.error||'Finance request failed.');
  return data;
}
function useRequest(path,override){
  const [data,set]=useState(null),[error,setError]=useState('');
  useEffect(()=>{
    if(!path){set(null);return;}
    let active=true;
    setError('');
    api(path,'GET',undefined,override).then(value=>{if(active)set(value);}).catch(err=>{if(active)setError(err.message);});
    return ()=>{active=false;};
  },[path,override]);
  const reload=async()=>set(await api(path,'GET',undefined,override));
  return {data,error,reload};
}
function useAction(){
  const [state,set]=useState({busy:false,error:'',note:''});
  async function run(fn,note){
    set({busy:true,error:'',note:''});
    try {const value=await fn();set({busy:false,error:'',note:typeof note==='function'?note(value):note||''});return value;}
    catch(error){set({busy:false,error:error.message,note:''});}
  }
  return {...state,run};
}
const Button=({children,onClick,disabled,secondary=false,type='button'})=><button type={type} className={secondary?'ow-secondary':'ow-primary'} onClick={onClick} disabled={disabled}>{children}</button>;
const Panel=({title,children})=><section className="f6-panel"><h2>{title}</h2>{children}</section>;
const Feedback=({error,note,busy})=><>{error&&<p className="f6-error" role="alert">{error}</p>}
  {note&&<p className="f6-note" role="status">{note}</p>}{busy&&<p role="status">Working…</p>}</>;
const F=({label,value,onChange,type='text',...rest})=><label className="ow-field"><span>{label}</span><input type={type} value={value??''}
  onChange={e=>onChange(e.target.value)} {...rest}/></label>;
function Select({label,value,onChange,options,required}){
  return <label className="ow-field"><span>{label}</span><select aria-label={label} required={required} value={value??''} onChange={e=>onChange(e.target.value)}>
    {options.map(option=>{const [value,caption]=Array.isArray(option)?option:[option,option];return <option key={value} value={value}>{caption}</option>;})}
  </select></label>;
}
const M=({label,value,onChange,required=true})=><F label={label} type="number" min="0" step=".01" required={required} value={value/100||''}
  onChange={v=>onChange(Math.round(Number(v)*100))}/>;
const Check=({label,value,onChange})=><label className="ow-check"><input type="checkbox" checked={!!value} onChange={e=>onChange(e.target.checked)}/>{label}</label>;
const EditForm=({children,onSubmit,busy,label='Save',cancel})=><form className="f6-form" onSubmit={e=>{e.preventDefault();onSubmit();}}>
  <div className="f6-grid">{children}</div><div className="f6-actions"><Button type="submit" disabled={busy}>{label}</Button>
    {cancel&&<Button secondary onClick={cancel}>Cancel</Button>}</div></form>;
const Table=({headers,rows,empty='No records yet.'})=>rows.length?<div className="f6-table"><table><thead><tr>{headers.map((h,i)=><th key={i} scope="col">{h}</th>)}</tr></thead>
  <tbody>{rows.map(([id,...cells])=><tr key={id}>{cells.map((cell,i)=><td key={i}>{cell??'—'}</td>)}</tr>)}</tbody></table></div>:<p className="f6-muted">{empty}</p>;
const Metrics=({values})=><div className="f6-metrics">{values.map(([label,value])=><article key={label}><span>{label}</span><strong>{value}</strong></article>)}</div>;
const Tag=({children})=><span className={'f6-tag '+(['Exceeded','Rejected','Reversed'].includes(children)?'bad':children==='Warning'?'warning':'')}>{children}</span>;
const Link=({path,children})=><a className="ow-secondary" href={root+path} target="_blank" rel="noreferrer">{children}</a>;

function Range({range,set}){
  const [preset,setPreset]=useState('month');
  function choose(value){
    setPreset(value);
    const day=today(),first=day.slice(0,7)+'-01',previous=shift(first,-1);
    const values={today:{from:day,to:day},yesterday:{from:shift(day,-1),to:shift(day,-1)},week:{from:shift(day,-6),to:day},
      month:{from:first,to:day},previous:{from:previous.slice(0,7)+'-01',to:previous},year:{from:day.slice(0,4)+'-01-01',to:day}};
    if(value!=='custom')set(values[value]);
  }
  return <div className="f6-grid">
    <Select label="Date range" value={preset} onChange={choose} options={[[ 'today','Today'],['yesterday','Yesterday'],['week','Last 7 days'],
      ['month','Current month'],['previous','Previous month'],['year','Current year'],['custom','Custom date range']]}/>
    <F label="From date" type="date" value={range.from} onChange={v=>{if(v){setPreset('custom');set({...range,from:v});}}}/>
    <F label="To date" type="date" value={range.to} onChange={v=>{if(v){setPreset('custom');set({...range,to:v});}}}/>
  </div>;
}
const initialRange=()=>({from:today().slice(0,7)+'-01',to:today()});
function BudgetTable({values}){
  return <Table headers={['Budget','Limit','Paid net of recoveries','Remaining','Used','Status']}
    rows={values.map(row=>[row.id,row.name,money(row.limitPaise),money(row.usedPaise),money(row.leftPaise),row.limitPaise?row.percent+'%':'—',<Tag>{row.status}</Tag>])}/>;
}
function Overview(){
  const [range,set]=useState(initialRange);
  const {data,error}=useRequest('/dashboard'+params(range));
  return <Panel title="Finance Overview"><Range range={range} set={set}/><Feedback error={error}/>{data&&<>
    <Metrics values={[
      ['Today’s collection',money(data.today.grossPaise)],['Today’s expenses',money(data.today.expensesPaise)],['Today’s net cash flow',money(data.today.netCashFlowPaise)],
      ['Monthly income',money(data.month.grossPaise)],['Monthly expenses',money(data.month.expensesPaise)],['Monthly net cash flow',money(data.month.netCashFlowPaise)],
      ['Outstanding member dues',money(data.memberDuePaise)],['Pending expense payments',money(data.expenseDuePaise)],
      ['Upcoming recurring expenses',data.upcoming],['Expected cash balance',money(data.cashBalancePaise)],['Digital payment collection',money(data.stats.digitalCollectionPaise)],
    ]}/>
    <Panel title="Selected range"><Metrics values={[['Gross collections',money(data.stats.grossPaise)],['Paid expenses',money(data.stats.expensesPaise)],
      ['Net cash flow',money(data.stats.netCashFlowPaise)],['Refunds',money(data.stats.refundsPaise)],
      ['Net operating cash flow',money(data.stats.netOperatingPaise)],['Overall net movement',money(data.stats.overallMovementPaise)]]}/></Panel>
    <Panel title="Monthly budget"><BudgetTable values={data.budgets}/></Panel>
  </>}</Panel>;
}
function ExpenseFields({data,set,categories,recurring=false}){
  const active=categories.filter(row=>!row.archived||row._id===data.categoryId);
  return <>
    <F label={recurring?'Expense template':'Expense title'} value={data.title} onChange={v=>set('title',v)} required maxLength={120}/>
    <Select label="Expense category" value={data.categoryId} onChange={v=>set('categoryId',v)}
      options={[[ '','Select category'],...active.map(row=>[row._id,row.name])]} required/>
    <F label="Vendor name" value={data.vendor} onChange={v=>set('vendor',v)}/>
    <M label={recurring?'Expected amount (INR)':'Expense amount (INR)'} value={data.amountPaise} onChange={v=>set('amountPaise',v)}/>
    {!recurring&&<><F label="Expense date" type="date" value={data.date} onChange={v=>set('date',v)} required/>
      <F label="Due date" type="date" value={data.dueDate} onChange={v=>set('dueDate',v)} required/></>}
    <Select label="Expense classification" value={data.kind} onChange={v=>set('kind',v)} options={['Operating','Equipment']}/>
    <F label="Description" value={data.description} onChange={v=>set('description',v)} maxLength={480}/>
  </>;
}
const editForm=row=>Object.fromEntries(Object.keys(draft()).map(key=>[key,row[key]]));
function ExpenseDetail({row,owner,reload,close}){
  const [target,setTarget]=useState(''),[form,setForm]=useState({}),[key,setKey]=useState(makeKey);
  const action=useAction(),base='/expenses/'+row._id;
  const update=(name,value)=>setForm(old=>({...old,[name]:value}));
  const done=async(fn)=>action.run(async()=>{await fn();setTarget('');await reload();},'Expense updated.');
  function pick(value){
    setTarget(value);setKey(makeKey());
    setForm({amountPaise:row.balancePaise,mode:'Cash',date:today(),reference:'',reason:'',type:'Payment'});
  }
  async function fileUpload(file){
    if(!file)return;
    await done(async()=>{
      if(file.size>330000)throw Error('Upload a PDF, PNG or JPEG up to 330 KB.');
      const data=await new Promise((ok,no)=>{const reader=new FileReader();reader.onload=()=>ok(reader.result.split(',')[1]);reader.onerror=no;reader.readAsDataURL(file);});
      await api(base+'/document','POST',{name:file.name,mime:file.type,data});
    });
  }
  return <Panel title={row.title}>
    <div className="f6-actions"><Tag>{row.approval}</Tag><Tag>{row.paymentStatus}</Tag><Button secondary onClick={close}>Back to expenses</Button></div>
    <Metrics values={[['Amount',money(row.amountPaise)],['Paid',money(row.paidPaise)],['Unpaid',money(row.balancePaise)]]}/>
    <p>{row.categoryName} · {row.kind} · Due {row.dueDate}</p>{row.vendor&&<p>{row.vendor}</p>}{row.description&&<p>{row.description}</p>}
    <Feedback {...action}/>
    <div className="f6-actions">
      {row.approval==='Draft'&&<><label className="ow-field"><span>Upload supporting bill</span><input type="file" accept=".pdf,.png,.jpg,.jpeg" onChange={e=>fileUpload(e.target.files[0])}/></label>
        <Button secondary onClick={()=>done(()=>api(base+'/decision/submit','POST',{}))}>Submit for approval</Button></>}
      {row.document&&<Link path={base+'/document'}>Download supporting bill</Link>}
      {owner&&['Submitted','Draft'].includes(row.approval)&&<><Button onClick={()=>done(()=>api(base+'/decision/approve','POST',{}))}>Approve expense</Button>
        <Button secondary onClick={()=>pick('reject')}>Reject expense</Button></>}
      {owner&&row.approval==='Approved'&&<>
        {row.balancePaise>0&&<Button onClick={()=>pick('pay')}>Record expense payment</Button>}
        <Button secondary onClick={()=>pick('reverse')}>Reverse expense</Button></>}
      {owner&&!!row.payments?.length&&<Link path={base+'/receipt.pdf'}>{row.salary?'Salary acknowledgement PDF':'Expense receipt PDF'}</Link>}
    </div>
    {target&&<EditForm busy={action.busy} label={target==='pay'?'Save payment':target==='reverse'?'Confirm reversal':'Confirm rejection'} cancel={()=>setTarget('')}
      onSubmit={()=>done(()=>target==='pay'?api(base+'/pay','POST',(({reason,...rest})=>({...rest,key}))(form)):
        api(base+'/decision/'+target,'POST',target==='reject'?{reason:form.reason}:{reason:form.reason,reference:form.reference,date:form.date}))}>
      {target==='pay'&&<>
        <M label="Payment amount (INR)" value={form.amountPaise} onChange={v=>update('amountPaise',v)}/>
        <Select label="Payment mode" value={form.mode} onChange={v=>update('mode',v)} options={modes}/>
        {row.salary&&<Select label="Salary payment type" value={form.type} onChange={v=>update('type',v)} options={['Payment','Advance']}/>}
      </>}
      {target!=='reject'&&<><F label={target==='reverse'?'Recovery date':'Payment date'} type="date" value={form.date} onChange={v=>update('date',v)} required/>
        <F label={target==='reverse'?'Reversal reference':'Transaction reference'} value={form.reference} onChange={v=>update('reference',v)} required/></>}
      {target!=='pay'&&<F label="Correction reason" value={form.reason} onChange={v=>update('reason',v)} minLength={5} required/>}
    </EditForm>}
    {owner&&<>
      <h3>Payments</h3><Table headers={['Date','Type','Mode','Amount','Reference']} rows={(row.payments||[]).map(pay=>[pay.paymentId,stamp(pay.at),pay.type,pay.mode,money(pay.amountPaise),pay.reference])}/>
      <h3>Audit history</h3><Table headers={['Action','Time (IST)','Recorded by','Reason']} rows={(row.audit||[]).map((item,i)=>[i,item.action,stamp(item.at),item.actor.role,item.reason])}/>
    </>}
  </Panel>;
}
function Expenses({owner,newExpense}){
  const [filter,setFilter]=useState({q:'',status:'',category:'',before:'',salary:'0'}),[form,setForm]=useState(()=>newExpense?draft():null),[editing,setEditing]=useState(''),
    [selected,setSelected]=useState(''),[draftKey,setDraftKey]=useState(makeKey);
  const listing=useRequest('/expenses'+params(filter)),detail=useRequest(selected?'/expenses/'+selected:null),categories=useRequest('/categories');
  const action=useAction();
  const set=(key,value)=>setForm(old=>({...old,[key]:value}));
  const search=(key,value)=>setFilter(old=>({...old,[key]:value,before:''}));
  if(selected&&detail.data&&detail.data._id===selected)return <ExpenseDetail row={detail.data} owner={owner}
    reload={async()=>{await detail.reload();await listing.reload();}} close={()=>setSelected('')}/>;
  return <Panel title="Expenses">
    <Feedback {...action} error={action.error||listing.error||detail.error}/>
    <div className="f6-actions"><Button onClick={()=>{setEditing('');setDraftKey(makeKey());setForm(draft());}}><Plus size={16}/>Add expense</Button>
      {owner&&<><Link path={'/expenses.csv'+params(filter)}>Export expenses CSV</Link><Link path={'/expenses.pdf'+params(filter)}>Export expenses PDF</Link></>}</div>
    {form&&<Panel title={editing?'Edit draft expense':'Add expense'}>
      <EditForm busy={action.busy} label={editing?'Save draft changes':'Save expense draft'} cancel={()=>setForm(null)} onSubmit={()=>action.run(async()=>{
        const saved=await api('/expenses'+(editing?'/'+editing:''),editing?'PUT':'POST',editing?form:{...form,key:draftKey});
        setForm(null);await listing.reload();setSelected(saved._id);
      },'Expense draft saved.')}><ExpenseFields data={form} set={set} categories={categories.data||[]}/></EditForm>
    </Panel>}
    <div className="f6-grid"><F label="Search expenses" type="search" value={filter.q} onChange={v=>search('q',v)}/>
      <Select label="Approval filter" value={filter.status} onChange={v=>search('status',v)} options={[[ '','All statuses'],...statuses]}/>
      <Select label="Category filter" value={filter.category} onChange={v=>search('category',v)} options={[[ '','All categories'],...(categories.data||[]).map(row=>[row._id,row.name])]}/></div>
    <Table headers={['Expense','Category','Due','Amount','Paid','Approval','Payment','Action']} rows={(listing.data?.rows||[]).filter(row=>!row.salary).map(row=>[row._id,row.title,
      row.categoryName,row.dueDate,money(row.amountPaise),money(row.paidPaise),<Tag>{row.approval}</Tag>,row.paymentStatus,
      <div className="f6-actions"><Button secondary onClick={()=>setSelected(row._id)}>View {row.title}</Button>
        {row.approval==='Draft'&&<Button secondary onClick={()=>{setEditing(row._id);setForm(editForm(row));}}>Edit {row.title}</Button>}</div>])}/>
    {listing.data?.next&&<Button secondary onClick={()=>setFilter(old=>({...old,before:listing.data.next}))}>Older expenses</Button>}
  </Panel>;
}

function Categories(){
  const {data,error,reload}=useRequest('/categories');
  const [form,setForm]=useState(null),[editing,setEditing]=useState('');
  const action=useAction();
  function edit(row){
    setEditing(row?row._id:'');
    setForm(row?{name:row.name,budgetPaise:row.budgetPaise,archived:row.archived}:{name:'',budgetPaise:0,archived:false});
  }
  return <Panel title="Expense Categories"><Feedback {...action} error={action.error||error}/>
    <Button onClick={()=>edit(null)}>Create category</Button>
    {form&&<EditForm busy={action.busy} cancel={()=>setForm(null)} label="Save category" onSubmit={()=>action.run(async()=>{
      await api('/categories'+(editing?'/'+editing:''),editing?'PUT':'POST',form);setForm(null);await reload();
    },'Category saved.')}>
      <F label="Category name" value={form.name} onChange={name=>setForm({...form,name})} required/>
      <M label="Monthly category budget (INR)" value={form.budgetPaise} onChange={budgetPaise=>setForm({...form,budgetPaise})} required={false}/>
      <Check label="Archived category" value={form.archived} onChange={archived=>setForm({...form,archived})}/>
    </EditForm>}
    <Table headers={['Category','Monthly budget','Status','Actions']} rows={(data||[]).map(row=>[row._id,row.name,money(row.budgetPaise),row.archived?'Archived':'Active',
      <div className="f6-actions"><Button secondary onClick={()=>edit(row)}>Edit {row.name}</Button>
        <Button secondary onClick={()=>action.run(async()=>{await api('/categories/'+row._id,'PUT',{name:row.name,budgetPaise:row.budgetPaise,
          archived:!row.archived});await reload();},row.archived?'Category restored.':'Category archived.')}>{row.archived?'Restore ':'Archive '}{row.name}</Button></div>])}/>
  </Panel>;
}

function Income(){
  const [range,setRange]=useState(initialRange),[form,setForm]=useState(null),[reverse,setReverse]=useState(null),[key,setKey]=useState(makeKey);
  const {data,error,reload}=useRequest('/income'+params(range));
  const action=useAction();
  const change=(name,value)=>setForm(old=>({...old,[name]:value}));
  return <Panel title="Income"><Range range={range} set={setRange}/><Feedback {...action} error={action.error||error}/>
    <p className="f6-muted">Verified membership payments appear here automatically. Refunds are shown separately.</p>
    <Button onClick={()=>{setKey(makeKey());setForm({category:incomeTypes[0],amountPaise:0,mode:'Cash',date:today(),reference:'',description:''});}}>Record other income</Button>
    {form&&<EditForm busy={action.busy} label="Save other income" cancel={()=>setForm(null)} onSubmit={()=>action.run(async()=>{
      await api('/income','POST',{...form,key});setForm(null);await reload();
    },'Other income recorded.')}>
      <Select label="Income category" value={form.category} onChange={v=>change('category',v)} options={incomeTypes}/>
      <M label="Income amount (INR)" value={form.amountPaise} onChange={v=>change('amountPaise',v)}/>
      <Select label="Payment mode" value={form.mode} onChange={v=>change('mode',v)} options={modes}/>
      <F label="Received date" type="date" value={form.date} onChange={v=>change('date',v)} required/>
      <F label="Transaction reference" value={form.reference} onChange={v=>change('reference',v)} required/>
      <F label="Description" value={form.description} onChange={v=>change('description',v)}/>
    </EditForm>}
    {reverse&&<EditForm busy={action.busy} label="Confirm income reversal" cancel={()=>setReverse(null)} onSubmit={()=>action.run(async()=>{
      await api('/income/'+reverse.id+'/reverse','POST',{date:reverse.date,reference:reverse.reference,reason:reverse.reason});setReverse(null);await reload();
    },'Income reversal recorded.')}>
      <F label="Return date" type="date" value={reverse.date} onChange={date=>setReverse({...reverse,date})} required/>
      <F label="Refund reference" value={reverse.reference} onChange={reference=>setReverse({...reverse,reference})} required/>
      <F label="Correction reason" value={reverse.reason} onChange={reason=>setReverse({...reverse,reason})} required minLength={5}/>
    </EditForm>}
    <Table headers={['Type','Date','Description','Amount','Mode','Reference','Action']} rows={(data||[]).map(row=>[row.id,row.type,stamp(row.at),row.title,
      money(row.amountPaise),row.mode,row.reference,row.type==='Other income'?<Button secondary onClick={()=>setReverse({id:row.id,date:today(),reason:'',reference:''})}>Reverse income</Button>:null])}/>
  </Panel>;
}

function Recurring(){
  const {data,error,reload}=useRequest('/recurring'),categories=useRequest('/categories');
  const [form,setForm]=useState(null),[editing,setEditing]=useState('');
  const action=useAction();
  const change=(key,value)=>setForm(old=>({...old,[key]:value}));
  function formData(row){
    if(row)return Object.fromEntries(['expense','frequency','start','end','reminderDays','status'].map(k=>[k,row[k]]));
    const {date,dueDate,...expense}=draft();return {expense,frequency:'Monthly',start:today(),end:'',reminderDays:3,status:'Active'};
  }
  const send=(row,status)=>action.run(async()=>{await api('/recurring/'+row._id,'PUT',{...formData(row),status});await reload();},'Recurrence '+status.toLowerCase()+'.');
  return <Panel title="Recurring Expenses"><Feedback {...action} error={action.error||error}/>
    <div className="f6-actions"><Button onClick={()=>{setForm(formData());setEditing('');}}>Create recurring expense</Button>
      <Button secondary onClick={()=>action.run(()=>api('/recurring/run','POST',{dryRun:true}),r=>r.occurrences+' due occurrences.')}>Preview due generation</Button>
      <Button secondary onClick={()=>action.run(async()=>{const r=await api('/recurring/run','POST',{dryRun:false});await reload();return r;},r=>r.occurrences+' expense drafts generated.')}>Generate due expenses</Button></div>
    {form&&<EditForm busy={action.busy} label="Save recurrence" cancel={()=>setForm(null)} onSubmit={()=>action.run(async()=>{
      await api('/recurring'+(editing?'/'+editing:''),editing?'PUT':'POST',form);setForm(null);await reload();
    },'Recurrence saved.')}>
      <ExpenseFields data={form.expense} set={(key,value)=>change('expense',{...form.expense,[key]:value})} categories={categories.data||[]} recurring/>
      <Select label="Frequency" value={form.frequency} onChange={v=>change('frequency',v)} options={['Daily','Weekly','Monthly','Quarterly','Yearly']}/>
      <F label="Start date" type="date" value={form.start} onChange={v=>change('start',v)} required/>
      <F label="End date" type="date" value={form.end} onChange={v=>change('end',v)}/>
      <F label="Reminder days" type="number" min="0" max="31" value={form.reminderDays} onChange={v=>change('reminderDays',Number(v))} required/>
    </EditForm>}
    <Table headers={['Template','Frequency','Expected cost','Next due date','Status','Actions']} rows={(data||[]).map(row=>[row._id,row.expense.title,row.frequency,
      money(row.expense.amountPaise),row.next,<Tag>{row.status}</Tag>,<div className="f6-actions">{row.status!=='Stopped'&&<>
        <Button secondary onClick={()=>{setEditing(row._id);setForm(formData(row));}}>Edit schedule</Button>
        {row.status==='Active'?<Button secondary onClick={()=>send(row,'Paused')}>Pause</Button>:<Button secondary onClick={()=>send(row,'Active')}>Resume</Button>}
        <Button secondary onClick={()=>send(row,'Stopped')}>Stop</Button></>}</div>])}/>
  </Panel>;
}

function Salaries(){
  const {data,error,reload}=useRequest('/salaries');
  const [form,setForm]=useState(null),[month,setMonth]=useState(()=>today().slice(0,7)),[selected,setSelected]=useState('');
  const detail=useRequest(selected?'/expenses/'+selected:null);
  const action=useAction();
  const update=(key,value)=>setForm(old=>({...old,[key]:value}));
  function edit(row){
    const initial={staffId:'',name:'',designation:'',monthlyPaise:0,joining:today(),dueDay:1,bonusPaise:0,deductionsPaise:0,active:true};
    setForm(row?Object.fromEntries(Object.keys(initial).map(key=>[key,row[key]])):initial);
  }
  if(selected&&detail.data&&detail.data._id===selected)return <ExpenseDetail row={detail.data} owner reload={async()=>{await detail.reload();await reload();}} close={()=>setSelected('')}/>;
  return <Panel title="Staff Salaries"><Feedback {...action} error={action.error||error}/>
    <div className="f6-actions"><Button onClick={()=>edit(null)}>Configure salary</Button><F label="Salary month" type="month" value={month} onChange={setMonth}/></div>
    {form&&<EditForm busy={action.busy} label="Save salary profile" cancel={()=>setForm(null)} onSubmit={()=>action.run(async()=>{
      await api('/salaries','PUT',form);setForm(null);await reload();
    },'Salary profile saved.')}>
      <Select label="Staff account" value={form.staffId} onChange={v=>update('staffId',v)} options={[[ '','Select staff'],...(data?.staff||[]).map(s=>[s._id,s.email])]} required/>
      <F label="Staff name" value={form.name} onChange={v=>update('name',v)} required/>
      <F label="Designation" value={form.designation} onChange={v=>update('designation',v)} required/>
      <M label="Monthly salary (INR)" value={form.monthlyPaise} onChange={v=>update('monthlyPaise',v)}/>
      <F label="Staff joining date" type="date" value={form.joining} onChange={v=>update('joining',v)} required/>
      <F label="Salary due day" type="number" min="1" max="31" value={form.dueDay} onChange={v=>update('dueDay',Number(v))} required/>
      <M label="Bonus (INR)" value={form.bonusPaise} onChange={v=>update('bonusPaise',v)} required={false}/>
      <M label="Deductions (INR)" value={form.deductionsPaise} onChange={v=>update('deductionsPaise',v)} required={false}/>
      <Check label="Active salary profile" value={form.active} onChange={v=>update('active',v)}/>
    </EditForm>}
    <Table headers={['Staff','Designation','Monthly salary','Due day','Actions']} rows={(data?.profiles||[]).map(row=>[
      row._id,row.name,row.designation,money(row.monthlyPaise),row.dueDay,<div className="f6-actions"><Button secondary onClick={()=>edit(row)}>Edit salary</Button>
        {row.active&&<Button secondary onClick={()=>action.run(async()=>{await api('/salaries/'+row.staffId+'/generate','POST',{month});await reload();},'Salary record ready.')}>Generate salary</Button>}</div>])}/>
    <h3>Salary records</h3>
    <Table headers={['Staff','Month','Payable','Bonus','Deductions','Advance paid','Total paid','Remaining','Actions']} rows={(data?.records.rows||[]).map(row=>[
      row._id,row.salary.name,row.salary.month,money(row.amountPaise),money(row.salary.bonusPaise),money(row.salary.deductionsPaise),
      money(row.payments.filter(p=>p.type==='Advance').reduce((sum,p)=>sum+p.amountPaise,0)),money(row.paidPaise),money(row.balancePaise),
      <Button secondary onClick={()=>setSelected(row._id)}>View salary record</Button>])}/>
  </Panel>;
}

function Cashbook(){
  const [day,setDay]=useState(today),[target,setTarget]=useState(''),[form,setForm]=useState({}),[refKey,setRefKey]=useState(makeKey);
  const {data,error,reload}=useRequest('/cashbook'+params({day})),history=useRequest('/cashbook/closures');
  const action=useAction();
  const begin=value=>{
    setTarget(value);setRefKey(makeKey());
    setForm(value==='close'?{countedPaise:Math.max(0,data.expectedPaise),explanation:''}:value==='reopen'?{reason:''}:
      {type:movementTypes[0],date:day,amountPaise:0,reference:'',description:''});
  };
  const update=(key,value)=>setForm(old=>({...old,[key]:value}));
  function submit(){
    return action.run(async()=>{
      if(target==='movement')await api('/cashbook/movement','POST',{...form,key:refKey});
      else if(target==='reverse')await api('/cashbook/movement/'+form.id+'/reverse','POST',{date:form.date,reason:form.reason,reference:form.reference});
      else await api('/cashbook/'+day+'/'+target,'POST',form);
      setTarget('');await reload();await history.reload();
    },target==='close'?'Cashbook day closed.':target==='reopen'?'Cashbook day reopened.':'Cashbook movement recorded.');
  }
  return <Panel title="Cashbook">
    <div className="f6-grid"><F label="Cashbook date" type="date" value={day} onChange={date=>{if(date){setDay(date);setTarget('');}}}/></div>
    <Feedback {...action} error={action.error||error}/>
    {data&&<><Metrics values={[['Opening cash',money(data.openingPaise)],['Cash received',money(data.totals.cashReceivedPaise)],
      ['Cash expenses',money(data.totals.cashExpensesPaise)],['Cash refunds',money(data.totals.cashRefundsPaise)],
      ['Bank deposits',money(data.totals.cashDepositsPaise)],['Bank withdrawals',money(data.totals.cashWithdrawalsPaise)],
      ['Owner contributions',money(data.totals.ownerCashContributionsPaise)],['Owner withdrawals',money(data.totals.ownerCashWithdrawalsPaise)],
      ['Expected closing cash',money(data.expectedPaise)],['Counted cash',data.closure?money(data.closure.countedPaise):'—'],
      ['Recorded variance',data.closure?money(data.closure.differencePaise):'—']]}/>
      {data.driftPaise!==0&&<Feedback error={'Ledger changed after close by '+money(data.driftPaise)+'. Reopen and reconcile the day.'}/>}
      <div className="f6-actions"><Button secondary onClick={()=>begin('movement')}>Record cash movement</Button>
        {data.closure?.status==='Closed'?<Button onClick={()=>begin('reopen')}>Reopen day</Button>:<Button onClick={()=>begin('close')}>Close cashbook day</Button>}</div>
      {target&&<EditForm busy={action.busy} label={target==='close'?'Confirm cash count':target==='reopen'?'Confirm reopening':target==='reverse'?'Confirm movement reversal':'Save cash movement'}
        cancel={()=>setTarget('')} onSubmit={submit}>
        {target==='movement'&&<>
          <Select label="Cash movement type" value={form.type} onChange={v=>update('type',v)} options={movementTypes}/>
          <M label="Cash amount (INR)" value={form.amountPaise} onChange={v=>update('amountPaise',v)}/>
          <F label="Movement date" type="date" value={form.date} onChange={v=>update('date',v)} required/>
          <F label="Movement reference" value={form.reference} onChange={v=>update('reference',v)} required/>
          <F label="Description" value={form.description} onChange={v=>update('description',v)}/>
        </>}
        {target==='close'&&<>
          <M label="Actual counted cash (INR)" value={form.countedPaise} onChange={v=>update('countedPaise',v)} required={false}/>
          <F label="Variance explanation" value={form.explanation} onChange={v=>update('explanation',v)} required={form.countedPaise!==data.expectedPaise}/>
        </>}
        {['reopen','reverse'].includes(target)&&<F label="Correction reason" value={form.reason} onChange={v=>update('reason',v)} minLength={5} required/>}
        {target==='reverse'&&<>
          <F label="Reversal date" type="date" value={form.date} onChange={v=>update('date',v)} required/>
          <F label="Reversal reference" value={form.reference} onChange={v=>update('reference',v)} required/>
        </>}
      </EditForm>}
      <h3>Physical cash entries</h3>
      <Table headers={['Date','Type','Title','Amount','Reference','Action']} rows={data.totals.transactions.map(row=>[
        row.id,stamp(row.at),row.type,row.title,money(row.amountPaise),row.reference,
        movementTypes.includes(row.type)&&!/reverse$/.test(String(row.id))?<Button secondary onClick={()=>{setTarget('reverse');setForm({id:row.id,date:today(),reference:'',reason:''});}}>Reverse movement</Button>:null])}/>
    </>}
    <h3>Daily closing history</h3>
    <Table headers={['Day','Status','Expected cash','Counted cash','Difference','Explanation']} rows={(history.data||[]).map(row=>[
      row._id,row.day,<Tag>{row.status}</Tag>,money(row.expectedPaise),money(row.countedPaise),money(row.differencePaise),row.explanation])}/>
    {data?.closure?.history&&<Table headers={['Audit action','Time (IST)','Reason or explanation']} rows={data.closure.history.map((row,index)=>[
      index,row.action,stamp(row.closedAt||row.at),row.reason||row.explanation])}/>}
  </Panel>;
}
function Dues(){
  const {data,error}=useRequest('/dashboard');
  return <Panel title="Pending Dues"><Feedback error={error}/>
    {data&&<Metrics values={[['Outstanding member dues',money(data.memberDuePaise)],['Pending expense payments',money(data.expenseDuePaise)]]}/>}
    <h3>Member dues</h3><Table headers={['Member','ID','Plan','Outstanding']} rows={(data?.dues||[]).map(row=>[row.id,row.name,row.number,row.plan,money(row.duePaise)])}/>
    <h3>Expense dues</h3><Table headers={['Expense','Category','Due date','Outstanding']} rows={(data?.unpaid||[]).map(row=>[row.expenseId,row.title,row.category,row.dueDate,money(row.amountPaise)])}/>
  </Panel>;
}
function Bars({title,rows,onPick}){
  const max=Math.max(1,...rows.map(r=>Math.abs(r.amountPaise)));
  return <section className="f6-chart" aria-label={title}><h3>{title}</h3>
    {rows.length?rows.map((row,i)=><button key={row.name+'-'+i} type="button" onClick={()=>onPick(row)} className="f6-bar"
      title={row.name+' '+money(row.amountPaise)}><span>{row.name}</span><i style={{width:Math.max(2,Math.abs(row.amountPaise/max)*100)+'%'}}/>
      <strong>{money(row.amountPaise)}</strong></button>):<p className="f6-muted">No transactions in this range.</p>}
  </section>;
}
function Analytics(){
  const [range,setRange]=useState(initialRange),[filters,setFilters]=useState({mode:'',category:''}),[focus,focusOn]=useState(null);
  const query=params({...range,...filters}),{data,error}=useRequest('/dashboard'+query),categories=useRequest('/categories');
  const m=data?.stats;
  const set=(key,value)=>{setFilters(old=>({...old,[key]:value}));focusOn(null);};
  const detail=(predicate)=>({name,amountPaise})=>focusOn({name,amountPaise,predicate:predicate?row=>predicate(row,name):()=>true});
  const monthRows=m?.monthly.map(row=>({name:row.name,amountPaise:row.netPaise}))||[];
  const dayRows=m?.daily.map(row=>({name:row.name,amountPaise:row.incomePaise}))||[];
  const activeReport=m?.transactions.filter(row=>!focus||focus.predicate(row))||[];
  const chooseMonth=({name})=>{const day=today(),first=day.slice(0,7)+'-01';
    const past=shift(first,-1);setRange(name==='Current month'?{from:first,to:day}:{from:past.slice(0,7)+'-01',to:past});focusOn(null);};
  return <Panel title="Financial Analytics"><Range range={range} set={value=>{setRange(value);focusOn(null);}}/>
    <div className="f6-grid">
      <Select label="Payment method filter" value={filters.mode} onChange={v=>set('mode',v)} options={[[ '','All payment methods'],...modes,'Razorpay']}/>
      <Select label="Analytics category filter" value={filters.category} onChange={v=>set('category',v)} options={[[ '','All categories'],
        ...incomeTypes,'Membership',...(categories.data||[]).map(r=>[r._id,r.name])]}/>
    </div>
    <Feedback error={error}/>
    <div className="f6-actions"><Link path={'/analytics.csv'+query}>Export finance CSV</Link><Link path={'/analytics.pdf'+query}>Export finance PDF</Link></div>
    {m&&<>
      <Metrics values={[['Gross collections',money(m.grossPaise)],['Paid expenses',money(m.expensesPaise)],['Net cash flow',money(m.netCashFlowPaise)],
        ['Salary spending',money(m.salaryPaise)],['Prior calendar month net cash flow',money(data.previousMonth.netCashFlowPaise)]]}/>
      <div className="f6-grid">
        <Bars title="Income versus expenses" rows={[{name:'Income',amountPaise:m.grossPaise},{name:'Expenses',amountPaise:m.expensesPaise}]}
          onPick={detail((row,name)=>name==='Expenses'?row.type==='Expense':['Membership','Other income'].includes(row.type))}/>
        <Bars title="Daily collection trends" rows={dayRows} onPick={detail((row,name)=>dateFormat.format(new Date(row.at))===name)}/>
        <Bars title="Monthly cash flow" rows={monthRows} onPick={detail((row,name)=>dateFormat.format(new Date(row.at)).slice(0,7)===name)}/>
        <Bars title="Expense categories" rows={m.expenseCategories} onPick={detail((row,name)=>row.type==='Expense'&&row.category===name)}/>
        <Bars title="Payment modes" rows={m.paymentModes} onPick={detail((row,name)=>row.mode===name)}/>
        <Bars title="Membership plan revenue" rows={m.plans} onPick={detail((row,name)=>row.type==='Membership'&&row.plan===name)}/>
        <Bars title="New admissions versus renewals" rows={m.admission} onPick={detail((row,name)=>row.type==='Membership'&&row.admission===name)}/>
        <Bars title="Outstanding member dues trend" rows={data.duesTrend.map(row=>({name:row.day,amountPaise:row.memberPaise}))} onPick={row=>focusOn({...row,predicate:()=>false,summary:'Saved outstanding balance at that snapshot.'})}/>
        <Bars title="Staff salary spending" rows={m.salaryByMonth||[]} onPick={detail((row,name)=>row.type==='Expense'&&row.salary&&dateFormat.format(new Date(row.at)).slice(0,7)===name)}/>
        <Bars title="Month-over-month cash flow" rows={[{name:'Previous month',amountPaise:data.previousMonth.netCashFlowPaise},{name:'Current month',amountPaise:data.month.netCashFlowPaise}]} onPick={chooseMonth}/>
      </div>
      <h3>Budget versus actual</h3><BudgetTable values={data.budgets}/>
      <h3>{focus?'Transactions · '+focus.name:'Recent transactions'}</h3>
      {focus&&<div className="f6-actions"><strong>{money(focus.amountPaise)}</strong><Button secondary onClick={()=>focusOn(null)}>Clear chart selection</Button></div>}
      {focus?.summary?<p>{focus.summary}</p>:<Table headers={['Type','Date','Title','Mode','Amount','Reference']} rows={activeReport.map(row=>[row.id,row.type,stamp(row.at),row.title,row.mode,money(row.amountPaise),row.reference])}/>}
      {m.transactionCount>150&&<p className="f6-muted">Showing the latest 150 matching entries. The CSV includes the full selected range.</p>}
    </>}
  </Panel>;
}
function Reports(){
  const [period,setPeriod]=useState('daily');
  const {data,error}=useRequest('/reports/'+period+'/preview','/api/owner/phase3');
  const history=useRequest('/reports','/api/owner/phase3');
  const pdf='/api/owner/phase3/reports/'+period+'/preview.pdf';
  return <Panel title="Financial Reports"><Feedback error={error||history.error}/>
    <div className="f6-actions"><Select label="Report period" value={period} onChange={setPeriod} options={[[ 'daily','Daily'],['monthly','Monthly'],['weekly','Weekly']]}/>
      <a className="ow-primary" href={pdf} target="_blank" rel="noreferrer"><FileText size={16}/>Open report PDF</a>
      <a className="ow-secondary" href={pdf} download={'finance-'+period+'.pdf'}>Download report PDF</a></div>
    {data&&<><p className="f6-muted">Cash-basis business report · Cutoff {data.cutoff} IST. Download the PDF to print.</p>
      <dl className="f6-report">{data.lines.map(([name,value])=><div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>
      {!!data.financeDetail?.length&&<Panel title="Monthly business detail">
        <Table headers={['Metric','Value']} rows={data.financeDetail.map(([name,value],i)=>[i,name,value])}/>
      </Panel>}</>}
    <h3>Scheduled reports</h3>
    <Table headers={['Period','Generated','PDF']} rows={(history.data||[]).map(row=>[row.key,row.key,stamp(row.generatedAt),
      <a href={'/api/owner/phase3/reports/'+row.key+'/pdf'} target="_blank" rel="noreferrer">Open saved PDF</a>])}/>
  </Panel>;
}
function Settings(){
  const {data,error,reload}=useRequest('/settings');
  const [form,setForm]=useState(null);
  const action=useAction();
  const current=form||data;
  const change=(key,value)=>setForm(old=>({...old||data,[key]:value}));
  const flags=[['dueAlerts','Pending expense reminders'],['salaryAlerts','Salary due reminders'],['rentAlerts','Rent due reminders'],
    ['budgetAlerts','Budget alerts'],['monthlyReports','Schedule monthly financial reports']];
  return <Panel title="Finance Settings"><Feedback {...action} error={action.error||error}/>
    {current&&<EditForm busy={action.busy} label="Save finance settings" onSubmit={()=>action.run(async()=>{
      const {staffAccounts,...body}=current;await api('/settings','PUT',body);await reload();setForm(null);
    },'Finance settings saved.')}>
      <M label="Monthly expense budget (INR)" value={current.monthlyBudgetPaise} onChange={v=>change('monthlyBudgetPaise',v)} required={false}/>
      <F label="Budget warning percent" value={current.warning} type="number" min="1" max="99" onChange={v=>change('warning',Number(v))} required/>
      <F label="Due reminder lead days" value={current.reminderDays} type="number" min="0" max="31" onChange={v=>change('reminderDays',Number(v))} required/>
      {flags.map(([key,label])=><Check key={key} label={label} value={current[key]} onChange={v=>change(key,v)}/>)}
      <div className="f6-wide"><h3>Staff expense permissions</h3><p className="f6-muted">Authorized staff can create and submit their own expenses.</p>
        {(current.staffAccounts||[]).map(row=><Check key={row._id} label={'Allow '+row.email} value={current.staff.includes(row._id)}
          onChange={v=>change('staff',v?[...current.staff,row._id]:current.staff.filter(id=>id!==row._id))}/>)}</div>
    </EditForm>}
  </Panel>;
}
export function Finance({owner,initialView,newExpense}){
  const available=owner?views:['Expenses'];
  const [view,show]=useState(()=>available.includes(initialView)?initialView:available[0]);
  const content={'Finance Overview':<Overview/>,'Income':<Income/>,'Expenses':<Expenses owner={owner} newExpense={newExpense}/>,'Expense Categories':<Categories/>,
    'Recurring Expenses':<Recurring/>,'Staff Salaries':<Salaries/>,'Cashbook':<Cashbook/>,'Pending Dues':<Dues/>,
    'Financial Analytics':<Analytics/>,'Financial Reports':<Reports/>,'Finance Settings':<Settings/>};
  return <div className="f6"><nav aria-label="Finance sections" className="f6-nav">{available.map(name=><button type="button" key={name}
    className={view===name?'ow-primary':'ow-secondary'} onClick={()=>show(name)} aria-current={view===name?'page':undefined}>
    {name==='Finance Overview'&&<Wallet size={15}/>} {name==='Financial Analytics'&&<BarChart3 size={15}/>} {name}</button>)}</nav>{content[view]}</div>;
}
