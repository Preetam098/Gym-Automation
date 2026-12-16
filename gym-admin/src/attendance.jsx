import React, { useEffect, useRef, useState } from 'react';
import { Activity, Camera, CheckCircle2, Clock, Download, IdCard, ScanLine, Users } from 'lucide-react';
import jsQR from 'jsqr';
import './attendance.css';

const views=['Attendance Overview','QR Scanner','Manual Attendance','Live Members','Attendance History','Member ID Cards','Inactive Members','Attendance Analytics','Attendance Settings'];
const ownerViews=new Set(views.slice(5));
const base='/api/owner/attendance';
const dateFormat=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'});
const display=new Intl.DateTimeFormat('en-IN',{timeZone:'Asia/Kolkata',dateStyle:'medium',timeStyle:'short'});
const time=value=>value?display.format(new Date(value)):'—';
const duration=value=>value===null||value===undefined?'—':Math.floor(Math.max(0,value)/60)+' min';
const today=()=>dateFormat.format(new Date());
const shift=(day,amount)=>{const date=new Date(day+'T00:00:00Z');date.setUTCDate(date.getUTCDate()+amount);return date.toISOString().slice(0,10);};
const dateField=value=>new Date(Date.parse(value)+19_800_000).toISOString().slice(0,16);
const nameLabel=row=>row.name+' · '+row.number;
async function request(path,method='GET',body,publicGym) {
  const root=publicGym?'/api/attendance-public/'+encodeURIComponent(publicGym):base;
  const response=await fetch(root+path,{method,headers:{'X-Gym-Owner':'1','X-Gym-Attendance':'1','Content-Type':'application/json'},
    ...(body===undefined?{}:{body:JSON.stringify(body)})});
  const result=await response.json().catch(()=>({}));
  if(!response.ok)throw Error(result.error||'Attendance request could not be completed.');
  return result;
}

const Panel=({title,children})=><section className="a5-panel"><h2>{title}</h2>{children}</section>;
const Button=({children,onClick,disabled,secondary=false,type='button'})=><button type={type} className={secondary?'ow-secondary':'ow-primary'} disabled={disabled} onClick={onClick}>{children}</button>;
const Field=({label,value,onChange,type='text',...props})=><label className="ow-field"><span>{label}</span><input type={type} value={value??''} onChange={e=>onChange(e.target.value)} {...props}/></label>;
const Choice=({label,value,onChange,choices})=><label className="ow-field"><span>{label}</span><select aria-label={label} value={value} onChange={e=>onChange(e.target.value)}>
  {choices.map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></label>;
const Check=({label,value,onChange})=><label className="ow-check"><input type="checkbox" checked={Boolean(value)} onChange={e=>onChange(e.target.checked)}/>{label}</label>;
const ErrorText=({value})=>value?<p className="a5-error" role="alert">{value}</p>:null;
const Table=({heads,rows,empty='No attendance records yet.'})=>rows.length?<div className="a5-table"><table><thead><tr>{heads.map(head=><th key={head} scope="col">{head}</th>)}</tr></thead>
  <tbody>{rows.map(([key,...cols])=><tr key={key}>{cols.map((cell,i)=><td key={i}>{cell??'—'}</td>)}</tr>)}</tbody></table></div>:<p className="a5-muted">{empty}</p>;

function useData(path, interval=0) {
  const [data,set]=useState(null),[error,setError]=useState('');
  const reload=async()=>{try{set(await request(path));setError('');}catch(err){setError(err.message);}};
  useEffect(()=>{
    let active=true;
    const load=()=>request(path).then(value=>{if(active){set(value);setError('');}}).catch(err=>{if(active)setError(err.message);});
    load();
    const timer=interval?setInterval(load,interval):undefined;
    return ()=>{active=false;clearInterval(timer);};
  },[path,interval]);
  return {data,error,reload};
}
function useAction() {
  const [error,setError]=useState(''),[note,setNote]=useState(''),[busy,setBusy]=useState(false);
  async function run(callback) {
    setBusy(true);setError('');setNote('');
    try{return await callback();}
    catch(e){setError(e.message);}
    finally{setBusy(false);}
  }
  return {run,error,note,setNote,busy,setError};
}
const Feedback=({state})=><><ErrorText value={state.error}/>{state.note&&<p className="a5-note" role="status">{state.note}</p>}</>;
const Pill=({children,color='green'})=><span className={'a5-pill '+color}>{children}</span>;

function Overview() {
  const {data,error}=useData('/overview',12000);
  const values={unique:'Today’s unique visitors',inside:'Currently inside gym',checkIns:'Today’s check-ins',
    checkOuts:'Today’s check-outs',averageSeconds:'Average verified duration',yesterday:'Yesterday’s attendance',
    monthly:'Monthly active visitors',inactive:'Inactive members',expired:'Expired membership attempts'};
  return <Panel title="Attendance Overview"><ErrorText value={error}/>
    <div className="a5-metrics">{Object.entries(values).map(([key,label])=><article key={key}><span>{label}</span><strong>{data?(key==='averageSeconds'?duration(data[key]):data[key]):'—'}</strong></article>)}</div>
  </Panel>;
}

function decode(image) {
  const sourceWidth=image.videoWidth||image.naturalWidth;
  const sourceHeight=image.videoHeight||image.naturalHeight;
  if(!sourceWidth||!sourceHeight)return;
  const pixels=Math.min(1000,sourceWidth);
  const canvas=document.createElement('canvas');
  canvas.width=pixels;canvas.height=Math.round(sourceHeight*pixels/sourceWidth);
  const ctx=canvas.getContext('2d',{willReadFrequently:true});
  ctx.drawImage(image,0,0,canvas.width,canvas.height);
  const data=ctx.getImageData(0,0,canvas.width,canvas.height);
  return jsQR(data.data,data.width,data.height,{inversionAttempts:'attemptBoth'})?.data;
}
function Scanner() {
  const video=useRef(),stream=useRef(),timer=useRef(),latest=useRef({code:'',at:0}),epoch=useRef(0);
  const [devices,setDevices]=useState([]),[selected,setSelected]=useState(''),[scanning,setScanning]=useState(false);
  const [input,setInput]=useState(''),[result,setResult]=useState(null);
  const action=useAction(), pending=useRef(false), resultCode=useRef('');
  const stop=()=>{
    epoch.current++;
    clearInterval(timer.current);
    stream.current?.getTracks().forEach(track=>track.stop());
    stream.current=null; if(video.current)video.current.srcObject=null;setScanning(false);
  };
  useEffect(()=>()=>{epoch.current++;clearInterval(timer.current);stream.current?.getTracks().forEach(track=>track.stop());},[]);
  async function inspect(raw,source='manual') {
    const camera=source==='camera';
    const code=raw.trim();
    if(pending.current||!code||(camera&&latest.current.code===code&&Date.now()-latest.current.at<3500))return;
    latest.current={code,at:Date.now()};
    pending.current=true;
    setResult(null); resultCode.current='';
    await action.run(async()=>{
      const member=await request('/inspect','POST',{code});
      setResult(member);resultCode.current=code;
      if(member.eligible&&!member.open&&member.mode==='automatic'){
        await request('/visit/in','POST',{code});
        setResult({...member,open:true});action.setNote('Checked in.');
      }
    });
    pending.current=false;
  }
  async function start() {
    stop();
    const current=epoch.current;
    await action.run(async()=>{
      if(!navigator.mediaDevices?.getUserMedia)throw Error('Camera requires HTTPS or a trusted localhost. Use a QR image or enter the code.');
      try {
        const opened=await navigator.mediaDevices.getUserMedia({video:selected?{deviceId:{exact:selected}}:{facingMode:{ideal:'environment'}},audio:false});
        if(current!==epoch.current){opened.getTracks().forEach(track=>track.stop());return;}
        stream.current=opened;video.current.srcObject=opened;await video.current.play();
        setScanning(true);
        setDevices((await navigator.mediaDevices.enumerateDevices()).filter(d=>d.kind==='videoinput'));
        timer.current=setInterval(()=>{const code=decode(video.current);if(code)inspect(code,'camera');},230);
      }catch(err){
        stop();
        throw Error(err.name==='NotAllowedError'?'Camera permission denied. Allow camera access or use the fallback.':'Camera unavailable. Choose another camera or use the fallback.');
      }
    });
  }
  async function upload(file) {
    if(!file)return;
    const url=URL.createObjectURL(file);
    let value;
    try {
      const image=new Image();
      image.src=url;await image.decode();value=decode(image);
    }catch{action.setError('Could not open the QR image.');}
    finally{URL.revokeObjectURL(url);}
    if(value)await inspect(value);
    else action.setError('No QR code found in this image.');
  }
  function visit(kind) {
    action.run(async()=>{
      await request('/visit/'+kind,'POST',{code:resultCode.current});
      setResult(row=>({...row,open:kind==='in'}));action.setNote(kind==='in'?'Checked in.':'Checked out.');
    });
  }
  return <Panel title="QR Scanner">
    <div className="a5-scanner"><video ref={video} autoPlay muted playsInline aria-label="Camera preview"/><div>{scanning?'Point the camera at a membership QR.':'Camera preview'}</div></div>
    <div className="a5-actions">
      <Choice label="Camera" value={selected} onChange={value=>{setSelected(value);stop();}} choices={[[ '','Rear camera or system default'],...devices.map((d,i)=>[d.deviceId,d.label||'Camera '+(i+1)])]}/>
      <Button onClick={start} disabled={action.busy||scanning}><Camera size={16}/>Start camera</Button>
      <Button secondary onClick={stop} disabled={!scanning}>Stop camera</Button>
    </div>
    <div className="a5-subpanel">
      <label className="ow-field"><span>Upload QR image</span><input type="file" accept="image/*" onChange={e=>{upload(e.target.files[0]);e.target.value='';}}/></label>
      <form className="a5-actions" onSubmit={e=>{e.preventDefault();inspect(input);}}>
        <Field label="Membership QR code" value={input} onChange={setInput} autoComplete="off"/>
        <Button type="submit" disabled={!input||action.busy}><ScanLine size={16}/>Validate QR</Button>
      </form>
    </div>
    <Feedback state={action}/>
    {result&&<MemberResult result={result} visit={visit} busy={action.busy}/>}
  </Panel>;
}

function MemberResult({result,visit,busy}) {
  const color=result.open?'blue':!result.eligible?'red':result.warning?'yellow':'green';
  return <div className="a5-result"><div>
    {result.photo&&<img src={result.photo} className="a5-photo" alt="Member photo"/>}
    <h3>{result.name}</h3><p>{result.number} · {result.plan}</p>
    <p>Expires {result.expiresOn||'—'} · {result.remaining??'—'} days remaining</p>
    <Pill color={color}>{result.open?'Already checked in':result.status}</Pill>
    {result.warning&&!result.open&&result.eligible&&<Pill color="yellow">Expiring soon</Pill>}
    {!result.eligible&&!result.open&&<p className="a5-error">Check-in blocked: {result.status}.</p>}
  </div><div className="a5-actions">
    {result.open?<Button onClick={()=>visit('out')} disabled={busy}>Check out</Button>:
      <Button onClick={()=>visit('in')} disabled={!result.eligible||busy}>Check in</Button>}
  </div></div>;
}
function MembersPicker({onSelect}) {
  const [query,setQuery]=useState('');
  const {data,error}=useData('/members?q='+encodeURIComponent(query));
  return <div className="a5-picker"><Field label="Search name, member ID or phone" value={query} onChange={setQuery} type="search"/>
    <ErrorText value={error}/>
    <div className="a5-selection">{(data||[]).map(row=><Button secondary key={row.memberId} onClick={()=>onSelect(row)}>{nameLabel(row)}</Button>)}</div>
  </div>;
}
function Manual() {
  const [result,setResult]=useState(null),[history,setHistory]=useState(null);
  const action=useAction();
  const input=result?{memberId:result.memberId}:null;
  return <Panel title="Manual Attendance">
    <MembersPicker onSelect={row=>action.run(async()=>{setHistory(null);setResult(await request('/inspect','POST',{memberId:row.memberId}));})}/>
    <Feedback state={action}/>
    {result&&<><MemberResult result={result} busy={action.busy} visit={kind=>action.run(async()=>{
      await request('/visit/'+kind,'POST',input);
      setResult(await request('/inspect','POST',input));
      action.setNote(kind==='in'?'Checked in.':'Checked out.');
    })}/><Button secondary onClick={()=>action.run(async()=>setHistory(await request('/history?from='+shift(today(),-30)+'&to='+today()+'&memberId='+result.memberId)))}>Recent member attendance</Button>
      {history&&<HistoryTable rows={history.rows}/>}</>}
  </Panel>;
}
function Live({owner}) {
  const {data,error,reload}=useData('/live',10000);
  const [query,setQuery]=useState(''),[sort,setSort]=useState('old'),[selected,setSelected]=useState([]);
  const [confirm,setConfirm]=useState(false);
  const action=useAction();
  const rows=(data||[]).filter(row=>nameLabel(row.person).toLowerCase().includes(query.toLowerCase())).sort((a,b)=>
    sort==='name'?(a.person.name||'').localeCompare(b.person.name||''):sort==='new'?a.seconds-b.seconds:b.seconds-a.seconds);
  const valid=selected.filter(id=>data?.some(row=>row._id===id));
  const out=row=>action.run(async()=>{await request('/visit/out','POST',{memberId:row.memberId});action.setNote('Checked out.');await reload();});
  return <Panel title="Live Members"><p className="a5-muted">Refreshes every 10 seconds.</p>
    <div className="a5-grid"><Field label="Search live members" value={query} onChange={setQuery} type="search"/>
      <Choice label="Sort live members" value={sort} onChange={setSort} choices={[[ 'old','Longest visit'],['new','Most recent'],['name','Member name']]}/></div>
    <ErrorText value={error}/><Feedback state={action}/>
    <Table heads={[...(owner?['Select']:[]),'Member','Check-in','Current duration','Membership','Action']} rows={rows.map(row=>[
      row._id,...(owner?[<Check label={'Select '+row.person.name} value={selected.includes(row._id)} onChange={checked=>setSelected(old=>checked?[...old,row._id]:old.filter(id=>id!==row._id))}/>]:[]),
      nameLabel(row.person),time(row.checkIn),<>{duration(row.seconds)} {row.stale&&<Pill color="yellow">Stale</Pill>}</>,
      row.person.status,<Button secondary disabled={action.busy} onClick={()=>out(row)}>Check out</Button>,
    ])}/>
    {owner&&<div className="a5-actions">{confirm?<><p>Approve checkout for {valid.length} selected members?</p>
      <Button disabled={!valid.length||action.busy} onClick={()=>action.run(async()=>{
        const result=await request('/bulk','POST',valid);setSelected([]);setConfirm(false);await reload();action.setNote(result.closed+' checked out.');
      })}>Confirm bulk checkout</Button><Button secondary onClick={()=>setConfirm(false)}>Cancel</Button></>:
      <Button secondary disabled={!valid.length} onClick={()=>setConfirm(true)}>Bulk checkout</Button>}</div>}
  </Panel>;
}
function HistoryTable({rows,edit}) {
  return <Table heads={['Member','Check-in','Check-out','Duration','Entry','Exit',...(edit?['Actions']:[])]} rows={rows.map(row=>[
    row._id,row.person?nameLabel(row.person):row.memberId,time(row.checkIn),time(row.checkOut),
    (row.automatic||row.exitMethod==='bulk')?'Estimated '+duration(row.durationSeconds):duration(row.durationSeconds),row.entryMethod,row.exitMethod||'Open',
    ...(edit?[row.status==='Closed'?<Button secondary onClick={()=>edit(row)}>Correct</Button>:null]:[]),
  ])}/>;
}
function DateRange({range,set,presets=false}) {
  const [preset,select]=useState('today');
  const choose=value=>{
    select(value);
    const now=today();
    if(value==='custom')return;
    set({from:value==='month'?now.slice(0,7)+'-01':shift(now,{today:0,yesterday:-1,week:-6,rolling:-29}[value]),
      to:value==='yesterday'?shift(now,-1):now});
  };
  return <div className="a5-grid">
    {presets&&<Choice label="Attendance date filter" value={preset} onChange={choose} choices={[[ 'today','Today'],['yesterday','Yesterday'],['week','Last 7 days'],['rolling','Last 30 days'],['month','Current month'],['custom','Custom range']]}/>}
    <Field label="From date" type="date" value={range.from} onChange={value=>{if(value){set({...range,from:value});select('custom');}}}/>
    <Field label="To date" type="date" value={range.to} onChange={value=>{if(value){set({...range,to:value});select('custom');}}}/>
  </div>;
}
function Calendar({range,onSelect}) {
  const [month,setMonth]=useState(()=>range.from.slice(0,7));
  const first=new Date(month+'-01T00:00:00Z');
  const offset=(first.getUTCDay()+6)%7;
  const last=new Date(Date.UTC(first.getUTCFullYear(),first.getUTCMonth()+1,0)).getUTCDate();
  const title=new Intl.DateTimeFormat('en-IN',{month:'long',year:'numeric',timeZone:'UTC'}).format(first);
  const move=delta=>setMonth(new Date(Date.UTC(first.getUTCFullYear(),first.getUTCMonth()+delta,1)).toISOString().slice(0,7));
  return <section className="a5-calendar" aria-label="Attendance calendar">
    <header><Button secondary onClick={()=>move(-1)}>Previous month</Button><strong>{title}</strong><Button secondary onClick={()=>move(1)}>Next month</Button></header>
    <div className="a5-calendar-grid">
      {['Mon','Tue','Wed','Thu','Fri','Sat','Sun'].map(label=><strong key={label}>{label}</strong>)}
      {Array.from({length:offset},(_,i)=><span key={'blank-'+i}/>)}
      {Array.from({length:last},(_,i)=>{
        const day=month+'-'+String(i+1).padStart(2,'0');
        return <button type="button" className="ow-secondary" key={day} aria-label={'View '+day}
          aria-pressed={day>=range.from&&day<=range.to} onClick={()=>onSelect({from:day,to:day})}>{i+1}</button>;
      })}
    </div>
  </section>;
}
function History({owner}) {
  const [range,setRange]=useState({from:today(),to:today()}),[cursor,setCursor]=useState(''),[editing,setEditing]=useState(null);
  const [corrections,setCorrections]=useState([]),action=useAction();
  const {data,error,reload}=useData('/history?'+new URLSearchParams({...range,before:cursor}));
  function edit(row){
    setEditing({...row,checkIn:dateField(row.checkIn),checkOut:dateField(row.checkOut),reason:''});
    action.run(async()=>setCorrections(await request('/history/'+row._id+'/corrections')));
  }
  const changeRange=value=>{setRange(value);setCursor('');};
  return <Panel title="Attendance History"><DateRange range={range} set={changeRange} presets/>
    <Calendar range={range} onSelect={changeRange}/>
    <ErrorText value={error}/><Feedback state={action}/>
    <HistoryTable rows={data?.rows||[]} edit={owner?edit:null}/>
    <div className="a5-actions">{cursor&&<Button secondary onClick={()=>setCursor('')}>First page</Button>}
      {data?.next&&<Button secondary onClick={()=>setCursor(data.next)}>Older records</Button>}</div>
    {editing&&<form className="a5-subpanel" onSubmit={e=>{e.preventDefault();action.run(async()=>{
      const toIst=value=>new Date(value+':00+05:30').toISOString();
      await request('/history/'+editing._id+'/corrections','POST',{checkIn:toIst(editing.checkIn),checkOut:toIst(editing.checkOut),reason:editing.reason});
      setEditing(null);await reload();action.setNote('Correction saved. Original timestamps are retained in the audit.');
    });}}>
      <h3>Correct visit timestamps (IST)</h3>
      <div className="a5-grid">
        <Field label="Corrected check-in" type="datetime-local" value={editing.checkIn} onChange={checkIn=>setEditing({...editing,checkIn})} required/>
        <Field label="Corrected checkout" type="datetime-local" value={editing.checkOut} onChange={checkOut=>setEditing({...editing,checkOut})} required/>
      </div>
      <Field label="Correction reason" value={editing.reason} onChange={reason=>setEditing({...editing,reason})} required minLength={5}/>
      <div className="a5-actions"><Button type="submit" disabled={action.busy}>Save correction</Button><Button secondary onClick={()=>setEditing(null)}>Cancel</Button></div>
      <Table heads={['Changed','Old check-in','Old checkout','Reason','Status']} rows={corrections.map(row=>[row._id,time(row.at),time(row.before.checkIn),time(row.before.checkOut),row.reason,row.status])}/>
    </form>}
  </Panel>;
}

async function pngCard(card) {
  const canvas=document.createElement('canvas');canvas.width=1020;canvas.height=645;
  const ctx=canvas.getContext('2d');ctx.scale(3,3);
  ctx.fillStyle='#edf7f0';ctx.fillRect(0,0,340,215);ctx.fillStyle='#174933';ctx.fillRect(0,0,340,49);
  async function image(source,x,y,w,h) {
    if(!source)return;
    const asset=new Image();asset.src=source;await asset.decode();
    const scale=Math.min(w/asset.width,h/asset.height);
    ctx.drawImage(asset,x,y,asset.width*scale,asset.height*scale);
  }
  await image(card.logo,14,9,35,31);
  ctx.fillStyle='white';ctx.font='bold 16px sans-serif';ctx.fillText(card.gymName,58,30,267);
  ctx.fillStyle='#174933';ctx.font='bold 19px sans-serif';ctx.fillText(card.name,15,78,201);
  ctx.font='12px sans-serif';ctx.fillText(card.number,15,100,200);ctx.fillText(card.plan,15,122,200);
  ctx.fillText((card.startsOn||'—')+' to '+(card.expiresOn||'—'),15,145,198);
  ctx.fillText(card.status,15,165,145);
  await image(card.photo,165,150,42,39);
  await image(card.qr,221,65,105,105);
  ctx.font='9px sans-serif';ctx.fillText('Membership status is verified at entry.',15,201);
  const link=document.createElement('a');link.download='membership-card.png';link.href=canvas.toDataURL('image/png');link.click();
}
function Cards({settings}) {
  const [card,setCard]=useState(null),[invite,setInvite]=useState(null);
  const action=useAction();
  const path=card?'/cards/'+card.memberId:null;
  const update=(url,operation,photo)=>action.run(async()=>{
    const result=await request(url,'POST',{action:operation,...(photo===undefined?{}:{photo})});
    if(operation==='revoke'){setCard(row=>({...row,qr:null,code:null}));action.setNote('Previous QR revoked.');}
    else setCard(result);
  });
  return <Panel title="Member ID Cards">
    <MembersPicker onSelect={row=>{setInvite(null);update('/cards/'+row.memberId,'preview');}}/>
    <Feedback state={action}/>
    {card&&<><article className="a5-card" aria-label="Membership ID card">
      <header>{card.logo&&<img alt="Gym logo" src={card.logo}/>}<strong>{card.gymName}</strong><IdCard size={22}/></header>
      <div><section>{card.photo&&<img className="a5-photo" alt="Member photo" src={card.photo}/>}
        <h3>{card.name}</h3><p>{card.number} · {card.plan}</p><p>{card.startsOn||'—'} to {card.expiresOn||'—'}</p><Pill>{card.status}</Pill></section>
        {card.qr?<img className="a5-card-qr" alt="Membership QR" src={card.qr}/>:<span>QR revoked</span>}</div>
      <footer>Membership status is verified at entry.</footer>
    </article>
      <div className="a5-actions">
        <Button secondary onClick={()=>action.run(()=>pngCard(card))}>Download PNG</Button>
        <a className="ow-secondary" href={base+path+'/pdf'} download="membership-card.pdf">Download PDF</a>
        <Button secondary onClick={()=>window.print()}>Print card</Button>
        <Button secondary onClick={()=>update(path,'rotate')}>Regenerate QR</Button>
        <Button secondary disabled={!card.qr||action.busy} onClick={()=>update(path,'revoke')}>Revoke QR</Button>
        <Button disabled={!card.qr||action.busy} onClick={()=>action.run(async()=>{
          await request(path+'/send','POST',{});action.setNote('Card delivery queued.');
        })}>Send card</Button>
        <label className="ow-field"><span>Member photo</span><input type="file" accept="image/png,image/jpeg" onChange={e=>{
          const file=e.target.files[0];if(!file)return;
          if(file.size>250000){action.setError('Choose a member photo smaller than 250 KB.');return;}
          const reader=new FileReader();reader.onload=()=>update(path,'preview',reader.result);reader.readAsDataURL(file);
        }}/></label>
      </div>
      {settings.self&&<div className="a5-subpanel"><h3>Member self check-in access</h3>
        <div className="a5-actions"><Button secondary onClick={()=>action.run(async()=>setInvite(await request('/self/accounts/'+card.memberId,'POST',{action:'issue'})))}>Issue member setup link</Button>
          <Button secondary onClick={()=>action.run(async()=>{await request('/self/accounts/'+card.memberId,'POST',{action:'disable'});setInvite(null);action.setNote('Member self check-in access disabled.');})}>Disable member access</Button></div>
        {invite&&<><Field label="Private member setup link" value={invite.url} onChange={()=>{}} readOnly/>
          <p>Share privately. Expires {time(invite.expiresAt)}.</p>
          <Button secondary onClick={()=>action.run(async()=>{await navigator.clipboard.writeText(invite.url);action.setNote('Setup link copied.');})}>Copy link</Button></>}
      </div>}
    </>}
  </Panel>;
}
function Inactive() {
  const {data,error,reload}=useData('/inactive');
  const action=useAction();
  return <Panel title="Inactive Members"><ErrorText value={error}/><Feedback state={action}/>
    <div className="a5-actions"><Button secondary onClick={()=>action.run(async()=>{
      const result=await request('/inactive/run','POST',{dryRun:true});action.setNote(result.eligible+' members threshold-eligible.');
    })}>Preview detection</Button>
      <Button onClick={()=>action.run(async()=>{
        const result=await request('/inactive/run','POST',{dryRun:false});await reload();action.setNote(result.queued+' follow-ups queued.');
      })}>Run inactivity detection</Button></div>
    <Table heads={['Member','Plan','Last visit','Days absent','Membership days left','Contact eligible','Follow-up','Detected']} rows={(data||[]).map(row=>[
      row.memberId,nameLabel(row),row.plan,row.never?'Never attended':time(row.last),row.absence,row.remaining,row.contact?'Yes':'No',row.followup,time(row.followupAt),
    ])}/>
  </Panel>;
}

function Chart({label,rows,value='visits',onSelect,selected}) {
  const highest=Math.max(1,...rows.map(row=>row[value]));
  return <div className="a5-chart" aria-label={label}><h3>{label}</h3>{rows.length?rows.map(row=>
    <button className="a5-bar" aria-pressed={selected===row._id} key={row._id} onClick={()=>onSelect?.(row)}
      title={row._id+': '+row[value]}><span>{row._id}</span><i style={{width:Math.max(5,100*row[value]/highest)+'%'}}/><strong>{row[value]}</strong></button>
  ):<p className="a5-muted">No activity in this range.</p>}</div>;
}
function Analytics() {
  const [range,setRange]=useState({from:today(),to:today()}),[group,setGroup]=useState('daily'),[selected,setSelected]=useState(null);
  const query='?'+new URLSearchParams(range);
  const {data,error}=useData('/analytics'+query);
  const stats=data?.stats;
  return <Panel title="Attendance Analytics"><DateRange range={range} set={setRange} presets/><ErrorText value={error}/>
    <div className="a5-actions"><a className="ow-secondary" href={base+'/analytics.csv'+query}>Export CSV</a>
      <a className="ow-secondary" href={base+'/analytics.pdf'+query} download="attendance.pdf">Export PDF</a></div>
    {stats&&<>
      <div className="a5-metrics">{[['Unique visitors',stats.unique],['Total visits',stats.checkIns],['Peak gym hour',stats.peak||'—'],
        ['Average verified duration',duration(stats.averageSeconds)],['Inactive now',stats.inactive],['First-time visitors',stats.firstTime],
        ['Returning visitors',stats.returning]].map(([label,value])=><article key={label}><span>{label}</span><strong>{value}</strong></article>)}</div>
      <Choice label="Group attendance by" choices={[[ 'daily','Day'],['weekly','Week'],['monthly','Month']]} value={group} onChange={value=>{setGroup(value);setSelected(null);}}/>
      <Chart label="Attendance over time" rows={stats[group]||[]} onSelect={setSelected} selected={selected?._id}/>
      {selected&&<p role="status">{selected._id} · {selected.visits} visits · {selected.unique} unique members</p>}
      <Chart label="Day-of-week distribution" rows={stats.weekdays.map(row=>({...row,_id:['Mon','Tue','Wed','Thu','Fri','Sat','Sun'][row._id-1]}))} onSelect={setSelected}/>
      <Table heads={['Most active members','Visits']} rows={stats.top.map(row=>[row.memberId,nameLabel(row),row.count])}/>
    </>}
  </Panel>;
}
function Kiosk() {
  const [qr,setQr]=useState(null),action=useAction(),[seconds,setSeconds]=useState(0);
  useEffect(()=>{
    if(!qr)return;
    const update=()=>setSeconds(Math.max(0,Math.ceil((Date.parse(qr.expiresAt)-Date.now())/1000)));
    update();const timer=setInterval(update,1000);return()=>clearInterval(timer);
  },[qr]);
  async function issue(){
    const result=await request('/self/challenge','POST',{});setQr(result);
  }
  useEffect(()=>{
    if(!qr)return;
    const timer=setTimeout(()=>action.run(issue),Math.max(0,Date.parse(qr.expiresAt)-Date.now()));
    return()=>clearTimeout(timer);
  },[qr]);
  return <div className="a5-subpanel"><h3>Staff-supervised member QR</h3><Feedback state={action}/>
    {qr&&<><img className="a5-kiosk" alt="Rotating gym check-in QR" src={qr.qr}/><p>Refreshes in {seconds} seconds.</p></>}
    <div className="a5-actions"><Button disabled={action.busy} onClick={()=>action.run(issue)}>{qr?'Rotate now':'Show member check-in QR'}</Button>
      {qr&&<Button secondary onClick={()=>setQr(null)}>Hide member check-in QR</Button>}</div>
  </div>;
}
function Settings({value,reload}) {
  const [form,set]=useState(()=>({...value,thresholds:value.thresholds.join(', ')})),action=useAction();
  const change=(key,val)=>set(row=>({...row,[key]:val}));
  const toggles=[['enabled','Enable attendance'],['qr','Enable QR scanner'],['manual','Enable manual attendance'],['self','Enable member self check-in'],
    ['multiple','Allow multiple visits per day'],['followups','Enable inactivity follow-up notifications']];
  return <Panel title="Attendance Settings"><Feedback state={action}/><form onSubmit={e=>{e.preventDefault();action.run(async()=>{
    const {staffAccounts,thresholds,...data}=form;
    await request('/settings','PUT',{...data,thresholds:thresholds.split(',').map(name=>Number(name.trim()))});
    await reload();action.setNote('Attendance settings saved.');
  });}}>
    <div className="a5-grid">
      {toggles.map(([key,label])=><Check key={key} label={label} value={form[key]} onChange={value=>change(key,value)}/>)}
      <Choice label="Automatic checkout" value={form.auto} onChange={value=>change('auto',value)} choices={[[ 'off','Off'],['maximum','Maximum session duration'],['closing','After gym closing']]}/>
      <Choice label="Scanner confirmation" value={form.mode} onChange={value=>change('mode',value)} choices={[[ 'confirm','Staff confirmation'],['automatic','Automatic check-in']]}/>
      <Field label="Maximum session minutes" type="number" value={form.maximumMinutes} onChange={value=>change('maximumMinutes',Number(value))} min="15" max="1440" required/>
      <Field label="Opening time (IST)" type="time" value={form.opening} onChange={value=>change('opening',value)} required/>
      <Field label="Closing time (IST)" type="time" value={form.closing} onChange={value=>change('closing',value)} required/>
      <Field label="Expiry warning days" type="number" value={form.warningDays} onChange={value=>change('warningDays',Number(value))} min="0" max="60" required/>
      <Field label="Inactive thresholds (days)" value={form.thresholds} onChange={value=>change('thresholds',value)} required/>
    </div>
    <h3>Staff attendance permissions</h3>
    {(form.staffAccounts||[]).map(row=><Check key={row._id} label={'Allow '+row.email} value={form.staff.includes(row._id)}
      onChange={checked=>change('staff',checked?[...form.staff,row._id]:form.staff.filter(id=>id!==row._id))}/>)}
    <p className="a5-muted">Corrections, card management, analytics and bulk checkout require the owner role.</p>
    <Button type="submit" disabled={action.busy}>Save attendance settings</Button>
  </form>{value.enabled&&value.self&&<Kiosk/>}</Panel>;
}

export function Attendance({owner,initialView}) {
  const {data,error,reload}=useData('/settings');
  const visible=views.filter(view=>owner||!ownerViews.has(view));
  const [tab,setTab]=useState(()=>visible.includes(initialView)?initialView:'Attendance Overview');
  const available=view=>data?.enabled&&(view!=='QR Scanner'||data.qr)&&(view!=='Manual Attendance'||data.manual);
  const shown=data?.enabled?(available(tab)?tab:'Attendance Overview'):owner?'Attendance Settings':'Attendance Overview';
  const components={
    'Attendance Overview':<Overview/>,'QR Scanner':<Scanner/>,'Manual Attendance':<Manual/>,'Live Members':<Live owner={owner}/>,
    'Attendance History':<History owner={owner}/>,'Member ID Cards':<Cards settings={data||{}}/>,'Inactive Members':<Inactive/>,
    'Attendance Analytics':<Analytics/>,'Attendance Settings':data&&<Settings value={data} reload={reload}/>,
  };
  return <div className="a5"><nav aria-label="Attendance sections" className="a5-nav">{visible.map(view=><button key={view} type="button"
    className={shown===view?'ow-primary':'ow-secondary'} aria-current={shown===view?'page':undefined}
    disabled={!data||!data.enabled&&view!=='Attendance Settings'||view==='QR Scanner'&&!data.qr||view==='Manual Attendance'&&!data.manual}
    onClick={()=>setTab(view)}>{view}</button>)}</nav><ErrorText value={error}/>
    {data&&components[shown]}
  </div>;
}

export function MemberAttendance({gym}) {
  const [fragment,setFragment]=useState('');
  const [account,setAccount]=useState(null),[password,setPassword]=useState(''),[confirmation,setConfirmation]=useState('');
  const [number,setNumber]=useState(''),[setup,setSetup]=useState(false);
  const action=useAction();
  const call=(path,method='GET',body)=>request(path,method,body,gym);
  useEffect(()=>{
    const read=()=>{
      const fragment=window.location.hash.slice(1);
      if(!fragment)return;
      window.history.replaceState(null,'',window.location.pathname);
      setFragment(fragment);
      setSetup(fragment.startsWith('setup='));
      action.setNote('');
    };
    read();
    window.addEventListener('hashchange',read);
    call('').then(setAccount).catch(e=>action.setError(e.message));
    return ()=>window.removeEventListener('hashchange',read);
  },[gym]);
  function submit(event) {
    event.preventDefault();
    action.run(async()=>{
      if(setup) {
        await call('/activate','POST',{token:fragment.slice(6),password,confirmation});
        setSetup(false);setPassword('');setConfirmation('');
        action.setNote('Member access activated. Sign in with your membership ID.');
      } else {
        await call('/login','POST',{number,password});setPassword('');
        setAccount(previous=>({...previous,signedIn:true}));
      }
    });
  }
  return <main className="a5 a5-public"><Panel title={account?.gymName||'Member Attendance'}>
    <h1>{setup?'Activate member access':'Member self check-in'}</h1><Feedback state={action}/>
    {account&&(setup||!account.signedIn)?<form className="a5-form" onSubmit={submit}>
      {!setup&&<Field label="Membership ID" value={number} onChange={setNumber} required autoComplete="username"/>}
      <Field label={setup?'Set member password':'Member password'} type="password" value={password} onChange={setPassword} minLength={14} required autoComplete={setup?'new-password':'current-password'}/>
      {setup&&<Field label="Confirm member password" type="password" value={confirmation} onChange={setConfirmation} required autoComplete="new-password"/>}
      <Button type="submit" disabled={action.busy}>{setup?'Activate access':'Sign in'}</Button>
    </form>:account?.signedIn&&<><p>Scan the current gym QR at the desk to confirm your visit.</p>
      {!fragment.startsWith('setup=')&&fragment&&<div className="a5-actions">{[['in','Confirm check-in'],['out','Confirm checkout']].map(([kind,label])=><Button key={kind} disabled={action.busy} onClick={()=>action.run(async()=>{
        const result=await call('/visit','POST',{action:kind,challenge:fragment});action.setNote(result.status+'.');
      })}>{label}</Button>)}</div>}
      <Button secondary onClick={()=>action.run(async()=>{await call('/logout','POST',{});setAccount(previous=>({...previous,signedIn:false}));})}>Sign out</Button>
    </>}
  </Panel></main>;
}
