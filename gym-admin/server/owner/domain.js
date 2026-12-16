import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { HttpError } from '../n8n.js';
import { todayInIndia } from '../lifecycle.js';

const text = n => z.string().trim().max(n);
const opt = n => text(n).optional().default('');
const money = z.int().min(0).max(1000000000);
const date = z.iso.date().refine(value => value >= '2000-01-01' && value <= '2099-12-31');
const email = z.union([z.email().max(254), z.literal('')]);
const name = text(120).refine(value => /\p{L}/u.test(value) && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value));
const requestId = text(200).min(8);
const profile = {
  name, phone: text(40), email: email.optional().default(''), gender: opt(60),
  dob: z.union([date, z.literal('')]).optional().default(''), address: opt(500),
  emergencyContact: opt(100), notes: opt(1000), consent: z.boolean(),
};
export const schemas = {
  profile: z.strictObject(profile),
  admission: z.strictObject({ ...profile, planId: text(140).min(1), joiningDate: date, terms: z.literal(true), requestId }),
  plan: z.strictObject({ name, months: z.int().min(1).max(60), feePaise: money.min(1), joiningFeePaise: money,
    active: z.boolean(), partialEligible: z.boolean() }),
  renewal: z.strictObject({ planId: text(80).min(1), joiningDate: date, requestId }),
  payment: z.strictObject({ membershipId: text(80).min(1), amountPaise: money.min(1),
    method: z.enum(['Cash', 'UPI']), date, reference: text(120).min(1), notes: opt(500), requestId }),
  settings: z.strictObject({
    name, logo: opt(500000), ownerName: opt(120), contactNumber: opt(32), email, address: opt(500),
    partialAllowed: z.boolean(), minimumPartialPaise: money, registrationUrl: opt(500),
    defaultPlanId: opt(80), reportTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
  }),
  enquiry: z.strictObject({ name, phone: text(40), date, plan: opt(120), notes: opt(500), consent: z.boolean(), requestId }),
  enquiryStatus: z.strictObject({ status: z.enum(['New', 'Contacted', 'Closed']) }),
};

export function parse(schema, value) {
  const result = schema.safeParse(value);
  if (!result.success) {
    const field = result.error.issues[0].path.join('.');
    throw new HttpError(400, field ? 'Check the ' + field + ' field.' : 'Invalid input.');
  }
  return result.data;
}

export const normalized = value => value.trim().toLowerCase().replace(/[-\s]+/g, ' ');
const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const unchanged = value => ({ unchanged: true, value });
export const value = value => ({ value });
export const nowIso = () => new Date().toISOString();

export function normalizePhone(input) {
  const match = /^(?:\+91|0091|91|0)?([6-9]\d{9})$/.exec(input.replace(/[ ()-]/g, ''));
  if (!match) throw new HttpError(400, 'Enter a valid Indian mobile number.');
  return '+91' + match[1];
}

export function dateAfter(date, days) {
  const instant = new Date(date + 'T00:00:00Z');
  instant.setUTCDate(instant.getUTCDate() + days);
  return instant.toISOString().slice(0, 10);
}

export function addMonths(date, months) {
  const [year, month, day] = date.split('-').map(Number);
  const last = new Date(Date.UTC(year, month + months, 0)).getUTCDate();
  const end = new Date(Date.UTC(year, month - 1 + months, Math.min(day, last))).toISOString().slice(0, 10);
  if (end > '2099-12-31') throw new HttpError(400, 'Membership expiry exceeds the supported date range.');
  return end;
}

export function getRecord(items, id) {
  const item = items.find(item => item.id === id);
  if (!item) throw new HttpError(404, 'Record not found.');
  return item;
}

function profileFields(input, now) {
  if (input.dob && input.dob > todayInIndia(now)) throw new HttpError(400, 'Date of birth cannot be in the future.');
  return {
    name: input.name, phone: normalizePhone(input.phone), email: input.email.toLowerCase(),
    gender: input.gender, dob: input.dob, address: input.address, notes: input.notes,
    emergencyContact: input.emergencyContact, consent: input.consent,
  };
}

export function audit(state, actor, action, id, now) {
  state.audit.push({ id: randomUUID(), actor: actor.id, role: actor.role, action, recordId: id, at: now.toISOString() });
}

export function queueSync(state, now) {
  state.sync.desired++;
  state.sync.status = 'Pending';
  state.sync.retryAt = now.toISOString();
  state.sync.attempts = 0;
}

export function registerPlan(state, input, actor, now, planId) {
  const plan = planId ? getRecord(state.plans, planId) : { id: randomUUID(), createdAt: now.toISOString() };
  if (state.plans.some(row => row.id !== plan.id && normalized(row.name) === normalized(input.name))) {
    throw new HttpError(409, 'A plan with this name already exists.');
  }
  Object.assign(plan, input, { updatedAt: now.toISOString() });
  if (!planId) state.plans.push(plan);
  if (!plan.active && state.settings.defaultPlanId === plan.id) state.settings.defaultPlanId = '';
  queueSync(state, now);
  audit(state, actor, planId ? 'Plan updated' : 'Plan created', plan.id, now);
  return value(plan);
}

function selectedPlan(state, key, source) {
  const plan = source === 'Google Form'
    ? state.plans.find(row => normalized(row.name) === normalized(key))
    : state.plans.find(row => row.id === key);
  if (!plan?.active) throw new HttpError(409, 'Choose an active membership plan.');
  return plan;
}

function createTerm(state, member, plan, start, actor, now, renewal, key, signature) {
  const term = {
    id: randomUUID(), memberId: member.id, planId: plan.id, planName: plan.name,
    months: plan.months, feePaise: plan.feePaise, joiningFeePaise: renewal ? 0 : plan.joiningFeePaise,
    partialEligible: plan.partialEligible, startsOn: start, expiresOn: addMonths(start, plan.months),
    createdAt: now.toISOString(), updatedAt: now.toISOString(), renewal, requestId: key, requestHash: signature,
  };
  term.totalPaise = term.feePaise + term.joiningFeePaise;
  state.memberships.push(term);
  audit(state, actor, renewal ? 'Membership renewed' : 'Membership created', term.id, now);
  return term;
}

function saveOutcome(state, key, hash, outcome) {
  state.intake.push({ key, hash, outcome });
  return value(outcome);
}

export function admit(state, input, actor, now, { source, originAt } = {}) {
  const key = source + ':' + input.requestId;
  const signature = fingerprint(input);
  const seen = state.intake.find(row => row.key === key);
  if (seen) {
    if (seen.hash !== signature && source !== 'Google Form') throw new HttpError(409, 'Admission key was used for different details.');
    return unchanged(seen.outcome);
  }
  const fields = profileFields(input, now);
  selectedPlan(state, input.planId, source);
  const candidates = state.members.filter(row =>
    row.phone === fields.phone || (fields.email && row.email === fields.email));
  if (candidates.length) {
    const review = {
      id: randomUUID(), status: 'Pending', kind: 'Duplicate contact', input, source, originAt,
      candidateIds: candidates.map(row => row.id), createdAt: now.toISOString(), key,
    };
    state.reviews.push(review);
    audit(state, actor, 'Admission queued for review', review.id, now);
    queueSync(state, now);
    return saveOutcome(state, key, signature, { status: 'REVIEW_EXISTING', reviewId: review.id });
  }
  const member = addMember(state, input, fields, actor, now, source, originAt);
  return saveOutcome(state, key, signature, { status: 'PROCESSED', memberId: member.id });
}

function addMember(state, input, fields, actor, now, source, originAt) {
  const max = actor.gym?.saas?.entitlements.maxMembers;
  if (max !== undefined && (state.activeMemberCount ?? state.members.filter(member => !member.archivedAt).length) >= max) {
    throw new HttpError(409, 'This gym reached its subscription member limit.');
  }
  const plan = selectedPlan(state, input.planId, source);
  const id = randomUUID();
  state.memberSequence = (state.memberSequence ?? state.members.length) + 1;
  const member = {
    ...fields, id, number: 'GYM-' + String(state.memberSequence).padStart(6, '0'),
    source, registeredAt: originAt || now.toISOString(), createdAt: now.toISOString(), updatedAt: now.toISOString(),
    consentAt: originAt || now.toISOString(), termsAt: originAt || now.toISOString(),
  };
  state.members.push(member);
  createTerm(state, member, plan, input.joiningDate, actor, now, false);
  queueSync(state, now);
  audit(state, actor, 'Member registered', member.id, now);
  return member;
}

export function reviewAdmission(state, id, decision, actor, now) {
  const review = getRecord(state.reviews, id);
  if (review.status !== 'Pending') throw new HttpError(409, 'Admission already reviewed.');
  const outcome = state.intake.find(row => row.key === review.key);
  if (decision === 'admit') {
    const member = addMember(state, review.input, profileFields(review.input, now), actor, now, review.source, review.originAt);
    Object.assign(review, { status: 'Admitted separately', memberId: member.id });
    outcome.outcome = { status: 'PROCESSED', memberId: member.id };
  } else {
    review.status = 'Dismissed';
    outcome.outcome = { status: 'DISMISSED', reviewId: review.id };
    queueSync(state, now);
  }
  review.resolvedAt = now.toISOString();
  review.resolvedBy = actor.id;
  audit(state, actor, 'Admission reviewed', id, now);
  return value(review);
}

export function editMember(state, id, input, actor, now) {
  const member = getRecord(state.members, id);
  const fields = profileFields(input, now);
  if (member.archivedAt) throw new HttpError(409, 'Restore the member before editing.');
  if (member.consent !== fields.consent) {
    member.consentAt = now.toISOString();
    audit(state, actor, fields.consent ? 'WhatsApp consent enabled' : 'WhatsApp consent withdrawn', id, now);
  }
  Object.assign(member, fields, { updatedAt: now.toISOString() });
  audit(state, actor, 'Member edited', id, now);
  queueSync(state, now);
  return value(member);
}

export function archiveMember(state, id, archive, actor, now) {
  const member = getRecord(state.members, id);
  if (Boolean(member.archivedAt) === archive) return unchanged(member);
  const max = actor.gym?.saas?.entitlements.maxMembers;
  if(!archive && max!==undefined && (state.activeMemberCount ?? state.members.filter(row=>!row.archivedAt).length)>=max) {
    throw new HttpError(409,'This gym reached its subscription member limit.');
  }
  member.archivedAt = archive ? now.toISOString() : null;
  member.updatedAt = now.toISOString();
  audit(state, actor, archive ? 'Member archived' : 'Member restored', id, now);
  queueSync(state, now);
  return value(member);
}

export function termView(term, state, today, payments = state.payments.filter(row => row.membershipId === term.id)) {
  const paidPaise = payments.filter(row => row.status === 'Verified').reduce((sum, row) => sum + row.amountPaise, 0);
  const duePaise = term.totalPaise - paidPaise;
  const paymentStatus = !duePaise ? 'Paid' : paidPaise ? 'Partially Paid'
    : payments.some(row => row.status === 'Refunded') ? 'Refunded' : 'Unpaid';
  const eligible = (term.totalPaise === 0 && term.groupCovered !== false) || paidPaise > 0 && (!duePaise ||
    (state.settings.activationPolicy !== 'full' && state.settings.partialAllowed && term.partialEligible && paidPaise >= state.settings.minimumPartialPaise));
  const status = term.cancelledAt ? 'Cancelled' : term.freeze?.start <= today ? 'Frozen' : term.expiresOn < today ? 'Expired'
    : !eligible ? 'Pending' : term.startsOn > today ? 'Scheduled' : term.trial ? 'Trial' : 'Active';
  return { ...term, paidPaise, duePaise, status, paymentStatus };
}

export function renew(state, id, input, actor, now) {
  const member = getRecord(state.members, id);
  if (member.archivedAt) throw new HttpError(409, 'Restore the member before renewing.');
  const history = state.memberships.filter(row => row.memberId === id);
  if (history.some(term => term.groupId && !term.cancelledAt && term.expiresOn >= todayInIndia(now))) {
    throw new HttpError(409, 'Renew this member through the group workspace.');
  }
  const priorRequest = history.find(row => row.requestId === input.requestId);
  const signature = fingerprint(input);
  if (priorRequest) {
    if (priorRequest.requestHash !== signature) throw new HttpError(409, 'Renewal key was reused for different terms.');
    return unchanged(priorRequest);
  }
  const today = todayInIndia(now);
  const previous = history.filter(row => !row.cancelledAt && !row.trial).sort((a, b) => b.expiresOn.localeCompare(a.expiresOn))[0];
  if (previous && termView(previous, state, today).duePaise > 0) throw new HttpError(409, 'Settle or cancel the previous term first.');
  const startsOn = previous && previous.expiresOn >= today ? dateAfter(previous.expiresOn, 1) : input.joiningDate;
  if ((!previous || previous.expiresOn < today) && startsOn < today) throw new HttpError(400, 'Use today or a future agreed date.');
  const result = createTerm(state, member, selectedPlan(state, input.planId), startsOn, actor, now, Boolean(previous), input.requestId, signature);
  queueSync(state, now);
  return value(result);
}

export function recordPayment(state, id, input, actor, now) {
  const member = getRecord(state.members, id);
  const term = getRecord(state.memberships, input.membershipId);
  if (term.memberId !== id) throw new HttpError(404, 'Membership not found.');
  const signature = fingerprint(input);
  const previous = state.payments.find(row => row.requestId === input.requestId);
  if (previous) {
    if (previous.requestHash !== signature || previous.memberId !== id) throw new HttpError(409, 'Payment key was reused.');
    return unchanged(previous);
  }
  const today = todayInIndia(now);
  if (member.archivedAt || term.cancelledAt) throw new HttpError(409, 'This membership cannot accept a payment.');
  if (input.date > today) throw new HttpError(400, 'Payment date cannot be in the future.');
  const reference = input.reference.trim().replace(/\s+/g, '').toUpperCase();
  if (state.payments.some(row => row.method === input.method && row.normalizedReference === reference)) {
    throw new HttpError(409, 'Payment reference is already recorded for this method.');
  }
  if (input.amountPaise > termView(term, state, today).duePaise) throw new HttpError(409, 'Payment exceeds outstanding dues.');
  const payment = { ...input, id: randomUUID(), requestHash: signature, normalizedReference: reference, memberId: id,
    status: 'Pending', createdBy: actor.id, createdAt: now.toISOString(), updatedAt: now.toISOString() };
  state.payments.push(payment);
  audit(state, actor, 'Manual payment recorded', payment.id, now);
  queueSync(state, now);
  return value(payment);
}

export function changePayment(state, id, action, actor, now) {
  const payment = getRecord(state.payments, id);
  const term = getRecord(state.memberships, payment.membershipId);
  const member = getRecord(state.members, payment.memberId);
  if (action === 'reject') {
    if (payment.status === 'Rejected') return unchanged(payment);
    if (payment.status !== 'Pending' || payment.method === 'Razorpay') throw new HttpError(409, 'Only pending manual payments can be rejected.');
    Object.assign(payment, { status: 'Rejected', rejectedBy: actor.id, rejectedAt: now.toISOString() });
    payment.updatedAt = now.toISOString();
    queueSync(state, now);
    audit(state, actor, 'Manual payment rejected', id, now);
    return value(payment);
  }
  if (action === 'verify') {
    if (payment.method === 'Razorpay' && actor.role !== 'provider') throw new HttpError(403, 'Razorpay requires verified provider capture.');
    if (payment.status === 'Verified') return unchanged(payment);
    const amounts = termView(term, state, todayInIndia(now));
    if (payment.status !== 'Pending' || term.cancelledAt || member.archivedAt ||
        payment.amountPaise > amounts.duePaise) {
      throw new HttpError(409, 'Payment is no longer eligible for verification.');
    }
    payment.receiptFacts = { memberName: member.name, memberNumber: member.number, planName: term.planName,
      startsOn: term.startsOn, expiresOn: term.expiresOn, totalPaise: term.totalPaise,
      discountPaise: term.discountPaise || 0, originalPricePaise: term.originalPricePaise ?? term.totalPaise, previousPaise: amounts.paidPaise,
      remainingPaise: amounts.duePaise - payment.amountPaise,
      gymName: state.settings.name, gymAddress: state.settings.address, gymPhone: state.settings.contactNumber };
    Object.assign(payment, { status: 'Verified', verifiedBy: actor.id, verifiedByEmail: actor.email, verifiedAt: now.toISOString() });
  } else {
    if (payment.status !== 'Verified') throw new HttpError(409, 'Only verified payments may be marked refunded.');
    Object.assign(payment, { status: 'Refunded', refundedBy: actor.id, refundedAt: now.toISOString() });
  }
  if (term.groupCycle) {
    const covered = termView(term, state, todayInIndia(now)).duePaise === 0;
    for (const child of state.memberships) {
      if (child.groupCycle === term.groupCycle && child.groupDependent) child.groupCovered = covered;
    }
  }
  payment.updatedAt = now.toISOString();
  term.updatedAt = now.toISOString();
  audit(state, actor, action === 'verify' ? 'Manual payment verified' : 'External refund recorded', id, now);
  queueSync(state, now);
  return value(payment);
}

export function indexMemberships(state) {
  return {
    terms: Map.groupBy(state.memberships, row => row.memberId),
    payments: Map.groupBy(state.payments, row => row.membershipId),
  };
}

function memberTerms(state, member, today, index) {
  const terms = index ? index.terms.get(member.id) || [] : state.memberships.filter(row => row.memberId === member.id);
  const history = terms.map(row => termView(row, state, today, index ? index.payments.get(row.id) || [] : undefined))
    .sort((a, b) => b.startsOn.localeCompare(a.startsOn));
  const membership = ['Active', 'Frozen', 'Trial', 'Pending', 'Scheduled', 'Expired', 'Cancelled']
    .map(status => history.find(term => term.status === status)).find(Boolean);
  return { membership, history };
}

export function getMember(state, member, today, index, includePayments = true) {
  const { membership, history } = memberTerms(state, member, today, index);
  return { ...member, membership, history, ...(includePayments && { payments: state.payments.filter(row => row.memberId === member.id) }) };
}

export function dashboard(state, now) {
  const today = todayInIndia(now);
  const end = dateAfter(today, 7);
  const index = indexMemberships(state);
  const members = state.members.filter(row => !row.archivedAt);
  const recentIds = new Set(members.slice(-5).map(row => row.id));
  const recent = [], expiring = [], dues = [];
  const stats = { total: members.length, active: 0, pending: 0, expired: 0, scheduled: 0,
    admissions: 0, renewals: 0, collection: 0, dues: 0, expiring: 0 };
  const counted = { Active: 'active', Pending: 'pending', Expired: 'expired', Scheduled: 'scheduled' };
  for (const member of members) {
    if (todayInIndia(new Date(member.registeredAt)) === today) stats.admissions++;
    const { membership, history } = memberTerms(state, member, today, index);
    if (counted[membership?.status]) stats[counted[membership.status]]++;
    const expiresSoon = membership?.status === 'Active' && membership.expiresOn <= end;
    if (expiresSoon || recentIds.has(member.id)) {
      const summary = { ...member, membership, history };
      if (expiresSoon) expiring.push(summary);
      if (recentIds.has(member.id)) recent.push({ ...summary, payments: state.payments.filter(payment => payment.memberId === member.id) });
    }
    for (const term of history) {
      if (term.status === 'Cancelled' || term.duePaise <= 0) continue;
      stats.dues += term.duePaise;
      dues.push({ memberId: member.id, number: member.number, name: member.name, ...term });
    }
  }
  for (const term of state.memberships) {
    if (term.renewal && todayInIndia(new Date(term.createdAt)) === today) stats.renewals++;
  }
  for (const payment of state.payments) {
    if (payment.status === 'Verified' && payment.date === today) stats.collection += payment.amountPaise;
  }
  expiring.sort((a, b) => a.membership.expiresOn.localeCompare(b.membership.expiresOn));
  stats.expiring = expiring.length;
  return { today, stats, recent: recent.reverse(), payments: state.payments.slice(-5).reverse(), expiring, dues,
    reviews: state.reviews.filter(row => row.status === 'Pending').length };
}
