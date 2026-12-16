import React, { useCallback, useEffect, useState } from 'react';
import { CalendarDays, ContactRound, Dumbbell, Gift, Snowflake, Tags, Users } from 'lucide-react';
import './phase7.css';

export const phase7Sections = [
  ['frozen', 'Frozen Memberships', Snowflake], ['freeze-requests', 'Freeze Requests', Snowflake],
  ['trials', 'Trial Members', CalendarDays], ['families', 'Family Memberships', Users],
  ['leads', 'Leads', ContactRound], ['follow-ups', 'Follow-ups', CalendarDays],
  ['offers', 'Offers', Tags], ['coupons', 'Coupons', Tags], ['referrals', 'Referrals', Gift],
  ['retention', 'Retention', Users], ['campaigns', 'Campaign History', CalendarDays],
  ['trainers', 'Trainers', Dumbbell], ['training-packages', 'Training Packages', Dumbbell],
  ['session-calendar', 'Session Calendar', CalendarDays],
];
const day = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
const stages = ['New', 'Contacted', 'Interested', 'Trial Scheduled', 'Trial Completed', 'Follow-up Required', 'Converted', 'Lost'];
const sources = ['Walk-in', 'Google Form', 'Website', 'Instagram', 'Facebook', 'Referral', 'Phone Call', 'Other'];
const reasons = ['Vacation', 'Medical', 'Personal', 'Business Travel', 'Other'];
const events = ['trialUpcoming', 'trialEnding', 'trialCompleted', 'leadFollowup', 'birthday', 'membershipAnniversary',
  'referralReward', 'couponExpiry', 'freezeConfirmed', 'freezeEnding', 'membershipResumed', 'membershipWinback', 'inactive'];
const rupees = value => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' }).format((value ?? 0) / 100);
const prop = (key, label, type, initial, choices) => ({ key, label, type, initial, choices });
const choice = (key, label, choices, initial = '') => prop(key, label, 'select', initial, choices);
const number = (key, label, initial) => prop(key, label, 'number', initial);
const check = (key, label, initial = false) => prop(key, label, 'checkbox', initial);
const date = (key, label, initial = day()) => prop(key, label, 'date', initial);
const lines = (key, label, rows, initial = []) => prop(key, label, 'multi', initial, rows);
const labelize = text => text.replace(/([a-z])([A-Z])/g, '$1 $2');
const box = (title, children) => <section className="ow-panel"><header><h2>{title}</h2></header><div className="p7-body">{children}</div></section>;

function Form({ fields, submit, save, initial }) {
  const [form, set] = useState(() => Object.fromEntries(fields.map(field => [field.key, initial?.[field.key] ?? field.initial ?? ''])));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const onSubmit = async event => {
    event.preventDefault();
    setBusy(true);
    setError('');
    try { await save(form); } catch (problem) { setError(problem.message); }
    finally { setBusy(false); }
  };
  return <form className="p7-form" onSubmit={onSubmit}>
    {fields.map(({ key, label, type, choices }) => {
      const setValue = value => set(row => ({ ...row, [key]: value }));
      const options = choices?.map(item => Array.isArray(item) ? item : [item, item]);
      return <label className={type === 'checkbox' ? 'p7-check' : 'ow-field'} key={key}>
        {type === 'checkbox' ? <><input type="checkbox" checked={Boolean(form[key])}
          onChange={event => setValue(event.target.checked)}/>{label}</> : <>
          <span>{label}</span>
          {options ? <select aria-label={label} value={form[key]} multiple={type === 'multi'} onChange={event => setValue(type === 'multi'
            ? Array.from(event.target.selectedOptions, option => option.value) : event.target.value)}>
            {type !== 'multi' && <option value="">Choose</option>}
            {options.map(([value, text]) => <option key={value} value={value}>{text}</option>)}
          </select> : type === 'textarea' ? <textarea value={form[key]} onChange={event => setValue(event.target.value)}/>
            : <input type={type || 'text'} value={form[key]} onChange={event => setValue(type === 'number' ? Number(event.target.value) : event.target.value)}/>}
        </>}
      </label>;
    })}
    {error && <p className="p7-message" role="alert">{error}</p>}
    <button className="ow-primary" disabled={busy}>{busy ? 'Saving…' : submit}</button>
  </form>;
}

function Grid({ columns, records, actions, names }) {
  if (!records?.length) return <p className="ow-muted">No records to show.</p>;
  return <div className="ow-table-wrap"><table><thead><tr>{columns.map(([key, label]) => <th scope="col" key={key}>{label}</th>)}
    {actions && <th scope="col">Actions</th>}</tr></thead>
    <tbody>{records.map((row, index) => <tr key={row.id || row._id || row.code || row.staffId || index}>
      {columns.map(([key, , format]) => <td key={key}>{format ? format(row[key], row) : names?.get(row[key]) || String(row[key] ?? '—')}</td>)}
      {actions && <td className="p7-actions">{actions(row)}</td>}
    </tr>)}</tbody></table></div>;
}

const cols = (...fields) => fields.map(field => Array.isArray(field) ? field : [field, labelize(field)]);
const action = (label, run) => <button className="ow-secondary" type="button" onClick={run} key={label}>{label}</button>;
const registration = [
  prop('name', 'Full name'), prop('phone', 'Phone', 'tel'), prop('email', 'Email', 'email'),
  date('joiningDate', 'Start date'), check('terms', 'Customer accepted membership terms'),
  check('consent', 'Customer opted into WhatsApp operational messages'),
];
const registrationPayload = (form, requestId) => ({ name: form.name, phone: form.phone,
  email: form.email, joiningDate: form.joiningDate, planId: form.planId, consent: form.consent, terms: form.terms,
  dob: '', gender: '', address: '', notes: '', emergencyContact: '', requestId });
const quit = () => crypto.randomUUID();

export function Phase7Workspace({ screen, api, workspace, owner }) {
  const read = useCallback(path => api('/phase7' + path), [api]);
  const [data, setData] = useState({});
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [members, setMembers] = useState([]);
  const [query, setQuery] = useState('');
  const [leadQuery, setLeadQuery] = useState('');
  const [stage, setStage] = useState('');
  const [board, setBoard] = useState(false);
  const [editing, setEditing] = useState(null);
  const [extra, setExtra] = useState(null);
  const [requestId, setRequestId] = useState(quit);
  const needs = {
    frozen: ['/freezes', '/freeze-policy'], 'freeze-requests': ['/freezes','/freeze-policy'],
    trials: ['/trials','/trial-policy'], families: ['/groups'], coupons: ['/coupons','/redemptions'],
    offers: ['/coupons'], referrals: ['/referrals','/rewards','/referral-policy'],
    trainers: ['/trainers','/staff'], 'training-packages': ['/training-packages','/trainers','/training-revenue'],
    'session-calendar': ['/training-sessions','/training-packages'], retention: ['/insights','/retention-policy'],
    campaigns: ['/campaigns'], leads: ['/leads', ...(owner ? ['/staff'] : [])],
    'follow-ups': ['/leads', ...(owner ? ['/staff'] : [])],
  };
  function path(key) {
    if (key !== '/leads') return key;
    return key + '?' + new URLSearchParams({ ...(leadQuery && { search: leadQuery }), ...(stage && { stage }),
      ...(screen === 'follow-ups' && { followup: 'due' }) });
  }
  async function reload() {
    const entries = await Promise.all((needs[screen] ?? []).map(async key => [key, await read(path(key))]));
    setData(Object.fromEntries(entries));
  }
  useEffect(() => {
    let active = true;
    Promise.all((needs[screen] ?? []).map(async key => [key, await read(path(key))])).then(result => {
      if (active) setData(Object.fromEntries(result));
    }).catch(problem => { if (active) setError(problem.message); });
    return () => { active = false; };
  }, [screen, read, leadQuery, stage]);
  useEffect(() => {
    const timer = setTimeout(() => api('/members?' + new URLSearchParams({ page: '1', q: query }))
      .then(result => setMembers(result.rows)).catch(problem => setError(problem.message)), 180);
    return () => clearTimeout(timer);
  }, [api, query]);
  async function post(path, body, success = 'Saved.') {
    setError(''); setMessage('');
    const response = await api('/phase7' + path, 'POST', body);
    await reload();
    setMessage(success);
    return response;
  }
  const run = (path, body, success) => () => { post(path, body, success).catch(problem => setError(problem.message)); };
  const form = (key, fields, submit, save, initial) => <Form key={key} {...{ fields, submit, save, initial }}/>;
  const people = members.map(row => [row.id, row.name + ' · ' + row.number]);
  const names = new Map(people);
  const plans = workspace.plans.filter(row => row.active).map(row => [row.id, row.name]);
  const plan = choice('planId', 'Membership plan', plans);
  const person = choice('memberId', 'Member', people);
  const staff = (data['/staff'] ?? []).map(row => [row.id, row.email]);
  const trainerOptions = (data['/trainers'] ?? []).map(row => [row.staffId, row.name]);
  const rowList = (key, columns, actions, filter = () => true) => <Grid {...{ columns, actions, names }}
    records={(data[key] ?? []).filter(filter)}/>;
  const labels = values => values.map(value => [value, labelize(value)]);
  const lookup = ['frozen','freeze-requests','trials','families','offers','referrals','training-packages','leads','follow-ups'].includes(screen);
  let content;

  if (screen === 'frozen' || screen === 'freeze-requests') {
    content = <>
      {screen === 'freeze-requests' && <>
        {box('Request a membership freeze', form('request-freeze', [person,
          choice('membershipId', 'Membership', members.filter(row => row.membership).map(row => [row.membership.id, row.name + ' · ' + row.membership.planName])),
          date('start', 'Freeze start'), date('end', 'Last frozen day'), choice('reason', 'Reason', reasons)], 'Request freeze',
        body => post('/freezes', body)))}
        {data['/freeze-policy'] && box('Freeze policy', form('freeze-policy', [
          check('enabled', 'Enable freezing'), lines('plans', 'Eligible plans', plans), number('minDays', 'Minimum freeze days'),
          number('maxDays', 'Maximum freeze days'), number('maxFreezes', 'Maximum freezes'), number('totalDays', 'Total allowed days'),
          number('feePaise', 'Freeze fee (paise)'), check('autoResume', 'Automatic resume'), check('requireApproval', 'Owner approval required'),
          lines('reasons', 'Allowed reasons', reasons),
        ], 'Save freeze policy', body => post('/freeze-policy', body), data['/freeze-policy']))}
      </>}
      {box('Freeze history', rowList('/freezes', cols('memberId','start','end','reason',['status','Status',(status,row) => status === 'Approved' && row.start <= day() ? 'Frozen' : status], 'actualDays','remainingDays','originalExpiry','revisedExpiry'),
        row => row.status === 'Requested' ? ['approve','reject'].map(name => action(name, run('/freezes/' + row.id, { action: name })))
          : [row.status === 'Approved' && action(row.start > day() ? 'Cancel freeze' : 'Resume membership',
            run('/freezes/' + row.id, { action: row.start > day() ? 'cancel' : 'resume' })),
            ['Approved','Resumed'].includes(row.status) && row.feePaise > 0 && !row.incomeId &&
              action('Record freeze fee',() => setEditing(row))],
        row => screen === 'freeze-requests' || row.status === 'Approved' || row.status === 'Resumed'))}
      {editing && box('Record received freeze fee', form(editing.id, [
        date('date','Received date'), prop('reference','Payment reference'),
        choice('mode','Payment method',['Cash','UPI','Bank Transfer','Debit Card','Credit Card','Other'],'Cash'),
      ], 'Save freeze fee', async body => { await post('/freezes/' + editing.id + '/collect',body); setEditing(null); }))}
    </>;
  } else if (screen === 'coupons' || screen === 'offers') {
    content = <>
      {screen === 'coupons' && box(editing ? 'Edit coupon' : 'Create coupon', form(editing?.code || 'new-coupon', [
        prop('code','Coupon code'), prop('name','Offer name'), prop('description','Description','textarea'),
        choice('kind','Discount type',[['fixed','Fixed amount (paise)'],['percent','Percentage']],'fixed'), number('value','Discount value',10000),
        number('maxDiscountPaise','Maximum discount (paise, 0 for none)',0), number('minimumPaise','Minimum purchase (paise)',0),
        lines('plans','Eligible plans',plans), date('startsOn','Start date'), date('endsOn','End date'), number('maxUses','Usage limit',50),
        number('perMember','Per-member limit',1), check('newOnly','New members only'), check('renewal','Allow renewals',true), check('active','Active',true),
      ], 'Save coupon', body => post('/coupons', body), editing))}
      {box('Coupon preview', form('preview', [prop('code','Coupon code to preview'), plan, check('renewal','Renewal price')], 'Preview discount',
        async body => { const row = await post('/coupons/preview', body); setExtra('Discount ' + rupees(row.reduction) + ' · Agreed price ' + rupees(row.price)); }))}
      {box('Available offers', rowList('/coupons', cols('code','name','kind','value','endsOn',['active','Status',value => value ? 'Active' : 'Inactive']),
        row => [action(row.active ? 'Deactivate' : 'Activate', run('/coupons/' + row.code + '/toggle', { active: !row.active })),
          screen === 'coupons' && action('Edit coupon', () => setEditing(row))]))}
      {screen === 'coupons' && box('Redemption history', rowList('/redemptions', cols('code','memberId',['reduction','Discount',rupees],['finalPricePaise','Agreed price',rupees])))}
      {screen === 'offers' && box('Register with an offer', form('offer-registration', [...registration, plan, prop('coupon','Coupon code')],
        'Register member', async body => { await post('/admissions',{ input: registrationPayload(body, requestId), coupon: body.coupon || undefined }); setRequestId(quit()); }))}
      {screen === 'offers' && box('Renew with a coupon', form('offer-renewal',
        [person,plan,date('joiningDate','Membership start'),prop('coupon','Renewal coupon code')], 'Renew with coupon',
        async body => { await post('/members/' + body.memberId + '/renew',{
          input:{planId:body.planId,joiningDate:body.joiningDate,requestId},coupon:body.coupon }); setRequestId(quit()); }))}
    </>;
  } else if (screen === 'trials') {
    content = <>
      {data['/trial-policy'] && box('Trial policy', form('trial-policy', [check('enabled','Enable trials'),check('attendance','Allow trial attendance'),
        number('maxDays','Maximum trial days',7)], 'Save trial policy', body => post('/trial-policy', body), data['/trial-policy']))}
      {box('Schedule a trial', form('trial-registration', [...registration, plan, number('trialDays','Trial days (1, 3, 7 or custom)',3)],
        'Register trial', async body => { await post('/admissions', { input: registrationPayload(body, requestId), trialDays: body.trialDays }); setRequestId(quit()); }))}
      {box('Trial history', rowList('/trials', cols('memberId','start','end','days',['convertedAt','Status',(at,row) => at ? 'Converted' : row.conversionTermId ? 'Awaiting payment' : row.end < day() ? 'Expired' : row.start > day() ? 'Scheduled' : 'Trial']),
        row => !row.conversionTermId && action('Convert to paid', () => setEditing(row))))}
      {editing && box('Convert trial to paid membership', form(editing.termId, [plan,date('joiningDate','Paid membership start'),prop('coupon','Coupon code (optional)')],
        'Create paid membership', async body => { await post('/members/' + editing.memberId + '/renew', { input: { planId: body.planId,
          joiningDate: body.joiningDate, requestId }, trialId: editing.termId, coupon: body.coupon || undefined }); setRequestId(quit()); setEditing(null); }))}
    </>;
  } else if (screen === 'families') {
    content = <>
      {!editing?.roster && box(editing ? 'Renew family membership' : 'New family membership', form(editing?.id || 'new-group', [
        choice('primaryId','Primary billing member',people), lines('linkedIds','Linked members',people), number('maximum','Maximum group size',4),
        prop('name','Package name'), number('pricePaise','Combined price (paise)',100000), date('start','Package start'), number('months','Months',1),
      ], editing ? 'Renew group' : 'Create group', body => post(editing ? '/groups/' + editing.id + '/renew' : '/groups', body), editing))}
      {box('Membership groups', rowList('/groups', cols('name','primaryId','startsOn','expiresOn',['pricePaise','Combined price',rupees]),
        row => [action('Renew', () => setEditing(row)),
          !row.cancelledAt && action('Edit roster',() => setEditing({...row, roster: true})),
          !row.cancelledAt && action('Cancel group', run('/groups/' + row.id + '/cancel', {}))]))}
      {editing?.roster && box('Update linked members', form(editing.id + '-roster', [lines('linkedIds','Linked group members',people)],
        'Save roster', async body => { await post('/groups/' + editing.id + '/roster',body); setEditing(null); }, editing))}
    </>;
  } else if (screen === 'referrals') {
    const rule = data['/referral-policy'];
    const kinds = ['days','fixed','percent','credit'];
    content = <>
      {rule && box('Referral program', form('referral-policy', [
        check('enabled','Enable referrals'), choice('referrerKind','Referrer reward',kinds), number('referrerValue','Referrer reward value'),
        choice('customerKind','New member reward',kinds), number('customerValue','New member reward value'),
        number('minimumPaise','Minimum purchase (paise)'), lines('plans','Eligible plans',plans),
        number('maximum','Maximum referrals'), number('validityDays','Reward validity days'), check('approval','Approval required'),
      ], 'Save referral program', ({referrerKind,referrerValue,customerKind,customerValue,...body}) => post('/referral-policy',
        {...body,referrer:{kind:referrerKind,value:referrerValue},customer:{kind:customerKind,value:customerValue}}),
      {...rule,referrerKind:rule.referrer.kind,referrerValue:rule.referrer.value,customerKind:rule.customer.kind,customerValue:rule.customer.value}))}
      {box('Share a referral', form('referral-code',[person], 'Generate referral code', async body => setExtra(await post('/referrals/code', body))))}
      {box('Register a referred member', form('referred', [...registration,plan,prop('referral','Referral code')], 'Register referral',
        async body => { await post('/admissions',{input:registrationPayload(body,requestId),referral:body.referral}); setRequestId(quit()); }))}
      {box('Referrals', rowList('/referrals', cols('referrerId','memberId','status'),
        row => row.status === 'Awaiting approval' && action('Approve reward', run('/referrals/' + row.termId + '/approve', {}))))}
      {box('Reward transactions', rowList('/rewards', cols('memberId','side','status','validThrough',['perk','Reward',perk => perk.kind + ' · ' + perk.value])))}
      {box('Apply a referral reward on renewal', form('reward-renewal', [person, plan, date('joiningDate','Membership start'),
        choice('rewardId','Available reward',(data['/rewards'] ?? []).filter(row => row.status === 'Available').map(row => [row.id,names.get(row.memberId) || row.memberId])),
      ], 'Renew with reward', async body => { await post('/members/' + body.memberId + '/renew', {
        input: { planId: body.planId, joiningDate: body.joiningDate, requestId }, rewardId: body.rewardId }); setRequestId(quit()); }))}
    </>;
  } else if (screen === 'trainers') {
    content = <>
      {box('Trainer profile and availability', form(editing?.staffId || 'trainer', [choice('staffId','Staff account',staff),prop('name','Trainer name'),
        prop('designation','Designation','text','Personal Trainer'),prop('profile','Trainer profile','textarea'),
        prop('opensAt','Available from','time','07:00'),prop('closesAt','Available until','time','20:00'),
        lines('weekdays','Working days',['Sun','Mon','Tue','Wed','Thu','Fri','Sat'].map((value,index) => [index,value]),[1,2,3,4,5])],
      'Save trainer', body => post('/trainers',{...body,weekdays:body.weekdays.map(Number)}),editing))}
      {box('Trainer directory',rowList('/trainers',cols('name','designation','opensAt','closesAt'),
        row => action('Edit trainer',() => setEditing(row))))}
    </>;
  } else if (screen === 'training-packages') {
    content = <>
      {box('Assign a personal trainer', form('package',[person,choice('trainerId','Trainer',trainerOptions),prop('name','Package name'),
        number('sessions','Session count',8),number('feePaise','Package fee (paise)',0),date('expiresOn','Package expiry')],
      'Create training package', body => post('/training-packages',body)))}
      {box('Packages and session balances',rowList('/training-packages',cols('name','memberId',['trainerId','Trainer',value => trainerOptions.find(row => row[0] === value)?.[1] || value],
        'completed',['sessions','Remaining',(_,row) => row.sessions - row.completed],['feePaise','Package fee',rupees],'expiresOn'),
      row => !row.incomeId && row.feePaise > 0 && action('Record fee',() => setEditing(row))))}
      {box('This month’s trainer revenue',rowList('/training-revenue',cols(
        ['_id','Trainer',value => trainerOptions.find(row => row[0] === value)?.[1] || value],
        'packages',['amountPaise','Received fees',rupees])))}
      {editing && box('Record received training fee',form(editing.id,[date('date','Received date'),prop('reference','Payment reference'),
        choice('mode','Payment method',['Cash','UPI','Bank Transfer','Debit Card','Credit Card','Other'],'Cash')],'Save received fee',
      async body => { await post('/training-packages/' + editing.id + '/collect',body); setEditing(null); }))}
    </>;
  } else if (screen === 'session-calendar') {
    const packages = (data['/training-packages'] ?? []).map(row => [row.id,row.name]);
    content = <>
      {box('Schedule a training session',form('session',[choice('packageId','Training package',packages),prop('start','Session start','datetime-local'),
        prop('end','Session end','datetime-local')],'Schedule session',({packageId,start,end}) => post('/training-packages/' + packageId + '/schedule',
        {start:start + ':00+05:30',end:end + ':00+05:30'})))}
      {box('Training calendar · India time',rowList('/training-sessions',cols(['packageId','Package',id => packages.find(row => row[0] === id)?.[1] || id],
        ['start','Starts',value => new Date(value).toLocaleString('en-IN',{timeZone:'Asia/Kolkata'})],
        ['end','Ends',value => new Date(value).toLocaleString('en-IN',{timeZone:'Asia/Kolkata'})],'status'),
        row => row.status === 'Scheduled' && [action('Complete',run('/training-sessions/' + row.id,{action:'complete'})),
          action('Cancel',run('/training-sessions/' + row.id,{action:'cancel'}))]))}
    </>;
  } else if (screen === 'leads' || screen === 'follow-ups') {
    const leads = data['/leads'] ?? [];
    const leadFields = [prop('name','Lead name'),prop('phone','Phone','tel'),prop('email','Email','email'),prop('interestedPlan','Interested plan'),
      choice('source','Lead source',sources,'Walk-in'),choice('assignedStaff','Assigned staff',staff),date('nextFollowup','Next follow-up',''),
      choice('status','Lead stage',stages.filter(stage => stage !== 'Converted'),'New'),prop('notes','Notes','textarea'),
      check('consent','Communication consent'),prop('lostReason','Lost reason')];
    const focus = (row, mode) => { setEditing({ ...row, mode }); setExtra(null); };
    const actions = row => [owner && row.status !== 'Converted' && action('Edit lead',() => focus(row,'edit')),
      action('Interaction notes',async () => { focus(row,'note'); try { setExtra(await read('/leads/' + row.id + '/activities')); } catch (problem) { setError(problem.message); } }),
      owner && !row.memberId && action('Convert lead',() => focus(row,'convert'))];
    content = <>
      {box('Lead pipeline', <>
        <div className="p7-toolbar"><label className="ow-field">Search leads<input value={leadQuery} onChange={event => setLeadQuery(event.target.value)}/></label>
          <label className="ow-field">Filter stage<select value={stage} onChange={event => setStage(event.target.value)}><option value="">All stages</option>
            {stages.map(status => <option key={status}>{status}</option>)}</select></label>
          {action(board ? 'List view' : 'Kanban board', () => setBoard(!board))}
        </div>
        {board ? <div className="p7-kanban">{stages.map(status => <section key={status}><h3>{status}</h3>{leads.filter(row => row.status === status)
          .map(row => <article key={row.id}><strong>{row.name}</strong><p>{row.nextFollowup || 'No follow-up scheduled'}</p>{actions(row)}</article>)}</section>)}</div>
          : <Grid columns={cols('name','phone','source','status','nextFollowup')} records={leads} actions={actions}/>}
      </>)}
      {owner && (!editing || editing.mode === 'edit') && box(editing ? 'Edit lead' : 'Add lead', form(editing?.id || 'new-lead',
        leadFields, 'Save lead', async body => { await post(editing ? '/leads/' + editing.id : '/leads',body); setEditing(null); },
        editing && Object.fromEntries(leadFields.map(field => [field.key,editing[field.key] ?? field.initial ?? '']))))}
      {editing?.mode === 'note' && box('Interaction history', <>
        <Grid columns={cols('type','text')} records={Array.isArray(extra) ? extra : []}/>
        {form(editing.id + 'note',[prop('text','Interaction note','textarea')],'Add note',async body => {
          await post('/leads/' + editing.id + '/note',body); setExtra(await read('/leads/' + editing.id + '/activities'));
        })}
      </>)}
      {editing?.mode === 'convert' && box('Convert lead to member',form(editing.id + 'convert',[plan,date('joiningDate','Membership start'),
        choice('existingId','Link an existing member (optional)',people)],'Convert to member', async body => {
        await post('/leads/' + editing.id + '/convert',{...body,existingId:body.existingId || undefined}); setEditing(null);
      }))}
    </>;
  } else if (screen === 'retention') {
    content = <>
      <div className="p7-metrics">{Object.entries(data['/insights'] || {}).map(([label,value]) => <article key={label}><strong>{value}</strong><span>{label}</span></article>)}</div>
      {data['/retention-policy'] && box('Retention automation',form('retention',[check('enabled','Enable retention automation'),
        lines('events','Enabled events',labels(events)),lines('winbackDays','Win-back days after expiry',Array.from({length:365},(_,i)=>[i+1,'Day ' + (i+1)]))],
      'Save retention policy',body => post('/retention-policy',{...body,winbackDays:body.winbackDays.map(Number)}),data['/retention-policy']))}
    </>;
  } else if (screen === 'campaigns') content = box('Campaign delivery history',rowList('/campaigns',cols('event','channel','status','createdAt')));

  return <div className="p7-layout">
    {error && <p role="alert" className="ow-inline-error">{error}</p>}
    {message && <p role="status" className="p7-message">{message}</p>}
    {lookup && <label className="ow-field p7-search">Search member choices<input value={query} onChange={event => setQuery(event.target.value)}/></label>}
    {extra && !Array.isArray(extra) && (typeof extra === 'string' ? <p className="p7-message">{extra}</p> : <p className="p7-message">
      <strong>Referral code</strong> {extra.code} {extra.link && <a href={extra.link} target="_blank" rel="noreferrer">Open referral registration</a>}
    </p>)}
    {content}
  </div>;
}
