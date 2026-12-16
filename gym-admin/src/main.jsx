import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Activity, ArrowUpRight, BookOpen, Building2, Check, ChevronRight, CircleAlert,
  ClipboardList, Dumbbell, ExternalLink, FileText, FolderKanban, GitFork, Plus, RefreshCw, Search,
  ShieldCheck, X, Pencil, Pause, Play, Trash2, RotateCcw, Wallet, UserPlus, ArrowRight, BadgeIndianRupee,
  Bell, Copy, Menu,
} from 'lucide-react';
import { MemberAttendance } from './attendance.jsx';
import { PlatformPhase4, OwnerLink, PublicJoin, platformPages } from './phase4.jsx';
import { PlatformIntegrations } from './phase3.jsx';
import Pricing from './pricing.jsx';
import SetupGuide from './setup-guide.jsx';
import { ChannelStates, NotificationFields, notificationDefaults } from './notification-fields.jsx';
import './styles.css';
import './workspace.css';

const empty = {
  name: '', ownerEmail: '', fromEmail: '', sheetUrl: '', enquiryUrl: '', signupUrl: '',
  sheetsCredentialId: '', sheetsCredentialName: '', smtpCredentialId: '', smtpCredentialName: '',
  reportHour: 8, contactName: '', phone: '', city: '', notes: '',
  ...notificationDefaults,
};

async function api(path, method = 'GET', body) {
  const response = await fetch('/api' + path, {
    method, headers: { 'X-Gym-Admin': '1', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw Error(payload.error || 'Could not reach the admin server.');
  return payload;
}

const statuses = {
  'Not set up': 'neutral', Draft: 'draft', Published: 'live',
  'Published (dry run)': 'warning', 'Published (unverified)': 'warning', Missing: 'warning',
  Suspended: 'warning', Archived: 'neutral',
};

function Badge({ state }) {
  return <span className={`badge ${statuses[state] || 'neutral'}`}><i />{state}</span>;
}

const time = hour => `${String(hour % 12 || 12).padStart(2, '0')}:00 ${hour >= 12 ? 'PM' : 'AM'} IST`;
const checked = value => value
  ? new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' }).format(new Date(value))
  : '—';
const fee = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 2 });
const dueDate = value => value.split('-').reverse().join('/');
const monthFormat = new Intl.DateTimeFormat('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' });

function Field({ label, name, form, setForm, type = 'text', placeholder, required, disabled, maxLength }) {
  const inputProps = {
    name, value: form[name], onChange: event => setForm({ ...form, [name]: event.target.value }),
    placeholder, required, disabled,
  };
  return <label className="field">
    <span>{label}{required && <span className="required-mark" aria-hidden="true"> *</span>}</span>
    {type === 'textarea' ? <textarea {...inputProps} rows={3} maxLength={500} /> : <input {...inputProps} type={type} maxLength={maxLength ?? (name === 'name' ? 80 : 300)} />}
  </label>;
}

function Drawer({ gym, mode, onClose, onSaved, onNotifications, onBilling }) {
  const dialog = useRef(null);
  const [record, setRecord] = useState(gym);
  const [form, setForm] = useState(() => Object.fromEntries(Object.entries(empty).map(([key, value]) => [key, gym?.[key] ?? value])));
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const missing = mode === 'connected' && record?.state === 'Missing';
  const locked = !!record?.workflowId && !missing;
  const externallyLinked = mode === 'demo' && !!record?.externalWorkflowUrl;
  const credentialsRequired = mode === 'connected' && !locked;
  const settingsChanged = Object.keys(empty).some(key => form[key] !== (record?.[key] ?? empty[key]));
  const formComplete = !!(form.sheetUrl && form.enquiryUrl && form.signupUrl);
  const canEditNotifications = mode === 'connected' && locked && !['Suspended', 'Archived'].includes(record?.state);
  useEffect(() => { dialog.current.showModal(); }, []);

  async function run(action, handler) {
    setBusy(action);
    setError('');
    setMessage('');
    try {
      await handler();
    } catch (problem) {
      setError(problem.message);
    } finally {
      setBusy('');
    }
  }

  function update(saved) {
    setRecord(saved);
    setForm(Object.fromEntries(Object.entries(empty).map(([key, value]) => [key, saved[key] ?? value])));
    onSaved(saved);
  }

  async function save(event) {
    event.preventDefault();
    await run('save', async () => {
      const details = locked ? {
        name: form.name, contactName: form.contactName, phone: form.phone, city: form.city, notes: form.notes,
      } : form;
      update(await api(record ? `/gyms/${record.id}` : '/gyms', record ? 'PATCH' : 'POST', details));
      setMessage('Gym details saved.');
    });
  }

  const input = (label, name, config = {}) =>
    <Field key={name} label={label} name={name} form={form} setForm={setForm}
      disabled={!!busy || (locked && !['name', 'notes', 'contactName', 'phone', 'city'].includes(name))} {...config} />;

  async function copyHandoff() {
    await run('copy', async () => {
      const channel = record.channels ?? { email: record.emailEnabled !== false, whatsapp: record.whatsappEnabled === true };
      const lines = [`${record.name} setup`, `Tracker: ${record.sheetUrl}`, `Enquiry Form: ${record.enquiryUrl}`,
        `Signup Form: ${record.signupUrl}`, channel.email ? `Daily owner report: ${time(record.reportHour)}` : 'Daily owner report: Off',
        channel.whatsapp ? `Opted-in member reminders: ${time(record.whatsappHour ?? 9)}, two days before expiry` : 'WhatsApp reminders: Off',
        'Staff: verify payments in the Payments tab and update follow-up dates in Enquiries.'];
      await navigator.clipboard.writeText(lines.join('\n'));
      setMessage('Client handoff copied.');
    });
  }

  return <dialog ref={dialog} className="drawer" onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
    <header className="drawer-top">
      <div className="drawer-mark"><Building2 size={22} /></div>
      <div><h2>{record ? record.name : 'Add a gym'}</h2><p>{record ? record.ownerEmail : 'Create a client record to begin setup.'}</p></div>
      <button className="icon-button close" aria-label="Close panel" type="button" onClick={onClose} disabled={!!busy}><X size={22} /></button>
    </header>
    {record && <div className="client-detail-actions">
      <Badge state={record.state} />
      <button className="row-action" type="button" onClick={() => onBilling(record)} disabled={!!busy}><Wallet size={15} />Billing</button>
      {canEditNotifications && <button className="row-action" type="button" onClick={() => onNotifications(record)} disabled={!!busy}><Bell size={15} />Notifications</button>}
      {record.sheetUrl && record.enquiryUrl && record.signupUrl && <button className="row-action" type="button" onClick={copyHandoff} disabled={!!busy}><Copy size={15} />Copy client handoff</button>}
    </div>}
    <form onSubmit={save} id="gym-form">
      <section className="form-section">
        <h3>Gym details</h3>
        {!locked && <p>Fields marked with an asterisk (*) are required.</p>}
        <div className="form-grid">
          {input(locked ? 'Gym display name' : 'Gym name', 'name', { required: true, placeholder: 'Iron Gym' })}
          {input('Owner email', 'ownerEmail', { type: 'email', required: !locked, placeholder: 'owner@example.com' })}
          {input('Contact name', 'contactName', { maxLength: 80 })}
          {input('Phone', 'phone', { type: 'tel', maxLength: 32 })}
          {input('City', 'city', { maxLength: 80 })}
        </div>
      </section>
      <section className="form-section">
        <h3>Google Workspace</h3>
        <p>Use a separate tracker and two responder links for this gym.</p>
        {input('Gym Sheet URL', 'sheetUrl', { type: 'url', required: !locked, placeholder: 'https://docs.google.com/spreadsheets/d/…/edit' })}
        {input('Enquiry Form URL', 'enquiryUrl', { type: 'url', required: !locked, placeholder: 'https://docs.google.com/forms/d/e/…/viewform' })}
        {input('Member Signup Form URL', 'signupUrl', { type: 'url', required: !locked, placeholder: 'https://docs.google.com/forms/d/e/…/viewform' })}
        {locked && <div className="resource-links">
          <a href={record.sheetUrl} target="_blank" rel="noreferrer">Sheet <ArrowUpRight size={14} /></a>
          <a href={record.enquiryUrl} target="_blank" rel="noreferrer">Enquiry Form <ArrowUpRight size={14} /></a>
          <a href={record.signupUrl} target="_blank" rel="noreferrer">Signup Form <ArrowUpRight size={14} /></a>
        </div>}
      </section>
      <section className="form-section">
        <h3>n8n credentials</h3>
        <p>Authorize credentials in n8n first. Enter the credential ID and name here.</p>
        <div className="form-grid">
          {input('Google Sheets credential ID', 'sheetsCredentialId', { required: credentialsRequired, placeholder: 'Credential ID' })}
          {input('Google Sheets credential name', 'sheetsCredentialName', { required: credentialsRequired, placeholder: 'Iron Gym – Google Sheets' })}
        </div>
      </section>
      <section className="form-section notification-section">
        <h3>Notification channels</h3>
        {locked ? <>
          <ChannelStates gym={record} />
          <dl className="client-facts">
            <div><dt>Report time</dt><dd>{time(record.reportHour)}</dd></div>
            <div><dt>Sender</dt><dd>{record.fromEmail || '—'}</dd></div>
            <div><dt>SMTP credential</dt><dd>{record.smtpCredentialName || '—'}</dd></div>
            {record.whatsappCredentialId && <div><dt>WhatsApp template</dt><dd>{record.whatsappTemplate} · {time(record.whatsappHour)}</dd></div>}
          </dl>
        </> : <NotificationFields form={form} setForm={setForm} input={input} time={time} disabled={!!busy} emailCredentialsRequired={mode === 'connected'} />}
      </section>
      <section className="form-section">
        <h3>Workflow</h3>
        {record && <dl className="client-facts">
          <div><dt>Workflow ID</dt><dd>{record.workflowId || '—'}</dd></div>
          <div><dt>Status checked</dt><dd>{checked(record.checkedAt)}</dd></div>
          <div><dt>Last n8n execution</dt><dd>{record.lastExecution ? `${record.lastExecution.status} · ${checked(record.lastExecution.startedAt)}` : '—'}</dd></div>
        </dl>}
        <p>{missing ? 'Recreate an unpublished dry-run draft using this gym’s saved setup.' : locked
          ? 'Open the workflow in n8n to review the Sheet connection and run a manual test.'
          : 'Save the client record and all three links to create an unpublished dry-run draft.'}</p>
        {record?.state === 'Published (dry run)' && <p>Scheduled runs preview changes. Sheet writes and emails are disabled.</p>}
        {record?.state === 'Published (unverified)' && <p>Check dry-run settings on the published version in n8n.</p>}
        {externallyLinked ? <p>This draft is on your n8n server. Open it there to check its status.</p>
          : mode === 'demo' && <p>Demo mode simulates draft creation.</p>}
        {record?.state === 'Suspended' && <p>Resume this gym before creating a workflow.</p>}
        {record && <div className="inline-actions">
          {(!locked || missing) && <button type="button" className="secondary" disabled={!!busy || !formComplete || settingsChanged || record.state === 'Suspended'}
            onClick={() => run('setup', async () => {
              const saved = await api(`/gyms/${record.id}/setup`, 'POST');
              update(saved);
              setMessage(saved.workflowId === record.workflowId ? 'Existing workflow found. Status checked.'
                : mode === 'demo' ? 'Simulated draft created.' : 'Unpublished dry-run draft created in n8n.');
            })}><GitFork size={17} />{busy === 'setup' ? 'Creating…' : missing ? 'Recreate n8n draft' : 'Create n8n draft'}</button>}
          {record.workflowId &&
            <>
              {!missing && record.workflowUrl && <a className="secondary" href={record.workflowUrl} target="_blank" rel="noreferrer">Open in n8n <ExternalLink size={15} /></a>}
              {!missing && !externallyLinked && record.workflowUrl && <a className="secondary" href={`${record.workflowUrl}/executions`} target="_blank" rel="noreferrer">Executions <ExternalLink size={15} /></a>}
              {!externallyLinked && <button className="secondary" type="button" disabled={!!busy}
                onClick={() => run('refresh', async () => {
                  update(await api(`/gyms/${record.id}/refresh`, 'POST'));
                  setMessage('Workflow status checked.');
                })}><RefreshCw size={16} />{busy === 'refresh' ? 'Checking…' : 'Refresh status'}</button>}
            </>}
        </div>}
      </section>
      <section className="form-section">{input('Internal notes', 'notes', { type: 'textarea', placeholder: 'Optional setup notes' })}</section>
    </form>
    <footer className="drawer-footer">
      {error && <div className="notice error" role="alert"><CircleAlert size={17} />{error}</div>}
      {message && <div className="notice success" role="status"><Check size={17} />{message}</div>}
      <div className="inline-actions">
        <button className="secondary" type="button" disabled={!!busy} onClick={onClose}>Close</button>
        <button className="primary" form="gym-form" disabled={!!busy || !settingsChanged}>{busy === 'save' ? 'Saving…' : 'Save gym'}</button>
      </div>
    </footer>
  </dialog>;
}

function NotificationDialog({ gym, close, onSaved }) {
  const dialog = useRef(null);
  const fields = { ...notificationDefaults, fromEmail: '', reportHour: 8, smtpCredentialId: '', smtpCredentialName: '' };
  const [form, setForm] = useState(() => Object.fromEntries(Object.entries(fields).map(([key, value]) => [key,
    key === 'emailEnabled' ? gym.channels?.email ?? gym[key] ?? value :
      key === 'whatsappEnabled' ? gym.channels?.whatsapp ?? gym[key] ?? value : gym[key] ?? value])));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { dialog.current.showModal(); }, []);
  const input = (label, name, props) => <Field key={name} label={label} name={name}
    form={form} setForm={setForm} disabled={busy} {...props} />;
  async function save(event) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      onSaved(await api(`/gyms/${gym.id}/notifications`, 'PATCH', form));
      close();
    } catch (problem) {
      setError(problem.message);
    } finally {
      setBusy(false);
    }
  }

  return <dialog ref={dialog} className="guide action-dialog channel-dialog" aria-labelledby="notification-title"
    onCancel={event => { event.preventDefault(); if (!busy) close(); }}>
    <header><h2 id="notification-title">Notifications</h2><button className="icon-button" type="button" aria-label="Close notifications" onClick={close} disabled={busy}><X size={20} /></button></header>
    <p className="action-gym">{gym.name}</p>
    <p>{gym.state.startsWith('Published') ? 'Saving applies these channel settings to the published workflow.' : 'Saving updates the draft. Publish it in n8n when it is ready.'}</p>
    <form onSubmit={save}>
      <NotificationFields form={form} setForm={setForm} input={input} time={time} disabled={busy} lockedSmtp={!!gym.smtpCredentialId} />
      {error && <div className="notice error" role="alert"><CircleAlert size={17} />{error}</div>}
      <div className="inline-actions"><button className="secondary" type="button" disabled={busy} onClick={close}>Cancel</button>
        <button className="primary" disabled={busy}>{busy ? 'Saving…' : 'Save notifications'}</button></div>
    </form>
  </dialog>;
}

const actionCopy = {
  suspend: { title: 'Suspend gym', button: 'Suspend', message: 'Pauses new scheduled runs for this gym. Forms can still collect responses.' },
  resume: { title: 'Resume gym', button: 'Resume' },
  delete: { title: 'Delete gym', button: 'Delete', message: 'Moves the gym to Archived and pauses its workflow. You can restore the record later.' },
  restore: { title: 'Restore gym', button: 'Restore', message: 'Returns the gym to the directory as suspended.' },
};

function GymAction({ action, gym, close, onSaved }) {
  const dialog = useRef(null);
  const [reason, setReason] = useState('Payment pending');
  const [detail, setDetail] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const copy = actionCopy[action];
  useEffect(() => { dialog.current.showModal(); }, []);
  async function apply(event) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      onSaved(await api(`/gyms/${gym.id}/action`, 'POST', action === 'suspend' ? { action, reason, detail } : { action }));
      close();
    } catch (problem) {
      setError(problem.message);
    } finally {
      setBusy(false);
    }
  }

  return <dialog className="guide action-dialog" ref={dialog} aria-labelledby="action-title"
    onCancel={event => { event.preventDefault(); if (!busy) close(); }}>
    <header><h2 id="action-title">{copy.title}</h2><button className="icon-button" aria-label="Close action" disabled={busy} onClick={close}><X size={20} /></button></header>
    <p className="action-gym">{gym.name}</p>
    <p>{copy.message || (gym.willRepublish
      ? 'Restarts scheduled runs using the previously published version.'
      : 'Clears the suspension. A workflow that was a draft stays unpublished.')}</p>
    <form onSubmit={apply}>
      {action === 'suspend' && <>
        <label className="field"><span>Reason</span><select value={reason} disabled={busy} onChange={event => setReason(event.target.value)}>
          {['Payment pending', 'Client requested', 'Other'].map(value => <option key={value}>{value}</option>)}
        </select></label>
        <label className="field"><span>{reason === 'Other' ? 'Reason details' : 'Notes (optional)'}</span>
          <textarea rows={2} maxLength={500} value={detail} required={reason === 'Other'} disabled={busy}
            onChange={event => setDetail(event.target.value)} />
        </label>
      </>}
      {error && <div className="notice error" role="alert"><CircleAlert size={17} />{error}</div>}
      <div className="inline-actions"><button className="secondary" type="button" onClick={close} disabled={busy}>Cancel</button>
        <button className={action === 'delete' ? 'primary danger' : 'primary'} disabled={busy}>{busy ? 'Working…' : copy.button}</button>
      </div>
    </form>
  </dialog>;
}

function Billing({ gym, close, onSaved }) {
  const dialog = useRef(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const archived = gym.state === 'Archived';
  const history = [...(gym.billing?.paymentHistory ?? [])].sort((a, b) => b.dueDate.localeCompare(a.dueDate));
  useEffect(() => { dialog.current.showModal(); }, []);

  async function save(event) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      onSaved(await api(`/gyms/${gym.id}/billing`, 'PATCH', {
        feePaise: Math.round(Number(values.get('amount')) * 100),
        dueDate: values.get('dueDate'), paymentStatus: values.get('paymentStatus'),
        revision: gym.billing?.revision ?? 0,
      }));
      close();
    } catch (problem) {
      setError(problem.message);
    } finally {
      setBusy(false);
    }
  }
  return <dialog className="guide action-dialog billing-dialog" ref={dialog} aria-labelledby="billing-title"
    onCancel={event => { event.preventDefault(); if (!busy) close(); }}>
    <header><h2 id="billing-title">Client billing</h2><button className="icon-button" aria-label="Close billing" disabled={busy} onClick={close}><X size={20} /></button></header>
    <p className="action-gym">{gym.name}</p>
    {!archived && <p>Saving as Paid records this payment and sets up next month’s invoice. If overdue billing paused the workflow, it resumes once no overdue invoice remains.</p>}
    {!archived && <form onSubmit={save}>
      <label className="field"><span>Monthly fee (INR) <span className="required-mark" aria-hidden="true">*</span></span>
        <input name="amount" type="number" min="0.01" max="100000000" step="0.01" required disabled={busy}
          defaultValue={gym.billing ? (gym.billing.feePaise / 100).toFixed(2) : ''} />
      </label>
      <label className="field"><span>Due date <span className="required-mark" aria-hidden="true">*</span></span>
        <input name="dueDate" type="date" required disabled={busy} defaultValue={gym.billing?.dueDate ?? ''} />
      </label>
      <label className="field"><span>Payment status</span>
        <select name="paymentStatus" defaultValue={gym.billing?.paymentStatus ?? 'Unpaid'} disabled={busy}><option>Unpaid</option><option>Paid</option></select>
      </label>
      {error && <div className="notice error" role="alert"><CircleAlert size={17} />{error}</div>}
      <div className="inline-actions"><button className="secondary" type="button" onClick={close} disabled={busy}>Cancel</button>
        <button className="primary" disabled={busy}>{busy ? 'Saving…' : 'Save billing'}</button>
      </div>
    </form>}
    <section className="billing-history" aria-labelledby="billing-history-title">
      <h3 id="billing-history-title">Payment history</h3>
      {history.length ? <div className="table-wrap"><table>
        <thead><tr><th scope="col">Billing month</th><th scope="col">Fee paid</th><th scope="col">Marked paid (IST)</th></tr></thead>
        <tbody>{history.map(payment => <tr key={payment.dueDate}>
          <td>{monthFormat.format(new Date(payment.dueDate))}</td>
          <td>{fee.format(payment.feePaise / 100)}</td>
          <td>{checked(payment.paidAt)}</td>
        </tr>)}</tbody>
      </table></div> : <p>No paid invoices recorded yet.</p>}
    </section>
  </dialog>;
}

const intakeFields = { name: '', ownerEmail: '', contactName: '', phone: '', city: '', notes: '' };

function IntakeDialog({ gym, close, onSaved }) {
  const dialog = useRef(null);
  const formElement = useRef(null);
  const [form, setForm] = useState(() => Object.fromEntries(Object.entries(intakeFields).map(([key, value]) => [key, gym?.[key] ?? value])));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const editing = !!gym?.id;
  useEffect(() => {
    dialog.current.showModal();
    formElement.current.elements.namedItem('name').focus();
  }, []);

  function input(label, name, options) {
    return <Field label={label} name={name} form={form} setForm={setForm} disabled={busy} {...options} />;
  }

  async function save(event) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const saved = await api(editing ? `/gyms/${gym.id}/intake` : '/gyms/intake', editing ? 'PATCH' : 'POST', form);
      onSaved(saved);
    } catch (problem) {
      setError(problem.message);
      setBusy(false);
    }
  }

  return <dialog className="guide action-dialog intake-dialog" ref={dialog} aria-labelledby="intake-dialog-title"
    onCancel={event => { event.preventDefault(); if (!busy) close(); }}>
    <header>
      <h2 id="intake-dialog-title">{editing ? 'Edit client' : 'New client'}</h2>
      <button className="icon-button" type="button" aria-label="Close client form" disabled={busy} onClick={close}><X size={20} /></button>
    </header>
    <form ref={formElement} onSubmit={save}>
      <div className="form-grid">
        {input('Gym name', 'name', { required: true, placeholder: 'Iron Gym' })}
        {input('Owner email', 'ownerEmail', { type: 'email', required: true, placeholder: 'owner@example.com', disabled: busy || !!gym?.workflowId })}
        {input('Contact name', 'contactName', { maxLength: 80 })}
        {input('Phone', 'phone', { type: 'tel', maxLength: 32 })}
        {input('City', 'city', { maxLength: 80 })}
      </div>
      {input('Notes', 'notes', { type: 'textarea', placeholder: 'Optional onboarding notes' })}
      {gym?.workflowId && <p>Manage the workflow’s report recipient in n8n.</p>}
      {error && <div className="notice error" role="alert"><CircleAlert size={17} />{error}</div>}
      <div className="inline-actions">
        <button className="secondary" type="button" disabled={busy} onClick={close}>Cancel</button>
        <button className="primary" disabled={busy}>{busy ? 'Saving…' : editing ? 'Save changes' : 'Save client'}</button>
      </div>
    </form>
  </dialog>;
}

function matchesGym(gym, query, status) {
  const searchText = [gym.name, gym.ownerEmail, gym.contactName, gym.city, gym.phone].filter(Boolean).join(' ').toLowerCase();
  return searchText.includes(query.trim().toLowerCase()) && (status === 'All statuses' ? gym.state !== 'Archived' : gym.state === status);
}

function ClientIntake({ gyms, onSaved, onSetup, onDelete, onViewArchived, loading, error, retry }) {
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('All statuses');
  const [formGym, setFormGym] = useState(null);
  const [message, setMessage] = useState('');
  const clients = gyms.filter(gym => gym.createdViaIntake);
  const rows = clients.filter(gym => matchesGym(gym, query, status));
  const addedOn = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeZone: 'Asia/Kolkata' });

  function saveClient(gym) {
    const editing = !!formGym.id;
    onSaved(gym);
    setFormGym(null);
    if (!editing || !matchesGym(gym, query, status)) {
      setQuery('');
      setStatus('All statuses');
    }
    setMessage(editing ? `${gym.name} updated.` : `${gym.name} saved to Client gyms.`);
  }

  return <div className="content directory-page intake-page">
    <section className="intro">
      <div><h1>Client intake</h1><p>Track new clients and complete their gym setup.</p></div>
      <button className="primary" disabled={loading || !!error} onClick={() => { setMessage(''); setFormGym({}); }}>
        <Plus size={18} />New client
      </button>
    </section>
    {message && <div className="notice success intake-notice" role="status"><Check size={17} />{message}</div>}
    <section className="registry" aria-label="Intake directory">
      <div className="registry-header">
        <h2>Intake directory</h2>
        <div className="filters">
          <label className="search"><Search size={17} /><input value={query} onChange={event => setQuery(event.target.value)}
            placeholder="Search clients" aria-label="Search clients" /></label>
          <select aria-label="Filter by status" value={status} onChange={event => setStatus(event.target.value)}>
            {['All statuses', ...Object.keys(statuses)].map(item => <option key={item}>{item}</option>)}
          </select>
        </div>
      </div>
      {error ? <div className="empty-state"><CircleAlert size={23} /><p role="alert">{error}</p><button className="secondary" onClick={retry}>Try again</button></div>
        : loading ? <div className="empty-state" role="status">Loading clients…</div>
        : rows.length ? <div className="table-wrap"><table>
          <thead><tr><th scope="col">Gym</th><th scope="col">Contact</th><th scope="col">Status</th><th scope="col">Added</th><th scope="col">Actions</th></tr></thead>
          <tbody>{rows.map(gym => {
            const needsSetup = !gym.workflowId && gym.state === 'Not set up';
            return <tr key={gym.id}>
              <td><div className="gym-name"><span className="gym-icon"><Building2 size={17} /></span>
                <div><strong>{gym.name}</strong><small>{gym.ownerEmail}</small></div></div></td>
              <td className="intake-contact"><span>{gym.contactName || gym.city || '—'}</span>
                {gym.contactName && gym.city && <small>{gym.city}</small>}{gym.phone && <small>{gym.phone}</small>}</td>
              <td><Badge state={gym.state} /></td>
              <td>{gym.createdAt ? addedOn.format(new Date(gym.createdAt)) : '—'}</td>
              <td><div className="table-actions">{gym.state === 'Archived'
                ? <button className="row-action" type="button" onClick={onViewArchived}>View archived gyms <ArrowRight size={15} /></button>
                : <>
                  <button className="row-action open-client" aria-label={needsSetup ? `Complete setup for ${gym.name}` : `Details for ${gym.name}`}
                    onClick={() => onSetup(gym)}>{needsSetup ? 'Complete setup' : 'Details'} <ArrowRight size={15} /></button>
                  <button className="row-action" aria-label={`Edit ${gym.name}`} onClick={() => { setMessage(''); setFormGym(gym); }}><Pencil size={14} />Edit</button>
                  <button className="row-action delete-action" aria-label={`Delete ${gym.name}`} onClick={() => { setMessage(''); onDelete(gym); }}><Trash2 size={14} />Delete</button>
                </>}</div></td>
            </tr>;
          })}</tbody>
        </table></div> : <div className="empty-state">
          <div className="empty-icon"><FileText size={25} /></div>
          <h3>{clients.length ? 'No matching clients' : 'No intake clients yet'}</h3>
          <p>{clients.length ? 'Try another search or status filter.' : 'Add a new client to start onboarding.'}</p>
        </div>}
      <footer className="registry-footer">{rows.length} {rows.length === 1 ? 'client' : 'clients'}</footer>
    </section>
    {formGym && <IntakeDialog gym={formGym} close={() => setFormGym(null)} onSaved={saveClient} />}
  </div>;
}

const pages = { gyms: 'Client gyms', intake: 'Client intake', setup: 'Setup guide', pricing: 'Pricing & plans', integrations: 'Integrations' };
const phase4Pages = { ...Object.fromEntries(platformPages.map(([key,label])=>[key,label])), gym:'Gym details' };
const activePage = () => {
  const key=window.location.hash.slice(1).split('/')[0];
  return Object.hasOwn(pages,key)||Object.hasOwn(phase4Pages,key)?key:'gyms';
};

function App() {
  const [data, setData] = useState({ gyms: [], mode: '' });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('All statuses');
  const [selected, setSelected] = useState(null);
  const [notificationGym, setNotificationGym] = useState(null);
  const [pendingAction, setPendingAction] = useState(null);
  const [billingGym, setBillingGym] = useState(null);
  const [route, setRoute] = useState(window.location.hash);
  const [navOpen, setNavOpen] = useState(false);
  const section = activePage();
  const detail = route.split('/')[1];

  async function load() {
    setLoading(true);
    setError('');
    try { setData(await api('/gyms')); } catch (problem) { setError(problem.message); }
    finally { setLoading(false); }
  }
  useEffect(() => {
    load();
    const followSection = () => { setRoute(window.location.hash); setNavOpen(false); };
    const dismiss = event => { if (event.key === 'Escape') setNavOpen(false); };
    window.addEventListener('hashchange', followSection);
    window.addEventListener('keydown', dismiss);
    const refresh = setInterval(() => {
      api('/gyms').then(setData).catch(() => {});
    }, 20_000);
    return () => {
      clearInterval(refresh);
      window.removeEventListener('hashchange', followSection);
      window.removeEventListener('keydown', dismiss);
    };
  }, []);
  const rows = data.gyms.filter(gym => matchesGym(gym, query, status));
  const activeGyms = data.gyms.filter(gym => gym.state !== 'Archived');
  const owesPayment = gym => gym.billing?.paymentStatus === 'Unpaid' && gym.billing.dueDate < data.today;
  const stats = [
    { name: 'Total gyms', value: activeGyms.length, Icon: Building2, color: 'mint' },
    { name: 'Setup needed', value: activeGyms.filter(gym => ['Not set up', 'Draft', 'Missing', 'Published (dry run)', 'Published (unverified)'].includes(gym.state)).length, Icon: ClipboardList, color: 'sand' },
    { name: 'Live workflows', value: activeGyms.filter(gym => gym.state === 'Published').length, Icon: Activity, color: 'blue' },
    { name: 'Overdue invoices', value: activeGyms.filter(owesPayment).length, Icon: Wallet, color: 'sand' },
  ];
  function onSaved(gym) {
    setData(current => ({ ...current, gyms: [gym, ...current.gyms.filter(item => item.id !== gym.id)] }));
  }
  function viewArchived() {
    setQuery('');
    setStatus('Archived');
    window.location.hash = 'gyms';
  }

  return <div className="shell">
    <aside id="platform-navigation" className={'sidebar ' + (navOpen ? 'sidebar-open' : '')}>
      <div className="brand"><span className="brand-icon"><Dumbbell size={22} strokeWidth={2.2} /></span><strong>Gym Admin</strong></div>
      <nav aria-label="Workspace" onClick={event => { if (event.target.closest('a')) setNavOpen(false); }}>
        {data.phase4 && platformPages.map(([key,label,Icon],index)=>index===0&&<a className={`nav-item ${section===key?'current':''}`} href={'#'+key} key={key}><Icon size={18}/>{label}</a>)}
        <a className={`nav-item ${section === 'gyms' ? 'current' : ''}`} aria-current={section === 'gyms' ? 'page' : undefined} href="#gyms">
          <FolderKanban size={18} />{data.phase4?'Gyms':'Client gyms'}{section === 'gyms' && <ChevronRight className="nav-arrow" size={15} />}
        </a>
        <a className={`nav-item ${section === 'intake' ? 'current' : ''}`} aria-current={section === 'intake' ? 'page' : undefined} href="#intake">
          <UserPlus size={18} />Client intake{section === 'intake' && <ChevronRight className="nav-arrow" size={15} />}
        </a>
        <a className={`nav-item ${section === 'pricing' ? 'current' : ''}`} aria-current={section === 'pricing' ? 'page' : undefined} href="#pricing">
          <BadgeIndianRupee size={18} />Pricing &amp; plans{section === 'pricing' && <ChevronRight className="nav-arrow" size={15} />}
        </a>
        <a className={`nav-item ${section === 'setup' ? 'current' : ''}`} aria-current={section === 'setup' ? 'page' : undefined} href="#setup"><BookOpen size={18} />Setup guide</a>
        {data.phase4 && platformPages.slice(1).map(([key,label,Icon])=><a className={`nav-item ${section===key?'current':''}`} href={'#'+key} key={key}><Icon size={18}/>{label}</a>)}
        {data.phase3 && <a className={`nav-item ${section === 'integrations' ? 'current' : ''}`} href="#integrations"><Activity size={18}/>Integrations</a>}
      </nav>
      <div className="sidebar-bottom">
        <ShieldCheck size={17} />
        <span>Internal workspace</span>
        <span className="build-tag" title={`Bundle ${__BUILD_ID__}`}>{__BUILD_ID__}</span>
      </div>
    </aside>
    {navOpen && <button className="platform-nav-scrim" type="button" aria-label="Close platform navigation" onClick={() => setNavOpen(false)}/>}
    <main>
      <header className="topbar">
        <span><button className="platform-nav-toggle" type="button" aria-label="Toggle platform navigation"
          aria-expanded={navOpen} aria-controls="platform-navigation" onClick={() => setNavOpen(!navOpen)}><Menu size={21}/></button>
          <span className="platform-crumb">Workspace <ChevronRight size={14} /></span><strong>{phase4Pages[section] || pages[section]}</strong></span>
        {data.mode && <span className="connection"><i className={data.mode === 'demo' ? 'demo-dot' : ''} />{data.mode === 'demo' ? 'Demo mode' : 'n8n configured'}</span>}
      </header>
      {data.phase4 && phase4Pages[section] ? <PlatformPhase4 section={section} detail={detail}/> : section === 'integrations' && data.phase3 ? <PlatformIntegrations /> : section === 'pricing' ? <Pricing onOpenGuide={() => { window.location.hash = 'setup'; }} /> : section === 'setup' ? <SetupGuide /> : section === 'intake' ? <ClientIntake gyms={data.gyms} onSaved={onSaved} onSetup={setSelected}
        onDelete={gym => setPendingAction({ gym, action: 'delete' })} onViewArchived={viewArchived} loading={loading} error={error} retry={load} /> : <div className="content directory-page">
        <section className="intro">
          <div><h1>Client gyms</h1><p>Manage onboarding, automation and monthly billing.</p></div>
          <div className="intro-actions"><a className="secondary" href="#intake"><UserPlus size={17} />Client intake</a>
            <button className="primary" onClick={() => data.phase4 ? (window.location.hash='onboard') : setSelected({})} disabled={loading || !!error}><Plus size={18} />Add gym</button></div>
        </section>
        <section className="stats" aria-label="Client summary">
          {stats.map(({ name, value, Icon, color }) => <article className="stat" key={name}>
            <div><p>{name}</p><strong>{loading ? '—' : value}</strong></div><span className={`stat-icon ${color}`}><Icon size={20} /></span>
          </article>)}
        </section>
        <section className="registry" aria-label="Client directory">
          <div className="registry-header">
            <h2>Gym directory</h2>
            <div className="filters">
              <label className="search"><Search size={17} /><input value={query} onChange={event => setQuery(event.target.value)}
                placeholder="Search gyms" aria-label="Search gyms" /></label>
              <select aria-label="Filter by status" value={status} onChange={event => setStatus(event.target.value)}>
                {['All statuses', ...Object.keys(statuses)].map(item => <option key={item}>{item}</option>)}
              </select>
            </div>
          </div>
          {error ? <div className="empty-state"><CircleAlert size={23} /><p role="alert">{error}</p><button className="secondary" onClick={load}>Try again</button></div>
            : loading ? <div className="empty-state" role="status">Loading gyms…</div>
            : rows.length ? <div className="table-wrap"><table>
              <thead><tr><th>Gym</th><th>Workflow</th><th>Notifications</th><th>Client billing</th><th>Actions</th></tr></thead>
              <tbody>{rows.map(gym => <tr key={gym.id}>
                <td><div className="gym-name"><span className="gym-icon"><Dumbbell size={17} /></span><div><strong>{gym.name}</strong><small>{gym.ownerEmail}</small>{gym.city && <small>{gym.city}</small>}</div></div></td>
                <td><Badge state={gym.state} />{gym.suspensionReason && <small className="status-reason" title={gym.suspensionDetail || undefined}>{gym.suspensionReason}</small>}
                  {gym.checkedAt && <small className="status-reason">Checked {checked(gym.checkedAt)}</small>}</td>
                <td><ChannelStates gym={gym} />{(gym.channels?.email ?? gym.emailEnabled !== false) && <small className="status-reason">Report {time(gym.reportHour)}</small>}</td>
                <td>{gym.billing ? <div className="billing-summary">
                  <strong>{fee.format(gym.billing.feePaise / 100)}</strong>
                  <span className={`billing-status ${gym.billing.paymentStatus === 'Paid' ? 'paid' : 'unpaid'}`}>
                    {gym.billing.paymentStatus}{owesPayment(gym) ? ' · Overdue' : ''}
                  </span>
                  <small>Due {dueDate(gym.billing.dueDate)}</small>
                  {gym.billing.lastPayment && <small>Paid for {dueDate(gym.billing.lastPayment.dueDate)}</small>}
                  {gym.billingResumePending && <small>Automatic resume pending</small>}
                  {gym.billingSuspendError && <small className="unpaid">Suspension failed. Retrying.</small>}
                </div> : '—'}</td>
                <td><div className="table-actions">
                  {gym.phase4 && data.phase4 ? <a className="row-action" href={'#gym/'+gym.id}>Manage gym</a> : gym.state === 'Archived'
                    ? <>
                      <button className="row-action" aria-label={`Billing for ${gym.name}`} onClick={() => setBillingGym(gym)}><Wallet size={14} />Billing</button>
                      <button className="row-action" aria-label={`Restore ${gym.name}`} onClick={() => setPendingAction({ gym, action: 'restore' })}><RotateCcw size={14} />Restore</button>
                    </>
                    : <>
                      <button className="row-action open-client" aria-label={`Edit ${gym.name}`} onClick={() => setSelected(gym)}><Pencil size={14} />Details</button>
                      <button className="row-action" aria-label={`Billing for ${gym.name}`} onClick={() => setBillingGym(gym)}><Wallet size={14} />Billing</button>
                      {data.mode === 'connected' && gym.workflowId && !['Missing', 'Suspended'].includes(gym.state) &&
                        <button className="row-action" aria-label={`Notifications for ${gym.name}`} onClick={() => setNotificationGym(gym)}><Bell size={14} />Channels</button>}
                      {data.mode === 'demo' && gym.externalWorkflowUrl
                        ? <a className="row-action" href={gym.workflowUrl} target="_blank" rel="noreferrer"><ExternalLink size={14} />Open in n8n</a>
                        : <>{gym.state === 'Suspended'
                        ? <button className="row-action" aria-label={`Resume ${gym.name}`} onClick={() => setPendingAction({ gym, action: 'resume' })}><Play size={14} />Resume</button>
                        : <button className="row-action" aria-label={`Suspend ${gym.name}`} onClick={() => setPendingAction({ gym, action: 'suspend' })}><Pause size={14} />Suspend</button>}
                        <button className="row-action delete-action" aria-label={`Delete ${gym.name}`} onClick={() => setPendingAction({ gym, action: 'delete' })}><Trash2 size={14} />Delete</button></>}
                    </>}
                </div></td>
              </tr>)}</tbody>
            </table></div> : <div className="empty-state">
              <div className="empty-icon"><FileText size={25} /></div>
              <h3>{data.gyms.length ? 'No matching gyms' : 'No gyms yet'}</h3>
              <p>{data.gyms.length ? 'Try another search or status filter.' : 'Add your first gym to start setting up its workflow.'}</p>
            </div>}
          <footer className="registry-footer">{rows.length} {rows.length === 1 ? 'gym' : 'gyms'}</footer>
        </section>
      </div>}
    </main>
    {selected && <Drawer gym={selected.id ? selected : null} mode={data.mode} onClose={() => setSelected(null)} onSaved={onSaved}
      onNotifications={gym => { setSelected(null); setNotificationGym(gym); }} onBilling={gym => { setSelected(null); setBillingGym(gym); }} />}
    {pendingAction && <GymAction {...pendingAction} close={() => setPendingAction(null)} onSaved={onSaved} />}
    {billingGym && <Billing gym={billingGym} close={() => setBillingGym(null)} onSaved={onSaved} />}
    {notificationGym && <NotificationDialog gym={notificationGym} close={() => setNotificationGym(null)} onSaved={onSaved} />}
  </div>;
}

const root = createRoot(document.getElementById('root'));
const pathname=window.location.pathname.replace(/\/$/,'');
if(pathname==='/member'||pathname.startsWith('/member/')) {
  const { default: MemberPortal }=await import('./member.jsx');
  root.render(<MemberPortal/>);
} else if(pathname.startsWith('/attendance/')) {
  root.render(<MemberAttendance gym={pathname.slice('/attendance/'.length)}/>);
} else if(pathname.startsWith('/join/')) {
  root.render(<PublicJoin slug={pathname.slice(6)}/>);
} else if(pathname==='/owner/setup') {
  root.render(<OwnerLink/>);
} else if (pathname === '/owner') {
  const { default: OwnerApp } = await import('./owner.jsx');
  root.render(<OwnerApp />);
} else {
  root.render(<App />);
}
