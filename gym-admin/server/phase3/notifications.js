import { dashboardScope, headOnly, memberHistory, memberOnly } from '../owner/scopes.js';
import { entitled, requireFeature } from '../phase4/policy.js';
import { randomUUID } from 'node:crypto';
import { HttpError } from '../n8n.js';
import { dateAfter, indexMemberships, termView } from '../owner/domain.js';
import { todayInIndia } from '../lifecycle.js';
import { cutoffAt, inr, ownerReport, reportLines, reportPdf } from './documents.js';
import { insertOnce } from './registry.js';

export const offsets = [-7, -3, -1, 0, 1, 3, 7];
export const variables = [
  'member_name', 'member_id', 'gym_name', 'plan_name', 'joining_date', 'expiry_date', 'days_remaining',
  'amount_paid', 'pending_amount', 'payment_mode', 'receipt_number', 'payment_link', 'gym_phone', 'report_summary', 'upi_id', 'days_absent', 'finance_message', 'portal_link',
];
export const captions = {
  trialUpcoming: 'Upcoming trial', trialEnding: 'Trial ending', trialCompleted: 'Trial completed',
  leadFollowup: 'Lead follow-up', membershipAnniversary: 'Membership anniversary', referralReward: 'Referral reward issued',
  couponExpiry: 'Coupon expiry', freezeConfirmed: 'Membership freeze confirmed', freezeEnding: 'Membership freeze ending',
  membershipResumed: 'Membership resumed', membershipWinback: 'Membership win-back',
  registration: 'New registration', activation: 'Membership activation', payment: 'Payment received',
  partial: 'Partial payment received', due: 'Pending payment', renewal: 'Renewal confirmation',
  expiry7: 'Expires in 7 days', expiry3: 'Expires in 3 days', expiry1: 'Expires in 1 day',
  expiryToday: 'Expires today', expired: 'Membership expired', followup3: 'Post-expiry follow-up (day 3)',
  followup7: 'Post-expiry follow-up (day 7)', birthday: 'Birthday wishes', inactive: 'Inactive member follow-up',
  portalAccess: 'Member portal access',
  memberCard: 'Digital membership card', financeDue:'Expense or salary due', financeBudget:'Expense budget alert', daily: 'Daily owner report', weekly: 'Weekly owner report', monthly: 'Monthly owner report',
};
const drafts = {
  registration: ['Registration received for {{plan_name}}. Your member ID is {{member_id}}.', 'Aapka {{plan_name}} registration mil gaya. Member ID {{member_id}} hai.'],
  activation: ['Your {{plan_name}} membership is active until {{expiry_date}}.', 'Aapki {{plan_name}} membership {{expiry_date}} tak active hai.'],
  payment: ['Payment of {{amount_paid}} received via {{payment_mode}}. Receipt {{receipt_number}}.', '{{payment_mode}} se {{amount_paid}} receive hue. Receipt {{receipt_number}}.'],
  partial: ['We received {{amount_paid}}. Your remaining balance is {{pending_amount}}. Receipt {{receipt_number}}.', '{{amount_paid}} receive hua. Baaki balance {{pending_amount}} hai. Receipt {{receipt_number}}.'],
  due: ['Your remaining balance is {{pending_amount}}. {{payment_link}} {{upi_id}}', 'Aapka baaki balance {{pending_amount}} hai. {{payment_link}} {{upi_id}}'],
  renewal: ['Your renewal is confirmed through {{expiry_date}}.', 'Aapka renewal {{expiry_date}} tak confirm hai.'],
  expired: ['Your membership expired on {{expiry_date}}. Contact {{gym_phone}} for renewal help.', 'Aapki membership {{expiry_date}} ko expire ho gayi. Renewal ke liye {{gym_phone}} par baat karein.'],
  birthday: ['Happy birthday from {{gym_name}}!', '{{gym_name}} ki taraf se happy birthday!'],
  inactive: ['We missed you at {{gym_name}}. It has been {{days_absent}} days since your last visit.', '{{gym_name}} mein aapko miss kiya. Aapki pichhli visit ko {{days_absent}} din ho gaye hain.'],
  financeDue:['{{finance_message}}','{{finance_message}}'], financeBudget:['{{finance_message}}','{{finance_message}}'],
  memberCard: ['Your digital membership card is attached.', 'Aapka digital membership card attached hai.'],
};
const expiryEvents = ['expiry7', 'expiry3', 'expiry1', 'expiryToday', 'expired', 'followup3', 'followup7'];
const marketing = new Set(['birthday', 'inactive', 'membershipAnniversary', 'membershipWinback']);
const ownerTasks = new Set(['leadFollowup', 'couponExpiry']);

export function defaultTemplate(event) {
  const owner = ['daily', 'weekly', 'monthly'].includes(event);
  const phase7Body = ['trialUpcoming','trialEnding','trialCompleted','leadFollowup','membershipAnniversary','referralReward','couponExpiry','freezeConfirmed','freezeEnding','membershipResumed','membershipWinback'].includes(event) ? [captions[event], captions[event]] : null;
  const bodies = drafts[event] || phase7Body || (owner ? ['{{report_summary}}', '{{report_summary}}']
    : expiryEvents.indexOf(event) > 4 ? [
      'Your membership expired on {{expiry_date}}. We can help with renewal at {{gym_phone}}.',
      'Aapki membership {{expiry_date}} ko expire hui thi. Renewal ke liye {{gym_phone}} par contact karein.',
    ] : ['Your membership ends on {{expiry_date}}.', 'Aapki membership {{expiry_date}} ko end hogi.']);
  return { event, subject: captions[event], english: 'Hello {{member_name}},\n' + bodies[0],
    hinglish: 'Namaste {{member_name}},\n' + bodies[1], draftLanguage: 'English',
    channels: { app: !marketing.has(event), smtp: !marketing.has(event) && !ownerTasks.has(event), whatsapp: !marketing.has(event) && !ownerTasks.has(event) },
    mapping: { name: '', language: 'en_US', parameters: [] } };
}

export function render(text, data) {
  return text.replace(/\{\{([a-z_]+)\}\}/g, (_match, key) => String(data[key] ?? ''));
}

const escapeHtml = text => String(text).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
export function brandedEmail(brand, text) {
  return '<!doctype html><html><body style="margin:0;background:#edf5ef;padding:20px;font-family:Arial,sans-serif">' +
    '<div style="max-width:600px;margin:auto;background:white;border-radius:14px;overflow:hidden">' +
    '<div style="padding:22px;background:#174933;color:white;font-weight:bold">' + escapeHtml(brand.name) + '</div>' +
    '<div style="padding:22px;color:#17362b;line-height:1.55;white-space:pre-line">' + escapeHtml(text) + '</div>' +
    '<div style="padding:18px;font-size:12px;color:#51665c">' + escapeHtml(brand.phone || '') + '</div></div></body></html>';
}

export const defaultReminders = { offsets, time: '09:00', dueEnabled: false, interval: 3, maximum: 3,
  daily: true, weekly: false, monthly: false };
const usableJobStates = ['Queued', 'Retry'];
const windowFor = 48 * 3600000;

function jobCandidates(state, settings, now, task) {
  const today = todayInIndia(now);
  const candidates = [];
  const members = new Map(state.members.filter(m => !m.archivedAt).map(m => [m.id, m]));
  const index = indexMemberships(state);
  const termsById = new Map(state.memberships.map(term => [term.id, term]));
  const push = (event, key, member, term, at, extra = {}) => candidates.push({
    event, sourceKey: key, memberId: member.id, membershipId: term?.id, at: new Date(at), ...extra,
  });
  if (task === 'events' || task === 'preview') {
    for (const member of members.values()) {
      const term = index.terms.get(member.id)?.[0];
      push('registration', member.id, member, term, member.createdAt);
      if (member.dob?.slice(5) === today.slice(5) && member.notificationPreferences?.promotional === true && member.notificationPreferences?.birthday !== false &&
          cutoffAt(today, settings.time) <= now) push('birthday', today + ':' + member.id, member, term, cutoffAt(today, settings.time));
    }
    for (const p of state.payments) {
      if (!p.verifiedAt || p.status !== 'Verified') continue;
      const member = members.get(p.memberId);
      const term = termsById.get(p.membershipId);
      if (member && term && !term.cancelledAt) {
        const settled = p.receiptFacts?.remainingPaise === 0;
        push(settled ? 'payment' : 'partial', p.id, member, term, p.verifiedAt, { paymentId: p.id });
      }
    }
  }
  for (const term of state.memberships) {
    const member = members.get(term.memberId);
    if (!member || term.cancelledAt) continue;
    const payments = index.payments.get(term.id) || [];
    const view = termView(term, state, today, payments);
    const later = hasRenewal(state, term, today, index);
    if (task === 'events' || task === 'preview') {
      const paid = payments.filter(p => p.status === 'Verified')
        .sort((a, b) => a.verifiedAt.localeCompare(b.verifiedAt));
      if (view.status === 'Active' || (term.renewal && ['Active', 'Scheduled'].includes(view.status))) {
        let cumulative = 0;
        const threshold = state.settings.partialAllowed && term.partialEligible
          ? Math.max(1, state.settings.minimumPartialPaise) : term.totalPaise;
        const qualifying = paid.find(row => (cumulative += row.amountPaise) >= threshold);
        if (qualifying) {
          const start = cutoffAt(term.startsOn, '00:00');
          const eventAt = term.renewal ? new Date(qualifying.verifiedAt) : new Date(Math.max(start, Date.parse(qualifying.verifiedAt)));
          push(term.renewal ? 'renewal' : 'activation', term.id, member, term, eventAt);
        }
      }
    }
    if ((task === 'expiry' || task === 'preview') && view.status !== 'Frozen' && !later && view.paidPaise > 0) {
      for (const offset of settings.offsets) {
        const target = dateAfter(term.expiresOn, offset);
        if (target < today || (task !== 'preview' && target !== today)) continue;
        push(expiryEvents[offsets.indexOf(offset)], term.id + ':' + offset, member, term, cutoffAt(target, settings.time),
          { expectedExpiry: term.expiresOn, dueOn: target });
      }
    }
    if ((task === 'dues' || task === 'preview') && settings.dueEnabled && view.duePaise > 0) {
      const start = todayInIndia(new Date(term.createdAt));
      for (let n = 1; n <= settings.maximum; n++) {
        const target = dateAfter(start, n * settings.interval);
        if (target < today || (task !== 'preview' && target !== today)) continue;
        push('due', member.id + ':' + target, member, term, cutoffAt(target, settings.time), { dueOn: target });
      }
    }
  }
  return candidates.filter(job => Number.isFinite(+job.at) && (task === 'preview' || (+job.at <= +now && +job.at >= +now - windowFor)));
}

function templateVariables(state, member, term, payment, receipt, report, upi, paymentLink, today, brand) {
  const view = term && termView(term, state, today);
  const days = term ? Math.round((Date.parse(term.expiresOn) - Date.parse(today)) / 86400000) : '';
  return { member_name: member?.name || 'Gym owner', member_id: member?.number, gym_name: brand.name,
    plan_name: term?.planName, joining_date: term?.startsOn, expiry_date: term?.expiresOn, days_remaining: days,
    amount_paid: inr(payment?.amountPaise ?? view?.paidPaise ?? 0), pending_amount: inr(view?.duePaise ?? 0),
    payment_mode: payment?.method, receipt_number: receipt?.number, payment_link: paymentLink || '', gym_phone: brand.phone,
    upi_id: upi ? 'Direct UPI: ' + upi : '', report_summary: report ? reportLines(report).map(([key, val]) => key + ': ' + val).join('\n') : '' };
}

function hasRenewal(state, term, today, index) {
  const terms = index ? index.terms.get(term.memberId) || [] : state.memberships;
  return terms.some(row => {
    if (row.memberId !== term.memberId || row.startsOn <= term.startsOn || row.cancelledAt) return false;
    const view = termView(row, state, today, index ? index.payments.get(row.id) || [] : undefined);
    return view.paymentStatus === 'Paid' || ['Active', 'Scheduled'].includes(view.status);
  });
}

export function notificationEngine({ c, store, registry, providers, receipts, attendance, finance }) {
  let canDeliver;
  async function preferences(gymId) {
    return { ...defaultReminders, ...(await c.preferences.findOne({ _id: gymId }))?.reminders };
  }
  async function template(gymId, event) {
    return { ...defaultTemplate(event), ...(await c.templates.findOne({ gymId, event }))?.template };
  }
  async function enqueue(gymId, candidate, now, override) {
    const rule = override || await template(gymId, candidate.event);
    let added = 0;
    for (const [channel, enabled] of Object.entries(rule.channels)) {
      if (!enabled) continue;
      if (await insertOnce(c.jobs, { gymId, key: candidate.event + ':' + candidate.sourceKey + ':' + channel },
        { ...candidate, channel, status: 'Queued', attempts: 0, readyAt: candidate.at, createdAt: now, updatedAt: now })) added++;
    }
    return added;
  }
  async function generate(gymId, task, dryRun, now = new Date()) {
    const state = await store.load(gymId, dashboardScope);
    const settings = await preferences(gymId);
    const list = jobCandidates(state, settings, now, task);
    if (task === 'preview') {
      const members = new Map(state.members.map(member => [member.id, member]));
      const terms = new Map(state.memberships.map(term => [term.id, term]));
      return list.sort((a, b) => a.at - b.at).slice(0, 100).map(job => {
        const member = members.get(job.memberId);
        const term = terms.get(job.membershipId);
        return { ...job, memberName: member?.name, memberNumber: member?.number,
          expiry: term?.expiresOn, whatsAppOptIn: Boolean(member?.consent) };
      });
    }
    if (dryRun) return list.sort((a, b) => a.at - b.at).slice(0, 100);
    let added = 0;
    for (const job of list) {
      if (job.event === 'due') {
        const previous = await c.jobs.distinct('sourceKey', { gymId, event: 'due', membershipId: job.membershipId });
        if (previous.length >= settings.maximum && !previous.includes(job.sourceKey)) continue;
      }
      added += await enqueue(gymId, job, now);
    }
    return { eligible: list.length, queued: added };
  }
  async function report(gymId, period, dryRun, now = new Date(), {financeSchedule=false}={}) {
    const state = await store.load(gymId, dashboardScope);
    const gym = await store.gym(gymId);
    const brand = { name: state.settings.name || gym?.name, address: state.settings.address, phone: state.settings.contactNumber, logo: state.settings.logo };
    const result = await ownerReport(c, gymId, state, period, now, brand, attendance, finance);
    if (dryRun) return result;
    if ((!(await preferences(gymId))[period] && !financeSchedule) || now - new Date(result.end) > windowFor) return { skipped: true };
    const query = { gymId, key: result.key };
    await insertOnce(c.reports, query, { ...result, createdAt: now });
    await enqueue(gymId, { event: period, sourceKey: result.key, at: new Date(result.end), reportKey: result.key }, now);
    return { key: result.key };
  }
  async function deliver(gymId, job, now) {
    const scope = job.memberId ? memberHistory(job.memberId) : headOnly;
    const state = await store.load(gymId, scope);
    const gym = await store.gym(gymId);
    if (!gym) return { status: 'Skipped', reason: 'Gym is suspended.' };
    const feature={smtp:'email',whatsapp:'whatsapp'}[job.channel];
    if(feature&&!entitled(gym,feature)) return {status:'Skipped',reason:'Channel is unavailable on this gym subscription.'};
    const rule = await template(gymId, job.event);
    if(job.event==='financeDue'&&(!finance||!await finance.stillDue(gymId,job)))return {status:'Skipped',reason:'The expense was settled or is unavailable.'};
    if(job.event==='inactive'&&(!attendance||!await attendance.followupCurrent(gymId,job,now))){
      return {status:'Skipped',reason:'Attendance resumed or follow-up is unavailable.'};
    }
    if (!rule.channels[job.channel]) return { status: 'Skipped', reason: 'Event channel is disabled.' };
    const member = state.members?.find(row => row.id === job.memberId);
    const term = state.memberships?.find(row => row.id === job.membershipId);
    const payment = state.payments?.find(row => row.id === job.paymentId);
    const today = todayInIndia(now);
    if ((job.memberId && (!member || member.archivedAt)) || (job.membershipId && (!term || term.cancelledAt))) {
      return { status: 'Skipped', reason: 'Member or membership is no longer eligible.' };
    }
    if (job.paymentId && payment?.status !== 'Verified') return { status: 'Skipped', reason: 'Payment is no longer verified.' };
    if (job.dueOn && job.dueOn !== today) return { status: 'Skipped', reason: 'Reminder date has passed.' };
    const currentTerm = term && termView(term, state, today);
    if (job.event === 'due' && !currentTerm?.duePaise) return { status: 'Skipped', reason: 'Payment balance is settled.' };
    if (job.event === 'activation' && currentTerm?.status !== 'Active') return { status: 'Skipped', reason: 'Membership is no longer active.' };
    if (job.event === 'renewal' && !['Active', 'Scheduled'].includes(currentTerm?.status)) {
      return { status: 'Skipped', reason: 'Renewal is no longer eligible.' };
    }
    if (canDeliver && !await canDeliver(gymId, job)) return { status: 'Skipped', reason: 'The event is no longer eligible.' };
    if (job.expectedExpiry && (currentTerm?.status === 'Frozen' || term?.expiresOn !== job.expectedExpiry || !currentTerm?.paidPaise ||
      hasRenewal(state, term, today))) {
      return { status: 'Skipped', reason: 'Membership was renewed or changed.' };
    }
    const prefs = member?.notificationPreferences ?? {};
    if (member && ((job.channel === 'whatsapp' && (!member.consent || prefs.whatsapp === false)) ||
      (job.channel === 'smtp' && prefs.email === false) || (marketing.has(job.event) && (prefs.promotional !== true || job.event === 'birthday' && prefs.birthday === false)))) {
      return { status: 'Skipped', reason: 'Recipient consent or preferences exclude this message.' };
    }
    const recipient = job.channel === 'whatsapp' ? (member?.phone || state.settings.contactNumber || gym.phone)
      : (member?.email || (!member && (state.settings.email || gym.ownerEmail)));
    const brand = { name: state.settings.name || gym.name, phone: state.settings.contactNumber || gym.phone };
    const savedReport = job.reportKey ? await c.reports.findOne({ gymId, key: job.reportKey }) : null;
    const receipt = payment?.receiptFacts && (await receipts.materialize(gymId, state, payment));
    const upi = job.event === 'due' ? await c.configs.findOne({ gymId, provider: 'upi', enabled: true }) : null;
    const link = job.event === 'due' && await c.intents.findOne({ gymId, membershipId: term.id,
      status: 'Awaiting payment', amountPaise: currentTerm.duePaise, link: { $exists: true } });
    const values = templateVariables(state, member, term, payment, receipt, savedReport, upi?.configuration.upiId, link?.link, today, brand);
    values.days_absent=job.daysAbsent;
    values.finance_message=job.financeMessage;
    const text = render(rule.draftLanguage === 'Hinglish' ? rule.hinglish : rule.english, values);
    if(job.event==='memberCard'&&job.channel==='app')return {status:'Skipped',reason:'Membership card delivery requires an external channel.'};
    if (job.channel === 'app') return { status: 'Delivered', message: text, recipientName: member?.name || 'Gym owner', sentAt: now };
    let integration;
    try { integration = await registry.internal(gymId, job.channel); }
    catch { return { status: 'Skipped', reason: 'Provider credentials could not be opened.' }; }
    if (!integration?.enabled) return { status: 'Skipped', reason: integration ? 'Provider is disabled.' : 'Provider credentials are missing.' };
    if (!job.approvedReplay && +job.at < +integration.enabledAt) return { status: 'Skipped', reason: 'Event predates channel activation.' };
    if (!recipient || (job.channel === 'whatsapp' && !/^\+?[1-9]\d{7,14}$/.test(recipient))) {
      return { status: 'Skipped', reason: 'Recipient contact details are unavailable or invalid.' };
    }
    let approved;
    if (job.channel === 'whatsapp') {
      approved = integration.templates?.find(row => row.name === rule.mapping.name && row.language === rule.mapping.language &&
        row.status === 'APPROVED' && (!['MARKETING'].includes(row.category) || prefs.promotional === true));
      if (!approved || approved.unsupported || rule.mapping.parameters.length !== approved.parameters ||
        (approved.document && !receipt && !savedReport && job.event!=='memberCard') || (job.event==='memberCard'&&!approved.document)) return { status: 'Skipped', reason: 'Approved template mapping, media or consent is missing.' };
    }
    let pdf;
    let filename;
    if ((receipt || savedReport) && (job.channel === 'smtp' || approved?.document)) {
      pdf = receipt ? (await receipts.get(gymId, receipt.number)).buffer : await reportPdf(savedReport);
      filename = (receipt?.number || savedReport.key.replace(':', '-')) + '.pdf';
    }
    if(job.event==='memberCard') {
      pdf=await attendance?.cardDocument(gymId,job.memberId,job.cardHash);
      if(!pdf)return {status:'Skipped',reason:'Membership QR changed or was revoked.'};
      filename='membership-card.pdf';
    }
    if(job.event==='inactive'&&!await attendance.followupCurrent(gymId,job,now)){
      return {status:'Skipped',reason:'Attendance resumed or follow-up is unavailable.'};
    }
    if (canDeliver && !await canDeliver(gymId, job)) return { status: 'Skipped', reason: 'The event changed before delivery.' };
    const latest = await store.load(gymId, scope);
    const latestProvider = await c.configs.findOne({ gymId, provider: job.channel },
      { projection: { enabled: 1, revision: 1 } });
    if (!latestProvider?.enabled || latestProvider.revision !== integration.revision) {
      return { status: 'Skipped', reason: 'Provider configuration changed before dispatch.' };
    }
    if (member) {
      const current = latest.members.find(row => row.id === member.id);
      const preferences = current?.notificationPreferences;
      if (!current || current.archivedAt ||
          (job.channel === 'whatsapp' && (!current.consent || preferences?.whatsapp === false || current.phone !== member.phone)) ||
          (job.channel === 'smtp' && (preferences?.email === false || current.email !== member.email)) ||
          (marketing.has(job.event) && (preferences?.promotional !== true || job.event === 'birthday' && preferences?.birthday === false))) {
        return { status: 'Skipped', reason: 'Recipient consent, preferences or contact changed before dispatch.' };
      }
      const newest = latest.memberships.find(row => row.id === job.membershipId);
      if ((job.membershipId && (!newest || newest.cancelledAt)) ||
          (job.expectedExpiry && (termView(newest, latest, today).status === 'Frozen' || newest.expiresOn !== job.expectedExpiry || hasRenewal(latest, newest, today))) ||
          (job.event === 'due' && !termView(newest, latest, today).duePaise) ||
          (job.paymentId && latest.payments.find(row => row.id === job.paymentId)?.status !== 'Verified')) {
        return { status: 'Skipped', reason: 'Membership or payment changed before dispatch.' };
      }
    }
    const outgoing = await providers.send(job.channel, integration.config, {
      to: recipient, subject: rule.subject, text, html: brandedEmail(brand, text), pdf, filename,
      template: rule.mapping.name, language: rule.mapping.language, document: approved?.document,
      parameters: rule.mapping.parameters.map(key => String(key === 'report_summary' && savedReport
        ? 'Members ' + savedReport.data.totalMembers + ', active ' + savedReport.data.active +
          ', collection ' + inr(savedReport.data.collectionPaise) + ', net ' + inr(savedReport.data.netPaise) +
          ', dues ' + inr(savedReport.data.duePaise) + (savedReport.data.attendanceUniqueVisitors === undefined ? '' : ', attendance ' + savedReport.data.attendanceUniqueVisitors + ' visitors, ' + savedReport.data.attendanceCheckIns + ' check-ins, ' + savedReport.data.attendanceCheckOuts + ' check-outs, ' + savedReport.data.attendanceInsideAtCutoff + ' inside at cutoff, ' + savedReport.data.averageVerifiedWorkoutMinutes + ' average verified minutes, peak ' + savedReport.data.peakAttendanceHour + ', ' + savedReport.data.newlyInactiveMembers + ' newly inactive') + (savedReport.data.totalBusinessCollectionPaise===undefined?'':', collections '+inr(savedReport.data.totalBusinessCollectionPaise)+', refunds '+inr(savedReport.data.allBusinessRefundsPaise)+', paid expenses '+inr(savedReport.data.paidExpensesPaise)+', cash flow '+inr(savedReport.data.gymNetCashFlowPaise)+', expense dues '+inr(savedReport.data.pendingExpensePaymentsPaise)+', expected cash '+inr(savedReport.data.expectedCashBalancePaise))
        : values[key] || '-').replace(/\s+/g, ' ').trim()),
    });
    return { status: 'Sent', providerId: outgoing.providerId, sentAt: now,
      recipientName: member?.name || 'Gym owner', simulated: integration.config.adapter === 'mock' };
  }

  async function dispatch(gymId, dryRun, { retry = false, now = new Date() } = {}) {
    const query = { gymId, status: retry ? 'Retry' : { $in: usableJobStates }, readyAt: { $lte: now } };
    if (dryRun) return { eligible: await c.jobs.countDocuments(query) };
    await c.jobs.updateMany({ gymId, status: 'Sending', leaseUntil: { $lt: now } },
      { $set: { status: 'Unknown', reason: 'Worker stopped before confirming provider outcome.', updatedAt: now } });
    const summary = {};
    for (let i = 0; i < 30; i++) {
      const lease = randomUUID();
      const job = await c.jobs.findOneAndUpdate(query, { $set: { status: 'Sending', lease, updatedAt: now,
        leaseUntil: new Date(+now + 120000) }, $inc: { attempts: 1 } }, { returnDocument: 'after', sort: { readyAt: 1 } });
      if (!job) break;
      let outcome;
      try { outcome = await deliver(gymId, job, now); }
      catch (error) {
        const disposition = error.disposition;
        const reschedule = disposition === 'retry' && job.attempts < 5;
        outcome = { status: reschedule ? 'Retry' : disposition === 'unknown' ? 'Unknown' : 'Failed',
          reason: error instanceof HttpError ? error.message : 'Notification could not be prepared or sent.',
          ...(reschedule ? { readyAt: new Date(+now + Math.min(3600000, 30000 * 2 ** job.attempts)) } : {}) };
      }
      await c.jobs.updateOne({ _id: job._id, gymId, lease, status: 'Sending' },
        { $set: { ...outcome, updatedAt: now },
          $unset: { lease: 1, leaseUntil: 1, approvedReplay: 1, ...(!outcome.reason && { reason: 1 }) } });
      await c.logs.insertOne({ gymId, action: 'Notification attempt', channel: job.channel, status: outcome.status,
        jobId: job._id, attempt: job.attempts, at: now });
      summary[outcome.status] = (summary[outcome.status] || 0) + 1;
    }
    return summary;
  }
  async function statusEvents(gymId) {
    const events = await c.events.find({ gymId, provider: 'whatsapp', appliedAt: { $exists: false } }).sort({ receivedAt: 1 }).limit(100).toArray();
    const rank = ['Unknown', 'Sent', 'Failed', 'Delivered', 'Read'];
    for (const event of events) {
      const query = { gymId, channel: 'whatsapp', providerId: event.providerId };
      const job = await c.jobs.findOne(query);
      if (!job) continue;
      if (rank.indexOf(event.status) >= rank.indexOf(job.status)) {
        const fields = { status: event.status, updatedAt: event.receivedAt };
        await c.jobs.updateOne({ ...query, status: job.status }, event.status === 'Failed'
          ? { $set: { ...fields, reason: 'Meta reported delivery failure.' } }
          : { $set: fields, $unset: { reason: 1 } });
      }
      await c.events.updateOne({ _id: event._id }, { $set: { appliedAt: new Date() } });
    }
  }

  async function invitationEmail(gymId, to, url, kind) {
    const gym=await store.gym(gymId);
    if(!gym) throw new HttpError(409,'Gym workspace is unavailable.');
    requireFeature(gym,'email');
    const channel=await registry.internal(gymId,'smtp');
    if(!channel?.enabled) throw new HttpError(409,'Enable a verified SMTP relay or copy the link manually.');
    const subject=kind==='reset'?'Reset your gym owner password':'Activate your gym owner account';
    await providers.send('smtp',channel.config,{to,subject,text:subject+' using this single-use link within 30 minutes: '+url});
    return {simulated:channel.config.adapter==='mock'};
  }

  async function memberInvitation(gymId, memberId, channel, url, kind) {
    const gym=await store.gym(gymId);
    if(!gym)throw new HttpError(409,'Gym workspace is unavailable.');
    requireFeature(gym,channel==='smtp'?'email':'whatsapp');
    const state=await store.load(gymId,memberOnly(memberId));
    const member=state.members.find(row=>row.id===memberId&&!row.archivedAt);
    const prefs=member?.notificationPreferences||{};
    if(!member || (channel==='smtp' ? !member.email||prefs.email===false : !member.phone||!member.consent||prefs.whatsapp===false)) {
      throw new HttpError(409,'Recipient contact or channel consent is unavailable.');
    }
    const integration=await registry.internal(gymId,channel);
    if(!integration?.enabled)throw new HttpError(409,'Enable and verify the delivery integration first.');
    const subject=kind==='reset'?'Reset your member portal password':'Activate your member portal account';
    if(channel==='smtp'){
      await providers.send(channel,integration.config,{to:member.email,subject,text:subject+' using this single-use link within 30 minutes: '+url});
    }else{
      const {mapping}=await template(gymId,'portalAccess');
      const approved=integration.templates?.find(row=>row.name===mapping.name&&row.language===mapping.language&&
        row.status==='APPROVED'&&row.category==='UTILITY'&&row.parameters===1&&!row.document&&!row.unsupported);
      if(!approved||mapping.parameters.length!==1||mapping.parameters[0]!=='portal_link'){
        throw new HttpError(409,'Map an approved utility template with one portal_link parameter.');
      }
      await providers.send(channel,integration.config,{to:member.phone,template:approved.name,language:approved.language,parameters:[url]});
    }
    return {simulated:integration.config.adapter==='mock'};
  }

  async function queueCard(gymId,card,cardHash,at) {
    if(!attendance)return 0;
    const gym=await store.gym(gymId);
    if(!entitled(gym,'attendance'))return 0;
    const state=await store.load(gymId, memberOnly(card.memberId));
    const member=state.members.find(row=>row.id===card.memberId&&!row.archivedAt);
    if(!member)return 0;
    const rule=await template(gymId,'memberCard');
    const prefs=member.notificationPreferences||{};
    const [smtp,whatsapp]=await Promise.all([registry.internal(gymId,'smtp'),registry.internal(gymId,'whatsapp')]);
    const channels={app:false,
      smtp:Boolean(rule.channels.smtp&&entitled(gym,'email')&&smtp?.enabled&&member.email&&prefs.email!==false),
      whatsapp:Boolean(rule.channels.whatsapp&&entitled(gym,'whatsapp')&&whatsapp?.enabled&&member.consent&&prefs.whatsapp!==false&&
        whatsapp.templates?.some(row=>row.name===rule.mapping.name&&row.language===rule.mapping.language&&row.status==='APPROVED'&&row.document)),
    };
    return enqueue(gymId,{event:'memberCard',sourceKey:card.memberId+':'+cardHash,at,memberId:card.memberId,cardHash},at,{...rule,channels});
  }

  async function jobStates(gymId,event) {
    const rows=await c.jobs.aggregate([{$match:{gymId,event}},{$sort:{updatedAt:-1}},{$group:{_id:'$sourceKey',status:{$first:'$status'},at:{$first:'$updatedAt'}}}]).toArray();
    return new Map(rows.map(row=>[row._id,{status:row.status,at:row.at}]));
  }

  return {
    bindRetention(check) { canDeliver = check; },
    campaigns(gymId, events) {
      return c.jobs.find({ gymId, event: { $in: events } },
        { projection: { event: 1, channel: 1, status: 1, createdAt: 1, updatedAt: 1 } }).sort({ createdAt: -1 }).limit(100).toArray();
    },
    preferences, template, generate, report, enqueue, dispatch, statusEvents, templateVariables, invitationEmail,memberInvitation,queueCard,jobStates,
    async hasJob(gymId,event,sourceKey,statuses) {return Boolean(await c.jobs.findOne({gymId,event,sourceKey,...(statuses?{status:{$in:statuses}}:{})},{projection:{_id:1}}));},
    async retry(gymId, id, acknowledge) {
      if (!acknowledge) throw new HttpError(400, 'Confirm the prior delivery outcome before retrying.');
      const result = await c.jobs.updateOne({ _id: id, gymId, status: { $in: ['Failed', 'Skipped', 'Unknown'] }, attempts: { $lt: 5 } },
        { $set: { status: 'Retry', readyAt: new Date(), approvedReplay: true } });
      if (!result.matchedCount) throw new HttpError(409, 'Only eligible failed, skipped or uncertain jobs can be retried.');
    },
  };
}
