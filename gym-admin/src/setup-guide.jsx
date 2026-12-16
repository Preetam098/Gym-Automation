import React, { useState } from 'react';
import { ArrowDown, ArrowRight, ClipboardList, Copy, FileSpreadsheet, GitFork, Mail, MessageCircle, ShieldCheck } from 'lucide-react';
import trackerHeaders from '../shared/tracker-headers.json';

const flow = [
  { title: 'Gym and members', detail: 'Submit enquiry or signup. Staff verify payments.', Icon: ClipboardList },
  { title: 'Google tracker', detail: 'Forms fill Enquiries and Signups. Staff use Payments.', Icon: FileSpreadsheet },
  { title: 'n8n automation', detail: 'Processes the tracker on a one-minute schedule.', Icon: GitFork },
];

export default function SetupGuide() {
  const [message, setMessage] = useState('');
  async function copyHeaders(tab, columns) {
    try {
      await navigator.clipboard.writeText(columns.join('\t'));
      setMessage(tab + ' headers copied. Paste into cell A1.');
    } catch {
      setMessage('Clipboard unavailable. Select the header text to copy it.');
    }
  }
  return <div className="content setup-page">
    <header className="intro">
      <div><h1>Client setup guide</h1><p>From the first call to a verified live workflow.</p></div>
      <a className="primary" href="#intake">Start client intake <ArrowRight size={16} /></a>
    </header>
    <section className="setup-flow workspace-panel" aria-labelledby="setup-flow-title">
      <h2 id="setup-flow-title">How the gym uses it</h2>
      <ol>{flow.map(({ title, detail, Icon }) => <li key={title}>
        <Icon size={20} aria-hidden="true" /><strong>{title}</strong><span>{detail}</span>
      </li>)}</ol>
      <div className="flow-output"><ArrowDown size={16} aria-hidden="true" />
        <div><Mail size={16} /> Daily owner email</div><div><MessageCircle size={16} /> Optional WhatsApp expiry reminder</div>
      </div>
    </section>
    <div className="setup-layout">
      <div className="setup-main"><section className="workspace-panel setup-steps" aria-labelledby="setup-steps-title">
        <h2 id="setup-steps-title">Setup checklist</h2>
        <ol>
          <li><h3>Collect the gym’s details</h3><p>Ask for the gym name, owner email, contact details, membership plans, durations and fees. Agree on the report hour in IST and whether WhatsApp reminders are included.</p></li>
          <li><h3>Create the client’s Google assets</h3><p>Use the client’s Google account to copy the tracker structure. Keep the Plans, Signups, Enquiries, Members, Payments and Notifications tabs and their headers. Add the client’s active plans before sharing the Signup Form.</p><p>Create or copy both Forms. Match the Signup Form’s plan choices to the Plans tab. In each Form, open Responses and link it to the client’s tracker. Use Signups for member signup and Enquiries for enquiries. Submit a sample response to confirm each destination.</p></li>
          <li><h3>Connect credentials in n8n</h3><p>Authorize Google Sheets OAuth2 and grant access to the tracker. If sending email, add SMTP and confirm its sender address. Copy the credential IDs and display names into Gym Admin. Keep passwords and tokens in n8n.</p></li>
          <li><h3>Save the setup and create the draft</h3><p>In Client intake, save the contact and open Complete setup. Enter the tracker URL and both full Form responder URLs ending in /viewform. Configure channels, save the gym and create a draft.</p></li>
          <li><h3>Test and publish</h3><p>Open the draft in n8n and run a dry test. Check that signup, enquiry and verified payment changes look right. Turn off dry run in Gym Settings, publish, and use Refresh status in Gym Admin. Verify one scheduled run, a Sheet update and the owner’s inbox before the handoff.</p></li>
          <li><h3>Hand over to the client</h3><p>Share the two responder links, the tracker with appropriate access, the report schedule, and who to contact for support. Show staff how to mark a payment verified, edit follow-up dates and record opt-outs. Remove test entries from the tracker and its Forms where applicable.</p></li>
        </ol>
      </section>
        <section className="workspace-panel setup-headers"><h2>Tracker headers</h2>
          <p>When starting with a blank Sheet, use these tab names and paste the headers into row 1. Form response tabs generate a timestamp and the question columns. Keep the same header order and add any workflow columns after them.</p>
          {Object.entries(trackerHeaders).map(([tab, columns]) => <details key={tab}>
            <summary>{tab}</summary><p>{columns.join(' · ')}</p>
            <button type="button" className="row-action" onClick={() => copyHeaders(tab, columns)}><Copy size={14} />Copy {tab} headers</button>
          </details>)}
          {message && <p role="status">{message}</p>}
        </section>
      </div>
      <aside className="setup-aside">
        <section className="workspace-panel"><h2>Give to the client</h2><ul>
          <li>Enquiry Form link to share with leads</li><li>Member Signup Form link to share with members</li>
          <li>Tracker access for the owner and staff</li><li>Agreed report and reminder times in IST</li>
          <li>Payment verification and opt-out instructions</li>
        </ul><p>Use Copy client handoff in the gym’s detail panel to copy its links and schedule.</p></section>
        <section className="workspace-panel"><h2>What runs automatically</h2><dl className="setup-dl">
          <dt>Tracker updates</dt><dd>n8n checks every minute while published. Form responses usually appear on the next run. Staff still enter and verify member payments.</dd>
          <dt>Daily owner email</dt><dd>One report per day on the first successful run at or after the configured IST hour. It covers expiries, balances, enquiries and collections.</dd>
          <dt>WhatsApp expiry reminders</dt><dd>When enabled, one reminder to each opted-in member two days before expiry, on the first eligible run at or after the configured IST hour. Provider acceptance is logged in Notifications.</dd>
          <dt>Service billing</dt><dd>Record payments in the panel. Overdue billing can pause automation. Payment can resume a workflow paused automatically for overdue billing.</dd>
        </dl></section>
        <section className="workspace-panel"><h2><ShieldCheck size={19} /> WhatsApp handoff</h2><p>Use the client’s Meta WhatsApp Business account. Register the sender number and have Meta approve a template with two positional body fields: member name and expiry date. Record consent and use an opted-in test recipient first.</p><p>In n8n create a WhatsApp API credential. In the gym’s Notifications settings enter its ID and name, the Meta Phone Number ID, template name, language and reminder hour. Turn on WhatsApp when the sender and template are ready.</p></section>
      </aside>
    </div>
  </div>;
}
