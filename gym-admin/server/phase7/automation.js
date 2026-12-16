import { randomUUID } from 'node:crypto';
import { audit, indexMemberships, queueSync, termView, value } from '../owner/domain.js';
import { todayInIndia } from '../lifecycle.js';
import { cutoffAt } from '../phase3/documents.js';
import { difference, fail, shift } from './policy.js';

export const phase7Tasks = [
  'membership-freezes', 'membership-trials', 'lead-followups', 'referral-rewards',
  'customer-anniversaries', 'customer-winback', 'offer-expiry',
];

export function phase7Automation({ c, store, atomic, membership, notifications, now }) {
  async function rewards(gymId, item, action) {
    const actor = { gymId, id: 'phase-7-scheduler', role: 'owner' };
    return atomic(gymId, async fetch => {
      const ids = [item.memberId, item.referrerId];
      await fetch('members', { key: { $in: ids } });
      await fetch('memberships', { 'data.memberId': { $in: ids } });
      await fetch('payments', { 'data.memberId': { $in: ids } });
    }, async (state, session) => {
      const referral = await c.referrals.findOne({ gymId, termId: item.termId }, { session });
      const term = state.memberships.find(row => row.id === item.termId);
      const today = todayInIndia(now());
      if (!referral || !term) return { unchanged: true, value: false };
      const membershipView = termView(term, state, today);
      if (referral.status === 'Reversed') return { unchanged: true, value: false };
      if (referral.status === 'Rewarded' && (term.cancelledAt || membershipView.duePaise)) {
        await c.referralRewards.updateMany({ gymId, termId: term.id, status: { $in: ['Available', 'Applied'] } }, [
          { $set: { status: { $cond: [{ $eq: ['$status', 'Applied'] }, 'Reversal review', 'Revoked'] }, reversedAt: now() } },
        ], { session });
        await c.referrals.updateOne({ gymId, termId: term.id }, { $set: { status: 'Reversed', reversedAt: now() } }, { session });
        audit(state, actor, 'Referral refund reversal', term.id, now());
        return value(true);
      }
      if (referral.status === 'Rewarded' || term.cancelledAt || membershipView.status !== 'Active' ||
          membershipView.duePaise || membershipView.paidPaise <= 0 ||
          !state.members.some(member => member.id === item.memberId && !member.archivedAt)) {
        return { unchanged: true, value: false };
      }
      if (referral.program.approval && action !== 'approve') {
        if (referral.status === 'Awaiting approval') return { unchanged: true, value: false };
        await c.referrals.updateOne({ gymId, termId: term.id }, { $set: { status: 'Awaiting approval' } }, { session });
        return value(true);
      }
      for (const [side, memberId] of [['referrer', item.referrerId], ['customer', item.memberId]]) {
        const perk = referral.program[side];
        if (!perk.value || (side === 'customer' && ['fixed', 'percent'].includes(perk.kind))) continue;
        const beneficiary = state.members.find(member => member.id === memberId && !member.archivedAt);
        if (!beneficiary) continue;
        const eligible = state.memberships.find(row => row.memberId === memberId && !row.groupId &&
          termView(row, state, today).status === 'Active');
        const row = { id: randomUUID(), gymId, side, memberId, termId: term.id, perk,
          status: 'Available', createdAt: now(), validThrough: shift(today, referral.program.validityDays) };
        if (perk.kind === 'days' && eligible) {
          row.status = 'Applied';
          row.appliedTermId = eligible.id;
          row.previousExpiry = eligible.expiresOn;
          eligible.expiresOn = shift(eligible.expiresOn, perk.value);
          for (const later of state.memberships) {
            if (later.memberId === memberId && later.startsOn > row.previousExpiry && !later.cancelledAt) {
              later.startsOn = shift(later.startsOn, perk.value);
              later.expiresOn = shift(later.expiresOn, perk.value);
            }
          }
          queueSync(state, now());
        }
        await c.referralRewards.insertOne(row, { session });
      }
      await c.referrals.updateOne({ gymId, termId: term.id }, { $set: { status: 'Rewarded', rewardedAt: now() } }, { session });
      audit(state, actor, 'Referral reward issued', term.id, now());
      return value(true);
    });
  }

  async function run(gymId, task, dryRun = false) {
    if (!phase7Tasks.includes(task)) fail('Unknown Phase 7 job.', 404);
    const at = now(), today = todayInIndia(at);
    const gym = await store.gym(gymId);
    if (!gym) return { skipped: true };
    const head = await store.ledger.get(gymId);
    if (!head.ledger) return { skipped: true };
    const policy = (await c.retentionPolicies.findOne({ gymId }))?.policy;
    let queued = 0, processed = 0;
    const enqueue = async (event, key, props = {}) => {
      if (!policy?.enabled || !policy.events.includes(event)) return;
      if (!dryRun && notifications) queued += await notifications.enqueue(gymId, { event, sourceKey: key, at, ...props });
    };
    if (task === 'membership-freezes') {
      const due = c.membershipFreezes.find({ gymId, status: 'Approved', autoResume: true, end: { $lt: today } });
      for await (const row of due) {
        if (!dryRun) await membership.freezeAction({ gymId, id: 'phase-7-scheduler', role: 'owner' }, row.id, 'resume');
        processed++;
      }
      const midnight = cutoffAt(today, '00:00');
      for await (const row of c.membershipFreezes.find({ gymId, $or: [
        { status: 'Approved', approvedAt: { $gte: midnight } },
        { status: 'Approved', end: today },
        { status: 'Resumed', resumedAt: { $gte: midnight } },
      ] })) {
        if (row.status === 'Resumed') await enqueue('membershipResumed', row.id, { memberId: row.memberId });
        else {
          if (row.approvedAt >= midnight) await enqueue('freezeConfirmed', row.id, { memberId: row.memberId });
          if (row.end === today) await enqueue('freezeEnding', row.id, { memberId: row.memberId });
        }
      }
    } else if (task === 'membership-trials') {
      const yesterday = shift(today, -1);
      const tomorrow = shift(today, 1);
      for await (const row of c.trialMemberships.find({ gymId, convertedAt: { $exists: false }, conversionTermId: { $exists: true } })) {
        const state = await store.load(gymId, async fetch => {
          await fetch('memberships', { key: row.conversionTermId });
          await fetch('payments', { 'data.membershipId': row.conversionTermId, 'data.status': 'Verified' });
        });
        const paid = state.memberships[0] && termView(state.memberships[0], state, today);
        if (paid && !paid.cancelledAt && paid.paidPaise > 0 && paid.duePaise === 0 && !dryRun) {
          await c.trialMemberships.updateOne({ gymId, termId: row.termId, convertedAt: { $exists: false } }, { $set: { convertedAt: at } });
        }
      }
      for await (const row of c.trialMemberships.find({ gymId, convertedAt: { $exists: false },
        $or: [{ start: tomorrow }, { end: { $in: [today, yesterday] } }] })) {
        const event = row.start === tomorrow ? 'trialUpcoming' : row.end === today ? 'trialEnding' : 'trialCompleted';
        await enqueue(event, row.termId, { memberId: row.memberId, membershipId: row.termId, phase7Trial: row.termId });
        processed++;
      }
    } else if (task === 'lead-followups') {
      for await (const row of store.ledger.tables.enquiries.find({ gymId, generation: head.ledger.generation,
        'data.nextFollowup': { $lte: today }, 'data.status': { $nin: ['Converted', 'Lost'] } })) {
        await enqueue('leadFollowup', row.key + ':' + row.data.nextFollowup, { phase7Lead: row.key, phase7Followup: row.data.nextFollowup });
        processed++;
      }
    } else if (task === 'referral-rewards') {
      for await (const row of c.referrals.find({ gymId, status: { $ne: 'Reversed' } })) {
        if (!dryRun) {
          if (await rewards(gymId, row)) processed++;
          for await (const reward of c.referralRewards.find({ gymId, termId: row.termId, status: { $in: ['Applied', 'Available'] } })) {
            await enqueue('referralReward', reward.id, { memberId: reward.memberId, phase7Reward: reward.id });
          }
        }
      }
    } else if (task === 'offer-expiry') {
      const tomorrow = shift(today, 1);
      for await (const row of c.coupons.find({ gymId, active: true, endsOn: { $lte: tomorrow } })) {
        if (row.endsOn < today && !dryRun) await c.coupons.updateOne({ _id: row._id, gymId, endsOn: row.endsOn }, { $set: { active: false } });
        if (row.endsOn === tomorrow) await enqueue('couponExpiry', row.code + ':' + row.endsOn);
        processed++;
      }
    } else if (policy?.enabled) {
      const state = await store.load(gymId, async fetch => {
        await fetch('members', { archived: false });
        await fetch('memberships');
        await fetch('payments', { 'data.status': 'Verified' });
      });
      const index = indexMemberships(state);
      for (const member of state.members) {
        if (member.notificationPreferences?.promotional !== true) continue;
        if (task === 'customer-anniversaries') {
          if (member.dob?.slice(5) === today.slice(5)) await enqueue('birthday', today + ':' + member.id, { memberId: member.id });
          const registered = member.registeredAt && todayInIndia(new Date(member.registeredAt));
          if (registered && registered < today && registered.slice(5) === today.slice(5)) await enqueue('membershipAnniversary', today + ':' + member.id, { memberId: member.id });
          continue;
        }
        const terms = (index.terms.get(member.id) || []).filter(term => !term.trial && !term.cancelledAt && !term.freeze);
        const latest = terms.reduce((last, term) => !last || term.expiresOn > last.expiresOn ? term : last, undefined);
        if (!latest || latest.expiresOn >= today || !termView(latest, state, today, index.payments.get(latest.id) || []).paidPaise) continue;
        const days = difference(latest.expiresOn, today);
        if (policy.winbackDays.includes(days)) {
          if (days === 3 || days === 7) {
            const already = await notifications?.hasJob(gymId, 'followup' + days, latest.id + ':' + days, ['Sent', 'Delivered', 'Read']);
            if (already) continue;
          }
          await enqueue('membershipWinback', latest.id + ':' + latest.expiresOn + ':' + days,
            { memberId: member.id, membershipId: latest.id, expectedExpiry: latest.expiresOn, dueOn: today });
        }
      }
    }
    return { processed, queued, dryRun };
  }

  async function permitted(gymId, job) {
    if (job.event === 'followup7' || job.event === 'followup3') {
      const { policy } = await c.retentionPolicies.findOne({ gymId }) ?? {};
      const offset = job.event === 'followup7' ? 7 : 3;
      if (policy?.enabled && policy.events.includes('membershipWinback') && policy.winbackDays.includes(offset) &&
          (await notifications?.template(gymId, 'membershipWinback'))?.channels[job.channel] &&
          await store.load(gymId, fetch => fetch('members', { key: job.memberId })).then(data => data.members[0]?.notificationPreferences?.promotional === true)) return false;
    }
    if (job.phase7Lead) {
      const head = await store.ledger.get(gymId);
      return Boolean(await store.ledger.tables.enquiries.findOne({ gymId, generation: head.ledger?.generation, key: job.phase7Lead,
        'data.nextFollowup': job.phase7Followup, 'data.status': { $nin: ['Lost', 'Converted'] } }));
    }
    if (job.phase7Trial) return Boolean(await c.trialMemberships.findOne({ gymId, termId: job.phase7Trial, convertedAt: { $exists: false } }));
    if (job.phase7Reward) return Boolean(await c.referralRewards.findOne({ gymId, id: job.phase7Reward, status: { $in: ['Available', 'Applied'] } }));
    return true;
  }

  return { run, permitted, rewards };
}
