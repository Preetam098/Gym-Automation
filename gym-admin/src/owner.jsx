import { PortalOwner } from './portal-owner.jsx';
import { Smartphone } from 'lucide-react';
import React, { useEffect, useRef, useState } from 'react';
import {
  Activity, ArrowDownToLine, ArrowLeft, ArrowRight, CalendarClock, ChartNoAxesColumn, Check,
  ChevronRight, ClipboardList, Clock3, ContactRound, CreditCard, Dumbbell, FileText, LogOut,
  Menu, Plus, QrCode, ScanLine, Search, Settings, ShieldCheck, UserPlus, Users, Wallet, X,
} from 'lucide-react';
import './owner.css';
import { Phase7Workspace, phase7Sections } from './phase7.jsx';
import { Finance } from './finance.jsx';
import { Attendance } from './attendance.jsx';
import { Checklist, phase4Owner, requestOwnerReset } from './phase4.jsx';
import { MemberProviderActions, Phase3Screen, phase3Sections } from './phase3.jsx';

const sections = [
  ['dashboard', 'Dashboard', ChartNoAxesColumn], ['members', 'Members', Users],
  ['admission', 'New Admission', UserPlus], ['enquiries', 'Enquiries', ContactRound],
  ['plans', 'Membership Plans', ClipboardList], ['payments', 'Payments', CreditCard],
  ['dues', 'Pending Dues', Wallet], ['expiring', 'Expiring Members', CalendarClock],
  ['qr', 'Registration QR', QrCode], ['activity', 'Activity Logs', Activity], ['settings', 'Settings', Settings],
];
const memberSections = ['members', 'admission'];
const navigationGroups = [
  ['Overview', ['dashboard', 'first-setup']],
  ['Members', ['members', 'admission', 'enquiries', 'plans', 'expiring', 'qr']],
  ['Membership', ['frozen', 'freeze-requests', 'trials', 'families']],
  ['Marketing', ['leads', 'follow-ups', 'offers', 'coupons', 'referrals', 'retention', 'campaigns']],
  ['Personal training', ['trainers', 'training-packages', 'session-calendar']],
  ['Attendance', ['attendance']],
  ['Payments and finance', ['payments', 'dues', 'receipts', 'finance']],
  ['Automation', ['notifications', 'reminders', 'templates', 'automation', 'activity']],
  ['Reports', ['reports']],
  ['Management', ['integrations', 'settings']],
];
const routeParts = route => route.split('/');
const routeRoot = route => routeParts(route)[0];

const currency = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 2 });
const rupees = amount => currency.format((amount ?? 0) / 100);
const formatDay = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric' });
const displayDate = value => value ? formatDay.format(new Date(value)) : '—';
const localDay = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
const requestKey = () => globalThis.crypto?.randomUUID?.() ||
  Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
const displayName = name => (name ?? '').split(/\s+/).slice(0, 2).map(word => word[0]?.toUpperCase()).join('');
const cleanProfile = { name: '', phone: '', email: '', gender: '', dob: '', address: '', notes: '', emergencyContact: '', consent: false };

async function api(path, method = 'GET', body) {
  const res = await fetch('/api/owner' + path, {
    method, headers: { 'X-Gym-Owner': '1', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || 'Workspace is unavailable.'), { status: res.status });
  return data;
}

function Field({ label, name, form, set, type = 'text', options, required = false, ...props }) {
  const common = { name, required, value: form[name] ?? '', onChange: event => set({ ...form, [name]: event.target.value }), ...props };
  return <label className={'ow-field ' + (type === 'checkbox' ? 'ow-check' : '')}>
    {type !== 'checkbox' && <span className={required ? 'ow-required' : undefined}>{label}</span>}
    {options ? <select {...common} aria-label={label}>{options.map(([value, text]) => <option key={value} value={value}>{text}</option>)}</select>
      : type === 'textarea' ? <textarea {...common} rows={3} />
      : type === 'checkbox' ? <><input type="checkbox" name={name} required={required} checked={Boolean(form[name])}
        onChange={event => set({ ...form, [name]: event.target.checked })} /><span>{label}</span></>
      : <input type={type} {...common} />}
  </label>;
}

function Status({ value }) {
  const theme = ['Active', 'Paid', 'Verified', 'Synced', 'Admitted separately'].includes(value) ? 'green'
    : ['Pending', 'Partially Paid', 'REVIEW_EXISTING', 'Scheduled'].includes(value) ? 'gold'
      : ['Failed', 'Expired'].includes(value) ? 'red' : 'gray';
  return <span className={'ow-status ' + theme} aria-label={value || 'Unknown'}><i />{value || 'Unknown'}</span>;
}

function Empty({ children }) {
  return <div className="ow-empty"><ClipboardList size={22} />{children}</div>;
}

function Panel({ title, action, children, className = '' }) {
  return <section className={'ow-panel ' + className}><header><h2>{title}</h2>{action}</header>{children}</section>;
}

function Table({ headings, rows, empty, cards = false }) {
  return rows.length ? <div className={'ow-table-wrap' + (cards ? ' ow-mobile-cards' : '')}><table><thead><tr>{headings.map((heading, i) =>
    <th scope="col" key={i}>{heading}</th>)}</tr></thead><tbody>{rows.map(([key, ...columns]) =>
    <tr key={key}>{columns.map((item, i) => <td key={i} data-label={cards ? headings[i] : undefined}>{item}</td>)}</tr>)}</tbody></table></div>
    : <Empty>{empty}</Empty>;
}

function Person({ row, open }) {
  return <button className="ow-person" onClick={() => open(row.id)}>
    <span className="ow-avatar">{displayName(row.name)}</span><span><strong>{row.name}</strong><small>{row.number}</small></span>
  </button>;
}

function Overview({ data, context, contextError, user, open, go }) {
  const { stats, recent, payments, expiring, today, dues } = data;
  const finance = context?.finance;
  const attendance = context?.attendance;
  const metrics = [
    ["Today's Collection", user.finance ? finance && rupees(finance.gross) : rupees(stats.collection), CreditCard, 'mint', user.finance ? 'finance' : 'payments'],
    ...(user.finance ? [
      ["Today's Expenses", finance && rupees(finance.expenses), Wallet, 'gold', 'finance/Expenses'],
      ["Today's Net Cash Flow", finance && rupees(finance.net), ChartNoAxesColumn, 'mint', 'finance'],
    ] : []),
    ['Active Members', stats.active, Check, 'mint', 'members/Active'],
    ['Total Members', stats.total, Users, 'mint', 'members'],
    ...(user.attendance ? [
      ["Today's Attendance", attendance?.visitors, ScanLine, 'blue', 'attendance'],
      ['Currently Inside', attendance?.inside, Users, 'mint', 'attendance/Live Members'],
    ] : []),
    ['Pending Dues', rupees(stats.dues), Wallet, 'gold', 'dues'],
    ['Expiring in 7 Days', stats.expiring, CalendarClock, 'rose', 'expiring'],
    ['New Admissions Today', stats.admissions, UserPlus, 'blue', 'members'],
  ];
  const actions = [['Add Member', 'admission', Plus], ['Record Payment', 'payments/new', CreditCard],
    ...(user.attendance ? [['Scan Attendance', 'attendance/QR Scanner', ScanLine]] : []),
    ['Renew Membership', 'members/renew', CalendarClock],
    ...(user.finance ? [['Add Expense', 'finance/Expenses/new', Wallet]] : []),
    ...(user.phase3 ? [['View Daily Report', 'reports/daily', FileText]] : [])];
  return <>
    <section className="ow-dashboard-head" aria-label="Daily operations">
      <div className="ow-dashboard-heading"><h2>Your gym at a glance</h2><span className="ow-date"><CalendarClock size={15} />{displayDate(today)} · IST</span></div>
      <div className="ow-actions">{actions.map(([label, to, Icon], index) =>
        <button key={label} className={index === 0 ? 'ow-primary' : 'ow-secondary'} onClick={() => go(to)}><Icon size={16}/>{label}</button>)}</div>
    </section>
    {contextError && <p className="ow-inline-error" role="status">{contextError}</p>}
    <div className="ow-metrics">{metrics.map(([label, total, Icon, color, to]) =>
      <article key={label}><button type="button" className="ow-metric" onClick={() => go(to)}>
        <span className={'ow-metric-icon ' + color}><Icon size={18} /></span>
        <small>{label}</small><strong>{total ?? (context || contextError ? 'Unavailable' : '…')}</strong>
      </button></article>)}</div>
    <div className="ow-grid two">
      <Panel title="Recent registrations" action={<button className="ow-text" onClick={() => go('members')}>View members <ArrowRight size={14}/></button>}>
        <Table headings={['Member', 'Registered', 'Status']} empty="No registrations yet." rows={recent.map(row =>
          [row.id, <Person row={row} open={open} />, displayDate(row.registeredAt), <Status value={row.membership?.status} />])} />
      </Panel>
      <Panel title="Upcoming expiry" action={<button className="ow-text" onClick={() => go('expiring')}>View all <ArrowRight size={14}/></button>}>
        <Table headings={['Member', 'Plan', 'Expires']} empty="No active memberships expire in the next seven days." rows={expiring.slice(0, 5).map(row =>
          [row.id, <Person row={row} open={open} />, row.membership.planName, displayDate(row.membership.expiresOn)])}/>
      </Panel>
      <Panel title="Recent payments">
        <Table headings={['Reference', 'Amount', 'Status']} empty="No payments recorded yet." rows={payments.map(row =>
          [row.id, row.reference, rupees(row.amountPaise), <Status value={row.status} />])}/>
      </Panel>
      <Panel title="Needs attention">
        <div className="ow-kv"><span>Expiring today</span><button className="ow-text" onClick={() => go('expiring/today')}>{expiring.filter(row => row.membership.expiresOn === today).length} memberships</button></div>
        <div className="ow-kv"><span>Pending payment follow-ups</span><button className="ow-text" onClick={() => go('dues')}>{dues.length} balances</button></div>
        {user.finance && <div className="ow-kv"><span>Upcoming expenses</span><button className="ow-text" onClick={() => go('finance/Recurring Expenses')}>{finance ? rupees(finance.upcoming) : 'Unavailable'}</button></div>}
        {user.phase3 && <div className="ow-kv"><span>Failed automations</span><button className="ow-text" onClick={() => go('automation')}>{context?.failedAutomations ?? 'No execution recorded'}</button></div>}
      </Panel>
    </div>
  </>;
}

function ProfileFields({ form, set }) {
  return <div className="ow-fields">{[
    ['Full name', 'name', 'text', true], ['Mobile number', 'phone', 'tel', true], ['Email address', 'email', 'email'],
    ['Gender', 'gender', 'text'], ['Date of birth', 'dob', 'date'], ['Emergency contact', 'emergencyContact', 'tel'],
    ['Address', 'address', 'textarea'], ['Internal notes', 'notes', 'textarea'], ['WhatsApp opt-in', 'consent', 'checkbox'],
  ].map(([label, name, type, required]) => <Field key={name} {...{ label, name, type, required, form, set }}
    {...(name === 'phone' ? { autoComplete: 'tel', placeholder: '+91 98765 43210', inputMode: 'tel' } : {})} />)}</div>;
}

function Admission({ plans, defaultPlan, run, open, busy }) {
  const initial = () => ({ ...cleanProfile, planId: defaultPlan || '', joiningDate: localDay(), terms: false, requestId: requestKey() });
  const [form, set] = useState(initial);
  const items = plans.filter(row => row.active);
  if (!items.length) return <Empty>An active membership plan is needed before registering a member.</Empty>;
  return <Panel title="Registration details"><form className="ow-form" onSubmit={event => {
    event.preventDefault();
    run(async () => {
      const result = await api('/members', 'POST', form);
      set(initial());
      if (result.memberId) await open(result.memberId);
      return result.status === 'REVIEW_EXISTING' ? 'Admission sent for duplicate contact review.' : 'Member registered.';
    });
  }}><ProfileFields form={form} set={set} /><div className="ow-fields">
    <Field label="Membership plan" name="planId" options={[[ '', 'Select a plan' ], ...items.map(p => [p.id, p.name + ' · ' + rupees(p.feePaise)])]} form={form} set={set} required />
    <Field label="Joining date" name="joiningDate" type="date" form={form} set={set} required />
    <Field label="Member accepted the gym terms and conditions" name="terms" type="checkbox" form={form} set={set} required />
  </div><button className="ow-primary" disabled={busy}><UserPlus size={17}/>{busy ? "Registering…" : "Register member"}</button></form></Panel>;
}

function Members({ rows, search, setSearch, filter, setFilter, go, open, owner, loading, page, setPage, total }) {
  return <Panel title="Member directory" action={<button className="ow-primary" onClick={() => go('admission')}><Plus size={17}/>Add member</button>}>
    <div className="ow-filters"><label><Search size={17}/><input aria-label="Search members" placeholder="Search name, ID or phone" value={search} onChange={event => setSearch(event.target.value)} /></label>
      <select aria-label="Membership filter" value={filter} onChange={event => setFilter(event.target.value)}>
        {['', 'Active', 'Pending', 'Scheduled', 'Expired', 'Cancelled', 'Frozen', 'Trial', ...(owner ? ['Archived'] : [])]
          .map(status => <option key={status} value={status}>{status || 'All current members'}</option>)}
      </select>
      {owner && <a className="ow-secondary" href={'/api/owner/members.csv?' + new URLSearchParams({ q: search, status: filter })}>
        <ArrowDownToLine size={16}/>Export CSV</a>}
    </div>
    {loading ? <p className="ow-pad" role="status">Loading members…</p> : <Table cards headings={['Member', 'Contact', 'Plan', 'Membership', 'Source']} empty="No matching members." rows={rows.map(row =>
      [row.id, <Person row={row} open={open} />, row.phone, row.membership?.planName || '—', <Status value={row.membership?.status} />, row.source])} />}
    {total > 25 && <div className="ow-actions ow-pad" aria-label="Member pages">
      <button className="ow-secondary" disabled={loading || page <= 1} onClick={() => setPage(page - 1)}>Previous</button>
      <span>Page {page} of {Math.ceil(total / 25)} · {total} members</span>
      <button className="ow-secondary" disabled={loading || page * 25 >= total} onClick={() => setPage(page + 1)}>Next</button>
    </div>}
  </Panel>;
}

function MemberDetails({ row, owner, dialog, run, open, phase3 }) {
  return <div className="ow-grid">
    <Panel title={row.name} action={<Status value={row.archivedAt ? 'Archived' : row.membership?.status} />}>
      <div className="ow-profile"><span className="ow-avatar large">{displayName(row.name)}</span><div><strong>{row.number}</strong>
        <p>{row.phone} {row.email ? ' · ' + row.email : ''}</p><small>{row.source} · {displayDate(row.registeredAt)}</small></div></div>
      {owner && <><div className="ow-facts">
        {[
          ['Gym ID', row.gymId], ['Gender', row.gender], ['Date of birth', displayDate(row.dob)], ['Address', row.address],
          ['Emergency contact', row.emergencyContact], ['WhatsApp consent', row.consent ? 'Yes' : 'No'],
          ['Consent recorded', displayDate(row.consentAt)], ['Notes', row.notes],
        ].map(([label, value]) => <div key={label}><span>{label}</span><strong>{value || '—'}</strong></div>)}
      </div><div className="ow-actions ow-pad">
        {!row.archivedAt && <><button className="ow-secondary" onClick={() => dialog({ kind: 'edit', row })}>Edit member</button>
          <button className="ow-secondary" onClick={() => dialog({ kind: 'renew', row })}>Renew membership</button>
          <button className="ow-primary" onClick={() => dialog({ kind: 'payment', row })}><Plus size={16}/>Record payment</button></>}
        <button className="ow-secondary" onClick={() => dialog({ kind: 'confirm', title: row.archivedAt ? 'Restore member?' : 'Archive member?',
          detail: 'Membership and payment history will be retained.', submit: () => run(async () => {
            await api('/members/' + row.id + '/archive', 'POST', { archive: !row.archivedAt }); await open(row.id);
            return row.archivedAt ? 'Member restored.' : 'Member archived.';
          }) })}>{row.archivedAt ? 'Restore member' : 'Archive member'}</button>
      </div></>}
    </Panel>
    {owner ? <>
      <Panel title="Membership history"><Table headings={['Plan', 'Starts', 'Expires', 'Membership status', 'Payment status', 'Total', 'Paid', 'Due', '']} empty="No memberships." rows={row.history.map(term =>
        [term.id, term.planName, displayDate(term.startsOn), displayDate(term.expiresOn), <Status value={term.status} />,
          <Status value={term.paymentStatus} />, rupees(term.totalPaise), rupees(term.paidPaise), rupees(term.duePaise), !term.cancelledAt && !term.paidPaise && !row.archivedAt ?
            <button className="ow-text" onClick={() => dialog({ kind: 'confirm', title: 'Cancel this term?', detail: term.planName,
              submit: () => run(async () => { await api('/memberships/' + term.id + '/cancel', 'POST', {}); await open(row.id); return 'Membership cancelled.'; }) })}>Cancel term</button> : null])}/></Panel>
      <Panel title="Payment history"><PaymentsTable rows={row.payments} dialog={dialog} run={run} after={() => open(row.id)} /></Panel>
      {phase3 && !row.archivedAt && <MemberProviderActions member={row}/>}
    </> : <Panel title="Membership">
      <div className="ow-kv"><span>Plan</span><strong>{row.membership?.planName || '—'}</strong></div>
      <div className="ow-kv"><span>Expiry</span><strong>{displayDate(row.membership?.expiresOn)}</strong></div>
    </Panel>}
  </div>;
}

function PaymentsTable({ rows, dialog, run, after }) {
  return <Table headings={['Reference', 'Date', 'Method', 'Amount', 'Verification', 'Verified by', '', '']} empty="No payments recorded." rows={rows.map(row =>
    [row.id, row.reference, displayDate(row.date), row.method, rupees(row.amountPaise), <Status value={row.status} />,
      row.verifiedByEmail || (row.verifiedBy ? 'Gym owner' : '—'), ['Pending', 'Verified'].includes(row.status) &&
        <button className="ow-text" onClick={() => {
          const verifying = row.status === 'Pending';
          dialog({ kind: 'confirm', title: verifying ? 'Verify payment?' : 'Record external refund?',
            detail: verifying ? rupees(row.amountPaise) + ' will count toward membership dues.' : 'Use this only after confirming the refund outside the workspace.',
            submit: () => run(async () => {
              await api('/payments/' + row.id + '/decision', 'POST', { action: verifying ? 'verify' : 'refund' });
              await after?.();
              return verifying ? 'Payment verified.' : 'Refund recorded.';
            }) });
        }}>{row.status === 'Pending' ? 'Verify' : 'Record refund'}</button>,
      row.status === 'Pending' && <button className="ow-text" onClick={() => dialog({
        kind: 'confirm', title: 'Reject manual payment?', detail: 'This reference will remain in the payment history without crediting the membership.',
        submit: () => run(async () => {
          await api('/payments/' + row.id + '/decision', 'POST', { action: 'reject' }); await after?.();
          return 'Payment rejected.';
        }),
      })}>Reject</button>])}/>;
}

function Modal({ definition, close, run, workspace, open, error, busy }) {
  const ref = useRef(null);
  useEffect(() => {
    const target = ref.current;
    target.showModal();
    return () => target.close();
  }, []);
  const { kind, row, title, detail, submit } = definition;
  const [form, set] = useState(() => {
    if (kind === 'plan') return row ? { ...row, fee: row.feePaise / 100, joiningFee: row.joiningFeePaise / 100 }
      : { name: '', months: 1, fee: '', joiningFee: 0, active: true, partialEligible: true };
    if (kind === 'edit') return Object.fromEntries(Object.keys(cleanProfile).map(key => [key, row[key] ?? cleanProfile[key]]));
    if (kind === 'payment') return { membershipId: row.history.find(m => m.duePaise > 0 && m.status !== 'Cancelled')?.id || '',
      amount: '', method: 'Cash', date: localDay(), reference: '', notes: '', requestId: requestKey() };
    return { planId: '', joiningDate: localDay(), requestId: requestKey() };
  });
  const labels = { plan: row ? 'Edit membership plan' : 'Create membership plan', edit: 'Edit member',
    payment: 'Record manual payment', renew: 'Renew membership' };
  const availablePlans = workspace.plans.filter(plan => plan.active).map(p => [p.id, p.name]);
  function save(event) {
    event.preventDefault();
    if (kind === 'confirm') void submit();
    else void run(async () => {
      if (kind === 'plan') await api(row ? '/plans/' + row.id : '/plans', row ? 'PATCH' : 'POST',
        { name: form.name, months: Number(form.months), feePaise: Math.round(Number(form.fee) * 100),
          joiningFeePaise: Math.round(Number(form.joiningFee) * 100), active: form.active, partialEligible: form.partialEligible });
      if (kind === 'edit') await api('/members/' + row.id, 'PATCH', form);
      if (kind === 'renew') await api('/members/' + row.id + '/renew', 'POST', form);
      if (kind === 'payment') {
        const { amount, ...record } = form;
        await api('/members/' + row.id + '/payments', 'POST', { ...record, amountPaise: Math.round(Number(amount) * 100) });
      }
      if (kind !== 'plan') await open(row.id);
      return { plan: 'Plan saved.', edit: 'Member saved.', renew: 'Membership term added.',
        payment: 'Payment recorded. Verify it to apply the balance.' }[kind];
    });
  }
  const field = (label, name, type = 'text', extra = {}) => <Field {...{ label, name, type, form, set, ...extra }} />;
  return <dialog className="ow-dialog" ref={ref} aria-labelledby="owner-dialog-title" onCancel={event => { event.preventDefault(); close(); }}>
    <header><h2 id="owner-dialog-title">{title || labels[kind]}</h2><button className="ow-icon" aria-label="Close dialog" onClick={close}><X size={19} /></button></header>
    <form className="ow-form" onSubmit={save}>
      {error && <p className="ow-inline-error" role="alert">{error}</p>}
      {kind === 'confirm' && <p>{detail}</p>}
      {kind === 'edit' && <ProfileFields form={form} set={set} />}
      {kind === 'plan' && <div className="ow-fields">
        {field('Plan name', 'name', 'text', { required: true })}{field('Duration (months)', 'months', 'number', { min: 1, max: 60, required: true })}
        {field('Plan fee (INR)', 'fee', 'number', { min: 0.01, step: 0.01, required: true })}
        {field('Joining fee (INR)', 'joiningFee', 'number', { min: 0, step: 0.01, required: true })}
        {field('Available for new members', 'active', 'checkbox')}{field('Eligible for partial-payment activation', 'partialEligible', 'checkbox')}
      </div>}
      {kind === 'renew' && <div className="ow-fields">
        {field('Plan', 'planId', 'text', { required: true, options: [['', 'Select a plan'], ...availablePlans] })}
        {field('Agreed start date', 'joiningDate', 'date', { required: true })}
        <p>Early renewal starts immediately after the current term expires.</p></div>}
      {kind === 'payment' && <div className="ow-fields">
        {field('Membership', 'membershipId', 'text', { required: true, options: [['', 'Select membership'],
          ...row.history.filter(m => m.duePaise > 0 && m.status !== 'Cancelled').map(m => [m.id, m.planName + ' · ' + rupees(m.duePaise) + ' due'])] })}
        {field('Amount (INR)', 'amount', 'number', { min: 0.01, step: 0.01, required: true })}
        {field('Method', 'method', 'text', { options: [['Cash', 'Cash'], ['UPI', 'Direct UPI']] })}
        {field('Payment date', 'date', 'date', { required: true })}{field('Transaction reference', 'reference', 'text', { required: true })}
        {field('Notes', 'notes', 'textarea')}
      </div>}
      <div className="ow-actions"><button type="button" className="ow-secondary" onClick={close}>Cancel</button>
        <button className="ow-primary" disabled={busy}>{busy ? "Saving…" : kind === 'confirm' ? 'Confirm' : 'Save'}</button></div>
    </form>
  </dialog>;
}

function SettingsForm({ workspace, run, staff, reloadStaff }) {
  const fields = ['name', 'logo', 'ownerName', 'contactNumber', 'email', 'address', 'partialAllowed', 'minimumPartialPaise',
    'registrationUrl', 'defaultPlanId', 'reportTime'];
  const [form, set] = useState(() => Object.fromEntries(fields.map(key => [key, workspace.settings[key]])));
  const [minimumPartial, setMinimumPartial] = useState(() => String(Number(workspace.settings.minimumPartialPaise) / 100));
  const [account, setAccount] = useState({ email: '', password: '' });
  const [logoError, setLogoError] = useState('');
  return <div className="ow-grid two">
    <Panel title="Gym profile and policy"><form className="ow-form" onSubmit={event => {
      event.preventDefault();
      run(async () => { await api('/settings', 'PATCH', { ...form, minimumPartialPaise: Math.round(Number(minimumPartial) * 100) }); return 'Settings saved.'; });
    }}>
      <div className="ow-fields">{[
        ['Gym name', 'name', 'text', true], ['Owner name', 'ownerName'], ['Contact number', 'contactNumber', 'tel'],
        ['Email address', 'email', 'email'], ['Address', 'address', 'textarea'],
        ['Public registration form URL', 'registrationUrl', 'url'], ['Owner report time (IST)', 'reportTime', 'time', true],
      ].map(([label, name, type, required]) => <Field key={name} {...{ label, name, type, required, form, set }} />)}
      <Field label="Default plan" name="defaultPlanId" form={form} set={set} options={[['', 'No default'],
        ...workspace.plans.filter(p => p.active).map(p => [p.id, p.name])]} />
      <Field label="Allow partial payments to activate eligible memberships" name="partialAllowed" type="checkbox" form={form} set={set} />
      <Field label="Minimum partial payment (INR)" name="minimumPartialInr" type="number" min="0" step="0.01"
        form={{ minimumPartialInr: minimumPartial }} set={next => setMinimumPartial(next.minimumPartialInr)} />
      <label className="ow-field"><span>Gym logo</span><input type="file" accept="image/png,image/jpeg" onChange={event => {
        const file = event.target.files[0];
        setLogoError('');
        if (!file) return;
        if (file.size > 350000) { setLogoError('Choose a logo under 350 KB.'); return; }
        const reader = new FileReader();
        reader.onload = () => set({ ...form, logo: reader.result });
        reader.readAsDataURL(file);
      }} />{logoError && <small role="alert">{logoError}</small>}</label>
      </div>
      <div className="ow-kv"><span>Currency and time zone</span><strong>{workspace.settings.currency} · {workspace.settings.timezone}</strong></div>
      <div className="ow-kv"><span>Activation policy</span><strong>{form.partialAllowed ? 'Eligible partial or full payment' : 'Full verified payment'}</strong></div>
      <div className="ow-actions">{form.logo && <button type="button" className="ow-secondary" onClick={() => set({ ...form, logo: '' })}>Remove logo</button>}
        <button className="ow-primary">Save settings</button></div>
    </form></Panel>
    <div className="ow-grid">
      <Panel title="Integrations"><div className="ow-kv"><span>Google Sheets</span><Status value={workspace.settings.sheetConnection} /></div>
        <div className="ow-kv"><span>WhatsApp</span><span>{workspace.settings.whatsAppStatus}</span></div>
        <div className="ow-kv"><span>Email</span><span>{workspace.settings.emailStatus}</span></div>
        <div className="ow-kv"><span>Razorpay</span><span>{workspace.settings.razorpayStatus}</span></div>
        <p className="ow-pad">{workspace.settings.formsStatus}</p>
      </Panel>
      <Panel title="Staff access">
        <form className="ow-form" onSubmit={event => {
          event.preventDefault();
          run(async () => {
            await api('/staff', 'POST', account); setAccount({ email: '', password: '' }); await reloadStaff(); return 'Staff login created.';
          });
        }}><Field label="Staff email" name="email" type="email" form={account} set={setAccount} required />
          <Field label="Temporary staff password" name="password" type="password" minLength={14} form={account} set={setAccount} required />
          <button className="ow-primary"><Plus size={16}/>Add staff</button></form>
        <Table headings={['Email', 'Access', '']} empty="No staff accounts yet." rows={staff.map(row => [row.id, row.email,
          <Status value={row.disabled ? 'Disabled' : 'Active'} />, <button className="ow-text" onClick={() => run(async () => {
            await api('/staff/' + row.id, 'PATCH', { disabled: !row.disabled }); await reloadStaff(); return 'Staff access updated.';
          })}>{row.disabled ? 'Enable' : 'Disable'}</button>])} />
      </Panel>
    </div>
  </div>;
}

function RegistrationQR({ settings, go, tell, run }) {
  const [preview, setPreview] = useState(false);
  const [imageFailed, setImageFailed] = useState(false);
  const url=settings.registrationAddress??settings.registrationUrl;
  return <div className="ow-grid two">
    <Panel title="Registration link">
      <div className="ow-form">
        <span className="ow-status gold"><i />{settings.environment === 'staging' ? 'Staging QR' : 'Production QR'}</span>
        {settings.builtInAvailable&&<label className="ow-field"><span>Registration source</span><select aria-label="Registration source" value={settings.registrationSource||'built-in'} onChange={event=>{
          const source=event.target.value;
          setPreview(false);
          run(async()=>{await phase4Owner('/registration','PUT',{source});return 'Registration source saved.';});
        }}><option value="built-in">Built-in registration page</option><option value="google">Google Form</option></select></label>}
        <label className="ow-field"><span>Public registration URL</span><input readOnly value={url || ''} /></label>
        {url ? <div className="ow-actions">
          <button className="ow-secondary" onClick={async () => {
            try { await navigator.clipboard.writeText(url); tell('Registration URL copied.'); }
            catch { tell('Select the URL field and copy it manually.'); }
          }}>Copy URL</button>
          <button className="ow-primary" onClick={async () => {
            try {
              if(settings.builtInAvailable) await phase4Owner('/registration/qr-ready','POST',{});
              setImageFailed(false);setPreview(true);
            } catch(e){tell(e.message);}
          }}><QrCode size={16}/>Generate QR</button>
        </div> : <button className="ow-secondary" onClick={() => go('settings')}>Set registration URL</button>}
      </div>
    </Panel>
    <Panel title="Registration poster">
      {preview && url && !imageFailed
        ? <div className="ow-poster"><div>{settings.logo && <img className="ow-logo" src={settings.logo} alt="" />}
          <span>{settings.name}</span><h3>Scan to Join</h3><img src="/api/owner/registration.png" alt={'Registration QR for ' + settings.name} onError={() => setImageFailed(true)} />
          <p>Open your camera and scan to register.</p><small>{settings.contactNumber}</small></div>
          <div className="ow-actions"><a className="ow-secondary" href="/api/owner/registration.png" download="gym-registration.png"><ArrowDownToLine size={16}/>PNG</a>
            <a className="ow-primary" href="/api/owner/registration.pdf" download="gym-registration-poster.pdf"><FileText size={16}/>Download PDF</a></div></div>
        : <Empty>{imageFailed ? 'QR could not be loaded. Check the configured URL and generate again.' : 'Generate a QR to preview and download your poster.'}</Empty>}
    </Panel>
  </div>;
}

function Login({ onLogin, notices }) {
  const [form, set] = useState({ email: '', password: '' });
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const [forgot,setForgot]=useState(false);
  const [requested,setRequested]=useState(false);
  async function submit(event) {
    event.preventDefault();
    if (saving.current) return;
    saving.current = true;
    setBusy(true);
    notices('');
    try {
      if(forgot){await requestOwnerReset(form.email);setRequested(true);}
      else {await api('/login', 'POST', form);await onLogin();}
    }
    catch (error) { notices(error.message); }
    finally { saving.current = false; setBusy(false); }
  }
  return <main className="ow-login"><div>
    <div className="ow-brand"><span><Dumbbell size={22} /></span><strong>Gym Operations</strong></div>
    <h1>{forgot?'Request a password reset':'Sign in to your gym'}</h1><p>{forgot?'Use your owner email. A Super Admin can issue a secure reset link.':'Access your gym owner or staff workspace.'}</p>
    <form onSubmit={submit}>
      <Field label="Email address" name="email" type="email" autoComplete="username" form={form} set={set} required />
      {!forgot&&<Field label="Password" name="password" type="password" autoComplete="current-password" form={form} set={set} required />}
      <button className="ow-primary" disabled={busy}>{busy?'Working…':forgot?'Request reset':'Sign in'} <ArrowRight size={16}/></button>
      {requested&&forgot&&<p role="status">If the account is eligible, the Super Admin can now issue a reset link.</p>}
      <button className="ow-text" type="button" onClick={()=>{notices('');setForgot(value=>!value);setRequested(false);}}>{forgot?'Back to sign in':'Forgot password?'}</button>
    </form>
  </div></main>;
}

export default function OwnerApp() {
  const [user, setUser] = useState(undefined);
  const [workspace, setWorkspace] = useState(null);
  const [overview, setOverview] = useState(null);
  const [context, setContext] = useState(null);
  const [contextError, setContextError] = useState('');
  const [page, setPage] = useState(1);
  const [paymentPage, setPaymentPage] = useState(1);
  const [paymentResults, setPaymentResults] = useState(null);
  const [total, setTotal] = useState(0);

  const [staff, setStaff] = useState([]);
  const readRoute = () => {
    try { return decodeURIComponent(window.location.hash.slice(1)) || 'dashboard'; }
    catch { return 'dashboard'; }
  };
  const [section, setSection] = useState(readRoute);
  const [root, view, intent] = routeParts(section);
  const [search, setSearch] = useState('');
  const [filter, changeFilter] = useState(() => root === 'members' && view !== 'renew' ? view || '' : '');
  const setFilter = value => { changeFilter(value); setPage(1); };
  const updateSearch = value => { setSearch(value); setPage(1); };
  const [rows, setRows] = useState([]);
  const [row, setRow] = useState(null);
  const [dialog, setDialog] = useState(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const [menu, setMenu] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const owner = user?.role === 'owner';

  const login = async () => {
    const account = await api('/me');
    setUser(account);
    if(account.role==='owner'&&account.phase4&&!window.location.hash){
      const setup=await phase4Owner('/setup');
      if(!setup.preference) window.location.hash='first-setup';
    }
    if (account.role !== 'owner' && !(account.attendance && routeRoot(readRoute())==='attendance') && !(account.finance && routeRoot(readRoute())==='finance') && !(account.phase7 && ['leads','follow-ups'].includes(routeRoot(readRoute()))) && !memberSections.includes(routeRoot(readRoute()))) window.location.hash = 'members';
  };
  useEffect(() => { login().catch(problem => {
    setUser(null);
    if (problem.status !== 401) setError(problem.message);
  }); }, []);
  useEffect(() => {
    const navigate = () => {
      const next = readRoute();
      setSection(next);
      setMenu(false);
      setRow(null);
      if (routeRoot(next) === 'members') setFilter(routeParts(next)[1] === 'renew' ? '' : routeParts(next)[1] || '');
    };
    const dismiss = event => { if (event.key === 'Escape') setMenu(false); };
    window.addEventListener('keydown', dismiss);
    window.addEventListener('hashchange', navigate);
    return () => { window.removeEventListener('hashchange', navigate); window.removeEventListener('keydown', dismiss); };
  }, []);
  const go = destination => {
    setRow(null);
    setSection(destination);
    setMenu(false);
    setSearch('');
    const [target, subpage] = routeParts(destination);
    if (target !== root && ['dashboard', 'expiring', 'dues'].includes(target)) {
      setOverview(null);
      setContext(null);
    }
    setFilter(target === 'members' && subpage !== 'renew' ? subpage || '' : '');
    if (readRoute() !== destination || !window.location.hash) window.history.pushState(null, '', '#' + encodeURI(destination));
  };
  const reloadStaff = async () => setStaff(await api('/staff'));
  const reload = async () => {
    if (!user) return;
    setOverview(null);
    setContext(null);
    setWorkspace(await api('/workspace?compact=1'));
  };
  useEffect(() => { reload().catch(problem => setError(problem.message)); }, [user]);
  useEffect(() => {
    if (!owner || !workspace || !['dashboard', 'expiring', 'dues'].includes(root)) return;
    let active = true;
    api('/dashboard').then(value => { if (active) setOverview(value); })
      .catch(problem => { if (active) setError(problem.message); });
    if (root === 'dashboard') api('/dashboard/context').then(value => {
      if (active) { setContext(value); setContextError(''); }
    }).catch(() => { if (active) setContextError('Some daily figures could not load. Refresh to try again.'); });
    return () => { active = false; };
  }, [owner, root, workspace]);
  useEffect(() => {
    if (owner && root === 'settings') reloadStaff().catch(problem => setError(problem.message));
  }, [owner, root]);
  useEffect(() => {
    if (!user || !['members', 'payments'].includes(root)) return;
    let active = true;
    setLoading(true);
    const timer = setTimeout(() => {
      api('/members?' + new URLSearchParams({ q: search, status: filter, page: String(page) })).then(results => {
        if (active) { setRows(results.rows); setTotal(results.total); }
      }).catch(problem => { if (active) setError(problem.message); })
        .finally(() => { if (active) setLoading(false); });
    }, 150);
    return () => { active = false; clearTimeout(timer); };
  }, [root, search, filter, page, user, workspace]);
  useEffect(() => {
    if (!owner || root !== 'payments') return;
    let active = true;
    setPaymentResults(null);
    api('/payments?' + new URLSearchParams({ page: String(paymentPage) })).then(data => {
      if (active) setPaymentResults(data);
    }).catch(problem => { if (active) setError(problem.message); });
    return () => { active = false; };
  }, [owner, root, paymentPage, workspace]);
  async function open(id) { const member = await api('/members/' + id); setRow(member); return member; }
  const openMember = async (id, action) => {
    try {
      const member = await open(id);
      if (owner && action && !member.archivedAt) showDialog({ kind: action, row: member });
    } catch (problem) { setError(problem.message); }
  };
  async function run(action) {
    if (saving.current) return;
    saving.current = true;
    setBusy(true); setError(''); setNotice('');
    try {
      const result = await action();
      setDialog(null);
      setNotice(result);
      await reload();
    } catch (problem) { setError(problem.message); }
    finally { saving.current = false; setBusy(false); }
  }
  const showDialog = item => { setError(''); setDialog(item); };
  const entries = [...sections, ...(user?.portal && owner ? [['member-portal','Member Portal',Smartphone]] : []), ...(user?.phase7 ? phase7Sections : []), ...(user?.phase4 && owner ? [['first-setup','Setup checklist',ShieldCheck]] : []), ...(user?.phase3 && owner ? phase3Sections : []), ...(user?.attendance ? [['attendance','Attendance',ScanLine]] : []), ...(user?.finance ? [['finance','Finance',Wallet]] : [])].filter(([key]) => owner || ['attendance','finance'].includes(key) || memberSections.includes(key) || (user?.phase7 && ['leads','follow-ups'].includes(key)));
  const screen = entries.some(([key]) => key === root) ? root : owner ? 'dashboard' : 'members';

  if (user === undefined) return <div className="owner-shell ow-pad" role="status">Loading gym workspace…</div>;
  if (!user) return <div className="owner-shell"><Login onLogin={login} notices={setError} />
    {error && <div className="ow-toast fail" role="alert">{error}<button className="ow-icon" aria-label="Dismiss" onClick={() => setError('')}><X size={16}/></button></div>}</div>;
  const title = row ? 'Member details' : entries.find(([key]) => key === screen)?.[1];
  let content;
  if (row) content = <MemberDetails row={row} owner={owner} dialog={showDialog} run={run} open={open} phase3={user?.phase3}/>;
  else if (workspace) {
    switch (screen) {
      case 'dashboard': content = overview && <Overview data={overview} {...{ context, contextError, user, go }} open={openMember} />; break;
      case 'members': content = <>
        {owner && view === 'renew' && <p className="ow-pad">Choose a member to renew their membership.</p>}
        <Members {...{ rows, search, setSearch: updateSearch, filter, setFilter, go, owner, loading, page, setPage, total }}
          open={id => openMember(id, view === 'renew' ? 'renew' : undefined)} /></>; break;
      case 'admission': content = <Admission plans={workspace.plans} defaultPlan={workspace.settings.defaultPlanId} run={run} open={open} busy={busy} />; break;
      case 'enquiries': content = <div className="ow-grid">
        <Panel title="Pending admission reviews"><Table headings={['Name', 'Phone', 'Source', '']} empty="No admissions need review." rows={workspace.reviews.map(item =>
          [item.id, item.name, item.phone, item.source, <div className="ow-actions">{item.candidateIds.map(id =>
            <button key={id} className="ow-text" onClick={() => openMember(id)}>View match</button>)}
            {['admit', 'dismiss'].map(action => <button key={action} className="ow-secondary" onClick={() => showDialog({ kind: 'confirm',
              title: action === 'admit' ? 'Admit a separate member?' : 'Dismiss this response?', detail: item.name,
              submit: () => run(async () => { await api('/reviews/' + item.id, 'POST', { action }); return 'Admission reviewed.'; }) })}>
              {action === 'admit' ? 'Admit separately' : 'Dismiss'}</button>)}</div>])}/></Panel>
        <Panel title="Google Form enquiries"><Table headings={['Visitor', 'Phone', 'Visit', 'Plan', 'Status']} empty="No enquiries received." rows={workspace.enquiries.map(item =>
          [item.id, item.name, item.phone, displayDate(item.date), item.plan, <select aria-label={'Status for ' + item.name} value={item.status}
            onChange={event => { const status = event.target.value; run(async () => {
              await api('/enquiries/' + item.id, 'PATCH', { status }); return 'Enquiry updated.';
            }); }}>{['New', 'Contacted', 'Closed'].map(status => <option key={status}>{status}</option>)}</select>])}/></Panel>
      </div>; break;
      case 'plans': content = <Panel title="Membership plans" action={<button className="ow-primary" onClick={() => showDialog({ kind: 'plan' })}><Plus size={16}/>Create plan</button>}>
        <Table headings={['Plan', 'Duration', 'Fee', 'Joining fee', 'Partial eligible', 'Status', '']} empty="Create your first membership plan." rows={workspace.plans.map(plan =>
          [plan.id, plan.name, plan.months + (plan.months === 1 ? ' month' : ' months'), rupees(plan.feePaise), rupees(plan.joiningFeePaise),
            plan.partialEligible ? 'Yes' : 'No', <Status value={plan.active ? 'Active' : 'Inactive'}/>,
            <button className="ow-text" onClick={() => showDialog({ kind: 'plan', row: plan })}>Edit plan</button>])}/></Panel>; break;
      case 'payments': content = <div className="ow-grid">
        <Panel title="Record payment"><div className="ow-filters"><input aria-label="Search members for payment" placeholder="Search name, ID or phone" value={search} onChange={e => updateSearch(e.target.value)}/><select aria-label="Find member for payment" defaultValue="" onChange={event => openMember(event.target.value, view === 'new' ? 'payment' : undefined)}>
          <option value="" disabled>Choose a member to record a payment</option>{rows.map(member =>
            <option key={member.id} value={member.id}>{member.name} · {member.number}</option>)}</select></div></Panel>
        <Panel title="Manual payment ledger">{paymentResults ? <>
          <PaymentsTable rows={paymentResults.rows} dialog={showDialog} run={run}/>
          {paymentResults.total > 25 && <div className="ow-actions ow-pad">
            <button className="ow-secondary" disabled={paymentPage === 1} onClick={() => setPaymentPage(paymentPage - 1)}>Previous payments</button>
            <span>Page {paymentPage} of {Math.ceil(paymentResults.total / 25)}</span>
            <button className="ow-secondary" disabled={paymentPage * 25 >= paymentResults.total} onClick={() => setPaymentPage(paymentPage + 1)}>Next payments</button>
          </div>}
        </> : <p className="ow-pad" role="status">Loading payments…</p>}</Panel></div>; break;
      case 'dues': content = overview && <Panel title="Outstanding balances"><Table headings={['Member', 'Plan', 'Total', 'Paid', 'Due']} empty="No outstanding dues." rows={overview.dues.map(item =>
        [item.id, <Person row={{ ...item, id: item.memberId }} open={openMember} />, item.planName, rupees(item.totalPaise), rupees(item.paidPaise), rupees(item.duePaise)])}/></Panel>; break;
      case 'expiring': content = overview && <Panel title={view === 'today' ? 'Expiring today' : 'Expiring in 7 days'}><Table headings={['Member', 'Plan', 'Expiry']} empty="No upcoming expiries." rows={overview.expiring.filter(item => view !== 'today' || item.membership.expiresOn === overview.today).map(item =>
        [item.id, <Person row={item} open={openMember} />, item.membership.planName, displayDate(item.membership.expiresOn)])}/></Panel>; break;
      case 'qr': content = <RegistrationQR settings={workspace.settings} go={go} tell={setNotice} run={run}/>; break;
      case 'member-portal': content = <PortalOwner api={api}/>; break;
      case 'finance': content = <Finance key={section} owner={owner} initialView={view} newExpense={intent === 'new'}/>; break;
      case 'attendance': content = <Attendance key={section} owner={owner} initialView={view}/>; break;
      case 'first-setup': content = <Checklist gymName={user.gymName} go={go}/>; break;
      case 'activity': content = <div className="ow-grid">
        <Panel title="Google Sheets synchronization" action={workspace.sync.status !== 'Not configured' && <button className="ow-secondary" onClick={() => run(async () => {
          const result = await api('/sync/retry', 'POST', {}); return 'Sync ' + result.status.toLowerCase() + '.';
        })}>Retry sync</button>}><div className="ow-kv"><span>Current status</span><Status value={workspace.sync.status}/></div>
        <div className="ow-kv"><span>Last successful sync</span><strong>{displayDate(workspace.sync.lastSyncAt)}</strong></div>
        <div className="ow-kv"><span>Last successful Form intake</span><strong>{displayDate(workspace.sync.lastIntakeAt)}</strong></div>
        {workspace.sync.error && <p className="ow-pad" role="status">{workspace.sync.error}</p>}
        {workspace.sync.intakeHealth?.error && <p className="ow-pad" role="status">{workspace.sync.intakeHealth.error}</p>}</Panel>
        <Panel title="Activity log"><Table headings={['Action', 'Role', 'Date']} empty="No actions recorded yet." rows={workspace.audit.map(item =>
          [item.id, item.action, item.role, displayDate(item.at)])}/></Panel></div>; break;
      case 'settings': content = <SettingsForm workspace={workspace} run={run} staff={staff} reloadStaff={reloadStaff}/>; break;
      default: content = user?.phase7 && phase7Sections.some(([key]) => key === screen)
        ? <Phase7Workspace key={screen} screen={screen} api={api} workspace={workspace} owner={owner}/> : user?.phase3 && owner ? <Phase3Screen key={section} section={screen} view={view} health={user.phase4}/> : null; break;
    }
  }
  return <div className="owner-shell">
    <aside id="gym-navigation" className={'ow-sidebar ' + (menu ? 'open' : '')}>
      <a className="ow-brand" href="#dashboard" onClick={event => { event.preventDefault(); go(owner ? 'dashboard' : 'members'); }}><span><Dumbbell size={21}/></span>
        <div><strong>Gym Operations</strong><small>Owner workspace</small></div></a>
      <div className="ow-gym"><span className="ow-avatar">{displayName(workspace?.settings.name || user.gymName)}</span>
        <div><strong>{workspace?.settings.name || user.gymName}</strong><small>{workspace?.settings.environment === 'staging' ? 'Staging workspace' : 'Gym workspace'}</small></div></div>
      <nav aria-label="Gym navigation">{navigationGroups.map(([name, keys]) => {
        const links = keys.map(key => entries.find(entry => entry[0] === key)).filter(Boolean);
        return links.length > 0 && <details open className="ow-nav-group" key={name}>
          <summary>{name}</summary>
          {links.map(([key, label, Icon]) => <a href={'#' + key} key={key} aria-current={screen === key && !row ? 'page' : undefined}
            onClick={event => { event.preventDefault(); go(key); }}><Icon size={17}/><span>{label}</span></a>)}
        </details>;
      })}</nav>
      <button className="ow-logout" onClick={async () => {
        try { await api('/logout', 'POST', {}); setUser(null); setWorkspace(null); setRow(null); setError(''); setNotice(''); }
        catch (problem) { setError(problem.message); }
      }}><LogOut size={17}/>Sign out</button>
    </aside>
    {menu && <button className="ow-nav-scrim" aria-label="Close navigation" onClick={() => setMenu(false)}/>}
    <main className="ow-main"><header className="ow-topbar">
      <div><button className="ow-icon ow-menu" aria-label="Toggle navigation" aria-expanded={menu} aria-controls="gym-navigation" onClick={() => setMenu(!menu)}><Menu size={22}/></button>
        <span>Workspace</span><ChevronRight size={15}/><strong>{title}</strong></div>
      <div className="ow-account"><span className="ow-avatar">{user.email.slice(0, 1).toUpperCase()}</span><span>{owner ? 'Gym Owner' : 'Gym Staff'}</span></div>
    </header><div className="ow-content" aria-busy={busy}>
      <div className="ow-title">{row && <button className="ow-icon" title="Back" aria-label="Back to members" onClick={() => go('members')}><ArrowLeft size={19}/></button>}
        <h1>{title}</h1>{screen === 'dashboard' && !row && <span className="ow-date"><ShieldCheck size={15}/>Owner access</span>}</div>
      {content || <p className="ow-pad" role="status">Loading workspace…</p>}
    </div></main>
    {dialog && <Modal key={dialog.kind + (dialog.row?.id ?? '')} definition={dialog} close={() => setDialog(null)} run={run} workspace={workspace} open={open} error={error} busy={busy}/>}
    {(notice || (error && !dialog)) && <div className={'ow-toast ' + (error && !dialog ? 'fail' : '')} role={error && !dialog ? 'alert' : 'status'}>
      {error && !dialog ? error : notice}<button className="ow-icon" aria-label="Dismiss" onClick={() => { setError(''); setNotice(''); }}><X size={16}/></button>
    </div>}
  </div>;
}
