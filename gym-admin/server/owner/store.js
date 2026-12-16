import { BSON, ObjectId } from 'mongodb';
import { HttpError } from '../n8n.js';
import { workspaceAvailable } from '../phase4/policy.js';
import { ledgerCollections, tenantLedger } from './normalized-store.js';
import { headOnly } from './scopes.js';

const headerProjection = Object.fromEntries(Object.keys(ledgerCollections).map(field => [field, 0]));

export function emptyTenant(gymId, now = new Date()) {
  return {
    _id: gymId, version: 0, createdAt: now, updatedAt: now,
    settings: { timezone: 'Asia/Kolkata', currency: 'INR', reportTime: '22:00',
      partialAllowed: false, minimumPartialPaise: 0, environment: 'staging' },
    plans: [], members: [], memberships: [], payments: [], enquiries: [], reviews: [], intake: [],
    audit: [], sync: { status: 'Pending', desired: 0, applied: -1, attempts: 0 },
  };
}

export function ownerStore(tenants, gyms, normalized) {
  const ledger = normalized && tenantLedger({ ...normalized, tenants });
  return {
    tenants,
    ledger,
    async createWorkspace(state) {
      const head = { ...state };
      if (ledger) {
        const sequences = {};
        for (const field of Object.keys(ledgerCollections)) {
          if (head[field]?.length) throw new Error('New normalized workspaces must have an empty ledger.');
          delete head[field];
          sequences[field] = 0;
        }
        head.ledger = { generation: new ObjectId(), sequences };
        head.memberSequence = 0;
      }
      await tenants.updateOne({ _id: head._id }, { $setOnInsert: head }, { upsert: true });
    },
    async gym(id) {
      const gym = await gyms.findOne({ _id: id });
      return workspaceAvailable(gym) ? gym : null;
    },
    async load(id, select) {
      const state = await tenants.findOne({ _id: id }, select === headOnly ? { projection: headerProjection } : undefined);
      if (!state) throw new HttpError(404, 'Gym owner workspace is not configured.');
      if (state.ledger) {
        if (!ledger) throw new HttpError(503, 'Normalized gym storage is unavailable.');
        if (select === headOnly) {
          delete state.ledger;
          delete state.migrationFence;
          return state;
        }
        return ledger.snapshot(id, select);
      }
      delete state.migrationFence;
      return state;
    },
    async change(id, change, select) {
      for (let i = 0; i < 20; i++) {
        const state = await tenants.findOne({ _id: id });
        if (!state) throw new HttpError(404, 'Gym owner workspace is not configured.');
        if (state.migrationFence) throw new HttpError(409, 'Gym data is being migrated. Retry shortly.');
        if (state.ledger) {
          if (!ledger) throw new HttpError(503, 'Normalized gym storage is unavailable.');
          const result = await ledger.change(id, change, select);
          if (!result.legacy) return result.value;
          continue;
        }
        const version = state.version;
        const result = change(state);
        if (result?.unchanged) return result.value;
        state.updatedAt = new Date();
        state.version++;
        // Mongo's BSON size limit applies to this single-gym atomic aggregate.
        if (BSON.calculateObjectSize(state) > 15 * 1024 * 1024) {
          throw new HttpError(409, 'Gym workspace capacity reached. Contact the platform administrator.');
        }
        if ((await tenants.replaceOne({ _id: id, version, migrationFence: { $exists: false }, ledger: { $exists: false } }, state)).matchedCount) return result?.value;
      }
      throw new HttpError(409, 'Concurrent gym updates. Retry the action.');
    },
  };
}

export async function initOwnerCollections({ tenants, users, sessions }) {
  await Promise.all([
    tenants.createIndex({ 'connection.sheetId': 1 }, { unique: true,
      partialFilterExpression: { 'connection.sheetId': { $type: 'string' } } }),
    tenants.createIndex({ 'sync.status': 1, 'sync.retryAt': 1 }),
    users.createIndex({ email: 1 }, { unique: true }),
    users.createIndex({ gymId: 1, role: 1 }),
    users.createIndex({ gymId: 1, staffSlot: 1 }, { unique: true, partialFilterExpression: { staffSlot: { $type: 'number' } } }),
    sessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    sessions.createIndex({ userId: 1 }),
  ]);
}

export function ownerCollections(db) {
  return {
    tenants: db.collection('gymOperations'),
    users: db.collection('gymUsers'),
    sessions: db.collection('gymSessions'),
  };
}
