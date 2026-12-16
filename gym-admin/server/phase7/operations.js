import { randomUUID } from 'node:crypto';
import { ObjectId } from 'mongodb';
import { addMonths, admit, audit, getRecord, normalizePhone, queueSync, termView, value } from '../owner/domain.js';
import { admissionScope, headOnly } from '../owner/scopes.js';
import { todayInIndia } from '../lifecycle.js';
import { fail, shift } from './policy.js';

export function customerOperations({ c, atomic, now, users, finance }) {
  async function group(actor, groupId, input) {
    const gymId = actor.gymId;
    const ids = [input.primaryId, ...input.linkedIds];
    if (new Set(ids).size !== ids.length || ids.length > input.maximum) fail('Group members must be unique and within the group size.');
    return atomic(gymId, async fetch => {
      await fetch('members', { key: { $in: ids } });
      await fetch('memberships', { 'data.memberId': { $in: ids } });
      await fetch('payments', { 'data.memberId': { $in: ids } });
    }, async (state, session) => {
      const current = groupId && await c.membershipGroups.findOne({ gymId, id: groupId }, { session });
      if (groupId && !current) fail('Group not found.', 404);
      if (current?.primaryId && current.primaryId !== input.primaryId) fail('The billing holder cannot change on renewal.');
      const today = todayInIndia(now());
      const prior = current && getRecord(state.memberships, current.primaryTermId);
      if (prior && (prior.cancelledAt || termView(prior, state, today).duePaise)) fail('Settle the current group balance before renewal.');
      const start = prior?.expiresOn >= input.start ? shift(prior.expiresOn, 1) : input.start;
      if (start < today) fail('Choose a current or future package start.');
      const end = addMonths(start, input.months);
      for (const id of ids) {
        const member = getRecord(state.members, id);
        if (member.archivedAt || state.memberships.some(term => term.memberId === id && !term.cancelledAt && term.expiresOn >= start && term.startsOn <= end)) {
          fail('Every group member must be available for the full package period.');
        }
      }
      const id = current?.id || randomUUID();
      const cycle = randomUUID();
      const createdAt = now().toISOString();
      const terms = ids.map((memberId, index) => ({
        id: randomUUID(), memberId, groupId: id, groupCycle: cycle, groupCovered: !index,
        groupDependent: Boolean(index), planName: input.name, planId: id, months: input.months,
        totalPaise: index ? 0 : input.pricePaise, feePaise: index ? 0 : input.pricePaise, joiningFeePaise: 0,
        partialEligible: false, startsOn: start, expiresOn: end, createdAt, updatedAt: createdAt, renewal: Boolean(prior),
      }));
      state.memberships.push(...terms);
      const record = { ...input, id, gymId, primaryTermId: terms[0].id, cycle, startsOn: start, expiresOn: end, updatedAt: now() };
      await c.membershipGroups.updateOne({ gymId, id }, { $set: record, $unset: { cancelledAt: 1 }, $setOnInsert: { createdAt: now() } }, { upsert: true, session });
      await c.groupCycles.insertOne({ ...record, createdAt: now() }, { session });
      queueSync(state, now());
      audit(state, actor, prior ? 'Group renewed' : 'Group membership created', id, now());
      return value(record);
    });
  }

  async function roster(actor, id, linkedIds) {
    const gymId = actor.gymId;
    const group = await c.membershipGroups.findOne({ gymId, id });
    if (!group || group.cancelledAt) fail('Active group not found.', 404);
    const members = [group.primaryId, ...linkedIds];
    if (new Set(members).size !== members.length || members.length > group.maximum) fail('The roster exceeds the configured size or contains duplicates.');
    return atomic(gymId, async fetch => {
      await fetch('members', { key: { $in: members } });
      await fetch('memberships', { $or: [{ 'data.groupCycle': group.cycle }, { 'data.memberId': { $in: members } }] });
      await fetch('payments', { 'data.membershipId': group.primaryTermId });
    }, async (state, session) => {
      const current = await c.membershipGroups.findOne({ gymId, id }, { session });
      if (!current || current.cycle !== group.cycle || current.cancelledAt) fail('Reload the group before editing its members.');
      const holder = getRecord(state.memberships, current.primaryTermId);
      const today = todayInIndia(now());
      if (holder.expiresOn < today || holder.cancelledAt) fail('Renew the group before editing its roster.');
      const start = holder.startsOn > today ? holder.startsOn : today;
      const stamp = now().toISOString();
      const old = state.memberships.filter(term => term.groupCycle === current.cycle && term.groupDependent && !term.cancelledAt);
      for (const term of old) {
        if (!linkedIds.includes(term.memberId)) term.cancelledAt = stamp;
      }
      for (const memberId of linkedIds) {
        if (old.some(term => term.memberId === memberId)) continue;
        const member = getRecord(state.members, memberId);
        if (member.archivedAt || state.memberships.some(term => term.memberId === memberId && !term.cancelledAt &&
          term.expiresOn >= start && term.startsOn <= holder.expiresOn)) fail('A linked member already has coverage during this period.');
        state.memberships.push({ id: randomUUID(), memberId, groupCycle: current.cycle, groupId: id, groupDependent: true,
          groupCovered: termView(holder, state, today).duePaise === 0, totalPaise: 0, feePaise: 0, joiningFeePaise: 0,
          planName: holder.planName, planId: holder.planId, months: holder.months, startsOn: start, expiresOn: holder.expiresOn,
          partialEligible: false, createdAt: stamp, updatedAt: stamp, renewal: Boolean(holder.renewal) });
      }
      await c.membershipGroups.updateOne({ gymId, id }, { $set: { linkedIds, updatedAt: now() } }, { session });
      await c.groupActivities.insertOne({ gymId, groupId: id, cycle: current.cycle, previous: current.linkedIds,
        linkedIds, actor: actor.id, at: now() }, { session });
      queueSync(state, now());
      audit(state, actor, 'Group roster updated', id, now());
      return value({ linkedIds });
    });
  }

  async function cancelGroup(actor, id) {
    const gymId = actor.gymId;
    const row = await c.membershipGroups.findOne({ gymId, id });
    if (!row) fail('Group not found.', 404);
    return atomic(gymId, async fetch => {
      await fetch('memberships', { 'data.groupCycle': row.cycle });
      await fetch('payments', { 'data.membershipId': row.primaryTermId });
    }, async (state, session) => {
      const current = await c.membershipGroups.findOne({ gymId, id }, { session });
      if (current.cycle !== row.cycle) fail('The group cycle changed.');
      if (state.payments.some(payment => payment.status === 'Verified')) fail('Refund verified shared payments before cancellation.');
      const stamp = now().toISOString();
      for (const term of state.memberships) term.cancelledAt = stamp;
      await c.membershipGroups.updateOne({ gymId, id }, { $set: { cancelledAt: now() } }, { session });
      queueSync(state, now());
      audit(state, actor, 'Group membership cancelled', id, now());
      return value({ cancelled: true });
    });
  }

  async function trainer(actor, input) {
    const gymId = actor.gymId;
    if (!ObjectId.isValid(input.staffId) || !await users.findOne({ _id: new ObjectId(input.staffId), gymId, role: 'staff', disabledAt: { $exists: false } })) {
      fail('Choose staff from this gym.');
    }
    if (input.opensAt >= input.closesAt) fail('Availability end must be after its start.');
    await c.trainers.updateOne({ gymId, staffId: input.staffId }, { $set: input }, { upsert: true });
    return input;
  }

  async function trainingPackage(actor, input) {
    const gymId = actor.gymId;
    return atomic(gymId, fetch => fetch('members', { key: input.memberId }), async (state, session) => {
      const member = getRecord(state.members, input.memberId);
      if (member.archivedAt || !await c.trainers.findOne({ gymId, staffId: input.trainerId }, { session }) ||
          input.expiresOn < todayInIndia(now())) fail('Choose an available trainer, member and expiry.');
      const row = { ...input, id: randomUUID(), gymId, completed: 0, createdAt: now() };
      await c.trainingPackages.insertOne(row, { session });
      return value(row);
    });
  }

  async function trainingSession(actor, packageId, input, replaceId) {
    const gymId = actor.gymId;
    return atomic(gymId, headOnly, async (_, session) => {
      const plan = await c.trainingPackages.findOne({ gymId, id: packageId }, { session });
      if (!plan || actor.role === 'member' && plan.memberId !== actor.memberId) fail('Training package not found.', 404);
      if (replaceId && !await c.trainingSessions.findOne({ gymId, packageId, id: replaceId, memberId: plan.memberId, status: 'Scheduled', start: { $gt: now() } }, { session })) fail('Upcoming session not found.',404);
      const except = replaceId ? { id: { $ne: replaceId } } : {};
      const start = new Date(input.start), end = new Date(input.end);
      const trainer = await c.trainers.findOne({ gymId, staffId: plan.trainerId }, { session });
      const local = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' });
      const day = todayInIndia(start);
      if (!trainer || start >= end || start < now() || day > plan.expiresOn || day !== todayInIndia(end) ||
          !trainer.weekdays.includes(new Date(day + 'T00:00:00Z').getUTCDay()) ||
          local.format(start) < trainer.opensAt || local.format(end) > trainer.closesAt) fail('The session is outside trainer availability or the package expiry.');
      if (await c.trainingSessions.countDocuments({ gymId, packageId, ...except, status: { $in: ['Scheduled', 'Completed'] } }, { session }) >= plan.sessions) fail('Package sessions are already allocated.');
      if (await c.trainingSessions.findOne({ gymId, ...except, status: { $in: ['Scheduled', 'Completed'] },
        $or: [{ trainerId: plan.trainerId }, { memberId: plan.memberId }], start: { $lt: end }, end: { $gt: start } }, { session })) fail('The trainer or member already has a session in this time slot.');
      const row = { id: randomUUID(), gymId, packageId, memberId: plan.memberId, trainerId: plan.trainerId, start, end, status: 'Scheduled' };
      if (replaceId) {
        await c.trainingSessions.updateOne({ gymId, id: replaceId }, { $set: { start, end, updatedAt: now() } }, { session });
        return value({ ...row, id: replaceId });
      }
      await c.trainingSessions.insertOne(row, { session });
      return value(row);
    });
  }

  async function trainingAction(actor, id, action) {
    const gymId = actor.gymId;
    return atomic(gymId, headOnly, async (_, session) => {
      const row = await c.trainingSessions.findOne({ gymId, id }, { session });
      if (!row || actor.role === 'member' && (row.memberId !== actor.memberId || action !== 'cancel' || row.start <= now())) fail('Session not found.', 404);
      const status = action === 'complete' ? 'Completed' : 'Cancelled';
      if (row.status === status) return { unchanged: true, value: row };
      if (row.status !== 'Scheduled' || action === 'complete' && row.end > now()) fail('Only a finished, scheduled session can be completed.');
      await c.trainingSessions.updateOne({ gymId, id }, { $set: { status, updatedAt: now() } }, { session });
      if (status === 'Completed') await c.trainingPackages.updateOne({ gymId, id: row.packageId }, { $inc: { completed: 1 } }, { session });
      return value({ ...row, status });
    });
  }

  async function collectTraining(actor, id, input) {
    if (!finance || !await finance.available(actor)) fail('Finance is unavailable for this workspace.', 403);
    const gymId = actor.gymId;
    return atomic(gymId, headOnly, async (_, session) => {
      const row = await c.trainingPackages.findOne({ gymId, id }, { session });
      if (!row?.feePaise) fail('This training package has no collectible fee.');
      if (row.incomeId) return { unchanged: true, value: row };
      const income = await finance.recordSimple(actor, finance.c.income, {
        category: 'Personal training', amountPaise: row.feePaise, description: 'Training package ' + id,
        key: 'training-' + id, ...input,
      }, session);
      await c.trainingPackages.updateOne({ gymId, id }, { $set: { incomeId: income._id } }, { session });
      return value({ ...row, incomeId: income._id });
    });
  }

  const leadScope = id => fetch => fetch('enquiries', { key: id });
  function leadPermissions(actor, row) {
    if (!row || (actor.role !== 'owner' && row.assignedStaff !== actor.id)) fail('Lead not found.', 404);
  }

  async function lead(actor, id, input) {
    const gymId = actor.gymId;
    if (input.assignedStaff && (!ObjectId.isValid(input.assignedStaff) ||
      !await users.findOne({ gymId, _id: new ObjectId(input.assignedStaff), role: 'staff' }))) fail('That staff account is unavailable.');
    return atomic(gymId, id ? leadScope(id) : headOnly, async (state, session) => {
      const prior = id && getRecord(state.enquiries, id);
      if (prior) leadPermissions(actor, prior);
      if (prior?.memberId || input.status === 'Converted') fail('Use lead conversion to assign a member.');
      const row = prior || { id: randomUUID(), createdAt: now().toISOString(), source: input.source };
      const previousStage = prior?.status;
      Object.assign(row, input, { phone: normalizePhone(input.phone), updatedAt: now().toISOString() });
      if (!prior) state.enquiries.push(row);
      await c.leadActivities.insertOne({ gymId, leadId: row.id, at: now(), actor: actor.id,
        type: prior ? 'Updated' : 'Created', previousStage, stage: row.status }, { session });
      return value(row);
    });
  }

  async function note(actor, id, text) {
    const gymId = actor.gymId;
    return atomic(gymId, leadScope(id), async (state, session) => {
      const row = getRecord(state.enquiries, id);
      leadPermissions(actor, row);
      await c.leadActivities.insertOne({ gymId, leadId: id, type: 'Note', text, actor: actor.id, at: now() }, { session });
      return value({ saved: true });
    });
  }

  async function convert(actor, id, planId, joiningDate, existingId) {
    const gymId = actor.gymId;
    const source = 'Lead conversion';
    let input;
    return atomic(gymId, async (fetch, state, count) => {
      await leadScope(id)(fetch);
      const row = getRecord(state.enquiries, id);
      leadPermissions(actor, row);
      if (row.memberId) return;
      input = { name: row.name, phone: row.phone, email: row.email || '', dob: '', gender: '', address: '',
        notes: '', emergencyContact: '', consent: false, terms: true, planId, joiningDate, requestId: 'lead-' + id };
      if (existingId) await fetch('members', { key: existingId });
      else await admissionScope(input, source)(fetch, state, count);
    }, async (state, session) => {
      const row = getRecord(state.enquiries, id);
      if (row.memberId) return { unchanged: true, value: { memberId: row.memberId } };
      if (row.status === 'Lost') fail('Reopen the lead before conversion.');
      let memberId;
      if (existingId) {
        const member = getRecord(state.members, existingId);
        if (member.archivedAt || (member.phone !== row.phone && (!row.email || row.email !== member.email))) fail('Choose an existing member with matching contact details.');
        memberId = member.id;
      } else {
        const admitted = admit(state, input, actor, now(), { source });
        if (admitted.value.status !== 'PROCESSED') fail('Choose the matching existing member to complete this conversion.');
        memberId = admitted.value.memberId;
      }
      Object.assign(row, { memberId, status: 'Converted', convertedAt: now().toISOString() });
      await c.leadActivities.insertOne({ gymId, leadId: id, memberId, type: 'Converted', actor: actor.id, at: now() }, { session });
      return value({ memberId });
    });
  }

  return { group, roster, cancelGroup, trainer, trainingPackage, trainingSession, trainingAction, collectTraining, lead, note, convert };
}
