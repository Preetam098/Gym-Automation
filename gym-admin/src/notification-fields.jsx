import React from 'react';
import { Mail, MessageCircle } from 'lucide-react';

export const notificationDefaults = {
  emailEnabled: true, whatsappEnabled: false, whatsappCredentialId: '', whatsappCredentialName: '',
  whatsappPhoneNumberId: '', whatsappTemplate: '', whatsappLanguage: 'en_US', whatsappHour: 9,
};

export function ChannelStates({ gym }) {
  const sends = gym.state === 'Published';
  const configuredState = gym.state === 'Suspended' ? 'Paused' : gym.state === 'Published (dry run)' ? 'Dry run'
    : gym.state === 'Not set up' ? 'Setup needed' : 'Configured';
  return <div className="channel-states" aria-label="Notification channels">
    {[['Email', gym.channels?.email ?? gym.emailEnabled !== false, Mail],
      ['WhatsApp', gym.channels?.whatsapp ?? gym.whatsappEnabled === true, MessageCircle]].map(([name, enabled, Icon]) =>
      <span key={name} className={sends && enabled && gym.channels ? 'channel-on' : ''}>
        <Icon size={14} aria-hidden="true" />{name} <b>{!enabled ? 'Off' : sends && !gym.channels ? 'Check status' : sends ? 'On' : configuredState}</b>
      </span>)}
  </div>;
}

function Toggle({ enabled, label, detail, onChange, disabled }) {
  return <label className="channel-toggle">
    <span><strong>{label}</strong><small>{detail}</small></span>
    <input type="checkbox" role="switch" checked={enabled} onChange={event => onChange(event.target.checked)} disabled={disabled} />
  </label>;
}

export function NotificationFields({ form, setForm, input, time, disabled, lockedSmtp, emailCredentialsRequired = true }) {
  const set = (key, value) => setForm(previous => ({ ...previous, [key]: value }));
  return <>
    <Toggle enabled={form.emailEnabled} label="Daily email reports" detail="Send the owner one daily summary." disabled={disabled} onChange={value => set('emailEnabled', value)} />
    <div className="form-grid">
      {input('Report sender email', 'fromEmail', { type: 'email', required: form.emailEnabled && emailCredentialsRequired })}
      <label className="field"><span>Daily report time (IST)</span>
        <select name="reportHour" value={form.reportHour} disabled={disabled} onChange={event => set('reportHour', Number(event.target.value))}>
          {Array.from({ length: 24 }, (_, hour) => <option key={hour} value={hour}>{time(hour)}</option>)}
        </select>
      </label>
      {input('SMTP credential ID', 'smtpCredentialId', { required: form.emailEnabled && emailCredentialsRequired, disabled: disabled || lockedSmtp })}
      {input('SMTP credential name', 'smtpCredentialName', { required: form.emailEnabled && emailCredentialsRequired, disabled: disabled || lockedSmtp })}
    </div>
    <Toggle enabled={form.whatsappEnabled} label="WhatsApp expiry reminders" detail="Send an approved template to opted-in members two days before expiry." disabled={disabled} onChange={value => set('whatsappEnabled', value)} />
    {form.whatsappEnabled && <div className="form-grid">
      {input('WhatsApp credential ID', 'whatsappCredentialId', { required: true })}
      {input('WhatsApp credential name', 'whatsappCredentialName', { required: true })}
      {input('Meta Phone Number ID', 'whatsappPhoneNumberId', { required: true, placeholder: 'Numeric ID from Meta' })}
      {input('Approved template name', 'whatsappTemplate', { required: true, placeholder: 'membership_expiry' })}
      {input('Template language', 'whatsappLanguage', { required: true, placeholder: 'en_US' })}
      <label className="field"><span>WhatsApp reminder time (IST)</span>
        <select name="whatsappHour" value={form.whatsappHour} disabled={disabled} onChange={event => set('whatsappHour', Number(event.target.value))}>
          {Array.from({ length: 24 }, (_, hour) => <option key={hour} value={hour}>{time(hour)}</option>)}
        </select>
      </label>
    </div>}
  </>;
}
