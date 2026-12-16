import { portalTasks } from '../phase8/routes.js';
import { phase7Tasks } from '../phase7/automation.js';
import express from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import { ObjectId } from 'mongodb';
import QRCode from 'qrcode';
import { z } from 'zod';
import { HttpError } from '../n8n.js';
import { parse, getRecord } from '../owner/domain.js';
import { requireFeature } from '../phase4/policy.js';
import { headOnly } from '../owner/scopes.js';
import { authenticateIntegration } from '../owner/auth.js';
import { initPhase3, integrationRegistry, phase3Collections, vault, insertOnce, definitions } from './registry.js';
import { providerAdapters } from './providers.js';
import { receiptService, reportLines, reportPdf } from './documents.js';
import { captions, notificationEngine, offsets, render, variables } from './notifications.js';
import { paymentService, signatureMatches } from './payments.js';

const periodSchema = z.enum(['daily', 'weekly', 'monthly']);
const providerSchema = z.enum(Object.keys(definitions));
const shortId = z.string().min(8).max(90);
const amountSchema = z.int().min(1).max(1000000000);
const queryId = id => {
  if (!/^[0-9a-f]{24}$/i.test(id || '')) throw new HttpError(404, 'Record not found.');
  return new ObjectId(id);
};
const hash = data => createHash('sha256').update(data).digest();

function sendPdf(res, name, bytes) {
  res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': 'inline; filename="' + name + '.pdf"',
    'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }).send(bytes);
}
function configuration(body) {
  return parse(z.record(z.string().regex(/^[a-zA-Z][a-zA-Z0-9]*$/), z.union([z.string().max(150000), z.number()])), body);
}
const reminderSchema = z.strictObject({
  offsets: z.array(z.int()).max(7).refine(list => new Set(list).size === list.length && list.every(x => offsets.includes(x))),
  time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/), dueEnabled: z.boolean(),
  interval: z.int().min(1).max(31), maximum: z.int().min(1).max(15),
  daily: z.boolean(), weekly: z.boolean(), monthly: z.boolean(),
});
const templateSchema = z.strictObject({
  event: z.enum(Object.keys(captions)), subject: z.string().min(1).max(120).regex(/^[^\r\n]+$/),
  english: z.string().max(6000), hinglish: z.string().max(6000), draftLanguage: z.enum(['English', 'Hinglish']),
  channels: z.strictObject({ app: z.boolean(), smtp: z.boolean(), whatsapp: z.boolean() }),
  mapping: z.strictObject({ name: z.string().max(100).regex(/^[a-z0-9_]*$/),
    language: z.string().regex(/^[a-z]{2,3}(?:_[A-Z]{2})?$/), parameters: z.array(z.enum(variables)).max(25) }),
});

export async function createPhase3({ db, store, sync, encryptionKey, origin, mode, smtpHosts, adapters, attendance, finance }) {
  const c = phase3Collections(db);
  const encryption = vault(encryptionKey);
  if (origin && (new URL(origin).origin !== origin || !origin.startsWith('https://'))) throw Error('GYM_PUBLIC_ORIGIN must be an HTTPS origin.');
  await initPhase3(c);
  const providers = adapters || providerAdapters({ mode, smtpHosts });
  const checks = {
    sheets: gymId => sync.verify(gymId, 'sheets'),
    forms: gymId => sync.verify(gymId, 'forms'),
    async n8n(gymId) {
      const since = new Date(Date.now() - 86400000);
      const heartbeat = await c.logs.findOne({ gymId, action: 'Authenticated n8n heartbeat', at: { $gte: since } });
      if(heartbeat) return {};
      const shared = await db.collection('gymSharedAutomation').findOne({_id:gymId,lastSuccess:{$gte:since}});
      if(!shared) throw new HttpError(409, 'Run the authenticated WF-13 heartbeat or wait for the shared scheduler.');
      return {verification:'Shared scheduler observed'};
    },
  };
  const registry = integrationRegistry({ c, encryption, providers, store, checks, origin });
  const receipts = receiptService({ c, store });
  const notifications = notificationEngine({ c, store, registry, providers, receipts, attendance, finance });
  attendance?.bindNotifications(notifications);
  const payments = paymentService({ c, store, registry, providers, receipts });
  const webhooks = express.Router();
  const owner = express.Router();
  const admin = express.Router();
  const now = () => new Date();
  const providerFeatures = { whatsapp:'whatsapp', smtp:'email', razorpay:'payments', sheets:'google', forms:'google' };
  owner.use('/integrations/:provider',(req,_res,next)=>{
    const feature=providerFeatures[req.params.provider];
    const canDisable=req.method==='POST' && /^\/(disable|disconnect)$/.test(req.path);
    if(feature && req.method!=='GET' && !canDisable) requireFeature(req.owner.gym,feature);
    next();
  });
  owner.use('/reports',(req,_res,next)=>{requireFeature(req.owner.gym,'reports');next();});
  owner.get('/integrations', async (req, res) => res.json(await registry.list(req.owner.gymId)));
  owner.put('/integrations/:provider', async (req, res) => res.json(await registry.save(req.owner.gymId,
    parse(providerSchema, req.params.provider), configuration(req.body), req.owner)));
  owner.post('/integrations/:provider/:action', async (req, res) => {
    const { gymId } = req.owner;
    const provider = parse(providerSchema, req.params.provider);
    const action = parse(z.enum(['test', 'enable', 'disable', 'disconnect', 'test-send']), req.params.action);
    if (action === 'test') return res.json(await registry.connect(gymId, provider, req.owner));
    if (action !== 'test-send') return res.json(await registry.toggle(gymId, provider, action, req.owner));
    parse(z.strictObject({ confirm: z.literal(true) }), req.body);
    if (!['whatsapp', 'smtp'].includes(provider)) throw new HttpError(400, 'This provider does not send test messages.');
    const integration = await registry.internal(gymId, provider);
    if (!integration?.enabled || !integration.config.testRecipient) throw new HttpError(409, 'Enable the verified provider and set a test recipient.');
    const template = integration.templates?.find(t => t.status === 'APPROVED' && t.category !== 'MARKETING' &&
      !t.document && !t.unsupported && t.language === integration.config.language);
    if (provider === 'whatsapp' && !template) throw new HttpError(409, 'An approved non-promotional template is required on this number.');
    try {
      const { providerId } = await providers.send(provider, integration.config, {
        to: integration.config.testRecipient, template: template?.name, language: template?.language,
        parameters: Array.from({ length: template?.parameters || 0 }, () => 'Owner-authorized test'),
        subject: 'Gym email connection test', text: 'This is the explicitly authorized provider test.',
      });
      await registry.log(gymId, req.owner, 'Explicit test message accepted', provider, 'Sent');
      res.json({ accepted: true, simulated: integration.config.adapter === 'mock', providerId });
    } catch (error) {
      await registry.log(gymId, req.owner, 'Explicit test message failed', provider, error.disposition || 'Failed');
      throw error;
    }
  });

  owner.get('/templates', async (req, res) => res.json(await Promise.all(Object.keys(captions)
    .map(event => notifications.template(req.owner.gymId, event)))));
  owner.put('/templates/:event', async (req, res) => {
    const input = parse(templateSchema, { ...req.body, event: req.params.event });
    for (const text of [input.english, input.hinglish]) {
      for (const match of text.matchAll(/\{\{(.*?)\}\}/g)) if (!variables.includes(match[1])) {
        throw new HttpError(400, 'Local draft contains an unsupported variable.');
      }
    }
    await c.templates.updateOne({ gymId: req.owner.gymId, event: input.event }, { $set: { template: input } }, { upsert: true });
    await registry.log(req.owner.gymId, req.owner, 'Template updated', input.event);
    res.json(input);
  });
  owner.post('/templates/preview', (req, res) => {
    const text = parse(z.strictObject({ text: z.string().max(6000) }), req.body).text;
    const sample = Object.fromEntries(variables.map(key => [key, key.replaceAll('_', ' ')]));
    Object.assign(sample, { member_name: 'Sample Member', member_id: 'GYM-000001', amount_paid: 'INR 1000.00',
      gym_name: req.owner.gym.name, expiry_date: '2027-01-31', pending_amount: 'INR 500.00' });
    res.json({ text: render(text, sample) });
  });

  owner.get('/reminders', async (req, res) => res.json(await notifications.preferences(req.owner.gymId)));
  owner.put('/reminders', async (req, res) => {
    const input = parse(reminderSchema, req.body);
    await c.preferences.updateOne({ _id: req.owner.gymId }, { $set: { reminders: input } }, { upsert: true });
    await registry.log(req.owner.gymId, req.owner, 'Schedule updated', 'reminders');
    res.json(input);
  });
  owner.get('/reminders/preview', async (req, res) => res.json(await notifications.generate(req.owner.gymId, 'preview', true)));
  owner.put('/preferences/:memberId', async (req, res) => {
    const input = parse(z.strictObject({ email: z.boolean(), whatsapp: z.boolean(), promotional: z.boolean(),
      recordedConsent: z.boolean().default(false) }), req.body);
    if (input.promotional && !input.recordedConsent) throw new HttpError(400, 'Confirm recorded promotional consent before enabling.');
    await store.change(req.owner.gymId, state => {
      const member = getRecord(state.members, req.params.memberId);
      member.notificationPreferences = { email: input.email, whatsapp: input.whatsapp, promotional: input.promotional, updatedAt: now().toISOString() };
    });
    await registry.log(req.owner.gymId, req.owner, 'Member preferences updated', 'notifications');
    res.json({ saved: true });
  });

  owner.get('/notifications', async (req, res) => {
    const gymId = req.owner.gymId;
    const workspace = await store.load(gymId);
    const members = new Map(workspace.members.map(row => [row.id, row.name]));
    const jobs = await c.jobs.find({ gymId }).sort({ createdAt: -1 }).limit(100).toArray();
    res.json(jobs.map(row => ({ ...row, recipientName: row.recipientName || members.get(row.memberId) || 'Gym owner' })));
  });
  owner.post('/notifications/:id/retry', async (req, res) => {
    const { confirm } = parse(z.strictObject({ confirm: z.literal(true) }), req.body);
    await notifications.retry(req.owner.gymId, queryId(req.params.id), confirm);
    await registry.log(req.owner.gymId, req.owner, 'Manual delivery retry approved', 'notifications');
    res.json({ queued: true });
  });
  owner.get('/automation-logs', async (req, res) => res.json(await c.logs.find({ gymId: req.owner.gymId }).sort({ at: -1 }).limit(100).toArray()));
  owner.get('/receipts', async (req, res) => res.json(await receipts.list(req.owner.gymId)));
  owner.get('/receipts/:number/pdf', async (req, res) => {
    const { receipt, buffer } = await receipts.get(req.owner.gymId, req.params.number);
    sendPdf(res, receipt.number, buffer);
  });
  owner.get('/reports', async (req, res) => res.json(await c.reports.find({ gymId: req.owner.gymId },
    { projection: { 'brand.logo': 0 } }).sort({ generatedAt: -1 }).limit(50).toArray()));
  owner.get('/reports/:period/preview', async (req, res) => {
    const report = await notifications.report(req.owner.gymId, parse(periodSchema, req.params.period), true);
    const { brand, ...summary } = report;
    res.json({ ...summary, lines: reportLines(report) });
  });
  owner.get('/reports/:id/pdf', async (req, res) => {
    const report = await c.reports.findOne({ gymId: req.owner.gymId, key: req.params.id });
    if (!report) throw new HttpError(404, 'Saved report not found.');
    sendPdf(res, report.key.replace(':', '-'), await reportPdf(report));
  });
  owner.get('/reports/:period/preview.pdf', async (req, res) => {
    const report = await notifications.report(req.owner.gymId, parse(periodSchema, req.params.period), true);
    sendPdf(res, 'preview-' + report.key.replace(':', '-'), await reportPdf(report));
  });
  owner.get('/upi-qr', async (req, res) => {
    const config = await registry.internal(req.owner.gymId, 'upi');
    if (!config?.enabled) throw new HttpError(409, 'Enable the Direct UPI profile first.');
    const { amountPaise } = parse(z.strictObject({ amountPaise: z.coerce.number().int().min(1).max(1000000000).optional() }), req.query);
    const params = new URLSearchParams({ pa: config.config.upiId, pn: config.config.accountName, cu: 'INR' });
    if (amountPaise) params.set('am', (amountPaise / 100).toFixed(2));
    res.type('png').send(await QRCode.toBuffer('upi://pay?' + params.toString().replaceAll('+', '%20'), { width: 440, margin: 4 }));
  });
  owner.get('/payment-intents', async (req, res) => res.json(await c.intents.find({ gymId: req.owner.gymId }).sort({ createdAt: -1 }).limit(50).toArray()));
  owner.post('/payment-intents', async (req, res) => {
    requireFeature(req.owner.gym,'payments');
    const input = parse(z.strictObject({ memberId: shortId, membershipId: shortId, requestId: shortId,
      amountPaise: amountSchema, kind: z.enum(['order', 'link']) }), req.body);
    res.json(await payments.create(req.owner.gymId, input));
  });
  owner.post('/payment-intents/:id/reconcile', async (req, res) => {
    const simulation = req.body?.simulation && parse(z.strictObject({ amount: amountSchema, status: z.enum(['captured', 'failed']) }), req.body.simulation);
    res.json(await payments.reconcile(req.owner.gymId, req.params.id, simulation));
  });

  admin.get('/integrations', async (_req, res) => res.json(await c.configs.find({}, {
    projection: { gymId: 1, provider: 1, enabled: 1, status: 1, verifiedAt: 1, verification: 1, lastError: 1, _id: 0 },
  }).sort({ updatedAt: -1 }).limit(250).toArray()));
  admin.post('/integrations/:gymId/:provider/disable', async (req, res) => res.json(await registry.toggle(
    queryId(req.params.gymId), parse(providerSchema, req.params.provider), 'disable', { id: 'platform-admin' })));

  webhooks.get('/:gymId/whatsapp', async (req, res) => {
    const row = await registry.internal(queryId(req.params.gymId), 'whatsapp');
    const challenge = req.query['hub.challenge'];
    const supplied = req.query['hub.verify_token'];
    if (!row?.config.verifyToken || req.query['hub.mode'] !== 'subscribe' || typeof challenge !== 'string' ||
      typeof supplied !== 'string' || !timingSafeEqual(hash(row.config.verifyToken), hash(supplied))) {
      throw new HttpError(403, 'Webhook verification failed.');
    }
    res.type('text').send(challenge);
  });
  webhooks.post('/:gymId/:provider', express.raw({ type: 'application/json', limit: '250kb' }), async (req, res) => {
    const provider = parse(z.enum(['whatsapp', 'razorpay']), req.params.provider);
    const gymId = queryId(req.params.gymId);
    const row = await registry.internal(gymId, provider);
    const isMeta = provider === 'whatsapp';
    const sig = req.get(isMeta ? 'X-Hub-Signature-256' : 'X-Razorpay-Signature');
    const secret = isMeta ? row?.config.appSecret : row?.config.webhookSecret;
    if (!Buffer.isBuffer(req.body) || !signatureMatches(secret, req.body, isMeta ? /^sha256=(.*)$/.exec(sig || '')?.[1] : sig)) {
      throw new HttpError(401, 'Invalid webhook signature.');
    }
    if (!await store.gym(gymId)) throw new HttpError(409, 'Gym webhook is not currently available.');
    let payload;
    try { payload = JSON.parse(req.body); } catch { throw new HttpError(400, 'Invalid webhook body.'); }
    if (!isMeta) {
      await payments.webhook(gymId, req.get('X-Razorpay-Event-Id') || hash(req.body).toString('hex'), payload);
    } else {
      for (const entry of payload.entry || []) {
        if (String(entry.id) !== row.config.businessId) continue;
        for (const change of entry.changes || []) {
          const body = change.value;
          if (String(body?.metadata?.phone_number_id) !== row.config.phoneId) continue;
          for (const item of body.statuses || []) {
            const status = { sent: 'Sent', delivered: 'Delivered', read: 'Read', failed: 'Failed' }[item.status];
            if (!item.id || !status) continue;
            await insertOnce(c.events, { gymId, provider, key: item.id + ':' + item.status + ':' + item.timestamp },
              { providerId: item.id, status, receivedAt: now() });
          }
          for (const message of body.messages || []) {
            if (!/^(stop|unsubscribe|opt out)$/i.test(message.text?.body?.trim() || '')) continue;
            await store.change(gymId, state => {
              for (const member of state.members.filter(m => m.phone === '+' + message.from)) {
                if (!member.consent) continue;
                member.consent = false;
                member.consentAt = now().toISOString();
                member.updatedAt = member.consentAt;
              }
            });
          }
        }
      }
      await notifications.statusEvents(gymId);
    }
    res.sendStatus(200);
  });

  let phase7, portal;
  const automation = express.Router();
  automation.post('/:gymId/:task', express.json({ limit: '2kb' }), async (req, res) => {
    const gymId = queryId(req.params.gymId);
    let state;
    try { state = await store.load(gymId, headOnly); } catch (error) {
      if (error.status !== 404) throw error;
      throw new HttpError(401, 'Gym integration authorization required.');
    }
    authenticateIntegration(state, req.get('Authorization'));
    const gym=await store.gym(gymId);
    if (!gym) throw new HttpError(409, 'Gym workspace is suspended.');
    if(['daily','summaries'].includes(req.params.task)) requireFeature(gym,'reports');
    const { dryRun } = parse(z.strictObject({ dryRun: z.boolean().default(true) }), req.body ?? {});
    const task = req.params.task;
    try {
      if (task !== 'health' && await c.configs.findOne({ gymId, provider: 'n8n', status: 'Disabled' })) {
        throw new HttpError(409, 'n8n automation is disabled.');
      }
      let result;
      if (portal && portalTasks.includes(task)) {
        result = await portal.run(gymId, task, dryRun);
      } else if (phase7 && phase7Tasks.includes(task)) {
        result = await phase7.run(gymId, task, dryRun);
      } else if (task === 'notify') {
        const events = await notifications.generate(gymId, 'events', dryRun);
        result = { events: dryRun ? events.length : events.queued, ...await notifications.dispatch(gymId, dryRun) };
      } else if (task === 'expiry' || task === 'dues') {
        const events = await notifications.generate(gymId, task, dryRun);
        result = dryRun ? { eligible: events.length } : events;
      } else if (task === 'daily' || task === 'summaries') {
        const periods = task === 'daily' ? ['daily'] : ['weekly', 'monthly'];
        result = [];
        for (const period of periods) {
          const report = await notifications.report(gymId, period, dryRun);
          result.push(dryRun ? { period, key: report.key } : report);
        }
      } else if (task === 'reconcile') {
        if (!dryRun) await notifications.statusEvents(gymId);
        result = dryRun ? { preview: true } : await payments.reconcilePending(gymId);
      } else if(finance && ['finance-recurring','finance-due','finance-budget','finance-monthly'].includes(task)) {
        if(task==='finance-monthly')requireFeature(gym,'reports');
        result=await finance.tasks(gymId,task,dryRun,notifications);
      } else if (attendance && ['attendance-inactive','attendance-cleanup','attendance-reports'].includes(task)) {
        requireFeature(gym,'attendance');
        result=await attendance.jobs(gymId,task,dryRun,notifications);
      } else if (task === 'retry') result = await notifications.dispatch(gymId, dryRun, { retry: true });
      else if (task === 'health') {
        if (!dryRun) await registry.log(gymId, { id: 'n8n' }, 'Authenticated n8n heartbeat', 'n8n', 'OK');
        result = { queued: await c.jobs.countDocuments({ gymId, status: { $in: ['Queued', 'Retry'] } }), sync: state.sync.status };
      } else throw new HttpError(404, 'Unknown automation task.');
      res.json({ task, dryRun, result });
    } catch (error) {
      if (!dryRun) await registry.log(gymId, { id: 'n8n' }, 'Automation failed', task, 'Error');
      throw error;
    }
  });
  return { bindPortal(service) { portal = service; }, bindPhase7(service) { phase7 = service; }, c, registry, receipts, notifications, payments, owner, admin, automation, webhooks };
}
