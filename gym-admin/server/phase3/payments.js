import { headOnly, memberHistory, paymentRecordScope } from '../owner/scopes.js';
import { createHmac, timingSafeEqual, randomUUID } from 'node:crypto';
import { HttpError } from '../n8n.js';
import { changePayment, getRecord, recordPayment, termView, unchanged, value } from '../owner/domain.js';
import { todayInIndia } from '../lifecycle.js';
import { insertOnce } from './registry.js';

export function signatureMatches(secret, raw, signature) {
  return typeof secret === 'string' && typeof signature === 'string' && /^[a-f0-9]{64}$/i.test(signature) &&
    timingSafeEqual(createHmac('sha256', secret).update(raw).digest(), Buffer.from(signature, 'hex'));
}

export function paymentService({ c, store, registry, providers, receipts }) {
  async function apply(gymId, intent, config, remote) {
    if (remote.status !== 'captured') {
      if (remote.status === 'failed') await c.intents.updateOne({ gymId, _id: intent._id, status: 'Awaiting payment' }, { $set: { lastAttempt: 'Failed' } });
      return { status: 'Not captured' };
    }
    if (remote.amount !== intent.amountPaise || remote.currency !== 'INR' || !remote.id ||
        (intent.kind === 'order' && remote.order_id !== intent.providerId)) {
      throw new HttpError(409, 'Provider payment does not match the gym intent, amount or currency.');
    }
    const actor = { id: 'razorpay', role: 'provider' };
    const now = new Date();
    const input = {
      membershipId: intent.membershipId, amountPaise: intent.amountPaise, method: 'Razorpay',
      date: todayInIndia(now), reference: remote.id, notes: intent.simulated ? 'STAGING SIMULATION' : '',
      requestId: 'razorpay:' + intent._id, simulated: intent.simulated,
    };
    const payment = await store.change(gymId, state => {
      const previous = state.payments.find(p => p.method === 'Razorpay' && p.reference === remote.id);
      if (previous) {
        if (previous.requestId !== 'razorpay:' + intent._id) throw new HttpError(409, 'Payment belongs to another intent.');
        return unchanged(previous);
      }
      if (state.payments.some(p => p.requestId === 'razorpay:' + intent._id)) throw new HttpError(409, 'Intent already applied.');
      if (getRecord(state.memberships, input.membershipId).groupId) throw new HttpError(409, 'Use the shared group billing holder’s manual ledger.');
      const attempt = recordPayment(state, intent.memberId, input, actor, now).value;
      return value(changePayment(state, attempt.id, 'verify', actor, now).value);
    }, paymentRecordScope(intent.memberId, input));
    await c.intents.updateOne({ gymId, _id: intent._id }, { $set: { status: 'Verified', paymentId: payment.id, verifiedAt: now } });
    await receipts.materialize(gymId, await store.load(gymId, headOnly), payment);
    return { status: 'Verified', paymentId: payment.id, simulated: config.adapter === 'mock' };
  }

  async function settings(gymId) {
    const row = await registry.internal(gymId, 'razorpay');
    if (!row?.enabled) throw new HttpError(409, 'Razorpay is not configured and enabled.');
    return row;
  }

  return {
    async create(gymId, input) {
      const { memberId, membershipId, amountPaise, requestId, kind } = input;
      const row = await settings(gymId);
      const state = await store.load(gymId, memberHistory(memberId));
      const term = getRecord(state.memberships, membershipId);
      const member = getRecord(state.members, memberId);
      if (term.groupId) throw new HttpError(409, 'Use the shared group billing holder’s manual ledger.');
      if (term.memberId !== member.id || term.cancelledAt || member.archivedAt) throw new HttpError(409, 'Membership is not payable.');
      const query = { gymId, requestId };
      const existing = await c.intents.findOne(query);
      if (existing) {
        if (existing.memberId !== memberId || existing.membershipId !== membershipId || existing.kind !== kind ||
            existing.amountPaise !== amountPaise) throw new HttpError(409, 'This request key belongs to different payment details.');
        return existing;
      }
      if (termView(term, state, todayInIndia(new Date())).duePaise < amountPaise) throw new HttpError(409, 'Amount exceeds dues.');
      const intent = { _id: randomUUID(), memberId, membershipId, kind, amountPaise, currency: 'INR',
        status: 'Creating', simulated: row.config.adapter === 'mock', mode: row.config.mode, createdAt: new Date() };
      if (!await insertOnce(c.intents, query, intent)) return this.create(gymId, input);
      try {
        const remote = await providers.createPayment(row.config, { ...intent, gymId });
        if (!remote.id) throw new HttpError(502, 'Provider did not return a payment intent ID.');
        const change = { providerId: remote.id, status: 'Awaiting payment' };
        if (!intent.simulated && kind === 'link' && /^https:\/\/rzp\.io\//.test(remote.short_url || '')) change.link = remote.short_url;
        await c.intents.updateOne(query, { $set: change });
        return { ...intent, ...change };
      } catch (error) {
        await c.intents.updateOne(query, { $set: { status: error.disposition === 'failed' ? 'Failed' : 'Needs reconciliation' } });
        throw error;
      }
    },

    async reconcile(gymId, id, simulation) {
      const intent = await c.intents.findOne({ _id: id, gymId });
      if (!intent) throw new HttpError(404, 'Payment intent not found.');
      if (intent.status === 'Verified') {
        const state = await store.load(gymId, memberHistory(intent.memberId));
        await receipts.materialize(gymId, state, getRecord(state.payments, intent.paymentId));
        return { status: 'Verified', paymentId: intent.paymentId, simulated: intent.simulated };
      }
      const row = await settings(gymId);
      if (intent.simulated !== (row.config.adapter === 'mock') || (intent.mode && intent.mode !== row.config.mode) ||
          intent.status !== 'Awaiting payment') {
        throw new HttpError(409, 'The original intent or provider connection needs review.');
      }
      if (simulation && (!intent.simulated || row.config.adapter !== 'mock' || (await store.load(gymId, headOnly)).settings.environment !== 'staging')) {
        throw new HttpError(403, 'Simulated payments are restricted to staging mock intents.');
      }
      const idToVerify = simulation ? 'mockpay_' + intent._id : await providers.relatedPayment(row.config, intent);
      if (!idToVerify) return { status: 'Awaiting payment' };
      return apply(gymId, intent, row.config, await providers.payment(row.config, intent, idToVerify, simulation));
    },

    async webhook(gymId, key, payload) {
      const payment = payload.payload?.payment?.entity;
      const link = payload.payload?.payment_link?.entity?.id;
      if (!['payment.captured', 'payment.failed', 'payment_link.paid'].includes(payload.event) || !payment?.id) return;
      const intent = await c.intents.findOne({ gymId, providerId: link || payment.order_id, simulated: false });
      if (!intent) return;
      const query = { gymId, provider: 'razorpay', key };
      await insertOnce(c.events, query, { kind: payload.event, intentId: intent._id, receivedAt: new Date() });
      const event = await c.events.findOne(query);
      if (event.appliedAt) return;
      if (payload.event === 'payment.failed') await c.intents.updateOne({ _id: intent._id, gymId,
        status: 'Awaiting payment' }, { $set: { lastAttempt: 'Failed' } });
      else {
        const result = await this.reconcile(gymId, intent._id);
        if (result.status !== 'Verified') throw new HttpError(503, 'Capture is not yet visible for reconciliation.');
      }
      await c.events.updateOne(query, { $set: { appliedAt: new Date() } });
    },

    async reconcilePending(gymId) {
      const items = await c.intents.find({ gymId, simulated: false, status: 'Awaiting payment' }).sort({ createdAt: -1 }).limit(25).toArray();
      const summary = { checked: items.length, verified: 0, errors: 0 };
      for (const item of items) {
        try { if ((await this.reconcile(gymId, item._id)).status === 'Verified') summary.verified++; }
        catch { summary.errors++; }
      }
      return summary;
    },
  };
}
