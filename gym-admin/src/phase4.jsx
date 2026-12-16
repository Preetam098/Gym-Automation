import React, { useEffect, useState } from 'react';
import { Building2, Dumbbell, UserPlus, Activity, Settings, Bell, Wallet, ClipboardList, ShieldCheck, CreditCard, Calendar, Check, Copy, ArrowLeft } from 'lucide-react';
import './phase4.css';

export const platformPages = [
  ['overview','Overview',Building2],['onboard','Add New Gym',UserPlus],['saas-plans','Subscription Plans',Wallet],
  ['client-billing','Client Billing',CreditCard],['upcoming-renewals','Upcoming Renewals',Calendar],['provisioning','Provisioning Jobs',ClipboardList],
  ['automation-health','Automation Health',Activity],['platform-activity','Activity Logs',Bell],['platform-settings','Settings',Settings],
];
const stages=['Gym information','Owner information','SaaS subscription','Business settings','Integrations','Review and create'];
const blank=[{name:'',logo:'',email:'',phone:'',address:'',city:'',state:'',pin:'',country:'India',timezone:'Asia/Kolkata',currency:'INR'},
  {name:'',email:'',phone:'',language:'English'},
  {planId:'',cycle:'monthly',feePaise:0,discountPaise:0,trialDays:0,startDate:'',nextBillingDate:'',paymentStatus:'Unpaid'},
  {plans:[],partialAllowed:false,minimumPartialPaise:0,reminderTime:'09:00',reportTime:'22:00',activationPolicy:'full'},
  {mode:'none',sheetId:'',signupFormId:'',enquiryFormId:'',signupUrl:''}];
const planFeatures={whatsapp:'WhatsApp',email:'Email',payments:'Payment integrations',reports:'Reports',google:'Google',attendance:'Attendance entitlement',memberPortal:'Member portal entitlement'};
const payment = value => new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR'}).format((value||0)/100);
const when = value => value ? new Date(value).toLocaleString('en-IN',{timeZone:'Asia/Kolkata'}) : '—';
const readable = value => value?.replace(/([A-Z])/g,' $1').replace(/^./,l=>l.toUpperCase());
const uuid = () => Array.from(crypto.getRandomValues(new Uint8Array(12)),n=>n.toString(16).padStart(2,'0')).join('');
const todayInIndia = () => new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());

async function request(base,path,method='GET',body) {
  const header = base==='/api/public'?'X-Gym-Public':base.startsWith('/api/owner')?'X-Gym-Owner':'X-Gym-Admin';
  const response=await fetch(base+path,{method,headers:{[header]:'1','Content-Type':'application/json'},
    ...(body===undefined?{}:{body:JSON.stringify(body)})});
  const result=await response.json().catch(()=>({}));
  if(!response.ok) throw Error(result.error||'The request could not be completed.');
  return result;
}
const admin=(...args)=>request('/api/phase4-admin',...args);
const shared=(...args)=>request('/api/public',...args);
export const phase4Owner=(...args)=>request('/api/owner/phase4',...args);
export const requestOwnerReset=email=>shared('/forgot','POST',{email});

function useData(path, api=admin) {
  const [data,set]=useState(null);
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const reload=async()=>set(await api(path));
  useEffect(()=>{set(null);setError('');reload().catch(e=>setError(e.message));},[path]);
  const run=async(action)=>{
    setError('');setBusy(true);
    try{return await action();}
    catch(e){setError(e.message);}
    finally{setBusy(false);}
  };
  return {data,error,busy,run,reload};
}

function Field({name,label,value,type='text',onChange,options,required=true,readOnly=false,min,max,step,autoComplete}) {
  const props={name,value:value??'',required,onChange:e=>onChange?.(e.target.value),readOnly,min,max,step,autoComplete};
  return <label className="p4-field"><span>{label}</span>{options
    ? <select {...props} aria-label={label}>{options.map(option=>{
      const [id,text]=Array.isArray(option)?option:[option,option];
      return <option key={id} value={id}>{text}</option>;
    })}</select> : <input {...props} type={type}/>}</label>;
}
const CheckBox=({value,onChange,children,disabled})=><label className="p4-check"><input type="checkbox" checked={Boolean(value)} onChange={e=>onChange(e.target.checked)} disabled={disabled}/>{children}</label>;
const Button=({children,action,disabled,secondary=false,type='button'})=><button type={type} className={secondary?'p4-secondary':'p4-primary'} onClick={action} disabled={disabled}>{children}</button>;
const Panel=({title,children})=><section className="p4-panel">{title&&<h2>{title}</h2>}{children}</section>;
const Feedback=({error,busy,note})=><>{error&&<p className="p4-error" role="alert">{error}</p>}{busy&&<p role="status">Working…</p>}{note&&<p role="status">{note}</p>}</>;
const currencyField=(label,key,data,set)=> <Field label={label} name={key} type="number" min="0" step=".01" value={data[key]/100}
  onChange={value=>set(key,Math.round(Number(value)*100))}/>;
const Table=({headers,rows,empty='No records yet.'})=>rows.length?<div className="p4-table"><table><thead><tr>{headers.map(label=><th key={label} scope="col">{label}</th>)}</tr></thead>
  <tbody>{rows.map(([key,...cells])=><tr key={key}>{cells.map((cell,i)=><td key={i}>{cell??'—'}</td>)}</tr>)}</tbody></table></div>:<p className="p4-muted">{empty}</p>;
const badge=status=><span className="p4-badge">{status}</span>;
const detailsLink=(gym,label)=> <a href={'#gym/'+gym.id}>{label||gym.name}</a>;

function profileFields(data,set) {
  return <>
    {[['Gym name','name'],['Business email','email','email'],['Business phone','phone','tel'],['Street address','address'],['City','city'],
      ['State','state'],['PIN code','pin']].map(([label,key,type])=><Field key={key} label={label} name={key} type={type} value={data[key]} onChange={value=>set(key,value)}/>)}
    <Field label="Country" name="country" value={data.country} readOnly/>
    <Field label="Timezone" name="timezone" value={data.timezone} readOnly/>
    <Field label="Currency" name="currency" value={data.currency} readOnly/>
    <label className="p4-field"><span>Gym logo</span><input type="file" accept="image/png,image/jpeg" onChange={e=>{
      const file=e.target.files[0];
      if(!file)return;
      if(file.size>350000){e.target.setCustomValidity('Choose a logo under 350 KB.');e.target.reportValidity();return;}
      e.target.setCustomValidity('');
      const reader=new FileReader();reader.onload=()=>set('logo',reader.result);reader.readAsDataURL(file);
    }}/></label>
    {data.logo&&<img className="p4-logo" alt="Gym logo" src={data.logo}/>}
  </>;
}

function subscriptionFields(data,set,plans) {
  const plan=plans.find(row=>row._id===data.planId);
  return <>
    <Field label="SaaS plan" name="planId" value={data.planId} options={[[ '', 'Choose a plan'],...plans.filter(row=>row.active).map(row=>[row._id,row.name])]}
      onChange={value=>{
        const selected=plans.find(row=>row._id===value);
        set('planId',value);
        if(selected){set('feePaise',selected[data.cycle+'Paise']);set('trialDays',selected.trialDays);}
      }}/>
    <Field label="Billing cycle" name="cycle" value={data.cycle} options={['monthly','yearly']} onChange={value=>{
      set('cycle',value);if(plan)set('feePaise',plan[value+'Paise']);
    }}/>
    {currencyField('Subscription amount (INR)','feePaise',data,set)}
    {currencyField('Discount (INR)','discountPaise',data,set)}
    <Field label="Trial days" name="trialDays" type="number" min="0" max="365" value={data.trialDays} onChange={value=>set('trialDays',Number(value))}/>
    <Field label="Start date" name="startDate" type="date" value={data.startDate} onChange={value=>set('startDate',value)}/>
    <Field label="Next billing date" name="nextBillingDate" type="date" value={data.nextBillingDate} onChange={value=>set('nextBillingDate',value)}/>
    <Field label="Payment status" name="paymentStatus" value={data.paymentStatus} onChange={value=>set('paymentStatus',value)} options={['Paid','Unpaid']}/>
  </>;
}

function businessFields(data,set) {
  return <>
    <div className="p4-wide"><h3>Membership plan defaults</h3>
      {data.plans.map((plan,i)=>{
        const change=(key,value)=>set('plans',data.plans.map((row,index)=>i===index?{...row,[key]:value}:row));
        return <div key={i} className="p4-grid p4-subpanel">
          <Field label={'Plan '+(i+1)+' name'} value={plan.name} onChange={value=>change('name',value)}/>
          <Field label="Duration in months" type="number" min="1" max="60" value={plan.months} onChange={value=>change('months',Number(value))}/>
          {currencyField('Membership price (INR)','feePaise',plan,change)}
          {currencyField('Joining fee (INR)','joiningFeePaise',plan,change)}
          <CheckBox value={plan.partialEligible} onChange={value=>change('partialEligible',value)}>Eligible for partial payments</CheckBox>
          <Button secondary action={()=>set('plans',data.plans.filter((_,index)=>index!==i))}>Remove plan</Button>
        </div>;
      })}
      <Button secondary disabled={data.plans.length>=12} action={()=>set('plans',[...data.plans,{name:'',months:1,feePaise:100000,joiningFeePaise:0,active:true,partialEligible:false}])}>Add default membership plan</Button>
    </div>
    <CheckBox value={data.partialAllowed} onChange={value=>set('partialAllowed',value)}>Allow partial payments</CheckBox>
    {currencyField('Minimum partial payment (INR)','minimumPartialPaise',data,set)}
    <Field label="Activation policy" value={data.activationPolicy} onChange={value=>set('activationPolicy',value)}
      options={[[ 'full','Full payment required'],['partial','Eligible part payment can activate']]}/>
    <Field label="Default reminder time" type="time" value={data.reminderTime} onChange={value=>set('reminderTime',value)}/>
    <Field label="Owner report time" type="time" value={data.reportTime} onChange={value=>set('reportTime',value)}/>
  </>;
}

function googleFields(data,set) {
  return <>
    <Field label="Google registration mode" value={data.mode} onChange={value=>set('mode',value)}
      options={[[ 'none','Built-in only'],['existing','Connect existing staging Forms and Sheets'],['create','Prepare new Google resources']]}/>
    <p className="p4-muted">WhatsApp, SMTP, Razorpay and Direct UPI can be configured in the Owner dashboard. Automation readiness appears in Automation Health.</p>
    {data.mode==='existing'&&[['Workbook ID','sheetId'],['Signup Form editor ID','signupFormId'],['Enquiry Form editor ID','enquiryFormId'],
      ['Signup responder URL','signupUrl']].map(([label,key])=><Field key={key} label={label} value={data[key]} onChange={value=>set(key,value)}/>)}
    {data.mode==='create'&&<p>Use the Google setup instructions in Gym details to create and link the isolated response files. Built-in registration will stay available.</p>}
  </>;
}

function Wizard({draftId}) {
  const {data:plans,error,busy,run}=useData('/plans');
  const [step,setStep]=useState(0);
  const [draft,setDraft]=useState(()=>structuredClone(blank));
  const [saved,setSaved]=useState(draftId||'');
  const [requestId]=useState(uuid);
  const [note,setNote]=useState('');
  const [loaded,setLoaded]=useState(!draftId);
  useEffect(()=>{
    if(!draftId) return;
    run(async()=>{
      const existing=await admin('/drafts/'+draftId);
      if(existing.state!=='Draft'){window.location.hash='provisioning/'+draftId;return;}
      setDraft(blank.map((row,i)=>existing.draft[i]||structuredClone(row)));
      setLoaded(true);
    });
  },[draftId]);
  const data=draft[step];
  const update=(key,value)=>setDraft(current=>current.map((row,index)=>index===step?{...row,[key]:value}:row));
  function defaultDates(){
    if(draft[2].startDate)return;
    const today=todayInIndia();
    const next=new Date(today+'T00:00:00Z');
    next.setUTCDate(next.getUTCDate()+30);
    setDraft(current=>current.map((row,index)=>index===2?{...row,startDate:today,nextBillingDate:next.toISOString().slice(0,10)}:row));
  }
  async function save(){
    const id=saved||(await admin('/drafts','POST',{id:requestId})).id;
    setSaved(id);
    const result=await admin('/drafts/'+id+'/'+step,'PUT',data);
    setNote('Draft saved.');
    return result;
  }
  async function submit(event){
    event.preventDefault();
    await run(async()=>{
      if(step===5){const result=await admin('/drafts/'+saved+'/run','POST',{});window.location.hash='provisioning/'+result.id;return;}
      await save();
      setNote('');
      if(step===1)defaultDates();
      setStep(step+1);
    });
  }
  return <Panel title="Add New Gym"><ol className="p4-steps">{stages.map((title,index)=><li key={title} aria-current={index===step?'step':undefined}>{index+1}. {title}</li>)}</ol>
    <Feedback error={error} busy={busy} note={note}/>
    {loaded&&<form className="p4-form" onSubmit={submit}><h3>{stages[step]}</h3>
      <div className="p4-grid">
        {step===0&&profileFields(data,update)}
        {step===1&&<>
          <Field label="Owner full name" value={data.name} onChange={value=>update('name',value)}/>
          <Field label="Owner email" type="email" value={data.email} onChange={value=>update('email',value)}/>
          <Field label="Owner mobile" type="tel" value={data.phone} onChange={value=>update('phone',value)}/>
          <Field label="Preferred language" value={data.language} onChange={value=>update('language',value)} options={['English','Hindi','Hinglish']}/>
        </>}
        {step===2&&subscriptionFields(data,update,plans||[])}
        {step===3&&businessFields(data,update)}
        {step===4&&googleFields(data,update)}
        {step===5&&<div className="p4-review p4-wide">{draft.map((row,index)=><section key={index}><h4>{stages[index]}</h4>
          <dl>{Object.entries(row).filter(([key])=>!['logo','plans'].includes(key)).map(([key,value])=><React.Fragment key={key}><dt>{readable(key)}</dt>
            <dd>{key==='planId'?plans?.find(p=>p._id===value)?.name:key.endsWith('Paise')?payment(value):typeof value==='boolean'?(value?'Yes':'No'):(value||'—')}</dd></React.Fragment>)}
          {row.plans&&<><dt>Membership plans</dt><dd>{row.plans.map(plan=>plan.name+' · '+payment(plan.feePaise)).join(', ')||'Create them later'}</dd></>}</dl></section>)}</div>}
      </div>
      <div className="p4-actions">
        {step>0&&<Button secondary action={()=>{setStep(step-1);setNote('');}}>Back</Button>}
        {step<5&&<Button secondary disabled={busy} action={()=>run(save)}>Save draft</Button>}
        <Button type="submit" disabled={busy}>{step===5?'Create Gym':'Continue'}</Button>
      </div>
    </form>}
  </Panel>;
}

function Overview({section}) {
  const {data,error,busy}=useData('/overview');
  const [filter,setFilter]=useState('');
  const metrics={total:'Total gyms',active:'Active gyms',trial:'Trial gyms',suspended:'Suspended gyms',expired:'Expired subscriptions',
    newThisMonth:'New gyms this month',mrr:'Monthly recurring revenue',outstanding:'Outstanding subscriptions',failedJobs:'Failed provisioning jobs',
    connectedIntegrations:'Connected integrations',recentAutomation:'Gyms with recent automation success'};
  const view=section==='upcoming-renewals'?'Upcoming Renewals':section==='client-billing'?'Client Billing':'Overview';
  let rows=data?.gyms||[];
  if(section!=='overview')rows=rows.filter(row=>row.saas);
  if(section==='upcoming-renewals')rows=rows.sort((a,b)=>a.saas.nextBillingDate.localeCompare(b.saas.nextBillingDate));
  return <>
    <section className="p4-heading"><div><h1>{view}</h1><p>Gym operations and platform subscription billing.</p></div><a className="p4-primary" href="#onboard">Add New Gym</a></section>
    <Feedback error={error} busy={busy||!data&&!error}/>
    {section==='overview'&&data&&<div className="p4-metrics">{Object.entries(metrics).map(([key,label])=><div key={key}><span>{label}</span>
      <strong>{['mrr','outstanding'].includes(key)?payment(data.metrics[key]):data.metrics[key]}</strong></div>)}</div>}
    <Panel title={section==='overview'?'Gym portfolio':'SaaS subscriptions'}>
      <Field label="Filter gyms" value={filter} onChange={setFilter} required={false}/>
      <Table headers={['Gym','Owner','Status','Plan','Subscription fee','Next billing','Details']} rows={rows.filter(row=>row.name.toLowerCase().includes(filter.toLowerCase())).map(row=>
        [row.id,row.name,row.ownerEmail,badge(row.status),row.saas?.planName,row.saas&&payment(row.saas.feePaise-row.saas.discountPaise),row.saas?.nextBillingDate,
          row.managed?detailsLink(row,'View details'):<a href="#gyms">Legacy directory</a>])}/>
    </Panel>
  </>;
}

function Provisioning({jobId}) {
  const {data,error,busy,run,reload}=useData(jobId?'/drafts/'+jobId:'/drafts');
  if(!jobId) return <Panel title="Provisioning Jobs"><Feedback error={error} busy={!data&&!error}/>
    <Table headers={['Gym','Status','Last attempt','Action']} rows={(data||[]).map(row=>[row.id,row.draft[0]?.name||'Draft',badge(row.state),when(row.lastAttempt),
      <a href={row.state==='Draft'?'#onboard/'+row.id:'#provisioning/'+row.id}>{row.state==='Draft'?'Resume draft':'View details'}</a>])}/></Panel>;
  const completed=data?.steps.filter(s=>['Completed','Skipped','Requires Configuration'].includes(s.status)).length||0;
  return <Panel title="Provisioning progress"><Feedback error={error||data?.error} busy={busy}/>
    {data&&<><div className="p4-overview"><div><h3>{data.draft[0]?.name}</h3>{badge(data.state)}<p>Last attempt {when(data.lastAttempt)}</p></div>
      <label className="p4-field">Steps addressed <progress value={completed} max={data.steps.length}/><strong>{Math.round(completed/data.steps.length*100)}%</strong></label></div>
      <Table headers={['Step','Status','Last update','Details']} rows={data.steps.map(s=>[s.label,s.label,badge(s.status),when(s.at),s.detail])}/>
      <div className="p4-actions"><Button secondary disabled={busy} action={()=>run(reload)}>Refresh</Button>
        {['Failed','Running'].includes(data.state)&&<Button disabled={busy} action={()=>run(async()=>{await admin('/drafts/'+jobId+'/run','POST',{});await reload();})}>Retry setup</Button>}
        {data.state==='Completed'&&<><a className="p4-primary" href={'#gym/'+data.gymId}>View gym details</a><a href="/owner">Open gym workspace</a></>}
      </div></>}
  </Panel>;
}

const emptyPlan=()=>({name:'',monthlyPaise:99900,yearlyPaise:999000,trialDays:14,active:true,
  entitlements:{maxMembers:100,maxStaff:2,whatsapp:false,email:true,payments:true,reports:true,google:false,attendance:false}});
function Plans() {
  const {data,error,busy,run,reload}=useData('/plans');
  const [editing,setEditing]=useState(null);
  const [form,set]=useState(emptyPlan);
  const field=(key,value)=>set(current=>({...current,[key]:value}));
  const entitlement=(key,value)=>set(current=>({...current,entitlements:{...current.entitlements,[key]:value}}));
  return <Panel title="Subscription Plans"><Feedback error={error} busy={busy}/>
    <Table headers={['Plan','Monthly','Yearly','Trial days','Members','Staff','Status','']} rows={(data||[]).map(row=>[row._id,row.name,payment(row.monthlyPaise),payment(row.yearlyPaise),
      row.trialDays,row.entitlements.maxMembers,row.entitlements.maxStaff,badge(row.active?'Active':'Inactive'),<Button secondary action={()=>{setEditing(row._id);
        set(Object.fromEntries(Object.keys(emptyPlan()).map(key=>[key,row[key]])));}}>Edit plan</Button>])}/>
    {!editing?<Button action={()=>{setEditing('new');set(emptyPlan());}}>Create subscription plan</Button>:<form className="p4-form" onSubmit={event=>{
      event.preventDefault();run(async()=>{await admin('/plans'+(editing==='new'?'':'/'+editing),editing==='new'?'POST':'PUT',form);setEditing(null);await reload();});
    }}><h3>{editing==='new'?'Create subscription plan':'Edit subscription plan'}</h3><div className="p4-grid">
      <Field label="Subscription plan name" value={form.name} onChange={value=>field('name',value)}/>
      {currencyField('Monthly price (INR)','monthlyPaise',form,field)}{currencyField('Yearly price (INR)','yearlyPaise',form,field)}
      <Field label="Trial duration" type="number" min="0" max="365" value={form.trialDays} onChange={value=>field('trialDays',Number(value))}/>
      <Field label="Maximum members" type="number" min="1" value={form.entitlements.maxMembers} onChange={value=>entitlement('maxMembers',Number(value))}/>
      <Field label="Maximum staff" type="number" min="0" value={form.entitlements.maxStaff} onChange={value=>entitlement('maxStaff',Number(value))}/>
      {Object.entries(planFeatures).map(([key,label])=><CheckBox key={key} value={key==='memberPortal'?form.entitlements[key]!==false:form.entitlements[key]} onChange={value=>entitlement(key,value)}>{label}</CheckBox>)}
      <CheckBox value={form.active} onChange={value=>field('active',value)}>Plan available</CheckBox>
    </div><div className="p4-actions"><Button type="submit" disabled={busy}>Save plan</Button><Button secondary action={()=>setEditing(null)}>Cancel</Button></div></form>}
  </Panel>;
}

function GymDetails({id}) {
  const path='/gyms/'+id;
  const {data,error,busy,run,reload}=useData(path);
  const {data:plans}=useData('/plans');
  const [pending,setPending]=useState('');
  const [link,setLink]=useState(null);
  const [note,setNote]=useState('');
  const [form,setForm]=useState(null);
  const [paymentKey,setPaymentKey]=useState(uuid);
  const [integrationToken,setIntegrationToken]=useState('');
  const change=(key,value)=>setForm(prev=>({...prev,[key]:value}));
  const act=(suffix,method,body,after)=>run(async()=>{
    setNote('');const result=await admin(path+suffix,method,body);
    if(after)after(result);
    else setNote('Saved.');
    setPending('');
    await reload();
  });
  function invite(kind,email=false) {
    setLink(null);
    act('/invite','POST',email?{email:true}:{kind},response=>{
      if(email)setNote(response.simulated?'Email simulated.':'Email relay accepted the link.');
      else setLink(response);
    });
  }
  if(!data)return <Panel title="Gym details"><Feedback error={error} busy={!error}/></Panel>;
  const owner=data.account;
  const active=!['Suspended','Archived','Provisioning','Expired'].includes(data.status);
  return <>
    <section className="p4-heading"><div><a href="#overview"><ArrowLeft size={14}/> Portfolio</a><h1>{data.name}</h1></div>{badge(data.status)}</section>
    <Feedback error={error} busy={busy} note={note}/>
    <div className="p4-grid">
      <Panel title="Gym profile">
        <p>{[data.profile?.address,data.profile?.city,data.profile?.state,data.profile?.pin].filter(Boolean).join(', ')}</p>
        <p>{data.profile?.email} · {data.profile?.phone}</p>
        <p>{data.profile?.timezone} · {data.profile?.currency} · {data.totalMembers??'—'} members</p>
        <p>Registration source {data.registrationSource||'Not available'}</p>
        {active&&<a href={data.registrationPath} target="_blank" rel="noreferrer">Open public form</a>}
        <div className="p4-actions"><Button secondary action={()=>{setForm(data.profile);setPending('profile');}}>Edit gym profile</Button>
          {data.job&&<a href={'#provisioning/'+data.job.id}>View onboarding progress</a>}</div>
      </Panel>
      <Panel title="Owner access">
        <p>{data.ownerProfile?.name} · {data.ownerProfile?.email}</p><p>{data.ownerProfile?.phone} · {data.ownerProfile?.language}</p>
        <p>{owner?.disabledAt?'Disabled':owner?.needsSetup?'Awaiting activation':owner?'Activated':'Provisioning'} · Last login {when(owner?.lastLoginAt)}</p>
        {owner?.resetRequestedAt&&<p>Password reset requested {when(owner.resetRequestedAt)}</p>}
        <div className="p4-actions">
          {active&&owner&&!owner.disabledAt&&<><Button action={()=>invite(owner.needsSetup?'activate':'reset')} disabled={busy}>
            {owner.needsSetup?'Generate activation link':'Generate reset link'}</Button>
            <Button secondary disabled={busy} action={()=>setPending('send-invitation')}>Send owner email</Button></>}
          {owner&&<><Button secondary disabled={busy} action={()=>{setLink(null);act('/owner','POST',{action:'revoke'});}}>Revoke link</Button>
            <Button secondary disabled={busy} action={()=>setPending(owner.disabledAt?'enable':'disable')}>{owner.disabledAt?'Enable owner':'Disable owner'}</Button></>}
        </div>
        {link&&<div className="p4-subpanel"><Field label="Private owner link" value={link.url} readOnly required={false}/>
          <p>Expires {when(link.expiresAt)}. Share privately with the owner.</p>
          <Button secondary action={()=>navigator.clipboard.writeText(link.url).then(()=>setNote('Owner link copied.')).catch(()=>setNote('Copy the link from the field.'))}><Copy size={14}/> Copy link</Button>
          <Button secondary action={()=>setLink(null)}>Hide link</Button></div>}
      </Panel>
      <Panel title="Subscription">
        <p>{data.billing.planName||'Provisioning'} · {data.billing.cycle}</p><p>{payment(data.billing.feePaise-data.billing.discountPaise)} · {data.billing.paymentStatus}</p>
        <p>Next billing {data.billing.nextBillingDate||'—'} · Trial ends {data.billing.trialUntil||'—'}</p>
        {data.billing.planId&&<div className="p4-actions"><Button secondary action={()=>{setPending('subscription');setForm(Object.fromEntries(Object.keys(blank[2]).map(key=>[key,data.billing[key]])));}}>Change subscription</Button>
          <Button secondary action={()=>{setPending('payment');setPaymentKey(uuid());setForm({reference:''});}}>Record payment and renew</Button>
          <Button secondary action={()=>{setPending('extend-trial');setForm({days:7});}}>Extend trial</Button></div>}
        <Table headers={['Date','Plan','Amount','Status']} rows={data.history.map(row=>[row._id,when(row.at),row.planName,payment(row.amountPaise),row.status||'Recorded'])}/>
      </Panel>
      <Panel title="Lifecycle">
        <div className="p4-actions">
          {data.status==='Suspended'?<Button secondary action={()=>setPending('resume')}>Resume gym</Button>:data.status!=='Archived'&&<Button secondary action={()=>setPending('suspend')}>Suspend gym</Button>}
          {data.status==='Archived'?<Button secondary action={()=>setPending('restore')}>Restore gym</Button>:<Button secondary action={()=>setPending('archive')}>Archive gym</Button>}
        </div>
        <p>Last automation success {when(data.automation?.lastSuccess)}</p><p>Last automation failure {when(data.automation?.lastFailure)}</p>
        {active&&<Button secondary action={()=>setPending('automation-token')}>Rotate n8n integration token</Button>}
        {integrationToken&&<div className="p4-subpanel"><Field label="Private gym integration token" value={integrationToken} readOnly/>
          <Button secondary action={()=>setIntegrationToken('')}>Hide token</Button></div>}
      </Panel>
    </div>
    {pending&&<Panel title={{profile:'Edit gym profile',subscription:'Change subscription',payment:'Record SaaS payment','extend-trial':'Extend trial',google:'Connect staging Google',
      'send-invitation':'Send owner email','automation-token':'Rotate n8n integration token'}[pending]||readable(pending)}>
      {['profile','subscription','payment','extend-trial','google'].includes(pending)?
        <form className="p4-form" onSubmit={event=>{
          event.preventDefault();
          const config={profile:['/profile','PUT',form],subscription:['/subscription','PUT',form],
            payment:['/subscription/payment','POST',{...form,requestId:paymentKey}],'extend-trial':['/action','POST',{action:pending,days:form.days}],
            google:['/google','POST',Object.fromEntries(Object.entries(form).filter(([key])=>key!=='mode'))]}[pending];
          act(...config);
        }}><div className="p4-grid">
          {pending==='profile'&&profileFields(form,change)}
          {pending==='subscription'&&subscriptionFields(form,change,plans||[])}
          {pending==='payment'&&<Field label="Payment reference" value={form.reference} onChange={value=>change('reference',value)}/>}
          {pending==='extend-trial'&&<Field label="Extra trial days" type="number" min="1" max="90" value={form.days} onChange={value=>change('days',Number(value))}/>}
          {pending==='google'&&googleFields(form,change)}
        </div><div className="p4-actions"><Button type="submit" disabled={busy}>Save changes</Button><Button secondary action={()=>setPending('')}>Cancel</Button></div></form>
        :<div className="p4-actions"><Button disabled={busy} action={()=>{
          if(pending==='send-invitation')return invite(owner.needsSetup?'activate':'reset',true);
          if(pending==='automation-token')return act('/automation-token','POST',{},result=>setIntegrationToken(result.token));
          if(['enable','disable'].includes(pending))return act('/owner','POST',{action:pending});
          setLink(null);return act('/action','POST',{action:pending});
        }}>Confirm</Button><Button secondary action={()=>setPending('')}>Cancel</Button></div>}
    </Panel>}
    <Panel title="Integration health">
      <Table headers={['Provider','Status','Last verified','Last error']} rows={data.integrations.map(row=>[row.name,row.name,badge(row.state),when(row.lastSuccess),row.lastError])}/>
      <p>For Google setup, link both Forms to an authorized staging workbook with Signups, Enquiries and the managed tabs. Verify the links here before switching the registration source. <a href="/api/phase4-admin/google-setup-script">Download staging Apps Script</a>.</p>
      <Button secondary action={()=>{setPending('google');setForm({...blank[4],...data.googleDraft,mode:'existing'});}}>Connect staging Google resources</Button>
    </Panel>
    <Panel title="Activity log"><Table headers={['Action','Time (IST)']} rows={data.activity.map(row=>[row._id,row.action,when(row.at)])}/></Panel>
  </>;
}

function Automation() {
  const {data,error}=useData('/automation');
  const [selected,setSelected]=useState('');
  const record=data?.rows.find(row=>row._id===selected);
  return <Panel title="Automation Health"><Feedback error={error} busy={!data&&!error}/>
    {data&&<><p>Shared scheduler {data.scheduled?'enabled':'disabled'}. Each workspace has separate task history.</p><Table headers={['Gym','Last success','Last failure','Tasks']} rows={data.gyms.map(gym=>{
      const row=data.rows.find(item=>item._id===gym._id);
      return [gym._id,gym.name,when(row?.lastSuccess),when(row?.lastFailure),<Button secondary action={()=>setSelected(gym._id)}>Inspect tasks</Button>];
    })}/><Table headers={['Task','State','Last attempt','Error']} rows={Object.entries(record?.tasks||{}).map(([key,result])=>[key,key,badge(result.status),when(result.at),result.error])}
      empty="Select a gym with a recorded scheduler execution."/></>}
  </Panel>;
}

function ActivityLog() {
  const {data,error}=useData('/activity');
  return <Panel title="Activity Logs"><Feedback error={error} busy={!data&&!error}/>
    <Table headers={['Gym ID','Action','Time (IST)']} rows={(data||[]).map(item=>[item._id,item.gymId,item.action,when(item.at)])}/>
  </Panel>;
}

export function PlatformPhase4({section, detail}) {
  return <div className="content p4">
    {section==='onboard'?<Wizard key={detail||'new'} draftId={detail}/>:
      section==='saas-plans'?<Plans/>:section==='provisioning'?<Provisioning jobId={detail}/>:
      section==='gym'?<GymDetails key={detail} id={detail}/>:section==='automation-health'?<Automation/>:
      section==='platform-activity'?<ActivityLog/>:section==='platform-settings'?<Panel title="Settings">
        <p>Managed gym defaults are set during onboarding. Edit plan entitlements under Subscription Plans and connection permissions under Integrations.</p>
        <p>India · Asia/Kolkata · INR</p><a href="#setup">Open platform setup guide</a></Panel>:
      <Overview key={section} section={section}/>}
  </div>;
}

export function Checklist({gymName,go}) {
  const {data,error,busy,run}=useData('/setup',phase4Owner);
  const count=data?.items.filter(row=>row[3]).length||0;
  const finish=preference=>run(async()=>{await phase4Owner('/setup','POST',{preference});go('dashboard');});
  return <div className="p4"><Panel title={'Welcome to '+gymName}><Feedback error={error} busy={busy||!data&&!error}/>
    {data&&<><label className="p4-field">Setup progress {count}/{data.items.length}<progress max={data.items.length} value={count}/></label>
      <ul className="p4-checklist">{data.items.map(([id,label,section,completed])=><li key={id}><span>{completed?<Check size={15}/>:<Activity size={15}/>} {label}</span>
        {completed?badge('Done'):<Button secondary action={()=>go(section)}>Open</Button>}</li>)}</ul>
      <div className="p4-actions"><Button disabled={busy} action={()=>finish('complete')}>Start Using Dashboard</Button>
        <Button secondary disabled={busy} action={()=>finish('later')}>Skip optional setup for now</Button></div></>}
  </Panel></div>;
}

export function OwnerLink() {
  const [stage,setStage]=useState(null);
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(true);
  const [form,set]=useState({password:'',confirmation:''});
  const [finished,setFinished]=useState(false);
  const [code,setCode]=useState({token:'',visit:0});
  useEffect(()=>{
    const readLink=()=>{
      const token=window.location.hash.slice(1);
      if(!token)return;
      window.history.replaceState(null,'',window.location.pathname);
      setCode(previous=>({token,visit:previous.visit+1}));
      setStage(null);
      setFinished(false);
      setError('');
      setBusy(true);
    };
    readLink();
    window.addEventListener('hashchange',readLink);
    return ()=>window.removeEventListener('hashchange',readLink);
  },[]);
  useEffect(()=>{
    if(!code.token){
      setBusy(false);
      setError('Open the private setup link provided by your Super Admin.');
      return;
    }
    let active=true;
    setError('');
    setBusy(true);
    shared('/owner-link/check','POST',{token:code.token}).then(result=>{if(active)setStage(result);})
      .catch(e=>{if(active)setError(e.message);}).finally(()=>{if(active)setBusy(false);});
    return ()=>{active=false;};
  },[code]);
  const submit=async event=>{
    event.preventDefault();setBusy(true);setError('');
    try{await shared('/owner-link/complete','POST',{...form,token:code.token});set({password:'',confirmation:''});setFinished(true);}
    catch(e){setError(e.message);}
    finally{setBusy(false);}
  };
  return <PublicShell><h1>{stage?.kind==='reset'?'Reset owner password':'Set up your owner account'}</h1>
    {stage&&<p>{stage.gymName}</p>}<Feedback error={error} busy={busy}/>
    {finished?<><p role="status">Password saved. Sign in to your gym.</p><a className="p4-primary" href="/owner">Sign in to owner dashboard</a></>:
      stage&&<form className="p4-form" onSubmit={submit}>
        <Field label="New password" type="password" autoComplete="new-password" value={form.password} onChange={password=>set(old=>({...old,password}))}/>
        <Field label="Confirm password" type="password" autoComplete="new-password" value={form.confirmation} onChange={confirmation=>set(old=>({...old,confirmation}))}/>
        <p>Use at least 14 characters.</p><Button type="submit" disabled={busy}>Save password</Button>
      </form>}
  </PublicShell>;
}

function PublicShell({children}) {
  return <main className="p4 p4-public"><div><div className="p4-brand"><Dumbbell size={20}/> Gym Operations</div>{children}</div></main>;
}

export function PublicJoin({slug}) {
  const path='/join/'+encodeURIComponent(slug);
  const referral=new URLSearchParams(window.location.search).get('ref');
  const {data,error,busy,run}=useData(path,shared);
  const [form,set]=useState({name:'',phone:'',email:'',planId:'',joiningDate:'',emergencyContact:'',consent:false,terms:false});
  const [received,mark]=useState(false);
  const [requestId]=useState(uuid);
  const field=(name,value)=>set(row=>({...row,[name]:value}));
  return <PublicShell>
    {data?.logo&&<img className="p4-logo" alt="Gym logo" src={data.logo}/>}
    <h1>{data?'Join '+data.name:'Gym registration'}</h1><Feedback error={error} busy={busy||!data&&!error}/>
    {received?<p role="status">Your registration was received. Please contact the gym to confirm your membership and payment.</p>:
      data&&(data.plans.length?<form className="p4-form" onSubmit={event=>{
        event.preventDefault();run(async()=>{await shared(path,'POST',{...form,joiningDate:form.joiningDate||data.today,requestId,...(referral?{referral}:{})});mark(true);});
      }}>
        {[['Full name','name'],['WhatsApp number','phone','tel'],['Email address','email','email'],['Emergency contact','emergencyContact','tel']]
          .map(([label,key,type])=><Field key={key} label={label} type={type} value={form[key]} required={['name','phone'].includes(key)} onChange={value=>field(key,value)}/>)}
        <Field label="Membership plan" value={form.planId} onChange={value=>field('planId',value)}
          options={[[ '','Choose a plan'],...data.plans.map(plan=>[plan.id,plan.name+' · '+payment(plan.feePaise+plan.joiningFeePaise)])]}/>
        <Field label="Joining date" type="date" min={data.today} value={form.joiningDate||data.today} onChange={value=>field('joiningDate',value)}/>
        <CheckBox value={form.consent} onChange={value=>field('consent',value)}>I agree to receive gym updates on WhatsApp.</CheckBox>
        <CheckBox value={form.terms} onChange={value=>field('terms',value)}>I accept the gym's registration terms and agree to be contacted about this request.</CheckBox>
        <Button type="submit" disabled={busy||!form.terms}>Submit registration</Button>
      </form>:<p>Registration will open once this gym activates a membership plan.</p>)}
  </PublicShell>;
}
