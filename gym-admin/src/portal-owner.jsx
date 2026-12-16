import React,{useEffect,useState} from 'react';
import { Smartphone } from 'lucide-react';

const labels={enabled:'Enable member portal',profile:'Profile editing and identity review',renewal:'Self-service renewal',
  freeze:'Freeze requests',training:'Training bookings',referrals:'Referral visibility',offers:'Customer offers',notifications:'Member notifications'};
const accountActions=[['issue','Generate or reissue link'],['reset','Create password reset link'],['revoke','Revoke pending link'],
  ['disable','Disable account'],['restore','Restore account']];

export function PortalOwner({api}){
  const [data,setData]=useState(null),[settings,setSettings]=useState(null),[search,setSearch]=useState(''),[members,setMembers]=useState([]);
  const [selected,setSelected]=useState(''),[account,setAccount]=useState(null),[url,setUrl]=useState(''),
    [delivery,setDelivery]=useState('manual'),[deliveryStatus,setDeliveryStatus]=useState(''),[message,setMessage]=useState(''),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  const load=async()=>{
    const result=await api('/portal');
    setData(result);setSettings(result.settings);
  };
  async function run(work,text){
    setBusy(true);setError('');setMessage('');
    try{await work();setMessage(text);}
    catch(error){setError(error.message);}
    finally{setBusy(false);}
  }
  useEffect(()=>{load().catch(error=>setError(error.message));},[]);
  useEffect(()=>{
    let fresh=true;
    const timer=setTimeout(()=>api('/members?page=1&q='+encodeURIComponent(search)).then(result=>{
      if(fresh)setMembers(result.rows||[]);
    }).catch(error=>{if(fresh)setError(error.message);}),180);
    return ()=>{fresh=false;clearTimeout(timer);};
  },[search]);
  useEffect(()=>{
    let fresh=true;
    setUrl('');setAccount(null);
    if(selected)api('/portal/accounts/'+selected).then(row=>{if(fresh)setAccount(row);}).catch(error=>{if(fresh)setError(error.message);});
    return ()=>{fresh=false;};
  },[selected]);
  const review=(event,row,freeze)=>{
    event.preventDefault();
    const form=new FormData(event.currentTarget), status=event.nativeEvent.submitter.value, reason=form.get('reason').trim();
    run(async()=>{
      if(reason.length<3)throw Error('Enter a reason for the review.');
      if(freeze)await api('/phase7/freezes/'+row.id,'POST',{action:status==='Approved'?'approve':'reject',reason});
      else await api('/portal/requests/'+row._id,'POST',{status,reason});
      await load();
    },'Request reviewed.');
  };
  return <div className="ow-grid">
    {error&&<p className="ow-pad" role="alert">{error}</p>}{message&&<p className="ow-pad" role="status">{message}</p>}
    {!data?<p className="ow-pad" role="status">Loading member portal…</p>:<>
      <section className="ow-panel ow-pad"><h2>Member Portal settings</h2>
        <p>Portal branding uses your gym name and logo from Gym Settings.</p>
        <p><a className="ow-text" href={data.path} target="_blank" rel="noreferrer">Open member login</a></p>
        <form className="ow-form" onSubmit={event=>{event.preventDefault();run(async()=>{await api('/portal/settings','PUT',settings);await load();},'Member portal settings saved.');}}>
          {Object.entries(labels).map(([key,label])=><label className="ow-check" key={key}><input type="checkbox" checked={settings[key]}
            onChange={e=>setSettings({...settings,[key]:e.target.checked})}/>{label}</label>)}
          <label>Member login instructions<textarea value={settings.instructions} maxLength="300" onChange={e=>setSettings({...settings,instructions:e.target.value})}/></label>
          <button className="ow-primary" disabled={busy}><Smartphone size={16}/>Save portal settings</button>
        </form>
      </section>
      <section className="ow-panel ow-pad"><h2>Portal accounts</h2>
        <div className="ow-actions">{Object.entries({total:'Accounts',activated:'Activated',pending:'Invited',recent:'Active in 30 days',disabled:'Disabled'}).map(([key,label])=>
          <span key={key}>{label} · <strong>{data.counts[key]}</strong></span>)}</div>
        <label>Find member<input value={search} onChange={e=>setSearch(e.target.value)} placeholder="Name, ID or phone"/></label>
        <label>Member<select aria-label="Member" value={selected} onChange={e=>setSelected(e.target.value)}>
          <option value="">Choose a member</option>{members.map(row=><option value={row.id} key={row.id}>{row.name} · {row.number}</option>)}
        </select></label>
        {account&&<><label>Activation and reset delivery<select value={delivery} onChange={e=>setDelivery(e.target.value)}>
          <option value="manual">Copy and share manually</option><option value="smtp">Configured email</option><option value="whatsapp">Approved WhatsApp template</option>
        </select></label><p>{account.active?'Activated':account.disabled?'Disabled':account.pending?'Invitation pending':'Awaiting activation'}
          {account.lastLoginAt?' · Last sign-in '+new Date(account.lastLoginAt).toLocaleString():''}</p>
          <div className="ow-actions">{accountActions.filter(([key])=>key==='issue'?!account.active&&!account.disabled:key==='reset'||key==='disable'?account.active||key==='disable'&&account.pending:key==='restore'?account.disabled:account.pending)
            .map(([key,label])=><button key={key} disabled={busy} className="ow-secondary" onClick={()=>run(async()=>{
              setUrl('');setDeliveryStatus('');const result=await api('/portal/accounts/'+selected,'POST',{action:key,delivery});
              setUrl(result.url||'');setDeliveryStatus(result.deliveryStatus||'');setAccount(await api('/portal/accounts/'+selected));await load();
            },key==='issue'||key==='reset'?'Single-use link ready.':'Account updated.')}>{label}</button>)}</div>
        </>}
        {deliveryStatus&&<p role="status">{deliveryStatus}</p>}
        {url&&<div className="ow-actions"><label>Private single-use link<input aria-label="Private single-use link" value={url} readOnly/></label>
          <button className="ow-secondary" onClick={()=>run(()=>navigator.clipboard.writeText(url),'Private link copied.')}>Copy link</button></div>}
      </section>
      <section className="ow-panel ow-pad"><h2>Pending member requests</h2>
        {!data.requests.length&&!data.freezes.length&&<p>No member requests to review.</p>}
        {[...data.freezes,...data.requests].map(row=>{
          const freeze=Boolean(row.start);
          return <form className="ow-form ow-pad" key={row.id||row._id} onSubmit={e=>review(e,row,freeze)}>
            <strong>{row.name||'Member'} · {freeze?'Freeze request':row.type}</strong>
            <p>{freeze?row.start+' to '+row.end+' · '+row.reason:row.detail}</p>
            {row.type==='UPI verification'&&<a className="ow-text" href="#payments">Open payment ledger</a>}
            {row.type==='Attendance correction'&&<a className="ow-text" href="#attendance/history">Open attendance history</a>}
            {row.type==='Identity review'&&<a className="ow-text" href="#members">Open members</a>}
            <label>Review reason<input name="reason" placeholder="Required for review" maxLength="300"/></label>
            <div className="ow-actions"><button className="ow-primary" disabled={busy} value="Approved">Approve</button>
              <button className="ow-secondary" disabled={busy} value="Rejected">Reject</button></div>
          </form>;
        })}
      </section>
    </>}
  </div>;
}
