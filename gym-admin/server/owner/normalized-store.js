import { isDeepStrictEqual } from 'node:util';
import { HttpError } from '../n8n.js';
import { getMember, indexMemberships } from './domain.js';

export const ledgerCollections = {
  plans: 'membershipPlans', members: 'members', memberships: 'memberships', payments: 'memberPayments',
  enquiries: 'gymEnquiries', reviews: 'registrationReviews', intake: 'registrationOutcomes', audit: 'gymOperationalAudit',
};
const fields = Object.keys(ledgerCollections);
const prefix = { gymId: 1, generation: 1 };
const transactionOptions = { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' }, readPreference: 'primary' };
const priority = ['Active', 'Frozen', 'Trial', 'Pending', 'Scheduled', 'Expired', 'Cancelled'];
const grams = value => {
  const chars = Array.from(value?.toLowerCase() || '');
  return chars.slice(2).map((char, index) => chars[index] + chars[index + 1] + char);
};
export const rowKey = (field, data) => field === 'intake' ? data.key : data.id;
export const ledgerScope = head => ({ gymId: head._id, generation: head.ledger.generation });
const publicHead = ({ ledger, migrationFence, ...head }) => head;

export function wrapRow(field, scope, data, seq) {
  const row = { ...scope, key: rowKey(field, data), seq, data };
  if (field === 'members') {
    row.search = [...new Set([data.name, data.number, data.phone].flatMap(grams))];
    row.emailSearch = [...new Set(grams(data.email))];
    row.archived = Boolean(data.archivedAt);
  }
  return row;
}

export async function initLedger(db) {
  for (const name of Object.values(ledgerCollections)) {
    const col = db.collection(name);
    await col.createIndex({ ...prefix, key: 1 }, { unique: true });
    await col.createIndex({ ...prefix, seq: -1 }, { unique: true });
  }
  const members = db.collection(ledgerCollections.members);
  const payments = db.collection(ledgerCollections.payments);
  await Promise.all([
    members.createIndex({ ...prefix, archived: 1, seq: -1 }),
    members.createIndex({ ...prefix, search: 1 }),
    members.createIndex({ ...prefix, emailSearch: 1 }),
    ...['phone', 'email', 'number'].map(field => members.createIndex({ ...prefix, ['data.' + field]: 1 })),
    db.collection(ledgerCollections.memberships).createIndex({ ...prefix, 'data.memberId': 1, seq: 1 }),
    ...['memberId', 'membershipId', 'requestId'].map(field => payments.createIndex({ ...prefix, ['data.' + field]: 1 })),
    payments.createIndex({ ...prefix, 'data.method': 1, 'data.normalizedReference': 1 }),
    payments.createIndex({ ...prefix, 'data.status': 1, 'data.date': 1 }),
    db.collection(ledgerCollections.reviews).createIndex({ ...prefix, 'data.status': 1, seq: -1 }),
  ]);
}

export function tenantLedger({ client, db, tenants }) {
  const tables = Object.fromEntries(fields.map(field => [field, db.collection(ledgerCollections[field])]));
  const transact = fn => client.withSession(session => session.withTransaction(() => fn(session), transactionOptions));
  const get = async (id, session) => {
    const head = await tenants.findOne({ _id: id }, { session });
    if (!head) throw new HttpError(404, 'Gym owner workspace is not configured.');
    return head;
  };
  async function read(head, session, select) {
    const state = publicHead(head);
    if (!head.ledger) return { state };
    const scoped = ledgerScope(head);
    const before = {};
    for (const field of fields) state[field] = [];
    const fetch = async (field, where = {}, options = {}) => {
      const records = await tables[field].find({ ...scoped, ...where }, { session, sort: { seq: 1 }, ...options }).toArray();
      before[field] = records;
      state[field] = records.map(row => row.data);
    };
    if (select) await select(fetch, state, (field, where) => tables[field].countDocuments({ ...scoped, ...where }, { session }));
    else for (const field of fields) await fetch(field);
    return { state, before };
  }

  async function lock(head, session) {
    // Acquire the common writer slot before touching any ledger rows.
    const locked = await tenants.updateOne({ _id: head._id, version: head.version }, { $inc: { version: 1 } }, { session });
    if (!locked.matchedCount) throw new HttpError(409, 'Concurrent gym updates. Retry the action.');
  }

  async function apply(head, state, before, session, locked) {
    if (!locked) await lock(head, session);
    const scope = ledgerScope(head);
    const sequences = { ...head.ledger.sequences };
    for (const field of fields) {
      const prior = new Map((before[field] || []).map(row => [row.key, row]));
      const writes = [];
      for (const data of state[field]) {
        const key = rowKey(field, data);
        const record = prior.get(key);
        prior.delete(key);
        if (record && isDeepStrictEqual(data, record.data)) continue;
        const seq = record?.seq ?? ++sequences[field];
        const document = wrapRow(field, scope, data, seq);
        writes.push({ replaceOne: { filter: { ...scope, key }, replacement: document, upsert: true } });
      }
      for (const key of prior.keys()) writes.push({ deleteOne: { filter: { ...scope, key } } });
      if (writes.length) await tables[field].bulkWrite(writes, { session });
    }
    const next = { ...state };
    for (const key of [...fields, 'activeMemberCount']) delete next[key];
    next.ledger = { ...head.ledger, sequences };
    next.updatedAt = new Date();
    next.version++;
    await tenants.replaceOne({ _id: head._id, version: next.version }, next, { session });
  }

  async function snapshot(id, select) {
    return transact(async session => (await read(await get(id, session), session, select)).state);
  }

  async function change(id, fn, select, requireNormalized = false) {
    return transact(async session => {
      const head = await get(id, session);
      if (!head.ledger) {
        if (requireNormalized) throw new HttpError(409, 'This workspace requires normalized membership storage.');
        return { legacy: true };
      }
      if (head.migrationFence) throw new HttpError(409, 'Gym data is being migrated. Retry shortly.');
      if (requireNormalized) await lock(head, session);
      const { state, before } = await read(head, session, select);
      for (const field of Object.keys(before)) {
        before[field] = before[field].map(row => ({ ...row, data: structuredClone(row.data) }));
      }
      const result = await fn(state, session, ledgerScope(head));
      if (!result?.unchanged) await apply(head, state, before, session, requireNormalized);
      return { value: result?.value };
    });
  }

  const page = (id, { search, status, page, includeEmail, today }) => transact(async session => {
    const head = await get(id, session);
    if (!head.ledger) return null;
    const scope = ledgerScope(head);
    const where = memberFilter(scope, search, status, includeEmail);
    const state = publicHead(head);
    let total, selected;
    const filterStatus = status && status !== 'Archived';
    if (filterStatus) {
      const { rows, count } = await filteredMembers(tables, scope, where, state.settings, today, status, page, session);
      selected = rows;
      total = count;
    } else {
      total = await tables.members.countDocuments(where, { session });
      selected = await tables.members.find(where, { session, projection: { data: 1 } })
        .sort({ seq: -1 }).skip((page - 1) * 25).limit(25).toArray();
    }
    return { rows: await hydrate(state, scope, selected, today, session), total };
  });

  async function hydrate(state, scope, selected, today, session) {
    const ids = selected.map(row => row.data.id);
    state.memberships = (await tables.memberships.find({ ...scope, 'data.memberId': { $in: ids } }, { session }).sort({ seq: 1 }).toArray()).map(row => row.data);
    state.payments = (await tables.payments.find({ ...scope, 'data.memberId': { $in: ids } }, { session }).toArray()).map(row => row.data);
    const index = indexMemberships(state);
    return selected.map(({ data }) => {
      const { history, ...member } = getMember(state, data, today, index, false);
      return member;
    });
  }

  async function* exportMembers(id, { search, status, today }, legacy) {
    const session = client.startSession({ snapshot: true });
    let cursor;
    try {
      const head = await get(id, session);
      if (!head.ledger) {
        yield* legacy(head);
        return;
      }
      const scope = ledgerScope(head);
      const state = publicHead(head);
      cursor = tables.members.find(memberFilter(scope, search, status, true), {
        session, projection: { data: 1 }, sort: { seq: -1 }, batchSize: 200,
      });
      let batch = [];
      const visible = row => !status || status === 'Archived' || row.membership?.status === status;
      for await (const row of cursor) {
        batch.push(row);
        if (batch.length === 200) {
          for (const member of await hydrate(state, scope, batch, today, session)) if (visible(member)) yield member;
          batch = [];
        }
      }
      if (batch.length) {
        for (const member of await hydrate(state, scope, batch, today, session)) if (visible(member)) yield member;
      }
    } finally {
      try { await cursor?.close(); } finally { await session.endSession(); }
    }
  }
  return { transact, tables, get, read, snapshot, change, page, exportMembers };
}

function memberFilter(scope, search, status, includeEmail) {
  const where = { ...scope, archived: status === 'Archived' };
  if (search) {
    const tokens = [...new Set(grams(search))];
    const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const conditions = ['name','number','phone'].map(field => ({ ['data.' + field]: { $regex: escaped, $options: 'i' } }));
    if (includeEmail) conditions.push({ 'data.email': { $regex: escaped, $options: 'i' } });
    where.$and = [{ $or: conditions }];
    if (tokens.length) {
      const candidates = [{ search: { $all: tokens } }];
      if (includeEmail) candidates.push({ emailSearch: { $all: tokens } });
      where.$and.unshift({ $or: candidates });
    }
  }
  return where;
}

async function filteredMembers(tables, scope, where, settings, today, status, page, session) {
  if (!priority.includes(status)) return { rows: [], count: 0 };
  const partial = Boolean(settings.activationPolicy !== 'full' && settings.partialAllowed);
  const [result] = await tables.members.aggregate([
    { $match: where },
    { $lookup: {
      from: ledgerCollections.memberships, localField: 'data.id', foreignField: 'data.memberId', as: 'termStatus',
      pipeline: [
        { $match: scope },
        { $lookup: {
          from: ledgerCollections.payments, localField: 'data.id', foreignField: 'data.membershipId', as: 'credits',
          pipeline: [{ $match: { ...scope, 'data.status': 'Verified' } }, { $group: { _id: null, total: { $sum: '$data.amountPaise' } } }],
        } },
        { $set: { paid: { $ifNull: [{ $first: '$credits.total' }, 0] } } },
        { $project: { rank: { $switch: { branches: [
          { case: { $ifNull: ['$data.cancelledAt', false] }, then: 6 },
          { case: { $and: [{ $ifNull: ['$data.freeze', false] }, { $lte: ['$data.freeze.start', today] }] }, then: 1 },
          { case: { $lt: ['$data.expiresOn', today] }, then: 5 },
          { case: { $and: [{ $eq: ['$data.trial', true] }, { $lte: ['$data.startsOn', today] }] }, then: 2 },
          { case: { $eq: ['$data.trial', true] }, then: 4 },
          { case: { $not: [{ $or: [
            { $and: [{ $eq: ['$data.totalPaise', 0] }, { $ne: ['$data.groupCovered', false] }] },
            { $and: [{ $gt: ['$paid', 0] }, { $or: [
              { $eq: ['$paid', '$data.totalPaise'] },
              { $and: [partial, '$data.partialEligible', { $gte: ['$paid', settings.minimumPartialPaise ?? 0] }] },
            ] }] },
          ] }] }, then: 3 },
          { case: { $gt: ['$data.startsOn', today] }, then: 4 },
        ], default: 0 } } } },
      ],
    } },
    { $match: { $expr: { $eq: [{ $min: '$termStatus.rank' }, priority.indexOf(status)] } } },
    { $project: { seq: 1, data: 1 } },
    { $facet: { rows: [{ $sort: { seq: -1 } }, { $skip: (page - 1) * 25 }, { $limit: 25 }], total: [{ $count: 'count' }] } },
  ], { session }).toArray();
  return { rows: result?.rows || [], count: result?.total[0]?.count || 0 };
}
