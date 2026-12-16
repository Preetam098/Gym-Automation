import React, { useEffect, useState } from 'react';
import { Activity, Bell, CalendarClock, ChartNoAxesColumn, CreditCard, Database, FileText, Mail, MessageCircle, QrCode, Settings2, ShieldCheck } from 'lucide-react';
import './phase3.css';

export const phase3Sections = [
  ['integrations', 'Integrations', Settings2], ['notifications', 'Notification Center', Bell],
  ['templates', 'Message Templates', MessageCircle], ['reminders', 'Reminder Settings', CalendarClock],
  ['receipts', 'Payment Receipts', FileText], ['reports', 'Reports', ChartNoAxesColumn], ['automation', 'Automation Logs', Activity],
];
const ICONS = { sheets: Database, forms: FileText, whatsapp: MessageCircle, smtp: Mail, razorpay: CreditCard, upi: QrCode, n8n: Activity };
const names = {
  adapter: 'Provider adapter', businessId: 'WhatsApp Business Account ID', phoneId: 'Phone Number ID',
  accessToken: 'Access token', appSecret: 'Meta App Secret', verifyToken: 'Webhook verify token', testRecipient: 'Test recipient',
  language: 'Language', host: 'SMTP host', port: 'SMTP port', username: 'SMTP username', password: 'Password or app password',
  senderName: 'Sender name', senderEmail: 'Sender email', replyTo: 'Reply-To email', encryption: 'Encryption',
  keyId: 'Key ID', keySecret: 'Key Secret', webhookSecret: 'Webhook Secret', mode: 'Razorpay environment',
  upiId: 'UPI ID', accountName: 'Account holder name', displayName: 'Gym display name',
};
const money = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });
const instant = value => value ? new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value)) : '—';
const label = name => name.replace(/([A-Z])/g, ' $1').replace(/^./, c => c.toUpperCase());
const apiBase = '/api/owner/phase3';
const key = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');

export async function phase3Request(path, method = 'GET', body, admin = false) {
  const response = await fetch((admin ? '/api/phase3-admin' : apiBase) + path, {
    method, headers: { [admin ? 'X-Gym-Admin' : 'X-Gym-Owner']: '1', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw Error(result.error || 'Phase 3 is unavailable.');
  return result;
}

function useOps(path, admin = false) {
  const [data, setData] = useState(null);
  const [status, setStatus] = useState({ loading: true });
  const refresh = async () => setData(await phase3Request(path, 'GET', undefined, admin));
  const run = async (action, message) => {
    setStatus({ loading: true });
    try {
      const result = await action();
      await refresh();
      setStatus({ message: typeof message === 'function' ? message(result) : message });
      return result;
    } catch (error) { setStatus({ error: error.message }); return null; }
  };
  useEffect(() => { run(async () => {}, ''); }, [path]);
  return { data, run, status };
}

function Feedback({ status }) {
  return <>{status.loading && <p className="p3-hint" role="status">Working…</p>}
    {status.error && <p className="p3-error" role="alert">{status.error}</p>}
    {status.message && <p className="p3-note" role="status">{status.message}</p>}</>;
}
function Box({ title, children }) { return <section className="p3-box"><h2>{title}</h2>{children}</section>; }
function Empty({ children }) { return <p className="p3-hint">{children}</p>; }
function Table({ headers, rows, empty }) {
  return rows.length ? <div className="p3-table"><table><thead><tr>{headers.map(x => <th scope="col" key={x}>{x}</th>)}</tr></thead>
    <tbody>{rows.map(([id, ...cells]) => <tr key={id}>{cells.map((cell, index) => <td key={index}>{cell}</td>)}</tr>)}</tbody></table></div> : <Empty>{empty}</Empty>;
}
function Badge({ state }) { return <span className={'p3-badge ' + ((['Error', 'Failed', 'Unknown'].includes(state)) ? 'bad' : ['Active','Connected','Sent','Delivered','Read'].includes(state) ? 'good' : '')}>{state}</span>; }
const button = (name, action, primary = false, disabled = false) =>
  <button type="button" disabled={disabled} className={primary ? 'ow-primary' : 'ow-secondary'} onClick={action}>{name}</button>;

function options(field) {
  return { adapter: [['mock','Simulated provider'],['provider','Real provider']],
    mode: [['test','Test'],['live','Live']], encryption: [['TLS','TLS'],['STARTTLS','STARTTLS']] }[field];
}

function IntegrationForm({ card, run }) {
  const initial = { adapter: 'mock', mode: 'test', host: 'smtp.gmail.com', port: 587, encryption: 'STARTTLS',
    language: 'en_US', ...card.config };
  const [form, setForm] = useState(initial);
  const [amount, setAmount] = useState('');
  const [qr, setQr] = useState('');
  const [details, setDetails] = useState(false);
  const update = (key, value) => setForm(current => ({ ...current, [key]: value }));
  const action = (key, confirm = false) => () => run(() => phase3Request('/integrations/' + card.provider + '/' + key,
    'POST', confirm ? { confirm: true } : {}), result => result.accepted
    ? (result.simulated ? 'Simulated send accepted.' : 'Test message accepted by provider.')
    : 'Current state: ' + (result.state || 'Updated') + (result.lastError ? ' · ' + result.lastError : ''));
  async function save(event) {
    event.preventDefault();
    const data = {};
    for (const field of card.fields) {
      if (form[field] !== '' && form[field] !== undefined) data[field] = field === 'port' ? Number(form[field]) : form[field];
    }
    await run(() => phase3Request('/integrations/' + card.provider, 'PUT', data), 'Configuration saved. Test before enabling.');
    setForm(current => Object.fromEntries(Object.entries(current).filter(([field]) => !card.secretFields.includes(field))));
  }
  return <div className="p3-config">
    <h3>{card.name} configuration</h3>
    <p className="p3-hint">{card.instructions}</p>
    {card.webhookUrl && <label className="ow-field"><span>Webhook URL</span><input readOnly value={card.webhookUrl}/></label>}
    {!!card.fields.length && <form onSubmit={save}>
      <div className="p3-fields">{card.fields.map(field => {
        const list = options(field);
        const secret = card.secretFields.includes(field);
        if (field === 'existingQr') return <label className="ow-field" key={field}><span>Existing UPI QR (optional PNG)</span>
          <input type="file" accept="image/png" onChange={async e => {
            const file = e.target.files[0];
            if (!file) return;
            if (file.size > 110000) { e.target.setCustomValidity('Choose a PNG below 110 KB.'); e.target.reportValidity(); return; }
            e.target.setCustomValidity('');
            const reader = new FileReader();
            reader.onload = () => update(field, reader.result);
            reader.readAsDataURL(file);
          }}/></label>;
        return <label className="ow-field" key={field}><span>{names[field] || label(field)}</span>
          {list ? <select aria-label={names[field] || label(field)} value={form[field] || ''} onChange={e => update(field, e.target.value)}>
            {list.map(([value, text]) => <option key={value} value={value}>{text}</option>)}</select>
            : <input type={secret ? 'password' : field === 'port' ? 'number' : 'text'} autoComplete={secret ? 'new-password' : undefined}
              placeholder={card.masked[field] || ''} value={form[field] ?? ''} onChange={e => update(field, e.target.value)} />}
        </label>;
      })}</div><button className="ow-primary">Save configuration</button>
    </form>}
    <div className="ow-actions">
      {button(card.provider === 'whatsapp' ? 'Validate credentials and templates' : 'Test connection', action('test'))}
      {button(card.enabled ? 'Disable' : 'Enable', action(card.enabled ? 'disable' : 'enable'), false,
        !card.enabled && !['Connected', 'Disabled'].includes(card.state) && !(card.provider === 'upi' && card.lastSuccess))}
      {['whatsapp', 'smtp'].includes(card.provider) && button('Send test message', () => {
        if (window.confirm('Send one test to the saved test recipient? A real enabled provider will attempt delivery.')) action('test-send', true)();
      }, false, !card.enabled)}
      {button('Disconnect', () => { if (window.confirm('Remove the stored local configuration?')) action('disconnect')(); }, false, card.state === 'Not Configured')}
      {card.provider === 'whatsapp' && button(details ? 'Hide template checks' : 'Show checked templates', () => setDetails(!details))}
    </div>
    {details && <Table headers={['Template', 'Locale', 'Status']} rows={card.templates.map(t => [t.name + t.language, t.name, t.language, t.status])} empty="No Meta template checks recorded." />}
    {card.provider === 'upi' && card.enabled && <div className="p3-upi">
      <p>Scan to pay, record the transaction reference under Payments, then verify the bank credit.</p>
      {card.config.existingQr && <img src={card.config.existingQr} alt="Owner-provided existing UPI QR" />}
      <label className="ow-field"><span>QR amount (INR, optional)</span><input type="number" min=".01" step=".01" value={amount} onChange={e => setAmount(e.target.value)} /></label>
      {button('Generate UPI QR', () => setQr(apiBase + '/upi-qr' + (amount ? '?amountPaise=' + Math.round(Number(amount) * 100) : '')))}
      {qr && <img src={qr} alt="UPI payment QR code" />}
    </div>}
  </div>;
}

function Integrations() {
  const { data, run, status } = useOps('/integrations');
  const [selected, select] = useState('');
  const chosen = data?.find(card => card.provider === selected);
  return <><Feedback status={status}/><div className="p3-grid">{data?.map(card => {
    const Icon = ICONS[card.provider];
    return <article className="p3-card" key={card.provider}><header><span className="ow-metric-icon"><Icon size={19}/></span><Badge state={card.verification === 'Simulated' && ['Active','Connected'].includes(card.state) ? card.state + ' · Mock' : card.state}/></header>
      <h2>{card.name}</h2><p>{card.description}</p><dl><dt>Switch</dt><dd>{card.enabled ? 'Enabled' : 'Disabled'}</dd>
        <dt>Last successful check</dt><dd>{instant(card.lastSuccess)} {card.verification && '· ' + card.verification}</dd>
        <dt>Last error</dt><dd>{card.lastError || '—'}</dd></dl>
      {button('Configure ' + card.name, () => select(card.provider), selected === card.provider)}
    </article>;
  })}</div>{chosen && <IntegrationForm key={selected} card={chosen} run={run}/>}</>;
}

function Notifications() {
  const { data, run, status } = useOps('/notifications');
  return <Box title="Notification history"><Feedback status={status}/><Table
    headers={['Recipient','Channel','Event','Scheduled','Sent','Status','Reason','']}
    rows={(data || []).map(row => [row._id, row.recipientName, row.channel, label(row.event),
      instant(row.at), instant(row.sentAt), <Badge state={row.status}/>, row.reason || (row.simulated ? 'Simulated' : '—'),
      ['Skipped','Failed','Unknown'].includes(row.status) && button('Retry', () => {
        if (window.confirm('Confirm this recipient has not already received the message. Approve a retry?')) {
          run(() => phase3Request('/notifications/' + row._id + '/retry', 'POST', { confirm: true }), 'Retry queued for the next worker run.');
        }
      })])} empty="No notifications yet. Missing credentials produce skipped entries when the queue runs."/>
    {!!data?.some(row => row.channel === 'app' && row.message) && <div className="p3-stream">
      <h3>In-app messages</h3>{data.filter(row => row.channel === 'app' && row.message).map(row => <p key={row._id}>{row.message}</p>)}
    </div>}
  </Box>;
}

function Templates() {
  const { data, run, status } = useOps('/templates');
  const [form, setForm] = useState(null);
  const [preview, setPreview] = useState('');
  const [approved, setApproved] = useState([]);
  useEffect(() => { phase3Request('/integrations').then(rows => setApproved(rows.find(row => row.provider === 'whatsapp')?.templates || [])).catch(() => {}); }, []);
  const current = form || data?.[0];
  const update = changes => setForm({ ...current, ...changes });
  return <Box title="Message templates"><Feedback status={status}/><p className="p3-hint">Local copy is for email, in-app and previews. WhatsApp uses the template and language approved by Meta.</p>
    {current && <form className="p3-form" onSubmit={event => {
      event.preventDefault();
      run(() => phase3Request('/templates/' + current.event, 'PUT', current), 'Template saved.');
    }}>
      <div className="p3-fields">
        <label className="ow-field"><span>Event</span><select aria-label="Event" value={current.event} onChange={event => {
          setForm(data.find(row => row.event === event.target.value)); setPreview('');
        }}>{data.map(row => <option value={row.event} key={row.event}>{row.subject}</option>)}</select></label>
        <label className="ow-field"><span>Subject</span><input value={current.subject} onChange={e => update({ subject: e.target.value })}/></label>
        <label className="ow-field"><span>English draft</span><textarea rows={5} value={current.english} onChange={e => update({ english: e.target.value })}/></label>
        <label className="ow-field"><span>Hinglish draft</span><textarea rows={5} value={current.hinglish} onChange={e => update({ hinglish: e.target.value })}/></label>
        <label className="ow-field"><span>Draft language</span><select aria-label="Draft language" value={current.draftLanguage} onChange={e => update({ draftLanguage: e.target.value })}><option>English</option><option>Hinglish</option></select></label>
        <label className="ow-field"><span>Meta template name</span><input value={current.mapping.name} onChange={e => update({ mapping: { ...current.mapping, name: e.target.value } })}/></label>
        <label className="ow-field"><span>Meta language code</span><input value={current.mapping.language} onChange={e => update({ mapping: { ...current.mapping, language: e.target.value } })}/></label>
        <label className="ow-field"><span>Body variables in provider order</span><input value={current.mapping.parameters.join(', ')}
          onChange={e => update({ mapping: { ...current.mapping, parameters: e.target.value.split(',').map(s => s.trim()) } })} placeholder="member_name, plan_name"/></label>
      </div>
      <div className="ow-actions">{Object.entries(current.channels).map(([channel, enabled]) => <label className="ow-check" key={channel}>
        <input type="checkbox" checked={enabled} onChange={e => update({ channels: { ...current.channels, [channel]: e.target.checked } })}/>{channel}
      </label>)}</div>
      <p className="p3-hint">Provider approval: {approved.find(t => t.name === current.mapping.name && t.language === current.mapping.language)?.status || 'Unverified'}</p>
      <div className="ow-actions"><button className="ow-primary">Save template</button>{button('Preview with sample data', async () => {
        const result = await run(() => phase3Request('/templates/preview', 'POST',
          { text: current.draftLanguage === 'Hinglish' ? current.hinglish : current.english }));
        if (result) setPreview(result.text);
      })}</div>
      {preview && <pre className="p3-preview">{preview}</pre>}
    </form>}
  </Box>;
}

function Reminders() {
  const { data, run, status } = useOps('/reminders');
  const [form, set] = useState(null);
  const [preview, setPreview] = useState(null);
  const current = form || data;
  const update = change => set({ ...current, ...change });
  return <div className="ow-grid"><Box title="Reminder schedule · Asia/Kolkata"><Feedback status={status}/>
    {current && <form className="p3-form" onSubmit={e => { e.preventDefault(); run(() => phase3Request('/reminders', 'PUT', current), 'Schedule saved.'); }}>
      <label className="ow-field"><span>Reminder time (IST)</span><input type="time" value={current.time} onChange={e => update({ time: e.target.value })}/></label>
      <div className="p3-offsets">{[-7,-3,-1,0,1,3,7].map(offset => <label className="ow-check" key={offset}><input type="checkbox"
        checked={current.offsets.includes(offset)} onChange={e => update({ offsets: e.target.checked ? [...current.offsets, offset] : current.offsets.filter(value => value !== offset) })}/>
        {offset === 0 ? 'On expiry day' : Math.abs(offset) + (offset < 0 ? ' days before' : ' days after')}</label>)}</div>
      <div className="p3-fields">{['dueEnabled','daily','weekly','monthly'].map(name => <label className="ow-check" key={name}>
        <input type="checkbox" checked={current[name]} onChange={e => update({ [name]: e.target.checked })}/>
        {name === 'dueEnabled' ? 'Send dues reminders' : 'Schedule ' + name + ' reports'}</label>)}
        {[['interval','Dues interval (days)'],['maximum','Maximum dues reminders']].map(([name, text]) => <label className="ow-field" key={name}>
          <span>{text}</span><input type="number" min="1" max={name === 'interval' ? 31 : 15} value={current[name]} onChange={e => update({ [name]: Number(e.target.value) })}/>
        </label>)}
      </div><button className="ow-primary">Save schedule</button>
    </form>}
  </Box><Box title="Upcoming reminders">
    {button('Preview without sending', async () => setPreview(await run(() => phase3Request('/reminders/preview'))))}
    {preview && <Table headers={['Member','Event','Expiry','WhatsApp consent','Scheduled IST']} rows={preview.map((row, index) =>
      [index, [row.memberName, row.memberNumber].filter(Boolean).join(' · ') || '—', label(row.event),
        row.expiry || '—', row.whatsAppOptIn ? 'Yes' : 'No', instant(row.at)])} empty="No eligible reminders in this preview."/>}
  </Box></div>;
}

function Receipts() {
  const { data, status } = useOps('/receipts');
  return <Box title="Verified payment receipts"><Feedback status={status}/>
    <Table headers={['Receipt','Member','Amount','Verification date IST','PDF']} rows={(data || []).map(row => [
      row.number, row.number, row.facts.memberName, money.format(row.amountPaise / 100), instant(row.verifiedAt),
      <div className="ow-actions"><a className="ow-secondary" target="_blank" rel="noreferrer" href={apiBase + '/receipts/' + row.number + '/pdf'}>Preview / Print</a>
        <a className="ow-secondary" download={row.number + '.pdf'} href={apiBase + '/receipts/' + row.number + '/pdf'}>Download PDF</a></div>,
    ])} empty="Confirm a payment to issue a receipt. Earlier payments without immutable verification facts are excluded."/>
  </Box>;
}

function Reports({view}) {
  const { data, run, status } = useOps('/reports');
  const [period, setPeriod] = useState(() => ['daily','weekly','monthly'].includes(view) ? view : 'daily');
  const [preview, setPreview] = useState(null);
  return <div className="ow-grid"><Box title="Owner report preview"><Feedback status={status}/><div className="ow-actions">
    <label className="ow-field"><span>Period</span><select aria-label="Period" value={period} onChange={e => { setPeriod(e.target.value); setPreview(null); }}>
      <option value="daily">Daily</option><option value="weekly">Weekly</option><option value="monthly">Monthly</option></select></label>
    {button('Preview report', async () => setPreview(await run(() => phase3Request('/reports/' + period + '/preview'))), true)}
    <a className="ow-secondary" target="_blank" rel="noreferrer" href={apiBase + '/reports/' + period + '/preview.pdf'}>Download preview PDF</a>
  </div>{preview && <dl className="p3-stats">{preview.lines.map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{String(value)}</dd></div>)}</dl>}</Box>
    <Box title="Scheduled report history"><Table headers={['Period','Cutoff','Generated at','PDF']} empty="Scheduled reports appear here after the report workflow runs."
      rows={(data || []).map(row => [row.key, row.key, row.cutoff + ' IST', instant(row.generatedAt),
        <a className="ow-secondary" target="_blank" rel="noreferrer" href={apiBase + '/reports/' + row.key + '/pdf'}>Open PDF</a>])}/></Box></div>;
}

function Logs() {
  const { data, status } = useOps('/automation-logs');
  return <Box title="Automation logs"><Feedback status={status}/><Table headers={['Action','Provider or channel','Status','Time IST']}
    rows={(data || []).map(row => [row._id, row.action, row.provider || row.channel || '—', row.status || '—', instant(row.at)])} empty="No Phase 3 automation activity." /></Box>;
}

function AutomationHealth() {
  const [record, setRecord] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const refresh = async () => {
    setBusy(true); setError('');
    try {
      const response = await fetch('/api/owner/phase4/automation-health');
      if (!response.ok) throw Error('Cannot load automation health. Try refreshing.');
      setRecord(await response.json());
    } catch (problem) { setError(problem.message); }
    finally { setBusy(false); }
  };
  useEffect(() => { void refresh(); }, []);
  return <Box title="Automation health">
    <div className="ow-actions"><button className="ow-secondary" type="button" onClick={refresh} disabled={busy}>Refresh health</button>
      {busy && <span role="status">Loading automation health…</span>}</div>
    {error && <p className="p3-error" role="alert">{error}</p>}
    {record && <>
      <p className="p3-hint">{record.environment} · Shared scheduler {record.scheduled ? 'enabled' : 'disabled'} · Last sweep {instant(record.lastAttempt)}. Job times depend on gym settings and eligibility.</p>
      <Table headers={['Workflow', 'Requires', 'Shared scheduler result', 'Last attempt', 'Last success', 'Error']}
        rows={record.rows.map(row => [row.id, <><strong>{row.id} {row.name}</strong><div>{row.purpose}</div></>, row.integration || 'Gym workspace',
          <><Badge state={row.status || 'Awaiting execution'}/>{row.sharedResult && <div>Grouped job</div>}</>,
          instant(row.lastAttempt), instant(row.lastSuccess), row.lastError || '—'])} empty="No jobs to show."/>
      <p className="p3-hint">This view records backend scheduler results. Use the isolated n8n execution history to verify an imported workflow.</p>
      <div className="ow-actions" aria-label="Integration configuration status">
        {record.providers.map(provider => <span className="p3-badge" key={provider.provider}>
          {provider.provider.toUpperCase()} · {provider.state}{provider.verification === 'Simulated' ? ' · Mock' : ''}
        </span>)}
      </div>
      <div className="ow-actions"><a className="ow-secondary" href="#integrations">Review integration status</a></div>
    </>}
  </Box>;
}

export function Phase3Screen({ section, view, health }) {
  const Content = { integrations: Integrations, notifications: Notifications, templates: Templates,
    reminders: Reminders, receipts: Receipts, reports: Reports, automation: Logs }[section];
  return Content ? <div className="p3-screen ow-grid">{section === 'automation' && health && <AutomationHealth/>}<Content view={view}/></div> : null;
}

export function MemberProviderActions({ member }) {
  const { data, run, status } = useOps('/payment-intents');
  const [kind, setKind] = useState('link');
  const [termId, setTermId] = useState('');
  const terms = member.history?.filter(term => term.duePaise > 0 && term.status !== 'Cancelled') || [];
  const paired = terms.find(t => t.id === termId) || terms[0];
  const rows = (data || []).filter(row => row.memberId === member.id);
  const [preferences, setPreferences] = useState({ email: member.notificationPreferences?.email !== false,
    whatsapp: member.notificationPreferences?.whatsapp !== false, promotional: Boolean(member.notificationPreferences?.promotional),
    recordedConsent: false });
  return <><Feedback status={status}/><div className="ow-grid"><Box title="Communication preferences">
    <form className="p3-form" onSubmit={e => { e.preventDefault(); run(() => phase3Request('/preferences/' + member.id,
      'PUT', preferences), 'Preferences saved.'); }}>
      {[['email','Allow transactional email'],['whatsapp','Allow WhatsApp when the member has opted in'],
        ['promotional','Allow promotional messages'],['recordedConsent','I have recorded explicit promotional consent']].map(([field, text]) =>
        <label className="ow-check" key={field}><input type="checkbox" checked={preferences[field]}
          onChange={e => setPreferences({ ...preferences, [field]: e.target.checked })}/>{text}</label>)}
      <button className="ow-primary">Save preferences</button>
    </form>
  </Box><Box title="Razorpay payment intents">
    {paired && <div className="ow-actions"><label className="ow-field"><span>Membership to pay</span><select aria-label="Membership to pay" value={paired.id} onChange={e => setTermId(e.target.value)}>
      {terms.map(term => <option key={term.id} value={term.id}>{term.planName} · {money.format(term.duePaise / 100)}</option>)}</select></label>
      <label className="ow-field"><span>Checkout type</span><select aria-label="Checkout type" value={kind} onChange={event => setKind(event.target.value)}><option value="link">Payment link</option><option value="order">Order (API reference)</option></select></label>
      {button('Create intent', () => run(() => phase3Request('/payment-intents', 'POST', {
        memberId: member.id, membershipId: paired.id, amountPaise: paired.duePaise, kind, requestId: key(),
      }), result => result.simulated ? 'Simulated payment intent created.' : 'Payment intent created.'), true, status.loading)}</div>}
  <Table headers={['Reference','Status','Amount','Provider action']} empty="No Razorpay intents for this member." rows={rows.map(row => [
      row._id, row.providerId || row._id, <><Badge state={row.status}/>{row.lastAttempt === 'Failed' && <small className="p3-hint"> Last attempt failed</small>}</>, money.format(row.amountPaise / 100),
      <div className="ow-actions">{row.link && <a className="ow-secondary" target="_blank" rel="noreferrer" href={row.link}>Open payment link</a>}
        {row.status === 'Awaiting payment' && (row.simulated ? button('Simulate capture', () => run(() =>
          phase3Request('/payment-intents/' + row._id + '/reconcile','POST',{ simulation: { amount: row.amountPaise, status: 'captured' } }), 'Simulated capture reconciled.'))
          : button('Reconcile', () => run(() => phase3Request('/payment-intents/' + row._id + '/reconcile','POST',{}), result => result.status)))}</div>,
    ])}/>
  </Box></div></>;
}

export function PlatformIntegrations() {
  const { data, run, status } = useOps('/integrations', true);
  return <div className="content p3-screen"><Box title="Gym integrations"><Feedback status={status}/>
    <Table headers={['Gym ID','Provider','Status','Last verified','Error','']} empty="No gym integrations have been configured." rows={(data || []).map(row => [
      row.gymId + row.provider, row.gymId, row.provider, <Badge state={row.status}/>, instant(row.verifiedAt), row.lastError || '—',
      row.enabled && button('Disable', () => {
        if (window.confirm('Disable this integration for the selected gym?')) run(() =>
          phase3Request('/integrations/' + row.gymId + '/' + row.provider + '/disable', 'POST', {}, true), 'Integration disabled.');
      }),
    ])}/></Box></div>;
}
