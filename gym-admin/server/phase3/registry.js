import { headOnly } from '../owner/scopes.js';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { HttpError } from '../n8n.js';
import { parse } from '../owner/domain.js';

const digits = z.string().regex(/^\d{5,32}$/);
const token = z.string().trim().min(12).max(4096);
const phone = z.string().regex(/^\+?[1-9]\d{7,14}$/);
const locale = z.string().regex(/^[a-z]{2,3}(?:_[A-Z]{2})?$/);
const name = z.string().trim().min(1).max(120).regex(/^[^\r\n]+$/);
const email = z.email().max(254);
const adapter = z.enum(['mock', 'provider']);
const configs = {
  whatsapp: { adapter, businessId: digits, phoneId: digits, accessToken: token, appSecret: token,
    verifyToken: token, testRecipient: phone.optional(), language: locale },
  smtp: { adapter, host: z.string().toLowerCase().regex(/^[a-z0-9.-]{3,253}$/), port: z.union([z.literal(465), z.literal(587)]),
    username: name, password: token, senderName: name, senderEmail: email,
    replyTo: z.union([email, z.literal('')]).optional(), encryption: z.enum(['TLS', 'STARTTLS']), testRecipient: email.optional() },
  razorpay: { adapter, keyId: z.string().regex(/^rzp_(test|live)_[\w]+$/), keySecret: token, webhookSecret: token,
    mode: z.enum(['test', 'live']) },
  upi: { upiId: z.string().regex(/^[a-zA-Z0-9._-]{2,100}@[a-zA-Z0-9.-]{2,64}$/), accountName: name, displayName: name,
    existingQr: z.string().regex(/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/).max(150000).optional() },
  sheets: {}, forms: {}, n8n: {},
};
export const definitions = {
  sheets: ['Google Sheets', 'Staging tracker and reporting projection.', 'Share the approved tracker with the configured Phase 2 service account.'],
  forms: ['Google Forms', 'Signup and enquiry destinations.', 'Set the staging Form editor IDs and confirm both response tabs.'],
  whatsapp: ['WhatsApp Cloud API', 'Approved Meta templates and delivery callbacks.', 'Connect a Meta business number, subscribe its webhooks, then map approved templates.'],
  smtp: ['Email SMTP', 'Branded email and PDF attachments.', 'Use an approved outbound relay with TLS and a verified sender.'],
  razorpay: ['Razorpay', 'Orders, payment links and signed capture events.', 'Verify sandbox keys and captured-payment webhooks before switching to live.'],
  upi: ['Direct UPI', 'Payment QR with manual verification.', 'Verify the bank credit before approving a reference.'],
  n8n: ['n8n Automation', 'Authenticated workflow health and execution status.', 'Store the gym token in n8n Header Auth and run WF-13 to verify.'],
};
const secrets = {
  whatsapp: ['accessToken', 'appSecret', 'verifyToken'], smtp: ['password'],
  razorpay: ['keyId', 'keySecret', 'webhookSecret'],
};
export const cardFields = Object.fromEntries(Object.entries(configs).map(([key, config]) => [key, Object.keys(config)]));

export function vault(encoded) {
  if (typeof encoded !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(encoded)) {
    throw new Error('GYM_INTEGRATION_KEY must be a base64-encoded 32-byte key.');
  }
  const key = Buffer.from(encoded, 'base64');
  function aad(gymId, provider) { return Buffer.from('gym-integrations-v1:' + gymId + ':' + provider); }
  return {
    seal(gymId, provider, fields) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(aad(gymId, provider));
      const data = Buffer.concat([cipher.update(JSON.stringify(fields)), cipher.final()]);
      return { v: 1, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
    },
    open(gymId, provider, envelope) {
      if (!envelope) return {};
      try {
        if (envelope.v !== 1) throw Error('Unknown version');
        const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64'));
        decipher.setAAD(aad(gymId, provider));
        decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
        return JSON.parse(Buffer.concat([decipher.update(Buffer.from(envelope.data, 'base64')), decipher.final()]));
      } catch { throw new HttpError(409, 'Stored integration credentials could not be opened. Check the server encryption key.'); }
    },
  };
}

export function phase3Collections(db) {
  return Object.fromEntries(Object.entries({
    configs: 'gymIntegrations', logs: 'gymAutomationLogs', jobs: 'gymNotificationJobs', receipts: 'gymReceipts',
    events: 'gymProviderEvents', intents: 'gymPaymentIntents', reports: 'gymOwnerReports',
    templates: 'gymMessageTemplates', preferences: 'gymNotificationPreferences',
  }).map(([key, collection]) => [key, db.collection(collection)]));
}

export async function initPhase3(c) {
  await Promise.all([
    c.configs.createIndex({ gymId: 1, provider: 1 }, { unique: true }),
    c.jobs.createIndex({ gymId: 1, key: 1 }, { unique: true }),
    c.jobs.createIndex({ gymId: 1, status: 1, readyAt: 1 }),
    c.jobs.createIndex({ gymId: 1, channel: 1, providerId: 1 }),
    c.jobs.createIndex({ gymId: 1, createdAt: -1 }),
    c.receipts.createIndex({ gymId: 1, paymentId: 1 }, { unique: true }),
    c.receipts.createIndex({ gymId: 1, number: 1 }, { unique: true }),
    c.events.createIndex({ gymId: 1, provider: 1, key: 1 }, { unique: true }),
    c.events.createIndex({ gymId: 1, provider: 1, appliedAt: 1 }),
    c.intents.createIndex({ gymId: 1, requestId: 1 }, { unique: true }),
    c.intents.createIndex({ gymId: 1, providerId: 1 }),
    c.intents.createIndex({ gymId: 1, status: 1, createdAt: -1 }),
    c.reports.createIndex({ gymId: 1, key: 1 }, { unique: true }),
    c.logs.createIndex({ gymId: 1, at: -1 }),
    c.templates.createIndex({ gymId: 1, event: 1 }, { unique: true }),
  ]);
}

export async function insertOnce(collection, query, fields) {
  try {
    const result = await collection.updateOne(query, { $setOnInsert: { ...query, ...fields } }, { upsert: true });
    return Boolean(result.upsertedCount);
  } catch (error) {
    if (error.code !== 11000) throw error;
    return false;
  }
}

export function integrationRegistry({ c, encryption, providers, store, checks, origin = '' }) {
  function card(gymId, provider, row, state) {
    const configured = Boolean(row?.configuration) || (provider === 'n8n' && Boolean(state?.connection?.integrationHash));
    const [name, description, instructions] = definitions[provider];
    return {
      provider, name, description, instructions, fields: cardFields[provider], secretFields: secrets[provider] ?? [],
      config: row?.configuration || {}, masked: row?.masked || {}, enabled: Boolean(row?.enabled),
      state: provider === 'upi' && row?.status === 'Connected' ? 'Configured'
        : row?.status || (configured ? 'Configured' : 'Not Configured'), lastSuccess: row?.verifiedAt,
      lastError: row?.lastError || '', verification: row?.verification, templates: row?.templates || [],
      webhookUrl: ['whatsapp', 'razorpay'].includes(provider) && origin ? origin + '/api/provider-webhooks/' + gymId + '/' + provider : '',
    };
  }

  function checkProvider(provider) {
    if (!Object.hasOwn(configs, provider)) throw new HttpError(404, 'Unknown integration.');
  }

  async function save(gymId, provider, input, actor) {
    checkProvider(provider);
    if (!cardFields[provider].length) throw new HttpError(409, 'Use the existing staging setup for this integration.');
    const old = await c.configs.findOne({ gymId, provider });
    const oldSecrets = encryption.open(gymId, provider, old?.secret);
    for (const field of secrets[provider] ?? []) {
      if (!input[field] && oldSecrets[field]) input[field] = oldSecrets[field];
    }
    const data = parse(z.strictObject(configs[provider]), input);
    if (provider === 'smtp' && (data.port === 465) !== (data.encryption === 'TLS')) {
      throw new HttpError(400, 'Use TLS on port 465 or STARTTLS on port 587.');
    }
    if (provider === 'razorpay' && !data.keyId.startsWith('rzp_' + data.mode + '_')) {
      throw new HttpError(400, 'The key and Razorpay mode must match.');
    }
    if (data.adapter === 'mock' && (await store.load(gymId, headOnly)).settings.environment !== 'staging') {
      throw new HttpError(409, 'Simulated providers require a staging gym.');
    }
    const secretData = {};
    for (const field of secrets[provider] ?? []) { secretData[field] = data[field]; delete data[field]; }
    const record = { gymId, provider, configuration: data, secret: encryption.seal(gymId, provider, secretData),
      masked: Object.fromEntries(Object.keys(secretData).map(key => [key, '••••••••'])),
      revision: randomUUID(), enabled: false, status: 'Configured', updatedAt: new Date() };
    if (old) {
      const guard = old.revision ? { revision: old.revision } : { revision: { $exists: false } };
      if (!(await c.configs.replaceOne({ _id: old._id, ...guard }, record)).matchedCount) {
        throw new HttpError(409, 'Integration was updated. Reload its current settings.');
      }
    } else await c.configs.insertOne(record);
    await log(gymId, actor, 'Configuration saved', provider);
    return card(gymId, provider, record);
  }

  async function log(gymId, actor, action, provider, status) {
    await c.logs.insertOne({ gymId, actor: actor.id, action, provider, ...(status ? { status } : {}), at: new Date() });
  }

  async function connect(gymId, provider, actor) {
    checkProvider(provider);
    const query = { gymId, provider };
    const row = await c.configs.findOne(query);
    if (!row && !checks[provider]) throw new HttpError(409, 'Save the integration configuration first.');
    const revision = row?.revision || randomUUID();
    if (row?.status === 'Testing' && new Date() - row.testStartedAt < 60_000) {
      throw new HttpError(409, 'A connection test is already running.');
    }
    const guarded = row?.revision ? { ...query, revision } : { ...query, revision: { $exists: false } };
    const testId = randomUUID();
    await c.configs.updateOne(guarded, { $set: { status: 'Testing', revision, testId, testStartedAt: new Date() } },
      { upsert: !row });
    const filter = { ...query, revision, testId };
    let change;
    try {
      const config = { ...row?.configuration, ...encryption.open(gymId, provider, row?.secret) };
      const verified = checks[provider] ? await checks[provider](gymId) : await providers.verify(provider, config);
      change = { status: row?.enabled ? 'Active' : 'Connected', verifiedAt: new Date(), lastError: '',
        verification: config.adapter === 'mock' ? 'Simulated' : (verified.verification || 'Verified'),
        templates: verified.templates || [] };
    } catch (error) {
      change = { status: 'Error', enabled: false, verifiedAt: null, templates: [],
        lastError: error instanceof HttpError ? error.message : 'Provider connection test failed.' };
    }
    if (!(await c.configs.updateOne(filter, { $set: change, $unset: { testId: 1 } })).matchedCount) {
      throw new HttpError(409, 'Integration changed during verification.');
    }
    await log(gymId, actor, 'Connection tested', provider, change.status);
    return card(gymId, provider, { ...row, ...change });
  }

  async function toggle(gymId, provider, action, actor) {
    checkProvider(provider);
    if (action === 'disconnect') {
      await c.configs.deleteOne({ gymId, provider });
      await log(gymId, actor, 'Configuration disconnected', provider);
      return card(gymId, provider);
    }
    const row = await c.configs.findOne({ gymId, provider });
    if (!row) throw new HttpError(409, 'Integration configuration is missing.');
    const enabled = action === 'enable';
    if (enabled && (!row.verifiedAt || !['Connected', 'Active', 'Disabled'].includes(row.status))) {
      throw new HttpError(409, 'Pass a provider connection test before enabling.');
    }
    const set = { enabled, status: enabled ? 'Active' : 'Disabled',
      ...(enabled && !row.enabled ? { enabledAt: new Date() } : {}) };
    if (!(await c.configs.updateOne({ _id: row._id, revision: row.revision, status: row.status }, { $set: set,
      $unset: { testId: 1 } })).matchedCount) throw new HttpError(409, 'Integration state changed. Retry the action.');
    await log(gymId, actor, enabled ? 'Integration enabled' : 'Integration disabled', provider);
    return card(gymId, provider, { ...row, ...set });
  }

  return { save, connect, toggle, log,
    async list(gymId) {
      const state = await store.load(gymId, headOnly);
      const rows = await c.configs.find({ gymId }).toArray();
      return Object.keys(definitions).map(provider => card(gymId, provider, rows.find(row => row.provider === provider), state));
    },
    async internal(gymId, provider) {
      const row = await c.configs.findOne({ gymId, provider });
      return row && { ...row, config: { ...row.configuration, ...encryption.open(gymId, provider, row.secret) } };
    },
  };
}
