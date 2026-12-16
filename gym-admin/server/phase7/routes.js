import express from 'express';
import { z } from 'zod';
import { indexMemberships, parse, schemas, termView, value } from '../owner/domain.js';
import { headOnly } from '../owner/scopes.js';
import { todayInIndia } from '../lifecycle.js';
import { membershipOperations } from './memberships.js';
import { customerOperations } from './operations.js';
import { phase7Automation } from './automation.js';
import {
  amount, day, discount, fail, shift, freezeDefaults, freezePolicy, id, offer, programDefaults, programPolicy,
  reasons, short, sources, stages, trialDefaults, trialPolicy,
} from './policy.js';

const code = z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9_-]{1,39}$/);
const freezeRequest = z.strictObject({ memberId: id, membershipId: id, start: day, end: day, reason: z.enum(reasons) });
const admission = z.strictObject({ input: schemas.admission, coupon: code.optional(), referral: code.optional(),
  trialDays: z.int().min(0).max(30).optional() });
const renewal = z.strictObject({ input: schemas.renewal, coupon: code.optional(), trialId: id.optional(), rewardId: id.optional() });
const group = z.strictObject({ primaryId: id, linkedIds: z.array(id).min(1).max(11), maximum: z.int().min(2).max(12),
  name: short, pricePaise: amount.min(1), start: day, months: z.int().min(1).max(24) });
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const trainer = z.strictObject({ staffId: id, name: short, designation: short, profile: z.string().max(600),
  opensAt: time, closesAt: time, weekdays: z.array(z.int().min(0).max(6)).min(1).max(7) });
const training = z.strictObject({ memberId: id, trainerId: id, name: short, feePaise: amount,
  sessions: z.int().min(1).max(100), expiresOn: day });
const schedule = z.strictObject({ start: z.iso.datetime({ offset: true }), end: z.iso.datetime({ offset: true }) });
const income = z.strictObject({ date: day, reference: short, mode: z.enum(['Cash', 'UPI', 'Bank Transfer', 'Debit Card', 'Credit Card', 'Other']) });
const lead = z.strictObject({ name: short, phone: short, email: z.union([z.email(), z.literal('')]), interestedPlan: z.string().max(100),
  source: z.enum(sources), assignedStaff: z.string().max(100), nextFollowup: z.union([day, z.literal('')]),
  status: z.enum(stages), notes: z.string().max(1200), consent: z.boolean(), lostReason: z.string().max(300),
}).refine(row => row.status !== 'Lost' || Boolean(row.lostReason.trim()));
const retentionEvents = ['trialUpcoming', 'trialEnding', 'trialCompleted', 'leadFollowup', 'birthday', 'membershipAnniversary',
  'referralReward', 'couponExpiry', 'freezeConfirmed', 'freezeEnding', 'membershipResumed', 'membershipWinback', 'inactive'];
const retention = z.strictObject({ enabled: z.boolean(), events: z.array(z.enum(retentionEvents)).max(retentionEvents.length),
  winbackDays: z.array(z.int().min(1).max(365)).min(1).max(12) });

export async function createPhase7({ db, store, users, finance, notifications, now = () => new Date() }) {
  if (!store.ledger) throw new Error('Phase 7 requires the normalized ledger.');
  const names = ['membershipFreezes', 'freezePolicies', 'coupons', 'couponRedemptions', 'referralPrograms', 'referralCodes',
    'referrals', 'referralRewards', 'trialPolicies', 'trialMemberships', 'membershipGroups', 'groupCycles', 'groupActivities', 'trainers',
    'trainingPackages', 'trainingSessions', 'leadActivities', 'retentionPolicies'];
  const c = Object.fromEntries(names.map(name => [name, db.collection(name)]));
  const indexes = [
    ['membershipFreezes', { gymId: 1, id: 1 }, true], ['membershipFreezes', { gymId: 1, membershipId: 1, status: 1 }],
    ['membershipFreezes', { gymId: 1, status: 1, end: 1 }], ['coupons', { gymId: 1, code: 1 }, true],
    ['coupons', { gymId: 1, active: 1, endsOn: 1 }], ['couponRedemptions', { gymId: 1, termId: 1 }, true],
    ['couponRedemptions', { gymId: 1, code: 1, memberId: 1 }], ['referralCodes', { gymId: 1, memberId: 1 }, true],
    ['referralCodes', { gymId: 1, code: 1 }, true], ['referrals', { gymId: 1, termId: 1 }, true],
    ['referrals', { gymId: 1, memberId: 1 }, true], ['referrals', { gymId: 1, referrerId: 1, status: 1 }],
    ['referralRewards', { gymId: 1, termId: 1, side: 1 }, true], ['referralRewards', { gymId: 1, id: 1 }, true],
    ['trialMemberships', { gymId: 1, memberId: 1 }, true], ['trialMemberships', { gymId: 1, phone: 1 }, true],
    ['trialMemberships', { gymId: 1, termId: 1 }, true], ['trialMemberships', { gymId: 1, end: 1 }],
    ['groupCycles', { gymId: 1, id: 1, cycle: 1 }, true], ['groupActivities', { gymId: 1, groupId: 1, at: -1 }],
    ['membershipGroups', { gymId: 1, id: 1 }, true], ['trainers', { gymId: 1, staffId: 1 }, true],
    ['trainingPackages', { gymId: 1, id: 1 }, true], ['trainingSessions', { gymId: 1, id: 1 }, true],
    ['trainingSessions', { gymId: 1, trainerId: 1, start: 1 }], ['trainingSessions', { gymId: 1, packageId: 1, status: 1 }],
    ['leadActivities', { gymId: 1, leadId: 1, at: -1 }],
    ...['freezePolicies', 'trialPolicies', 'referralPrograms', 'retentionPolicies'].map(name => [name, { gymId: 1 }, true]),
  ];
  await Promise.all(indexes.map(([name, keys, unique]) => c[name].createIndex(keys, { unique: Boolean(unique) })));
  await Promise.all([
    store.ledger.tables.memberships.createIndex({ gymId: 1, generation: 1, 'data.groupCycle': 1 }),
    store.ledger.tables.enquiries.createIndex({ gymId: 1, generation: 1, 'data.nextFollowup': 1 }),
    store.ledger.tables.enquiries.createIndex({ gymId: 1, generation: 1, 'data.assignedStaff': 1, seq: -1 }),
  ]);
  const atomic = async (gymId, select, handler) => (await store.ledger.change(gymId, handler, select ?? headOnly, true)).value;
  const membership = membershipOperations({ c, atomic, now });
  const customers = customerOperations({ c, atomic, now, users, finance });
  const automation = phase7Automation({ c, store, atomic, membership, notifications, now });
  notifications?.bindRetention(automation.permitted);
  const router = express.Router();
  const own = (req, _res, next) => req.owner.role === 'owner' ? next() : fail('Gym owner access required.', 403);
  router.use(async (req, _res, next) => {
    if (!(await store.ledger.get(req.owner.gymId)).ledger) fail('This workspace requires normalized membership storage.');
    next();
  });
  const post = (path, schema, handler, ownerOnly = true) => router.post(path, ...(ownerOnly ? [own] : []),
    async (req, res) => res.json(await handler(req.owner, parse(schema, req.body), req.params)));
  const list = (path, collection, ownerOnly = true) => router.get(path, ...(ownerOnly ? [own] : []),
    async (req, res) => res.json(await c[collection].find({ gymId: req.owner.gymId })
      .sort({ _id: -1 }).limit(100).toArray()));
  function policy(path, collection, schema, defaults) {
    router.get(path, own, async (req, res) => res.json((await c[collection].findOne({ gymId: req.owner.gymId }))?.policy ?? defaults));
    post(path, schema, (actor, policy) => atomic(actor.gymId, headOnly, async (_, session) => {
      await c[collection].updateOne({ gymId: actor.gymId }, { $set: { policy } }, { upsert: true, session });
      return value(policy);
    }));
  }
  policy('/freeze-policy', 'freezePolicies', freezePolicy, freezeDefaults);
  policy('/trial-policy', 'trialPolicies', trialPolicy, trialDefaults);
  policy('/referral-policy', 'referralPrograms', programPolicy, programDefaults);
  policy('/retention-policy', 'retentionPolicies', retention, { enabled: false, events: retentionEvents, winbackDays: [7, 15, 30] });
  list('/freezes', 'membershipFreezes');
  post('/freezes', freezeRequest, membership.freeze);
  post('/freezes/:id', z.strictObject({ action: z.enum(['approve', 'reject', 'resume', 'cancel']), reason: z.string().trim().max(300).optional() }),
    (actor, body, params) => membership.freezeAction(actor, params.id, body.action, body.reason));
  post('/freezes/:id/collect', income, async (actor, body, params) => {
    const gymId = actor.gymId;
    if (!finance || !await finance.available(actor)) fail('Finance is unavailable for this workspace.', 403);
    return atomic(gymId, headOnly, async (_, session) => {
      const row = await c.membershipFreezes.findOne({ gymId, id: params.id, status: { $in: ['Approved', 'Resumed'] } }, { session });
      if (!row?.feePaise) fail('This freeze has no collectible fee.');
      if (row.incomeId) return { unchanged: true, value: row };
      const received = await finance.recordSimple(actor, finance.c.income, {
        category: 'Other income', amountPaise: row.feePaise, key: 'freeze-' + row.id,
        description: 'Membership freeze fee ' + row.id, ...body,
      }, session);
      await c.membershipFreezes.updateOne({ gymId, id: row.id }, { $set: { incomeId: received._id } }, { session });
      return value({ ...row, incomeId: received._id });
    });
  });
  list('/coupons', 'coupons');
  list('/redemptions', 'couponRedemptions');
  post('/coupons', offer, membership.saveCoupon);
  router.post('/coupons/:code/toggle', own, async (req, res) => {
    const { active } = parse(z.strictObject({ active: z.boolean() }), req.body);
    res.json(await atomic(req.owner.gymId, headOnly, async (_, session) => {
      const row = await c.coupons.findOneAndUpdate({ gymId: req.owner.gymId, code: parse(code, req.params.code) },
        { $set: { active } }, { session, returnDocument: 'after' });
      if (!row) fail('Coupon not found.', 404);
      return value(row);
    }));
  });
  post('/coupons/preview', z.strictObject({ code, planId: id, renewal: z.boolean() }), async (actor, input) => {
    const state = await store.load(actor.gymId, fetch => fetch('plans', { key: input.planId }));
    const plan = state.plans.find(row => row.id === input.planId && row.active);
    if (!plan) fail('Plan is unavailable.');
    const coupon = await c.coupons.findOne({ gymId: actor.gymId, code: input.code });
    if (coupon && await c.couponRedemptions.countDocuments({ gymId: actor.gymId, code: input.code }) >= coupon.maxUses) fail('Coupon usage limit reached.');
    const original = plan.feePaise + (input.renewal ? 0 : plan.joiningFeePaise);
    const reduction = discount(coupon, { planId: input.planId, totalPaise: original }, todayInIndia(now()), input.renewal);
    return { original, reduction, price: original - reduction };
  });
  list('/trials', 'trialMemberships');
  list('/referrals', 'referrals');
  list('/rewards', 'referralRewards');
  post('/referrals/code', z.strictObject({ memberId: id }), async (actor, input) => {
    const row = await membership.referralCode(actor, input.memberId);
    return { ...row, link: actor.gym.publicSlug ? '/join/' + actor.gym.publicSlug + '?ref=' + row.code : '' };
  });
  post('/referrals/:termId/approve', z.strictObject({}), async (actor, _, params) => {
    const item = await c.referrals.findOne({ gymId: actor.gymId, termId: params.termId, status: 'Awaiting approval' });
    if (!item) fail('Referral is unavailable for approval.', 404);
    return { approved: await automation.rewards(actor.gymId, item, 'approve') };
  });
  post('/admissions', admission, membership.admission);
  post('/members/:id/renew', renewal, (actor, body, params) => membership.renewal(actor, params.id, body));
  list('/groups', 'membershipGroups');
  post('/groups', group, (actor, body) => customers.group(actor, null, body));
  post('/groups/:id/renew', group, (actor, body, params) => customers.group(actor, params.id, body));
  post('/groups/:id/roster', z.strictObject({ linkedIds: z.array(id).max(11) }),
    (actor, body, params) => customers.roster(actor, params.id, body.linkedIds));
  router.get('/groups/:id/history', own, async (req, res) => {
    const gymId = req.owner.gymId, id = req.params.id;
    const [cycles, roster] = await Promise.all([
      c.groupCycles.find({ gymId, id }).sort({ createdAt: -1 }).limit(50).toArray(),
      c.groupActivities.find({ gymId, groupId: id }).sort({ at: -1 }).limit(50).toArray(),
    ]);
    res.json({ cycles, roster });
  });
  post('/groups/:id/cancel', z.strictObject({}), (actor, _, params) => customers.cancelGroup(actor, params.id));
  list('/trainers', 'trainers');
  list('/training-packages', 'trainingPackages');
  list('/training-sessions', 'trainingSessions');
  router.get('/training-revenue', own, async (req, res) => {
    const gymId = req.owner.gymId;
    const month = todayInIndia(now()).slice(0, 7);
    res.json(finance ? await c.trainingPackages.aggregate([
      { $match: { gymId, incomeId: { $exists: true } } },
      { $lookup: { from: finance.c.income.collectionName, localField: 'incomeId', foreignField: '_id', as: 'income',
        pipeline: [{ $match: { gymId, reversal: { $exists: false }, date: { $regex: '^' + month } } }] } },
      { $unwind: '$income' },
      { $group: { _id: '$trainerId', amountPaise: { $sum: '$income.amountPaise' }, packages: { $sum: 1 } } },
    ]).toArray() : []);
  });
  post('/trainers', trainer, customers.trainer);
  post('/training-packages', training, customers.trainingPackage);
  post('/training-packages/:id/schedule', schedule, (actor, body, params) => customers.trainingSession(actor, params.id, body));
  post('/training-packages/:id/collect', income, (actor, body, params) => customers.collectTraining(actor, params.id, body));
  post('/training-sessions/:id', z.strictObject({ action: z.enum(['complete', 'cancel']) }),
    (actor, body, params) => customers.trainingAction(actor, params.id, body.action));
  router.get('/staff', own, async (req, res) => res.json((await users.find({ gymId: req.owner.gymId, role: 'staff', disabledAt: { $exists: false } },
    { projection: { email: 1 } }).limit(100).toArray()).map(row => ({ id: String(row._id), email: row.email }))));
  router.get('/leads', async (req, res) => {
    const head = await store.ledger.get(req.owner.gymId);
    const where = { gymId: req.owner.gymId, generation: head.ledger.generation };
    if (req.owner.role !== 'owner') where['data.assignedStaff'] = req.owner.id;
    if (req.query.stage) where['data.status'] = parse(z.enum(stages), req.query.stage);
    if (req.query.followup === 'due') {
      where['data.nextFollowup'] = { $gt: '', $lte: todayInIndia(now()) };
      if (!req.query.stage) where['data.status'] = { $nin: ['Converted', 'Lost'] };
    }
    if (req.query.search) {
      const search = parse(short, req.query.search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      where.$or = ['name', 'phone', 'email'].map(key => ({ ['data.' + key]: { $regex: search, $options: 'i' } }));
    }
    res.json((await store.ledger.tables.enquiries.find(where).sort({ seq: -1 }).limit(150).toArray()).map(row => row.data));
  });
  post('/leads', lead, (actor, body) => customers.lead(actor, null, body));
  post('/leads/:id', lead, (actor, body, params) => customers.lead(actor, params.id, body));
  post('/leads/:id/note', z.strictObject({ text: z.string().trim().min(1).max(1000) }),
    (actor, body, params) => customers.note(actor, params.id, body.text), false);
  router.get('/leads/:id/activities', async (req, res) => {
    const state = await store.load(req.owner.gymId, fetch => fetch('enquiries', { key: req.params.id }));
    if (!state.enquiries.some(row => row.id === req.params.id && (req.owner.role === 'owner' || row.assignedStaff === req.owner.id))) fail('Lead not found.', 404);
    res.json(await c.leadActivities.find({ gymId: req.owner.gymId, leadId: req.params.id }).sort({ at: -1 }).limit(50).toArray());
  });
  post('/leads/:id/convert', z.strictObject({ planId: id, joiningDate: day, existingId: id.optional() }),
    (actor, body, params) => customers.convert(actor, params.id, body.planId, body.joiningDate, body.existingId));
  router.get('/campaigns', own, async (req, res) => res.json(notifications ? await notifications.campaigns(req.owner.gymId, retentionEvents) : []));
  router.get('/insights', own, async (req, res) => {
    const gymId = req.owner.gymId, today = todayInIndia(now()), month = today.slice(0, 7), start = month + '-01';
    const head = await store.ledger.get(gymId);
    const ledger = { gymId, generation: head.ledger.generation };
    const leads = store.ledger.tables.enquiries;
    const results = await Promise.all([
      leads.countDocuments({ ...ledger, 'data.createdAt': { $gte: start } }),
      leads.countDocuments({ ...ledger, 'data.nextFollowup': today, 'data.status': { $nin: ['Converted', 'Lost'] } }),
      c.trialMemberships.countDocuments({ gymId, start: { $lte: today }, end: { $gte: today }, convertedAt: { $exists: false } }),
      c.trialMemberships.countDocuments({ gymId, start: { $gte: start, $lte: today } }),
      c.trialMemberships.countDocuments({ gymId, start: { $gte: start, $lte: today }, convertedAt: { $exists: true } }),
      c.membershipFreezes.countDocuments({ gymId, start: { $lte: today }, status: 'Approved' }),
      c.referrals.countDocuments({ gymId, status: 'Rewarded', rewardedAt: { $gte: new Date(start + 'T00:00:00+05:30') } }),
      c.couponRedemptions.countDocuments({ gymId, at: { $gte: new Date(start + 'T00:00:00+05:30') } }),
      leads.countDocuments({ ...ledger, 'data.createdAt': { $gte: start }, 'data.status': 'Converted' }),
    ]);
    const state = await store.load(gymId, async fetch => {
      await fetch('members', { archived: false }, { projection: { 'data.id': 1 } });
      await fetch('memberships', {}, { projection: { data: 1 } });
      await fetch('payments', { 'data.status': 'Verified' }, { projection: { 'data.membershipId': 1, 'data.amountPaise': 1, 'data.status': 1 } });
    });
    const index = indexMemberships(state);
    let returning = 0, offeredRenewal = 0, renewed = 0;
    for (const member of state.members) {
      const terms = (index.terms.get(member.id) || []).filter(row => !row.trial && !row.cancelledAt).sort((a,b) => a.startsOn.localeCompare(b.startsOn));
      for (let i = 0; i < terms.length; i++) {
        const term = terms[i], next = terms[i + 1];
        if (term.expiresOn >= start && term.expiresOn < today) {
          offeredRenewal++;
          if (next && termView(next, state, today, index.payments.get(next.id) || []).paidPaise > 0 &&
              next.startsOn <= today && next.startsOn <= shift(term.expiresOn, 7)) renewed++;
        }
      }
      if (terms.some((term,i) => i > 0 && term.startsOn >= start && term.startsOn <= today &&
          term.startsOn > shift(terms[i-1].expiresOn, 1) && (index.payments.get(term.id) || []).length)) returning++;
    }
    res.json({
      ...Object.fromEntries(['New leads this month','Follow-ups due today','Active trials','Trials started this month',
        'Trials converted this month','Frozen memberships','Referrals rewarded this month','Coupon redemptions this month']
        .map((label, index) => [label, results[index]])),
      'Leads converted this month': results[8],
      'Lead conversion rate': results[0] ? Math.round(results[8]/results[0]*100) + '%' : '—',
      'Trial conversion rate': results[3] ? Math.round(results[4]/results[3]*100) + '%' : '—',
      'Returning members this month': returning,
      'Membership renewal rate': offeredRenewal ? Math.round(renewed/offeredRenewal*100) + '%' : '—',
    });
  });
  return { router, c, atomic, membership, customers, run: automation.run, publicAdmission: (actor, input, referral) => membership.admission(actor, { input, referral }) };
}
