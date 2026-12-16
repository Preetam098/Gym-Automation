import express from 'express';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ObjectId } from 'mongodb';
import { z } from 'zod';
import { HttpError } from '../n8n.js';
import { todayInIndia } from '../lifecycle.js';
import { authenticateIntegration, createGymUser, ownerAuth, publicUser } from './auth.js';
import {
  admit, archiveMember, audit, changePayment, dashboard, editMember, getMember, getRecord, indexMemberships, parse,
  queueSync, recordPayment, registerPlan, renew, reviewAdmission, schemas, termView, unchanged, value,
} from './domain.js';
import { requireFeature } from '../phase4/policy.js';
import { cutoffAt } from '../phase3/documents.js';
import { admissionScope, archiveScope, dashboardScope, headOnly, memberHistory, memberOnly, paymentDecisionScope,
  paymentRecordScope, plansOnly, renewalScope, reviewScope, termScope, workspaceScope } from './scopes.js';
import { logoBuffer, publicRegistrationUrl, registrationPng, registrationPoster } from './registration-assets.js';

function requestGuard(req, res, next) {
  res.set('Cache-Control', 'no-store');
  if (req.method !== 'GET' && req.get('X-Gym-Owner') !== '1') throw new HttpError(403, 'Open the gym workspace to make changes.');
  next();
}

function requireOwner(req, _res, next) {
  if (req.owner.role !== 'owner') throw new HttpError(403, 'Gym owner permission required.');
  next();
}

function csvCell(value) {
  const text = String(value ?? '');
  const safe = /^[\s]*[=+@-]|^[\t\r\n]/.test(text) ? "'" + text : text;
  return '"' + safe.replaceAll('"', '""') + '"';
}
function memberQuery(query) {
  return {
    search: typeof query.q === 'string' ? query.q.trim().toLowerCase().slice(0, 120) : '',
    status: typeof query.status === 'string' ? query.status : '',
  };
}

function currentSettings(state, gym) {
  return {
    name: gym.name, logo: '', ownerName: gym.contactName || '', contactNumber: gym.phone || '', email: gym.ownerEmail || '',
    address: '', defaultPlanId: '', registrationUrl: '', ...state.settings,
    sheetConnection: state.connection?.sheetId ? state.sync.status : 'Not configured',
    formsStatus: state.formsStatus || 'Verify response destination and plan choices in Google Forms.',
    emailStatus: 'Not enabled in owner workspace', whatsAppStatus: 'Future integration', razorpayStatus: 'Future integration',
  };
}

function listMembers(state, query, today, includeEmail = true) {
  const { search, status } = memberQuery(query);
  const index = indexMemberships(state);
  return state.members.filter(row => Boolean(row.archivedAt) === (status === 'Archived') &&
    [row.name, row.number, row.phone, includeEmail ? row.email : undefined].some(field => field?.toLowerCase().includes(search)))
    .map(member => {
      const { history, ...row } = getMember(state, member, today, index, false);
      return row;
    }).filter(row => !status || status === 'Archived' || row.membership?.status === status).reverse();
}

function operationalPayload(state, actor) {
  return {
    plans: state.plans.filter(row => actor.role === 'owner' || row.active),
    settings: currentSettings(state, actor.gym),
    ...(actor.role === 'owner' ? {
      enquiries: state.enquiries.slice().reverse(),
      reviews: state.reviews.filter(row => row.status === 'Pending').map(row => ({
        id: row.id, name: row.input.name, phone: row.input.phone, email: row.input.email,
        candidateIds: row.candidateIds, source: row.source, createdAt: row.createdAt,
      })),
      payments: state.payments.slice().reverse(),
      audit: state.audit.slice(-150).reverse(),
      sync: { status: state.connection?.sheetId ? state.sync.status : 'Not configured',
        lastSyncAt: state.sync.lastSyncAt, error: state.sync.lastError, attempts: state.sync.attempts,
        lastIntakeAt: state.lastIntakeAt, intakeHealth: state.intakeHealth, formsStatus: state.formsStatus },
    } : {}),
  };
}

export function makeOwnerRoutes({ store, users, sessions, sync, phase3, phase4, attendance, finance, phase7, portal, secureCookies = true }) {
  const router = express.Router();
  const auth = ownerAuth({ store, users, sessions, secure: secureCookies });
  router.use(requestGuard, express.json({ limit: '540kb' }));
  router.post('/login', auth.login);
  router.post('/logout', auth.logout);
  router.use(auth.session);
  if (portal) router.use('/portal',requireOwner,portal.owner);
  if (phase7) router.use('/phase7', phase7.router);
  if(finance) router.use('/finance',finance.owner);
  if(attendance) router.use('/attendance',attendance.owner);
  if (phase4) router.use('/phase4', requireOwner, phase4.owner);
  if (phase3) router.use('/phase3', requireOwner, phase3.owner);
  router.get('/me', async (req, res) => res.json({ id: req.owner.id, email: req.owner.email, role: req.owner.role, gymName: req.owner.gym.name,
    portal: req.owner.role==='owner' && Boolean(await portal?.accessible(req.owner.gym)),
    phase7: Boolean(phase7 && (await store.ledger.get(req.owner.gymId)).ledger), phase3: Boolean(phase3), phase4: Boolean(phase4 && req.owner.gym.phase4), attendance: Boolean(await attendance?.available(req.owner)), finance: Boolean(await finance?.available(req.owner)) }));

  router.get('/workspace', async (req, res) => {
    const compact = req.query.compact === '1';
    const state = await store.load(req.owner.gymId, compact ? workspaceScope(req.owner.role === 'owner') : undefined);
    const payload = operationalPayload(state, req.owner);
    if(phase4 && req.owner.gym.phase4 && req.owner.role==='owner'){
      payload.settings.builtInAvailable = Boolean(req.owner.gym.publicSlug);
      payload.settings.registrationAddress = phase4.registrationAddress(req,state);
    }
    if (phase3 && req.owner.role === 'owner') {
      const cards = await phase3.registry.list(req.owner.gymId);
      for (const [provider, field] of [['smtp', 'emailStatus'], ['whatsapp', 'whatsAppStatus'], ['razorpay', 'razorpayStatus']]) {
        const card = cards.find(item => item.provider === provider);
        payload.settings[field] = card.state + (card.verification === 'Simulated' ? ' · Mock' : '');
      }
    }
    res.json(payload);
  });
  router.get('/dashboard', requireOwner, async (req, res) => {
    res.json(dashboard(await store.load(req.owner.gymId, dashboardScope), new Date()));
  });
  router.get('/payments', requireOwner, async (req, res) => {
    const page = Number(req.query.page || 1);
    if (!Number.isSafeInteger(page) || page < 1 || page > 1000000) throw new HttpError(400, 'Invalid payment page.');
    let total;
    const state = await store.load(req.owner.gymId, async (fetch, _, count) => {
      await fetch('payments', {}, { sort: { seq: -1 }, skip: (page - 1) * 25, limit: 25 });
      total = await count('payments', {});
    });
    const rows = total === undefined ? state.payments.slice().reverse().slice((page - 1) * 25, page * 25) : state.payments;
    res.json({ rows, total: total ?? state.payments.length });
  });
  router.get('/dashboard/context', requireOwner, async (req, res) => {
    const actor = req.owner;
    const now = new Date();
    const start = cutoffAt(todayInIndia(now), '00:00');
    const [finances, visits, automation] = await Promise.all([
      finance && await finance.available(actor)
        ? finance.projection.report(actor.gymId, { start, end: new Date(+now + 1), period: 'daily', cutoff: '00:00' })
        : null,
      attendance && await attendance.available(actor) ? attendance.summary(actor.gymId, start) : null,
      phase4?.healthStatus(actor.gymId),
    ]);
    res.json({
      finance: finances ? { gross: finances.grossPaise, expenses: finances.expensesPaise, net: finances.netCashFlowPaise,
        upcoming: finances.upcomingExpensePaise } : null,
      attendance: visits,
      failedAutomations: automation?.lastAttempt
        ? Object.values(automation.tasks || {}).filter(task => task.status === 'Failed').length : null,
    });
  });

  router.get('/members', async (req, res) => {
    if (req.owner.role !== 'owner' && req.query.status === 'Archived') return res.json(req.query.page ? { rows: [], total: 0 } : []);
    const page = Number(req.query.page);
    const paged = Number.isSafeInteger(page) && page >= 1 && page <= Math.floor(Number.MAX_SAFE_INTEGER / 25);
    const today = todayInIndia(new Date());
    const includeEmail = req.owner.role === 'owner';
    const current = paged && await store.ledger?.page(req.owner.gymId, { page, today, includeEmail, ...memberQuery(req.query) });
    const results = current?.rows ?? listMembers(await store.load(req.owner.gymId), req.query, today, includeEmail);
    const visible = paged && !current ? results.slice((page - 1) * 25, page * 25) : results;
    const rows = req.owner.role === 'owner' ? visible : visible.map(row => ({
      id: row.id, number: row.number, name: row.name, source: row.source,
      phone: row.phone, registeredAt: row.registeredAt, membership: row.membership && {
        status: row.membership.status, planName: row.membership.planName,
        startsOn: row.membership.startsOn, expiresOn: row.membership.expiresOn,
      },
    }));
    res.json(paged ? { rows, total: current?.total ?? results.length } : rows);
  });
  router.get('/members.csv', requireOwner, async (req, res) => {
    const today = todayInIndia(new Date());
    const legacy = state => listMembers(state, req.query, today);
    const rows = store.ledger
      ? store.ledger.exportMembers(req.owner.gymId, { ...memberQuery(req.query), today }, legacy)
      : legacy(await store.load(req.owner.gymId));
    async function* csv() {
      yield ['Member ID', 'Name', 'Phone', 'Email', 'Source', 'Membership', 'Payment'].map(csvCell).join(',');
      for await (const row of rows) {
        yield '\r\n' + [row.number, row.name, row.phone, row.email, row.source,
          row.membership?.status, row.membership?.paymentStatus].map(csvCell).join(',');
      }
    }
    res.type('text/csv').attachment('gym-members.csv');
    await pipeline(Readable.from(csv()), res);
  });
  router.get('/members/:id', async (req, res) => {
    const state = await store.load(req.owner.gymId, memberHistory(req.params.id));
    const row = getMember(state, getRecord(state.members, req.params.id), todayInIndia(new Date()));
    if (req.owner.role === 'owner') return res.json({ ...row, gymId: String(req.owner.gymId) });
    if (row.archivedAt) throw new HttpError(404, 'Member not found.');
    res.json({ id: row.id, number: row.number, name: row.name, phone: row.phone,
      source: row.source, registeredAt: row.registeredAt, membership: row.membership && {
        status: row.membership.status, planName: row.membership.planName, startsOn: row.membership.startsOn, expiresOn: row.membership.expiresOn,
      } });
  });
  router.post('/members', async (req, res) => {
    const input = parse(schemas.admission, req.body);
    const actor = req.owner;
    const source = actor.role === 'owner' ? 'Owner Dashboard' : 'Staff Dashboard';
    res.status(201).json(await store.change(actor.gymId, state => admit(state, input, actor, new Date(), { source }), admissionScope(input, source)));
  });
  router.patch('/members/:id', requireOwner, async (req, res) => {
    const input = parse(schemas.profile, req.body);
    res.json(await store.change(req.owner.gymId, state => editMember(state, req.params.id, input, req.owner, new Date()), memberOnly(req.params.id)));
  });
  router.post('/members/:id/archive', requireOwner, async (req, res) => {
    const { archive } = parse(z.strictObject({ archive: z.boolean() }), req.body);
    res.json(await store.change(req.owner.gymId, state => archiveMember(state, req.params.id, archive, req.owner, new Date()), archiveScope(req.params.id)));
  });
  router.post('/members/:id/renew', requireOwner, async (req, res) => {
    const input = parse(schemas.renewal, req.body);
    res.json(await store.change(req.owner.gymId, state => renew(state, req.params.id, input, req.owner, new Date()), renewalScope(req.params.id)));
  });
  router.post('/memberships/:id/cancel', requireOwner, async (req, res) => {
    res.json(await store.change(req.owner.gymId, state => {
      const term = getRecord(state.memberships, req.params.id);
      if (term.cancelledAt) return unchanged(term);
      if (term.groupId || term.freeze) throw new HttpError(409, 'Resolve the group or freeze before cancelling the membership.');
      const now = new Date();
      if (termView(term, state, todayInIndia(now)).paidPaise) throw new HttpError(409, 'Record any external refunds before cancelling.');
      term.cancelledAt = now.toISOString();
      term.updatedAt = term.cancelledAt;
      queueSync(state, now);
      audit(state, req.owner, 'Membership cancelled', term.id, now);
      return value(term);
    }, termScope(req.params.id)));
  });

  async function savePlan(req, res) {
    const input = parse(schemas.plan, req.body);
    res.json(await store.change(req.owner.gymId, state => registerPlan(state, input, req.owner, new Date(), req.params.id), plansOnly));
  }
  router.post('/plans', requireOwner, savePlan);
  router.patch('/plans/:id', requireOwner, savePlan);

  router.post('/members/:id/payments', requireOwner, async (req, res) => {
    const input = parse(schemas.payment, req.body);
    res.status(201).json(await store.change(req.owner.gymId, state => recordPayment(state, req.params.id, input, req.owner, new Date()), paymentRecordScope(req.params.id, input)));
  });
  router.post('/payments/:id/decision', requireOwner, async (req, res) => {
    const { action } = parse(z.strictObject({ action: z.enum(['verify', 'refund', 'reject']) }), req.body);
    const gymId = req.owner.gymId;
    const payment = await store.change(gymId, state => changePayment(state, req.params.id, action, req.owner, new Date()), paymentDecisionScope(req.params.id));
    if (phase3 && action === 'verify' && payment.receiptFacts) {
      try { await phase3.receipts.materialize(gymId, await store.load(gymId, headOnly), payment); }
      catch { await phase3.registry.log(gymId, req.owner, 'Receipt projection pending', 'receipts', 'Error'); }
    }
    res.json(payment);
  });
  router.post('/reviews/:id', requireOwner, async (req, res) => {
    const { action } = parse(z.strictObject({ action: z.enum(['admit', 'dismiss']) }), req.body);
    res.json(await store.change(req.owner.gymId, state => reviewAdmission(state, req.params.id, action, req.owner, new Date()), reviewScope(req.params.id)));
  });
  router.patch('/enquiries/:id', requireOwner, async (req, res) => {
    const { status } = parse(schemas.enquiryStatus, req.body);
    res.json(await store.change(req.owner.gymId, state => {
      const row = getRecord(state.enquiries, req.params.id);
      if (row.memberId || row.convertedAt) throw new HttpError(409, 'This lead is already converted.');
      row.status = status;
      row.updatedAt = new Date().toISOString();
      audit(state, req.owner, 'Enquiry status changed', row.id, new Date());
      return value(row);
    }));
  });
  router.patch('/settings', requireOwner, async (req, res) => {
    const settings = parse(schemas.settings, req.body);
    if (settings.registrationUrl) {
      if(req.owner.gym.saas && req.body.registrationUrl !== (await store.load(req.owner.gymId)).settings.registrationUrl) requireFeature(req.owner.gym,'google');
      settings.registrationUrl = publicRegistrationUrl(settings.registrationUrl);
    }
    logoBuffer(settings.logo);
    res.json(await store.change(req.owner.gymId, state => {
      if (settings.defaultPlanId && !state.plans.some(row => row.id === settings.defaultPlanId && row.active)) {
        throw new HttpError(409, 'Select an active default plan.');
      }
      const now = new Date();
      Object.assign(state.settings, settings);
      audit(state, req.owner, 'Gym settings saved', null, now);
      queueSync(state, now);
      return value(currentSettings(state, req.owner.gym));
    }));
  });
  router.get('/registration.png', requireOwner, async (req, res) => {
    const state = await store.load(req.owner.gymId);
    const address = phase4 ? phase4.registrationAddress(req,state) : state.settings.registrationUrl;
    res.type('png').send(await registrationPng(address, Boolean(phase4&&state.settings.registrationSource==='built-in')));
  });
  router.get('/registration.pdf', requireOwner, async (req, res) => {
    const state = await store.load(req.owner.gymId);
    const address = phase4 ? phase4.registrationAddress(req,state) : state.settings.registrationUrl;
    await registrationPoster({...state.settings,registrationUrl:address}, req.owner.gym.name, res, Boolean(phase4&&state.settings.registrationSource==='built-in'));
  });
  router.post('/sync/retry', requireOwner, async (req, res) => {
    requireFeature(req.owner.gym,'google');
    await store.change(req.owner.gymId, state => {
      if (!state.connection?.sheetId) throw new HttpError(409, 'Ask the platform administrator to configure your staging workbook.');
      const now = new Date();
      queueSync(state, now);
      audit(state, req.owner, 'Manual Sheet sync requested', null, now);
    });
    res.json(await sync.deliver(req.owner.gymId, false, { retry: true }));
  });

  router.get('/staff', requireOwner, async (req, res) => {
    res.json((await users.find({ gymId: req.owner.gymId, role: 'staff' }).toArray()).map(publicUser));
  });
  router.post('/staff', requireOwner, async (req, res) => {
    const user = await createGymUser(users, req.owner.gymId, req.body, 'staff', req.owner.gym.saas?.entitlements.maxStaff);
    await store.change(req.owner.gymId, state => audit(state, req.owner, 'Staff account created', user.id, new Date()));
    res.status(201).json(user);
  });
  router.patch('/staff/:id', requireOwner, async (req, res) => {
    const { disabled } = parse(z.strictObject({ disabled: z.boolean() }), req.body);
    if (!ObjectId.isValid(req.params.id)) throw new HttpError(404, 'Staff account not found.');
    const id = new ObjectId(req.params.id);
    const query = { _id: id, gymId: req.owner.gymId, role: 'staff' };
    const user = await users.findOneAndUpdate(query, { $set: { disabledAt: disabled ? new Date() : null, updatedAt: new Date() } },
      { returnDocument: 'after' });
    if (!user) throw new HttpError(404, 'Staff account not found.');
    if (disabled) await sessions.deleteMany({ userId: id, gymId: req.owner.gymId });
    await store.change(req.owner.gymId, state => audit(state, req.owner, disabled ? 'Staff disabled' : 'Staff enabled', String(id), new Date()));
    res.json(publicUser(user));
  });
  router.use((_req, _res) => { throw new HttpError(404, 'Unknown gym workspace route.'); });
  return router;
}

export function makeIntegrationRoutes({ store, sync, phase3 }) {
  const router = express.Router();
  router.use(express.json({ limit: '2kb' }));
  router.post('/:gymId/:task', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!ObjectId.isValid(req.params.gymId)) throw new HttpError(401, 'Gym integration authorization required.');
    const gymId = new ObjectId(req.params.gymId);
    let state;
    try { state = await store.load(gymId); }
    catch (error) {
      if (error.status !== 404) throw error;
      throw new HttpError(401, 'Gym integration authorization required.');
    }
    authenticateIntegration(state, req.get('Authorization'));
    const gym=await store.gym(gymId);
    if (!gym) throw new HttpError(409, 'This gym workspace is suspended.');
    if(req.params.task!=='recalculate') requireFeature(gym,'google');
    const { dryRun } = parse(z.strictObject({ dryRun: z.boolean().default(true) }), req.body ?? {});
    const action = req.params.task;
    if (phase3 && action !== 'recalculate' && await phase3.c.configs.findOne({ gymId, provider: 'sheets', status: 'Disabled' })) {
      throw new HttpError(409, 'Google Sheets integration is disabled.');
    }
    if (action === 'intake') {
      try { return res.json(await sync.intake(gymId, dryRun)); }
      catch (error) {
        const message = error instanceof HttpError ? error.message : 'Google intake request failed or timed out.';
        if (!dryRun) await store.change(gymId, current => {
          current.intakeHealth = { error: message, at: new Date().toISOString() };
        });
        throw new HttpError(error instanceof HttpError ? error.status : 502, message);
      }
    }
    if (action === 'recalculate') return res.json(await sync.recalculate(gymId, dryRun));
    if (['projection', 'payments', 'retry'].includes(action)) {
      return res.json(await sync.deliver(gymId, dryRun, { retry: action === 'retry' }));
    }
    throw new HttpError(404, 'Unknown integration task.');
  });
  return router;
}
