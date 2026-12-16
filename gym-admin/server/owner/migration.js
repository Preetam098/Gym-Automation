import { BSON, ObjectId } from 'mongodb';
import { createHash } from 'node:crypto';
import { ledgerCollections, initLedger, ledgerScope, tenantLedger, wrapRow } from './normalized-store.js';

const fields = Object.keys(ledgerCollections);
const limit = 15 * 1024 * 1024;
const chunk = 250;
const txFence = token => ({ migrationFence: token });
const dataDigest = data => createHash('sha256').update(BSON.serialize(data)).digest('hex');
const blankCounts = () => Object.fromEntries(fields.map(field => [field, 0]));

export async function assertReplicaSet(db) {
  const hello = await db.admin().command({ hello: 1 });
  if (!hello.setName || !hello.logicalSessionTimeoutMinutes) throw Error('Normalized gym storage requires a MongoDB replica set.');
}

export function migrationService({ client, db }) {
  const tenants = db.collection('gymOperations');
  const jobs = db.collection('gymLedgerMigrations');
  const snapshots = db.collection('gymLedgerLegacySnapshots');
  const ledger = tenantLedger({ client, db, tenants });
  const status = id => jobs.findOne({ _id: id });
  const analyze = async id => {
    const head = await ledger.get(id);
    const state = head.ledger ? await ledger.snapshot(id) : head;
    const counts = Object.fromEntries(fields.map(field => [field, state[field]?.length || 0]));
    const paymentTotals = {};
    for (const row of state.payments || []) paymentTotals[row.status] = (paymentTotals[row.status] || 0) + row.amountPaise;
    return { gymId: id, mode: head.ledger ? 'normalized' : 'legacy', version: head.version,
      headBytes: BSON.calculateObjectSize(head), counts, paymentTotals };
  };

  async function start(id) {
    return ledger.transact(async session => {
      const source = await ledger.get(id, session);
      if (source.ledger) throw Error('Gym is already normalized.');
      const existing = await jobs.findOne({ _id: id }, { session });
      if (existing?.state === 'Copying' && source.migrationFence?.equals(existing.generation)) return existing;
      if (source.migrationFence) throw Error('Gym already has a migration fence.');
      const job = { _id: id, state: 'Copying', sourceVersion: source.version, generation: new ObjectId(),
        done: blankCounts(), startedAt: new Date() };
      await tenants.updateOne({ _id: id, version: source.version }, { $set: txFence(job.generation) }, { session });
      await jobs.replaceOne({ _id: id }, job, { upsert: true, session });
      return job;
    });
  }

  async function reconcile(source, scope, session) {
    const counts = blankCounts();
    for (const field of fields) {
      const expected = source[field] || [];
      const records = ledger.tables[field].find(scope, { session, sort: { seq: 1 } });
      try {
        for await (const row of records) {
          const offset = counts[field]++;
          if (row.seq !== offset + 1 || !expected[offset] || dataDigest(row.data) !== dataDigest(expected[offset])) {
            throw Error('Reconciliation mismatch in ' + field + ' at row ' + offset);
          }
        }
      } finally { await records.close(); }
      if (counts[field] !== expected.length) throw Error('Reconciliation count mismatch in ' + field);
    }
    return counts;
  }

  async function migrate(id, { stepLimit = Infinity, dryRun = false } = {}) {
    if (dryRun) {
      const report = await analyze(id);
      const source = await ledger.get(id);
      const scope = { gymId: id, generation: new ObjectId() };
      for (const field of fields) {
        const keys = new Set();
        for (const [i, entry] of (source[field] || []).entries()) {
          const row = wrapRow(field, scope, entry, i + 1);
          if (typeof row.key !== 'string' || !row.key || keys.has(row.key)) throw Error('Missing or duplicate source key in ' + field);
          keys.add(row.key);
          if (BSON.calculateObjectSize(row) > limit) throw Error('Oversized row in ' + field);
        }
      }
      return report;
    }
    await assertReplicaSet(db);
    await initLedger(db);
    const completed = await status(id);
    const workspace = await ledger.get(id);
    if (workspace.ledger) {
      if (completed?.state === 'Completed' && workspace.ledger.generation.equals(completed.generation)) return completed;
      return { gymId: id, state: 'AlreadyNormalized' };
    }
    const job = await start(id);
    const source = await ledger.get(id);
    const scope = { gymId: id, generation: job.generation };
    let steps = 0;
    for (const field of fields) {
      const rows = source[field] || [];
      for (let i = job.done[field]; i < rows.length; i += chunk) {
        if (steps >= stepLimit) return status(id);
        const documents = rows.slice(i, i + chunk).map((data, at) => wrapRow(field, scope, data, i + at + 1));
        await ledger.tables[field].bulkWrite(documents.map(row => ({
          updateOne: { filter: { ...scope, key: row.key }, update: { $setOnInsert: row }, upsert: true },
        })), { writeConcern: { w: 'majority' } });
        const checkpoint = await jobs.updateOne({ _id: id, state: 'Copying', generation: job.generation },
          { $max: { ['done.' + field]: i + documents.length } });
        if (!checkpoint.matchedCount) throw Error('Migration changed during copy.');
        steps++;
      }
    }

    return ledger.transact(async session => {
      const head = await ledger.get(id, session);
      if (head.ledger?.generation.equals(job.generation)) return jobs.findOne({ _id: id }, { session });
      if (head.version !== job.sourceVersion || !head.migrationFence?.equals(job.generation)) throw Error('Source changed during migration.');
      const sequences = await reconcile(head, scope, session);
      const { migrationFence, ...original } = head;
      await snapshots.insertOne({ _id: job.generation, gymId: id, at: new Date(), source: original }, { session });
      const next = { ...original, version: original.version + 1, ledger: { generation: job.generation, sequences } };
      next.memberSequence ??= sequences.members;
      for (const field of fields) delete next[field];
      await tenants.replaceOne({ _id: id, ...txFence(job.generation) }, next, { session });
      const changes = { state: 'Completed', completedAt: new Date(), headBytes: BSON.calculateObjectSize(next), done: sequences };
      await jobs.updateOne({ _id: id, generation: job.generation }, { $set: changes }, { session });
      return { ...job, ...changes };
    });
  }

  async function rollback(id) {
    await assertReplicaSet(db);
    return ledger.transact(async session => {
      const head = await ledger.get(id, session);
      const job = await jobs.findOne({ _id: id }, { session });
      if (!job) throw Error('No migration exists for this gym.');
      if (job.state === 'RolledBack') return job;
      if (job.state === 'Copying') {
        await tenants.updateOne({ _id: id, ...txFence(job.generation) }, { $unset: { migrationFence: 1 } }, { session });
      } else {
        if (!head.ledger?.generation.equals(job.generation)) throw Error('Active generation does not match migration.');
        // Rebuild from the current ledger, including all writes made after cutover.
        const { state } = await ledger.read(head, session);
        state.version++;
        state.updatedAt = new Date();
        if (BSON.calculateObjectSize(state) > limit) throw Error('Current data exceeds the legacy BSON cap. Keep normalized storage active.');
        await tenants.replaceOne({ _id: id, version: head.version }, state, { session });
      }
      await jobs.updateOne({ _id: id, generation: job.generation }, { $set: { state: 'RolledBack', rolledBackAt: new Date() } }, { session });
      return jobs.findOne({ _id: id }, { session });
    });
  }
  async function verify(id) {
    const current = await ledger.get(id);
    const job = await status(id);
    if (job?.state === 'Copying') {
      const counts = await reconcile(current, { gymId: id, generation: job.generation });
      return { gymId: id, copyMatches: true, counts };
    }
    if (job?.state !== 'Completed' || !current.ledger) throw Error('No active migration copy to reconcile.');
    const backup = await snapshots.findOne({ _id: job.generation, gymId: id });
    if (!backup) throw Error('Original migration snapshot is missing.');
    if (current.version !== job.sourceVersion + 1) {
      return { ...(await analyze(id)), copyMatches: null, reason: 'Operational writes followed cutover. Use the current totals for reconciliation.' };
    }
    const counts = await reconcile(backup.source, ledgerScope(current));
    return { gymId: id, copyMatches: true, counts };
  }
  return { analyze, status, migrate, verify, rollback, batch: () => tenants.find({}, { projection: { _id: 1 } }) };
}
