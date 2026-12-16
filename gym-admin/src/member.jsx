import React, { useEffect, useRef, useState } from 'react';
import { Activity, Bell, CalendarDays, ChevronRight, CircleHelp, CreditCard, Dumbbell, Gift, House, IdCard,
  Menu, Moon, QrCode, Settings, Smartphone, Sun, TicketPercent, Wallet, WifiOff } from 'lucide-react';
import './member.css';

const initial = new URLSearchParams(location.search);
const gym = initial.get('gym') || '';
const base = '/api/member/'+encodeURIComponent(gym);
const href = (screen, values={}) => '/member/'+screen+'?'+new URLSearchParams({gym,...values});
const money = n => new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR'}).format((n||0)/100);
const when = value => value ? new Intl.DateTimeFormat('en-IN',{dateStyle:'medium',timeStyle:'short',timeZone:'Asia/Kolkata'}).format(new Date(value)) : '—';
const days = (start,end) => Math.round((Date.parse(end)-Date.parse(start))/86400000);
const localTime = value => new Date(value+'+05:30').toISOString();
const formData = event => Object.fromEntries(new FormData(event.currentTarget));
const copy = async text => navigator.clipboard.writeText(text);
const monthOf = () => new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit'}).format(new Date());
const descriptions = {
  Active:'Your membership is eligible for entry.', Scheduled:'Your term starts on the scheduled date.',
  Pending:'The gym’s payment eligibility requirements are pending.', Frozen:'Gym entry pauses until the membership resumes.',
  Expired:'Renew to start a new membership term.', Cancelled:'This membership term was cancelled.', Trial:'Your gym sets the trial’s entry policy.',
};

async function api(path,method='GET',body) {
  if(!navigator.onLine) throw Error('You’re offline. Reconnect and try again.');
  const response=await fetch(base+path,{method,cache:'no-store',headers:{'X-Gym-Member':'1','Content-Type':'application/json'},
    ...(body!==undefined && {body:JSON.stringify(body)})});
  if(!response.ok){
    const result=await response.json().catch(()=>({}));
    const error=Error(result.error || 'The portal is temporarily unavailable.');
    error.status=response.status;
    throw error;
  }
  return response.status===204?null:response.json();
}

function Panel({title,children,extra,className=''}) {
  return <section className={'mp-panel '+className}>{title&&<div className="mp-panel-head"><h2>{title}</h2>{extra}</div>}{children}</section>;
}
function Entries({items,empty='Nothing to show yet.',render}) {
  return items?.length ? <ul className="mp-entries">{items.map((row,i)=><li key={row.id||row._id||row.code||i}>{render(row)}</li>)}</ul> : <p className="mp-muted">{empty}</p>;
}
function Tag({children}){return <span className={'mp-tag '+String(children).toLowerCase().replaceAll(' ','-')}>{children}</span>;}
function Action({screen,children,params,secondary=false}) {
  return <a className={secondary?'mp-button mp-secondary':'mp-button'} href={href(screen,params)}>{children}</a>;
}
function Skeleton(){return <div className="mp-skeleton" role="status" aria-label="Loading member data"><i/><i/><i/></div>;}
function useData(path,version=0){
  const [state,set]=useState({});
  useEffect(()=>{
    let current=true;
    set(previous=>previous.path===path&&previous.data?previous:{path});
    api(path).then(data=>{if(current)set({path,data});}).catch(error=>{if(current)set({path,error:error.message});});
    return ()=>{current=false;};
  },[path,version]);
  return state.path===path?state:{};
}
function Result({state,children}){
  if(state.error)return <p className="mp-error" role="alert">{state.error}</p>;
  return state.data?children(state.data):<Skeleton/>;
}
function useRunner(refresh=()=>{}){
  const [busy,setBusy]=useState(false),[message,set]=useState(null), pending=useRef(false);
  async function run(fn,success='Saved.'){
    if(pending.current)return;
    pending.current=true;setBusy(true);set(null);
    try{await fn();set({text:success});refresh();}
    catch(error){set({error:true,text:error.message});}
    finally{pending.current=false;setBusy(false);}
  }
  return {busy,run,message};
}
function Feedback({message}){
  return message&&<p className={message.error?'mp-error':'mp-confirm'} role={message.error?'alert':'status'}>{message.text}</p>;
}
function Brand({brand}) {
  return <div className="mp-brand">{brand?.logo?<img src={brand.logo} alt=""/>:<span><Dumbbell size={21}/></span>}<strong>{brand?.name||'Member Portal'}</strong></div>;
}
function Auth({screen,profile,onLogin}) {
  const originalToken=useRef(location.hash.slice(1));
  const {run,busy,message}=useRunner();
  const [completed,setCompleted]=useState(false);
  useEffect(()=>{if(screen==='activate' && location.hash)history.replaceState(null,'',location.pathname+location.search);},[screen]);
  const activate=screen==='activate';
  function submit(event){
    event.preventDefault();
    const data=formData(event);
    run(async()=>{
      if(activate){
        await api('/activate','POST',{...data,token:originalToken.current});
        originalToken.current='';
        setCompleted(true);
      }else{
        await api('/login','POST',data);
        onLogin();
      }
    },activate?'Password saved. You can now sign in.':'Signed in.');
  }
  return <div className="mp-auth">
    <div className="mp-auth-art"><Dumbbell size={84} strokeWidth={1.3}/><strong>Your gym.<br/>Your routine.</strong></div>
    <Panel className="mp-auth-form"><Brand brand={profile?.brand}/>
      <h1>{activate?'Set your password':'Member sign in'}</h1>
      {!gym?<p>Open the gym-specific link shared by your gym.</p>:profile?.unavailable?<p className="mp-error" role="alert">{profile.unavailable}</p>:
        !completed&&<form onSubmit={submit}>
          {!activate&&<label>Membership ID<input name="number" autoComplete="username" required maxLength="50"/></label>}
          <label>{activate?'New password':'Password'}<input name="password" type="password" autoComplete={activate?'new-password':'current-password'} required minLength="14" maxLength="128"/></label>
          {activate&&<label>Confirm password<input name="confirmation" type="password" autoComplete="new-password" required minLength="14" maxLength="128"/></label>}
          <button disabled={busy}>{activate?'Save password':'Sign in'}</button>
        </form>}
      <Feedback message={message}/>
      {activate?<Action screen="login" secondary>Back to sign in</Action>:<p className="mp-muted">{profile?.instructions || 'Contact your gym for first-time access or to reset your password.'}</p>}
    </Panel>
  </div>;
}
function Home({data}){
  const term=data.current, name=data.member.name.split(' ')[0];
  const remaining=term?Math.max(0,days(data.today,term.expiresOn)):0;
  const progress=term?Math.max(0,Math.min(100,100*days(term.startsOn,data.today)/Math.max(1,days(term.startsOn,term.expiresOn)))):0;
  const last=data.payments.find(row=>row.status==='Verified');
  return <>
    <header className="mp-hero"><div><span>{data.brand.name}</span><h1>Hi, {name}.</h1>
      <p>Manage your membership and visits.</p></div><Dumbbell size={80} aria-hidden="true"/></header>
    <div className="mp-grid">
      <Panel title="Your membership" extra={<Tag>{term?.status||'No membership'}</Tag>}>
        <strong className="mp-stat">{term?.planName||'—'}</strong>
        <p className="mp-muted">{term?remaining+' days remaining · Expires '+term.expiresOn:'Contact your gym to choose a plan.'}</p>
        {term&&<progress aria-label="Membership time elapsed" value={progress} max="100"/>}
        <a className="mp-inline" href={href('membership')}>Membership details <ChevronRight size={17}/></a>
      </Panel>
      <Panel title="At a glance">
        <div className="mp-metrics"><div><span>Visits this month</span><strong>{data.visits??'—'}</strong></div>
          <div><span>Pending dues</span><strong>{money(data.due)}</strong></div></div>
        <p className="mp-muted">{last?'Latest verified payment '+money(last.amountPaise):'No verified payments yet.'}</p>
        {data.training&&<p>Next training · {when(data.training.start)}</p>}
      </Panel>
    </div>
    <Panel title="Quick actions"><div className="mp-tiles">
      {[['card','Show QR',QrCode,data.canAttend],['renew','Renew membership',Activity,data.flags.renewal],['payments','Pay dues',Wallet,data.due>0],
        ['freeze','Freeze request',CalendarDays,data.flags.freeze],['receipts','Download receipt',CreditCard,Boolean(last)],['referrals','Refer a friend',Gift,data.flags.referrals]]
        .filter(row=>row[3]).map(([screen,label,Icon])=><a key={screen} href={href(screen)}><Icon size={24}/>{label}</a>)}</div></Panel>
    {data.flags.notifications&&<Panel title="Recent notifications" extra={<a href={href('notifications')}>View all</a>}>
      <Entries items={data.notices} empty="You’re all caught up." render={row=><><strong>{row.title}</strong><small>{when(row.at)}</small></>}/>
    </Panel>}
  </>;
}
function Membership({data}){
  const term=data.current;
  return <><h1>My membership</h1><Panel title={term?.planName||'Membership'} extra={term&&<Tag>{term.status}</Tag>}>
    {term?<><p>{descriptions[term.status]}</p><dl className="mp-defs">
      <div><dt>Start date</dt><dd>{term.startsOn}</dd></div><div><dt>Expiry date</dt><dd>{term.expiresOn}</dd></div>
      <div><dt>Duration</dt><dd>{days(term.startsOn,term.expiresOn)+1} days</dd></div><div><dt>Remaining days</dt><dd>{Math.max(0,days(data.today,term.expiresOn))}</dd></div>
      <div><dt>Price</dt><dd>{money(term.originalPricePaise??term.totalPaise)}</dd></div><div><dt>Discount</dt><dd>{money(term.discountPaise)}</dd></div>
      <div><dt>Verified paid</dt><dd>{money(term.paidPaise)}</dd></div><div><dt>Pending</dt><dd>{money(term.duePaise)}</dd></div>
      {term.groupId&&<div><dt>Family billing</dt><dd>{term.groupCovered===false?'Coverage pending':'Shared plan'}</dd></div>}</dl></>:<p>No membership terms on record.</p>}
    <div className="mp-actions">{data.flags.renewal&&<Action screen="renew">Renew membership</Action>}{data.flags.freeze&&<Action screen="freeze" secondary>Freeze history</Action>}</div>
  </Panel><Panel title="Membership history"><Entries items={data.history} render={row=><><div><strong>{row.planName}{row.renewal?' · Renewal':''}</strong>
    <small>{row.startsOn} to {row.expiresOn} · {money(row.totalPaise)}</small></div><Tag>{row.status}</Tag></>}/></Panel></>;
}
function Card(){
  const [version,set]=useState(0),[large,setLarge]=useState(false);
  const state=useData('/card',version);
  async function savePng(row) {
    const canvas=document.createElement('canvas');canvas.width=760;canvas.height=520;
    const ctx=canvas.getContext('2d');ctx.fillStyle='#12372d';ctx.fillRect(0,0,760,520);
    ctx.fillStyle='#fff';ctx.font='bold 34px sans-serif';ctx.fillText(row.gymName,36,64,670);
    ctx.font='bold 27px sans-serif';ctx.fillText(row.name,36,166,342);
    ctx.font='20px sans-serif';
    [row.number,row.plan,row.status,'Expires '+(row.expiresOn||'—')].forEach((line,i)=>ctx.fillText(line,36,215+43*i,330));
    const image=new Image();image.src=row.qr;await image.decode();ctx.drawImage(image,385,132,336,336);
    const a=document.createElement('a');a.download='membership-card.png';a.href=canvas.toDataURL();a.click();
  }
  return <><h1>Digital membership card</h1><Result state={state}>{row=><>
    <div className="mp-card"><Brand brand={{name:row.gymName,logo:row.logo}}/><div className="mp-card-inner">
      <div>{row.photo&&<img className="mp-avatar" src={row.photo} alt=""/>}<h2>{row.name}</h2><p>{row.number}</p>
        <p>{row.plan} · {row.status}</p><p>Expires {row.expiresOn||'—'}</p></div>
      {row.qr?<img className="mp-qr" src={row.qr} alt="Personal membership QR"/>:<p>Your card was revoked. Ask the gym to issue a new QR.</p>}
    </div></div>
    <div className="mp-actions">
      {row.qr&&<><button onClick={()=>setLarge(true)}>Fullscreen QR</button><button className="mp-secondary" onClick={()=>savePng(row)}>Download PNG</button>
        <a className="mp-button mp-secondary" href={base+'/card.pdf'}>Download PDF</a></>}
      <button className="mp-secondary" onClick={()=>set(version+1)}>Refresh status</button>
    </div>
    {large&&<dialog open className="mp-qr-dialog" aria-label="Fullscreen membership QR"><img className="mp-qr" src={row.qr} alt="Personal membership QR"/>
      <button onClick={()=>setLarge(false)}>Close QR</button></dialog>}
  </>}</Result></>;
}
function Attendance({data}){
  const [month,setMonth]=useState(monthOf),[version,set]=useState(0),[challenge,setChallenge]=useState('');
  const state=useData('/attendance?month='+encodeURIComponent(month),version);
  const request=useRunner(()=>set(v=>v+1));
  function scanLink(link){
    const url=new URL(link.trim(),location.origin);
    if(url.origin!==location.origin || !/^\/attendance\/[a-zA-Z0-9-]+$/.test(url.pathname) || !/^#[A-Za-z0-9_-]{43}$/.test(url.hash))
      throw Error('Use the rotating QR displayed by your gym.');
    location.assign(url.pathname+url.hash);
  }
  async function image(event){
    const file=event.target.files[0];if(!file)return;
    request.run(async()=>{
      if(file.size>8e6)throw Error('Choose a QR image under 8 MB.');
      const {default:jsQR}=await import('jsqr');
      const bitmap=await createImageBitmap(file),canvas=document.createElement('canvas');
      const scale=Math.min(1,1000/Math.max(bitmap.width,bitmap.height));
      canvas.width=Math.max(1,Math.round(bitmap.width*scale));canvas.height=Math.max(1,Math.round(bitmap.height*scale));
      const ctx=canvas.getContext('2d');ctx.drawImage(bitmap,0,0,canvas.width,canvas.height);bitmap.close();
      const pixels=ctx.getImageData(0,0,canvas.width,canvas.height);
      const match=jsQR(pixels.data,canvas.width,canvas.height);
      if(!match)throw Error('The rotating QR could not be read.');
      scanLink(match.data);
    });
  }
  return <><h1>Attendance</h1><Panel title="Monthly calendar" extra={<label className="mp-month">Month<input aria-label="Attendance month" type="month" min="2000-01" max="2099-12" value={month} onChange={e=>e.target.value&&setMonth(e.target.value)}/></label>}>
    <Result state={state}>{row=>{
      const [year,m]=row.month.split('-').map(Number), offset=new Date(Date.UTC(year,m-1,1)).getUTCDay();
      return <><div className="mp-calendar">{['Sun','Mon','Tue','Wed','Thu','Fri','Sat'].map(d=><b key={d}>{d}</b>)}
        {Array.from({length:offset},(_,i)=><span key={'blank'+i}/>)}
        {Array.from({length:new Date(Date.UTC(year,m,0)).getUTCDate()},(_,i)=>{
          const attended=row.attended.includes(row.month+'-'+String(i+1).padStart(2,'0'));
          return <span key={i} className={attended?'visited':''} aria-label={String(i+1)+(attended?' attended':'')}>{i+1}</span>;
        })}</div>
        <div className="mp-metrics"><div><span>Visits / unique days</span><strong>{row.total} / {row.attended.length}</strong></div>
          <div><span>Verified average</span><strong>{row.verifiedAverage===null?'—':Math.round(row.verifiedAverage/60)+' min'}</strong></div>
          <div><span>Current / best streak</span><strong>{row.streak.current} / {row.streak.best}</strong></div></div>
        <p>{row.open?'Checked in · '+when(row.open.checkIn):'No open visit.'}</p>
      </>;
    }}</Result>
  </Panel>
  {state.data?.self&&<Panel title="Self check-in"><p>Use your phone camera to open the rotating gym QR, or upload an image of it.</p>
    <label>Upload gym QR<input type="file" accept="image/*" onChange={image}/></label>
    <form onSubmit={e=>{e.preventDefault();request.run(()=>scanLink(challenge));}}>
      <label>Gym QR link<input value={challenge} onChange={e=>setChallenge(e.target.value)} required/></label><button disabled={request.busy}>Open check-in</button>
    </form>
  </Panel>}
  <Panel title="Visit history"><Entries items={state.data?.rows} empty="No visits in this month." render={row=><div className="mp-stack">
    <strong>{when(row.checkIn)}</strong><span>{row.checkOut?'Checked out '+when(row.checkOut):'Currently checked in'}</span>
    {row.durationSeconds!==undefined&&<small>{Math.round(row.durationSeconds/60)} min · {row.automatic||row.exitMethod==='bulk'?'Estimated':'Verified'}</small>}
    {row.status==='Closed'&&<details><summary>Request correction</summary>
      <form onSubmit={e=>{e.preventDefault();const {reason}=formData(e);request.run(()=>api('/attendance/correction','POST',{session:row._id,reason}),'Sent to your gym for review.');}}>
        <label>What needs correcting?<input name="reason" minLength="5" maxLength="300" required/></label><button disabled={request.busy}>Send request</button>
      </form></details>}</div>}/><Feedback message={request.message}/></Panel></>;
}
function Receipts(){
  const state=useData('/receipts');
  return <><h1>Receipts</h1><Panel title="Verified payment receipts"><Result state={state}>{rows=><Entries items={rows} empty="No receipts yet." render={row=><>
    <div><strong>{row.number}</strong><small>{money(row.amountPaise)} · {row.method} · {row.date}</small></div>
    <div className="mp-actions"><a href={base+'/receipts/'+row.id+'.pdf'} target="_blank" rel="noreferrer">Open / print PDF</a>
      <a href={base+'/receipts/'+row.id+'.pdf?download=1'}>Download</a></div></>}/>}</Result></Panel></>;
}
function PaymentOptions({term,refresh}){
  const [choice,setChoice]=useState('full');
  const data=useData('/payment-options/'+term.id+'?choice='+choice);
  const [intent,setIntent]=useState(null);
  const requestId=useRef(crypto.randomUUID());
  const {run,busy,message}=useRunner(refresh);
  return <Result state={data}>{options=><div className="mp-stack">
    {options.depositPaise>0&&<label>Amount to pay<select value={choice} onChange={e=>{
      setChoice(e.target.value);setIntent(null);requestId.current=crypto.randomUUID();
    }}><option value="full">Full outstanding balance</option><option value="deposit">Eligible deposit</option></select></label>}
    <strong>{money(options.amountPaise)} payable</strong><p>For cash, pay at your gym’s front desk and ask them to record your payment.</p>
    {options.upi&&<><img className="mp-qr" src={options.upi.qr} alt="Gym Direct UPI QR"/><span>Payee {options.upi.payee}</span>
      <form onSubmit={e=>{e.preventDefault();const {reference}=formData(e);run(()=>api('/payments/upi','POST',{reference,membershipId:term.id,requestId:requestId.current,choice}),'Reference submitted. Owner verification is pending.');}}>
        <label>UPI transaction reference<input name="reference" required minLength="5" maxLength="120"/></label><button disabled={busy}>Submit UPI reference</button>
      </form></>}
    {options.razorpay&&(!intent?<button disabled={busy} onClick={()=>run(async()=>setIntent(await api('/payments/razorpay','POST',{membershipId:term.id,requestId:requestId.current,choice})),'Payment request created.')}>{options.simulated?'Create simulated Razorpay payment':'Create Razorpay payment link'}</button>:
    <div className="mp-actions">{intent.link&&<a className="mp-button" href={intent.link} target="_blank" rel="noreferrer">Open Razorpay</a>}
      <button disabled={busy} onClick={()=>run(async()=>{
        const result=await api('/payments/razorpay/'+intent.id,'POST',{simulate:intent.simulated});
        if(result.status!=='Verified')throw Error('Payment has not been verified yet.');
      },intent.simulated?'Simulated payment verified.':'Payment verified.')}>{intent.simulated?'Verify simulated payment':'Check verification'}</button></div>)}
    <Feedback message={message}/>
  </div>}</Result>;
}
function Payments({data,refresh}){
  const [term,setTerm]=useState(initial.get('term')||'');
  const dues=data.history.filter(row=>row.duePaise>0 && row.status!=='Cancelled');
  const current=dues.find(row=>row.id===term);
  return <><h1>Payments</h1><Panel title="Payment summary" extra={<Action screen="receipts" secondary>Receipts</Action>}>
    <div className="mp-metrics"><div><span>Verified payments</span><strong>{money(data.payments.filter(p=>p.status==='Verified').reduce((sum,p)=>sum+p.amountPaise,0))}</strong></div>
      <div><span>Outstanding dues</span><strong>{money(data.due)}</strong></div><div><span>Current fee</span><strong>{money(data.current?.totalPaise)}</strong></div></div>
    {dues.length>0&&<label>Choose a term to pay<select value={term} onChange={e=>setTerm(e.target.value)}><option value="">Select a membership</option>
      {dues.map(row=><option value={row.id} key={row.id}>{row.planName} · {row.startsOn} · {money(row.duePaise)}</option>)}</select></label>}
    {current&&<PaymentOptions key={term} term={current} refresh={refresh}/>}
  </Panel><Panel title="Payment and refund history">
    <Entries items={data.payments} empty="No payments recorded." render={row=><>
      <div><strong>{money(row.amountPaise)} · {row.method}{row.simulated?' · Simulation':''}</strong><small>{row.date}{row.refundedAt?' · Refunded '+when(row.refundedAt):''}</small></div>
      <Tag>{row.status}</Tag>
    </>}/>
  </Panel></>;
}
function Renew({data}){
  const [plan,setPlan]=useState(''),[coupon,setCoupon]=useState(initial.get('coupon')||''),[preview,setPreview]=useState(null),[result,setResult]=useState(null);
  const runner=useRunner(), key=useRef(crypto.randomUUID());
  return <><h1>Renew membership</h1><Panel title="Choose your next plan">
    <p className="mp-muted">Outstanding balance {money(data.due)}. Settle the previous term before creating a renewal.</p>
    <form onSubmit={e=>{e.preventDefault();runner.run(async()=>setPreview(await api('/renew/preview','POST',{planId:plan,coupon})),'Renewal preview ready.');}}>
      <label>Membership plan<select required value={plan} onChange={e=>{setPlan(e.target.value);setPreview(null);}}>
        <option value="">Select plan</option>{data.plans.map(row=><option key={row.id} value={row.id}>{row.name} · {row.months} mo · {money(row.feePaise)}</option>)}
      </select></label>
      <label>Coupon code<input value={coupon} onChange={e=>{setCoupon(e.target.value);setPreview(null);}} maxLength="30"/></label>
      <button disabled={runner.busy||Boolean(result)}>Preview renewal</button>
    </form>
    {preview&&<div className="mp-stack">
      <p>{preview.startsOn} to {preview.expiresOn}</p><p>Discount {money(preview.discountPaise)}</p><strong>Final amount {money(preview.totalPaise)}</strong>
      <p>{preview.partialEligible?'Partial payment eligibility starts at '+money(preview.minimumPartialPaise)+'. Confirm available methods with your gym.':'Full verified payment is required for activation.'}</p>
      {!result?<button disabled={runner.busy} onClick={()=>runner.run(async()=>{
        const {startsOn,expiresOn,totalPaise}=preview;
        setResult(await api('/renew','POST',{planId:plan,coupon,requestId:key.current,startsOn,expiresOn,totalPaise}));
      },'Renewal submitted.')}>Submit renewal request</button>:<Action screen="payments" params={{term:result.id}}>View and pay dues</Action>}
    </div>}
    <Feedback message={runner.message}/>
  </Panel></>;
}
function Freeze({data}){
  const [version,set]=useState(0),[preview,setPreview]=useState(null);
  const state=useData('/freezes',version), runner=useRunner();
  const submit=action=>runner.run(async()=>{await action();set(v=>v+1);setPreview(null);},'Request updated.');
  return <><h1>Membership freeze</h1><Result state={state}>{({policy,rows})=><>
    <Panel title="Request a freeze">
      {!policy.enabled||data.current?.groupId?<p>{data.current?.groupId?'Family memberships are managed by the gym.':'Freezes are currently disabled by your gym.'}</p>:
      !data.current?<p>Choose an eligible membership after joining.</p>:<>
        <p>Up to {policy.totalDays} frozen days across {policy.maxFreezes} requests per eligible term.</p>
        <form onChange={()=>setPreview(null)} onSubmit={e=>{e.preventDefault();const payload={...formData(e),membershipId:data.current.id};
          runner.run(async()=>setPreview({payload,result:await api('/freezes/preview','POST',payload)}),'Freeze preview ready.');}}>
          <label>First frozen day<input name="start" type="date" min={data.today} required/></label>
          <label>Last frozen day<input name="end" type="date" min={data.today} required/></label>
          <label>Reason<select name="reason" required>{policy.reasons.map(reason=><option key={reason}>{reason}</option>)}</select></label>
          <button disabled={runner.busy}>Preview freeze</button>
        </form>
        {preview&&<div className="mp-stack"><p>{preview.result.days} requested days · {preview.result.remaining} allowance after approval</p>
          <p>Expected expiry {preview.result.expectedExpiry} · Fee {money(preview.result.feePaise)}</p>
          <button disabled={runner.busy} onClick={()=>submit(()=>api('/freezes','POST',preview.payload))}>Submit freeze request</button></div>}
      </>}
    </Panel>
    <Panel title="Freeze history"><Entries items={rows} render={row=><><div><strong>{row.start} to {row.end}</strong>
      <small>{row.reason} · {row.actualDays} credited days{row.reviewReason?' · '+row.reviewReason:''}</small></div>
      <div className="mp-actions"><Tag>{row.status}</Tag>
        {row.status==='Requested'&&<button className="mp-secondary" disabled={runner.busy} onClick={()=>submit(()=>api('/freezes/'+row.id,'POST',{action:'cancel'}))}>Cancel request</button>}
        {row.status==='Approved'&&row.start<=data.today&&<button className="mp-secondary" disabled={runner.busy} onClick={()=>submit(()=>api('/freezes/'+row.id,'POST',{action:'resume'}))}>Request early resume</button>}</div></>}/></Panel>
  </>}</Result><Feedback message={runner.message}/></>;
}
function Referrals(){
  const [version,set]=useState(0),state=useData('/referrals',version),runner=useRunner(()=>set(v=>v+1));
  return <><h1>Refer and earn</h1><Result state={state}>{row=><>
    <Panel title="Your referral">
      {!row.program?.enabled?<p>The gym’s referral program is currently unavailable.</p>:!row.code?<button disabled={runner.busy} onClick={()=>runner.run(()=>api('/referrals','POST',{}),'Referral code ready.')}>Generate referral code</button>:<>
        <p>Share your code with a friend. Rewards depend on the eligible plan and verified payment.</p><strong className="mp-stat">{row.code}</strong>
        <p>{row.successful} successful referrals · Minimum purchase {money(row.program.minimumPaise)}</p>
        <p>{row.rewards.filter(reward=>reward.status==='Available').length} available rewards · {row.rewards.filter(reward=>reward.perk.kind==='days'&&reward.status==='Applied').reduce((sum,reward)=>sum+reward.perk.value,0)} applied bonus days</p>
        {row.qr&&<img className="mp-qr" src={row.qr} alt="Referral registration QR"/>}
        <div className="mp-actions"><button disabled={runner.busy} onClick={()=>runner.run(()=>copy(new URL(row.link,location.origin).href),'Referral link copied.')}>Copy link</button>
          <button className="mp-secondary" disabled={runner.busy} onClick={()=>runner.run(()=>copy(row.code),'Referral code copied.')}>Copy code</button>
          {navigator.share&&<button className="mp-secondary" onClick={()=>runner.run(()=>navigator.share({url:new URL(row.link,location.origin).href}),'Share dialog completed.')}>Share</button>}
          {row.qr&&<a className="mp-button mp-secondary" href={row.qr} download="referral-qr.png">Download QR</a>}</div>
      </>}
    </Panel><Panel title="Reward history"><Entries items={row.rewards} empty="No referral rewards yet." render={reward=><>
      <div><strong>{reward.perk.kind==='days'?reward.perk.value+' bonus days':reward.perk.kind==='percent'?reward.perk.value+'% discount':money(reward.perk.value)}</strong>
        <small>Valid through {reward.validThrough}</small></div><Tag>{reward.status}</Tag></>}/></Panel>
  </>}</Result><Feedback message={runner.message}/></>;
}
function Training(){
  const [version,set]=useState(0),state=useData('/training',version),runner=useRunner(()=>set(v=>v+1));
  const [slots,setSlots]=useState({});
  function schedule(event,path){
    event.preventDefault();const fields=formData(event);
    runner.run(()=>api(path,'POST',{start:localTime(fields.start),end:localTime(fields.end)}),'Training schedule updated.');
  }
  const bookingForm=(path,label)=><form onSubmit={e=>schedule(e,path)}>
    <label>Start (IST)<input name="start" type="datetime-local" required/></label>
    <label>End (IST)<input name="end" type="datetime-local" required/></label>
    <button disabled={runner.busy}>{label}</button>
  </form>;
  return <><h1>Personal training</h1><Result state={state}>{data=><>
    <Panel title="Your training packages"><Entries items={data.packages} render={row=>{
      const trainer=data.trainers.find(t=>t.staffId===row.trainerId);
      return <div className="mp-stack"><strong>{row.name}</strong><span>{trainer?.name} · {row.completed} of {row.sessions} completed</span>
        <small>{trainer?.opensAt}–{trainer?.closesAt} IST · Expires {row.expiresOn}</small>
        {trainer?.profile&&<p>{trainer.profile}</p>}
        {trainer&&<p>Availability {trainer.weekdays.map(d=>['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][d]).join(', ')}</p>}
        <details><summary>Book a session</summary>
          <form onSubmit={e=>{e.preventDefault();const {date}=formData(e);runner.run(async()=>{
            const result=await api('/training/'+row.id+'/slots?date='+date);
            setSlots(current=>({...current,[row.id]:result}));
          },'Availability loaded.');}}>
            <label>Availability date (IST)<input type="date" name="date" required/></label><button disabled={runner.busy}>Find available slots</button>
          </form>
          {slots[row.id]&&<div className="mp-actions">{slots[row.id].length?slots[row.id].map(slot=><button className="mp-secondary" key={slot.start} disabled={runner.busy}
            onClick={()=>runner.run(async()=>{await api('/training/'+row.id+'/book','POST',slot);setSlots({});},'Training schedule updated.')}>{when(slot.start)}</button>):<p>No one-hour slots are available.</p>}</div>}
          {bookingForm('/training/'+row.id+'/book','Book session')}
        </details></div>;
    }}/></Panel>
    <Panel title="Session history and upcoming bookings"><Entries items={data.rows} render={row=><div className="mp-stack">
      <strong>{when(row.start)}</strong><Tag>{row.status}</Tag>
      {row.status==='Scheduled'&&new Date(row.start)>new Date()&&<>
        <button className="mp-secondary" disabled={runner.busy} onClick={()=>runner.run(()=>api('/training/'+row.id+'/cancel','POST',{}),'Session cancelled.')}>Cancel booking</button>
        <details><summary>Reschedule</summary>{bookingForm('/training/'+row.id+'/reschedule','Save new time')}</details></>}
    </div>}/></Panel>
  </>}</Result><Feedback message={runner.message}/></>;
}
function Offers(){
  const state=useData('/offers');
  return <><h1>Member offers</h1><Panel title="Eligible renewal offers"><Result state={state}>{rows=><Entries items={rows} empty="No offers are available for your renewal." render={row=><>
    <div><strong>{row.name} · {row.kind==='percent'?row.value+'% off':money(row.value)+' off'}</strong><p>{row.description}</p>
      <small>{row.plans.join(', ')} · Until {row.endsOn} · Minimum {money(row.minimumPaise)}{row.maxDiscountPaise?' · Cap '+money(row.maxDiscountPaise):''}</small></div>
    <Action screen="renew" params={{coupon:row.code}}>Use {row.code}</Action></>}/>}</Result></Panel></>;
}
function Notifications(){
  const [version,set]=useState(0),state=useData('/notifications',version),runner=useRunner(()=>set(v=>v+1));
  return <><h1>Notifications</h1><Panel title="Updates" extra={<button className="mp-secondary" disabled={runner.busy||!state.data?.some(row=>!row.read)}
    onClick={()=>runner.run(()=>api('/notifications/read','POST',{}),'Marked all as read.')}>Mark all as read</button>}>
    <Result state={state}>{rows=><Entries items={rows} empty="You’re all caught up." render={row=><>
      <div><strong>{row.title}</strong>{row.body&&<p>{row.body}</p>}<small>{when(row.at)} · {row.read?'Read':'Unread'}</small></div>
      <div className="mp-actions"><a href={href(row.action)}>Open</a>{!row.read&&<button className="mp-secondary" disabled={runner.busy}
        onClick={()=>runner.run(()=>api('/notifications/read','POST',{noticeId:row.id}),'Marked as read.')}>Mark read</button>}</div></>}/>}</Result>
  </Panel><Feedback message={runner.message}/></>;
}
function Profile({data,refresh}){
  const [version,set]=useState(0),history=useData('/requests',version),runner=useRunner(()=>{refresh();set(v=>v+1);});
  const member=data.member;
  async function save(event){
    event.preventDefault();const fields=formData(event);
    runner.run(async()=>{
      const {photo:file,...input}=fields;
      if(file?.size){
        if(file.size>240000||!['image/jpeg','image/png'].includes(file.type))throw Error('Choose a PNG or JPEG under 240 KB.');
        input.photo=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=reject;reader.readAsDataURL(file);});
      }
      await api('/profile','PATCH',input);
    });
  }
  return <><h1>My profile</h1><Panel title={member.name}>
    {member.photo&&<img className="mp-avatar" src={member.photo} alt="Profile"/>}
    <dl className="mp-defs">{[['Membership ID',member.number],['Phone',member.phone],['Email',member.email],['Birth date',member.dob],['Joined',member.joiningDate],
      ['Gym contact',data.brand.phone||data.brand.email],...(!data.flags.profile?[['Address',member.address],['Emergency contact',member.emergencyContact]]:[])].map(([label,value])=><div key={label}><dt>{label}</dt><dd>{value||'—'}</dd></div>)}</dl>
    {data.flags.profile&&<><form onSubmit={save}>
      <label>Address<textarea name="address" defaultValue={member.address} maxLength="500"/></label>
      <label>Emergency contact<input name="emergencyContact" defaultValue={member.emergencyContact} maxLength="100"/></label>
      <label>Profile photo<input type="file" name="photo" accept="image/png,image/jpeg"/></label><button disabled={runner.busy}>Save profile</button>
    </form><details><summary>Request an identity change</summary><form onSubmit={e=>{e.preventDefault();const {detail}=formData(e);
      runner.run(()=>api('/profile/identity','POST',{detail}),'Sent to the gym for review.');}}>
      <label>What needs changing?<textarea name="detail" maxLength="300" minLength="5" required/></label><button disabled={runner.busy}>Request review</button>
    </form></details></>}
  </Panel><Panel title="Your requests"><Result state={history}>{rows=><Entries items={rows} render={row=><><div><strong>{row.type}</strong>
    <small>{when(row.createdAt)}{row.reason?' · '+row.reason:''}</small></div><Tag>{row.status}</Tag></>}/>}</Result></Panel><Feedback message={runner.message}/></>;
}
function MemberSettings({data,logout,refresh,install}){
  const runner=useRunner(refresh);
  const prefs=data.preferences;
  return <><h1>Settings</h1><Panel title="Communication preferences">
    <form onSubmit={e=>{e.preventDefault();const fields=formData(e);
      runner.run(()=>api('/preferences','PATCH',Object.fromEntries(['email','whatsapp','promotional','offers','birthday'].map(field=>[field,fields[field]==='on']))));}}>
      <label className="mp-check"><input type="checkbox" name="email" defaultChecked={prefs.email!==false}/>Email reminders</label>
      <label className="mp-check"><input type="checkbox" name="whatsapp" defaultChecked={Boolean(data.whatsappConsent&&prefs.whatsapp!==false)}/>WhatsApp operational reminders</label>
      <label className="mp-check"><input type="checkbox" name="promotional" defaultChecked={prefs.promotional===true}/>Marketing communications</label>
      <label className="mp-check"><input type="checkbox" name="offers" defaultChecked={prefs.offers===true}/>Promotional offers</label>
      <label className="mp-check"><input type="checkbox" name="birthday" defaultChecked={prefs.birthday!==false}/>Birthday wishes when marketing is allowed</label>
      <button disabled={runner.busy}>Save preferences</button>
    </form>
  </Panel><Panel title="Account security">
    <p>Last login {when(data.lastLoginAt)}</p>
    <form onSubmit={e=>{e.preventDefault();const fields=formData(e);runner.run(async()=>{await api('/password','POST',fields);location.assign(href('login'));});}}>
      <label>Current password<input name="current" type="password" autoComplete="current-password" minLength="14" required/></label>
      <label>New password<input name="next" type="password" autoComplete="new-password" minLength="14" required/></label>
      <button disabled={runner.busy}>Change password</button>
    </form>
    <div className="mp-actions"><button className="mp-secondary" disabled={runner.busy} onClick={()=>runner.run(()=>api('/logout-others','POST',{}),'Other sessions signed out.')}>Sign out other sessions</button>
      <button className="mp-secondary" disabled={runner.busy} onClick={()=>runner.run(logout)}>Sign out</button></div>
  </Panel><Install install={install}/><Feedback message={runner.message}/></>;
}
function Install({install}){
  return <Panel title="Install the member app">
    <p><strong>Android</strong> · Open this portal in Chrome, then choose Install app or Add to Home screen from the browser menu.</p>
    <p><strong>iPhone or iPad</strong> · Open this portal in Safari, tap Share, then select Add to Home Screen.</p>
    {install&&<button onClick={()=>install.prompt()}>Install app</button>}
    <p className="mp-muted">Keep this gym-specific page open when installing. An internet connection is required to access your account.</p>
  </Panel>;
}
function More({data}){
  const features=[['membership','My membership',IdCard,true],['receipts','Receipts',CreditCard,true],['renew','Renew membership',Activity,data.flags.renewal],
    ['freeze','Freeze requests',CalendarDays,data.flags.freeze],['referrals','Refer and earn',Gift,data.flags.referrals],['training','Personal training',Dumbbell,data.flags.training],
    ['offers','Member offers',TicketPercent,data.flags.offers],['notifications','Notifications',Bell,data.flags.notifications],
    ['profile','My profile',CircleHelp,true],['settings','Settings',Settings,true],['install','Install app',Smartphone,true]];
  return <><h1>More</h1><Panel><ul className="mp-entries mp-menu">{features.filter(row=>row[3]).map(([screen,label,Icon])=><li key={screen}>
    <a href={href(screen)}><Icon size={20}/>{label}<ChevronRight size={18}/></a></li>)}</ul></Panel></>;
}

export default function MemberPortal(){
  const screen=location.pathname.split('/')[2]||'dashboard';
  const [profile,setProfile]=useState(undefined),[version,setVersion]=useState(0);
  const [offline,setOffline]=useState(!navigator.onLine),[install,setInstall]=useState(null),[update,setUpdate]=useState(null);
  const [theme,setTheme]=useState(()=>localStorage.getItem('gym-portal-theme')||'light');
  const request=useRunner();
  useEffect(()=>{
    if(!gym){setProfile(null);return;}
    api('').then(setProfile).catch(error=>setProfile({unavailable:error.message}));
  },[offline]);
  useEffect(()=>{
    const online=()=>setOffline(false),gone=()=>setOffline(true);
    const prompt=event=>{event.preventDefault();setInstall(event);};
    addEventListener('online',online);addEventListener('offline',gone);addEventListener('beforeinstallprompt',prompt);
    const manifest=document.createElement('link');
    manifest.rel='manifest';manifest.href='/member-pwa/app.webmanifest'+(gym?'?gym='+encodeURIComponent(gym):'');document.head.append(manifest);
    const icon=document.createElement('link');icon.rel='apple-touch-icon';icon.href='/member-pwa/icon-192.png';document.head.append(icon);
    let reload=false;
    const onControl=()=>{if(reload)location.reload();};
    const worker=navigator.serviceWorker;
    worker?.addEventListener('controllerchange',onControl);
    if(worker&&isSecureContext)worker.register('/member-pwa/sw.js?v='+encodeURIComponent(__BUILD_ID__),{scope:'/member'}).then(reg=>{
      const pending=()=>{if(reg.waiting&&worker.controller)setUpdate(()=>()=>{reload=true;reg.waiting.postMessage('activate');});};
      pending();reg.addEventListener('updatefound',()=>reg.installing?.addEventListener('statechange',pending));
    }).catch(()=>{});
    return ()=>{removeEventListener('online',online);removeEventListener('offline',gone);removeEventListener('beforeinstallprompt',prompt);
      worker?.removeEventListener('controllerchange',onControl);manifest.remove();icon.remove();};
  },[]);
  const signed=profile?.signedIn && screen!=='activate' && screen!=='login';
  const result=useData(signed?'/dashboard':'',version);
  const refresh=()=>setVersion(v=>v+1);
  const logout=async()=>{await api('/logout','POST',{});location.assign(href('login'));};
  const toggle=()=>{const next=theme==='dark'?'light':'dark';setTheme(next);localStorage.setItem('gym-portal-theme',next);};
  let body;
  if(offline)body=<Panel><WifiOff size={34}/><h1>You’re offline</h1><p>Reconnect to view your account or submit attendance and payments.</p><button onClick={()=>location.reload()}>Try again</button></Panel>;
  else if(screen==='install'&&!signed)body=<Install install={install}/>;
  else if(profile===undefined)body=<Skeleton/>;
  else if(!signed)body=<Auth screen={screen} profile={profile} onLogin={()=>location.assign(href('dashboard'))}/>;
  else body=<Result state={result}>{data=>{
    const screens={dashboard:<Home data={data}/>,membership:<Membership data={data}/>,card:<Card/>,attendance:<Attendance data={data}/>,
      payments:<Payments data={data} refresh={refresh}/>,receipts:<Receipts/>,renew:<Renew data={data}/>,freeze:<Freeze data={data}/>,
      referrals:<Referrals/>,training:<Training/>,offers:<Offers/>,notifications:<Notifications/>,profile:<Profile data={data} refresh={refresh}/>,
      settings:<MemberSettings data={data} logout={logout} refresh={refresh} install={install}/>,more:<More data={data}/>,install:<Install install={install}/>};
    const gated=Object.hasOwn({renew:1,freeze:1,referrals:1,training:1,offers:1,notifications:1},screen);
    if(gated&&!data.flags[screen==='renew'?'renewal':screen])return <Panel><p>This feature is disabled by your gym.</p><Action screen="more" secondary>Back to menu</Action></Panel>;
    return screens[screen]||screens.dashboard;
  }}</Result>;
  const menu=[['dashboard','Home',House],['attendance','Attendance',Activity],['card','My QR',QrCode],['payments','Payments',Wallet],['more','More',Menu]];
  return <div className="mp" data-theme={theme}>
    {signed&&<header className="mp-top"><Brand brand={profile.brand}/><div className="mp-actions">
      <button className="mp-icon" onClick={toggle} aria-label={theme==='dark'?'Use light theme':'Use dark theme'}>{theme==='dark'?<Sun size={21}/>:<Moon size={21}/>}</button>
      <button className="mp-signout mp-secondary" onClick={()=>request.run(logout)}>Sign out</button></div></header>}
    <main className="mp-main">{update&&<button className="mp-secondary" onClick={update}>Update available · reload app</button>}
      {body}<Feedback message={request.message}/></main>
    {signed&&<nav className="mp-nav" aria-label="Member navigation">{menu.map(([path,label,Icon])=><a key={path} href={href(path)} aria-current={path===screen?'page':undefined}><Icon size={22}/><span>{label}</span></a>)}</nav>}
  </div>;
}
