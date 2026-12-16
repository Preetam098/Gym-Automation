import { randomUUID } from 'node:crypto';
import { admit, audit, getRecord, normalizePhone, queueSync, renew, termView, value } from '../owner/domain.js';
import { admissionScope, headOnly, memberHistory, renewalScope } from '../owner/scopes.js';
import { todayInIndia } from '../lifecycle.js';
import { discount, difference, fail, freezeDefaults, priceTerm, programDefaults, shift, trialDefaults } from './policy.js';

export function membershipOperations({ c, atomic, now }) {
  const policy = async (collection, gymId, defaults, session) =>
    (await collection.findOne({ gymId }, { session }))?.policy ?? defaults;

  async function freeze(actor, input) {
    return atomic(actor.gymId, memberHistory(input.memberId), async (state, session) => {
      const gymId = actor.gymId;
      const rule = await policy(c.freezePolicies, gymId, freezeDefaults, session);
      const today = todayInIndia(now());
      const person = getRecord(state.members, input.memberId);
      const term = getRecord(state.memberships, input.membershipId);
      const days = difference(input.start, input.end) + 1;
      if (!rule.enabled || person.archivedAt || term.memberId !== person.id || term.trial || term.groupId ||
          termView(term, state, today).status !== 'Active' ||
          (rule.plans.length && !rule.plans.includes(term.planId)) ||
          input.start < today || input.start > term.expiresOn || days < rule.minDays || days > rule.maxDays ||
          !rule.reasons.includes(input.reason)) fail('This membership or freeze period is not eligible.');
      const past = await c.membershipFreezes.find({ gymId, membershipId: term.id, status: { $in: ['Requested', 'Approved', 'Resumed'] } }, { session }).toArray();
      if (past.some(row => row.status !== 'Resumed')) fail('Resolve the existing freeze request before opening another.');
      const used = past.reduce((sum, row) => sum + row.actualDays, 0);
      if (past.length >= rule.maxFreezes || used + days > rule.totalDays) fail('Freeze allowance would be exceeded.');
      const row = { id: randomUUID(), gymId, ...input, ...(actor.role==='member' && {requestedVia:'member portal'}), days, actualDays: 0, originalExpiry: term.expiresOn,
        feePaise: rule.feePaise, remainingDays: rule.totalDays - used - days, remainingRequests: rule.maxFreezes - past.length - 1, autoResume: rule.autoResume, status: rule.requireApproval || actor.role === 'member' ? 'Requested' : 'Approved', createdAt: now(),
        ...(!rule.requireApproval && actor.role !== 'member' && { approvedAt: now() }) };
      if (row.status === 'Approved') term.freeze = { id: row.id, start: row.start };
      await c.membershipFreezes.insertOne(row, { session });
      audit(state, actor, 'Membership freeze ' + row.status.toLowerCase(), row.id, now());
      return value(row);
    });
  }

  async function freezeAction(actor, id, action, reason, onReview) {
    const gymId = actor.gymId;
    const prior = await c.membershipFreezes.findOne({ gymId, id });
    if (!prior || actor.role === 'member' && (actor.memberId !== prior.memberId || action !== 'cancel')) fail('Freeze request not found.', 404);
    return atomic(gymId, memberHistory(prior.memberId), async (state, session) => {
      const row = await c.membershipFreezes.findOne({ gymId, id }, { session });
      const term = getRecord(state.memberships, row.membershipId);
      const member = getRecord(state.members, row.memberId);
      const today = todayInIndia(now());
      let update;
      if (row.requestedVia==='member portal' && ['approve','reject'].includes(action) && !reason) fail('Enter a review reason.');
      if (action === 'approve' && row.status === 'Requested' && today <= row.start && !member.archivedAt &&
          termView(term, state, today).status === 'Active' && row.start <= term.expiresOn && !term.freeze) {
        term.freeze = { id, start: row.start };
        update = { status: 'Approved', approvedAt: now() };
      } else if (action === 'reject' && row.status === 'Requested') update = { status: 'Rejected' };
      else if (action === 'cancel' && row.status === 'Requested') update = { status: 'Cancelled' };
      else if (actor.role !== 'member' && action === 'cancel' && row.status === 'Approved' && today < row.start && term.freeze?.id === id) {
        delete term.freeze;
        update = { status: 'Cancelled' };
      } else if (action === 'resume' && row.status === 'Resumed') {
        if(onReview)await onReview(session);
        return { unchanged: true, value: row };
      }
      else if (action === 'resume' && row.status === 'Approved' && today >= row.start && term.freeze?.id === id) {
        const actualDays = Math.min(row.days, difference(row.start, today));
        const previousExpiry = term.expiresOn;
        if (!term.cancelledAt) {
          term.expiresOn = shift(term.expiresOn, actualDays);
          for (const later of state.memberships) {
            if (later.startsOn > previousExpiry && !later.cancelledAt && !later.trial) {
              later.startsOn = shift(later.startsOn, actualDays);
              later.expiresOn = shift(later.expiresOn, actualDays);
            }
          }
        }
        delete term.freeze;
        update = { status: 'Resumed', actualDays, previousExpiry, revisedExpiry: term.expiresOn, resumedAt: now() };
      } else fail('That freeze action is unavailable.');
      if (reason) update.reviewReason = reason;
      if (onReview) await onReview(session);
      await c.membershipFreezes.updateOne({ gymId, id }, { $set: { ...update, changedBy: actor.id, updatedAt: now() } }, { session });
      queueSync(state, now());
      audit(state, actor, 'Membership freeze ' + update.status.toLowerCase(), id, now());
      return value({ ...row, ...update });
    });
  }

  async function redeem(state, session, actor, code, term, renewal, today) {
    if (!code) return;
    const gymId = actor.gymId;
    const offer = await c.coupons.findOne({ gymId, code }, { session });
    const reduction = discount(offer, term, today, renewal);
    const query = { gymId, code };
    const total = await c.couponRedemptions.countDocuments(query, { session });
    const memberUses = await c.couponRedemptions.countDocuments({ ...query, memberId: term.memberId }, { session });
    if (total >= offer.maxUses || memberUses >= offer.perMember) fail('Coupon usage limit reached.');
    priceTerm(term, reduction, code);
    await c.couponRedemptions.insertOne({ ...query, termId: term.id, memberId: term.memberId, reduction,
      originalPricePaise: term.originalPricePaise, finalPricePaise: term.totalPaise, at: now() }, { session });
  }

  async function saveCoupon(actor, input) {
    return atomic(actor.gymId, headOnly, async (_, session) => {
      const query = { gymId: actor.gymId, code: input.code };
      const prior = await c.coupons.findOne(query, { session });
      if (prior && await c.couponRedemptions.findOne(query, { session })) fail('A redeemed coupon can only be activated or deactivated.');
      await c.coupons.updateOne(query, { $set: input, $setOnInsert: { createdAt: now() } }, { upsert: true, session });
      return value(input);
    });
  }

  async function referralCode(actor, memberId) {
    const gymId = actor.gymId;
    return atomic(gymId, memberHistory(memberId), async (state, session) => {
      const program = await policy(c.referralPrograms, gymId, programDefaults, session);
      const member = getRecord(state.members, memberId);
      if (!program.enabled || member.archivedAt || !state.memberships.some(term => term.memberId === memberId && termView(term, state, todayInIndia(now())).status === 'Active')) fail('Referrals are unavailable for this member.');
      const existing = await c.referralCodes.findOne({ gymId, memberId }, { session });
      if (existing) return { unchanged: true, value: existing };
      const row = { gymId, memberId, code: randomUUID().replaceAll('-', '').toUpperCase(), createdAt: now() };
      await c.referralCodes.insertOne(row, { session });
      return value(row);
    });
  }

  async function attributeReferral(session, actor, code, member, term) {
    const gymId = actor.gymId;
    const program = await policy(c.referralPrograms, gymId, programDefaults, session);
    const owner = await c.referralCodes.findOne({ gymId, code }, { session });
    if (!program.enabled || !owner || (program.plans.length && !program.plans.includes(term.planId)) ||
        term.totalPaise < program.minimumPaise) fail('This referral is unavailable for the selected plan.');
    if (owner.memberId === member.id) fail('Self-referrals are unavailable.');
    if (await c.referrals.countDocuments({ gymId, referrerId: owner.memberId, status: { $ne: 'Reversed' } }, { session }) >= program.maximum) fail('Referral limit reached.');
    if (program.customer.kind === 'fixed' || program.customer.kind === 'percent') {
      const reduction = program.customer.kind === 'fixed' ? program.customer.value : Math.floor(term.totalPaise * program.customer.value / 100);
      priceTerm(term, Math.min(reduction, term.totalPaise), 'Referral');
    }
    await c.referrals.insertOne({ gymId, referrerId: owner.memberId, memberId: member.id, termId: term.id,
      status: 'Awaiting payment', program, createdAt: now(), code }, { session });
  }

  async function admission(actor, { input, coupon = '', referral = '', trialDays = 0 }) {
    const source = 'Phase 7 registration';
    const gymId = actor.gymId;
    return atomic(gymId, admissionScope(input, source), async (state, session) => {
      if (actor.role === 'customer' && state.settings.registrationSource !== 'built-in') fail('Registration is unavailable.', 404);
      if (state.intake.length) {
        const old = state.intake[0];
        if (JSON.stringify(old.options) !== JSON.stringify({ coupon, referral, trialDays })) fail('Registration key has already been used.');
        return admit(state, input, actor, now(), { source });
      }
      if (coupon && referral || trialDays && (coupon || referral)) fail('Choose one registration benefit.');
      if (referral && state.members.length) fail('Referrals require a new identity. Review the existing member separately.');
      if (trialDays) {
        const rule = await policy(c.trialPolicies, gymId, trialDefaults, session);
        if (!rule.enabled || trialDays > rule.maxDays || state.members.length || input.joiningDate < todayInIndia(now())) fail('The trial is unavailable for this identity, date or duration.');
        const query = { gymId, $or: [{ phone: normalizePhone(input.phone) }, ...(input.email ? [{ email: input.email.toLowerCase() }] : [])] };
        if (await c.trialMemberships.findOne(query, { session })) fail('A trial has already been issued for this identity.');
      }
      const result = admit(state, input, actor, now(), { source });
      state.intake.at(-1).options = { coupon, referral, trialDays };
      if (result.value.status !== 'PROCESSED') {
        if (coupon) fail('Resolve the duplicate contact before applying this offer.');
        return result;
      }
      const member = getRecord(state.members, result.value.memberId);
      const term = state.memberships.at(-1);
      if (coupon) await redeem(state, session, actor, coupon, term, false, todayInIndia(now()));
      if (referral) await attributeReferral(session, actor, referral, member, term);
      if (trialDays) {
        const rule = await policy(c.trialPolicies, gymId, trialDefaults, session);
        Object.assign(term, { trial: true, trialAttendance: rule.attendance, feePaise: 0, joiningFeePaise: 0,
          totalPaise: 0, expiresOn: shift(term.startsOn, trialDays - 1) });
        await c.trialMemberships.insertOne({ gymId, memberId: member.id, termId: term.id, phone: member.phone,
          email: member.email, start: term.startsOn, end: term.expiresOn, days: trialDays, createdAt: now() }, { session });
      }
      return value({ ...result.value, membershipId: term.id });
    });
  }

  async function renewal(actor, memberId, { input, coupon = '', trialId, rewardId, quote }) {
    const gymId = actor.gymId;
    return atomic(gymId, renewalScope(memberId), async (state, session) => {
      if (quote && !state.memberships.some(row => row.requestId === input.requestId) &&
          state.memberships.some(row => !row.cancelledAt && (row.freeze || !row.trial && row.startsOn > todayInIndia(now())))) {
        fail('Resolve the freeze or scheduled term before renewing.');
      }
      const result = renew(state, memberId, input, actor, now());
      if (result.unchanged) return result;
      if (quote && (result.value.startsOn !== quote.startsOn || result.value.expiresOn !== quote.expiresOn)) fail('Dates changed; preview renewal again.');
      if (coupon && rewardId) fail('Choose a coupon or a referral reward.');
      if (coupon) await redeem(state, session, actor, coupon, result.value, true, todayInIndia(now()));
      if (quote && result.value.totalPaise !== quote.totalPaise) fail('Price changed; preview renewal again.');
      if (rewardId) {
        const perk = await c.referralRewards.findOne({ gymId, id: rewardId, memberId, status: 'Available',
          validThrough: { $gte: todayInIndia(now()) } }, { session });
        if (!perk) fail('This reward is unavailable.');
        if (perk.perk.kind === 'days') result.value.expiresOn = shift(result.value.expiresOn, perk.perk.value);
        else {
          const reduction = perk.perk.kind === 'percent' ? Math.floor(result.value.totalPaise * perk.perk.value / 100) : perk.perk.value;
          priceTerm(result.value, Math.min(result.value.totalPaise, reduction), 'Referral reward');
        }
        await c.referralRewards.updateOne({ gymId, id: rewardId }, { $set: {
          status: 'Applied', appliedTermId: result.value.id, appliedAt: now(),
        } }, { session });
      }
      if (trialId) {
        const existing = await c.trialMemberships.findOne({ gymId, memberId, termId: trialId }, { session });
        if (!existing || existing.conversionTermId) fail('This trial has already been converted or could not be found.');
        await c.trialMemberships.updateOne({ gymId, termId: trialId }, { $set: { conversionTermId: result.value.id } }, { session });
      }
      return result;
    });
  }

  return { freeze, freezeAction, admission, renewal, saveCoupon, referralCode };
}
