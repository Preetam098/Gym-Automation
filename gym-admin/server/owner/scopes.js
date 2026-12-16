import { normalizePhone } from './domain.js';

const byMember = id => ({ 'data.memberId': id });
const byContact = input => {
  const phone = { 'data.phone': normalizePhone(input.phone) };
  return input.email ? { $or: [phone, { 'data.email': input.email.toLowerCase() }] } : phone;
};
const capacity = async (state, count) => {
  state.activeMemberCount = await count('members', { archived: false });
};
export const headOnly = async () => {};
export const memberOnly = id => fetch => fetch('members', { key: id });
export const memberHistory = id => async fetch => {
  await fetch('members', { key: id });
  await fetch('memberships', byMember(id));
  await fetch('payments', byMember(id));
};
export const admissionScope = (input, source) => async (fetch, state, count) => {
  await fetch('intake', { key: source + ':' + input.requestId });
  if (state.intake.length) return;
  await fetch('members', byContact(input));
  await fetch('plans');
  await capacity(state, count);
};
export const reviewScope = id => async (fetch, state, count) => {
  await fetch('reviews', { key: id });
  if (!state.reviews.length) return;
  await fetch('intake', { key: state.reviews[0].key });
  await fetch('plans');
  await capacity(state, count);
};
export const archiveScope = id => async (fetch, state, count) => {
  await fetch('members', { key: id });
  await capacity(state, count);
};
export const renewalScope = id => async fetch => {
  await memberHistory(id)(fetch);
  await fetch('plans');
};
export const paymentRecordScope = (id, input) => async fetch => {
  await fetch('members', { key: id });
  await fetch('memberships', { key: input.membershipId });
  await fetch('payments', { $or: [
    { 'data.membershipId': input.membershipId },
    { 'data.requestId': input.requestId },
    { 'data.method': input.method, 'data.normalizedReference': input.reference.trim().replace(/\s+/g, '').toUpperCase() },
  ] });
};
export const paymentDecisionScope = id => async (fetch, state) => {
  await fetch('payments', { key: id });
  const [payment] = state.payments;
  if (!payment) return;
  await fetch('payments', { 'data.membershipId': payment.membershipId });
  await fetch('memberships', { key: payment.membershipId });
  const term = state.memberships[0];
  if (term?.groupCycle) await fetch('memberships', { 'data.groupCycle': term.groupCycle });
  await fetch('members', { key: payment.memberId });
};
export const termScope = id => async fetch => {
  await fetch('memberships', { key: id });
  await fetch('payments', { 'data.membershipId': id });
};
export const plansOnly = fetch => fetch('plans');
export const workspaceScope = owner => async (fetch, state) => {
  await fetch('plans');
  if (!owner) return;
  await fetch('reviews', { 'data.status': 'Pending' });
  await fetch('enquiries');
  await fetch('audit', {}, { sort: { seq: -1 }, limit: 150 });
  state.audit.reverse();
};

export const dashboardScope = async fetch => {
  await fetch('members');
  await fetch('memberships');
  await fetch('payments');
  await fetch('reviews', { 'data.status': 'Pending' }, { projection: { data: 1 } });
};
export const financeScope = end => async fetch => {
  await fetch('members', {}, { projection: { 'data.id': 1, 'data.name': 1, 'data.number': 1, 'data.archivedAt': 1 } });
  await fetch('memberships');
  await fetch('payments', {
    'data.simulated': { $ne: true },
    'data.status': { $in: ['Verified', 'Refunded'] },
    $or: [{ 'data.verifiedAt': { $lt: end.toISOString() } }, { 'data.verifiedAt': { $lt: end } }],
  });
};
