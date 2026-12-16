import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import express from 'express';
import { ObjectId } from 'mongodb';
import { z } from 'zod';
import { HttpError } from './n8n.js';
import { paymentHistory, resumePaidGym, updateInvoice } from './billing.js';
import { gymAction, todayInIndia, unlockedAt } from './lifecycle.js';
import { currentWorkflowId, protectedSheetId } from './workflow.js';

const email = z.email().max(254);
const optional = z.string().trim().max(300).optional().default('');
const contactFields = {
  contactName: z.string().trim().max(80).optional(),
  phone: z.string().trim().max(32).optional(),
  city: z.string().trim().max(80).optional(),
};
const notificationFields = {
  emailEnabled: z.boolean().optional().default(true),
  whatsappEnabled: z.boolean().optional().default(false),
  whatsappCredentialId: optional,
  whatsappCredentialName: optional,
  whatsappPhoneNumberId: optional,
  whatsappTemplate: optional,
  whatsappLanguage: optional,
  whatsappHour: z.int().min(0).max(23).optional().default(9),
};
const notificationInput = z.strictObject({
  ...notificationFields, fromEmail: z.union([email, z.literal('')]), reportHour: z.int().min(0).max(23),
  smtpCredentialId: optional, smtpCredentialName: optional,
});
const intakeInput = z.strictObject({
  name: z.string().trim().min(2).max(80),
  ownerEmail: email,
  ...contactFields,
  notes: z.string().trim().max(500).optional().default(''),
});
const duplicateIntake = 'This gym and owner are already in Client gyms. Open the existing record to continue.';
const intakeIdentity = (name, ownerEmail) => JSON.stringify([name.toLowerCase(), ownerEmail.toLowerCase()]);
const gymInput = z.strictObject({
  name: z.string().trim().min(2).max(80),
  ownerEmail: email,
  fromEmail: z.union([email, z.literal('')]).optional().default(''),
  sheetUrl: optional,
  enquiryUrl: optional,
  signupUrl: optional,
  sheetsCredentialId: optional,
  sheetsCredentialName: optional,
  smtpCredentialId: optional,
  smtpCredentialName: optional,
  reportHour: z.int().min(0).max(23),
  ...notificationFields,
  ...contactFields,
  notes: z.string().trim().max(500).optional().default(''),
});
const reservedForms = new Set([
  '1fUVPN4WzMndrzV2pCbp2ZaXWAU1-cZfD8CwfnK2bY3o',
  '1EBZEOiPU-ui4HWruq16vokWveocgzp1WIgoUfOQO4dE',
  '1FAIpQLSc_PlUbDvabY38ZyOMtWh12PrCIKpdkKbmoTu1-fiP1dbg7fw',
  '1FAIpQLSdFtYZHGYaX-rHvB3zCinvV_lRH0_xIBRa4pV-vr64CwokFuw',
]);

function googleLink(value, type, label) {
  if (!value) return {};
  let url;
  try { url = new URL(value); } catch { throw new HttpError(400, `Enter a valid ${label} link.`); }
  const path = type === 'sheet'
    ? /^\/spreadsheets\/d\/([\w-]{20,})\/(?:edit|view)\/?$/
    : /^\/forms\/(?:u\/\d+\/)?d\/e\/([\w-]{20,})\/viewform\/?$/;
  const id = path.exec(url.pathname)?.[1];
  if (url.origin !== 'https://docs.google.com' || url.username || url.password || !id) {
    throw new HttpError(400, `Enter a Google ${label} link from docs.google.com.`);
  }
  if (id === protectedSheetId || reservedForms.has(id)) {
    throw new HttpError(400, 'Use a separate client template. The existing gym Sheet and Forms are protected.');
  }
  const canonical = type === 'sheet' ? `/spreadsheets/d/${id}/edit` : `/forms/d/e/${id}/viewform`;
  return { id, url: url.origin + canonical };
}

function validateNotifications(gym, mode) {
  if (mode === 'connected' && gym.emailEnabled !== false && (!gym.fromEmail || !gym.smtpCredentialId || !gym.smtpCredentialName)) {
    throw new HttpError(400, 'Email requires a sender address and both SMTP credential fields.');
  }
  if (gym.smtpCredentialId && !/^[\w-]{1,100}$/.test(gym.smtpCredentialId)) {
    throw new HttpError(400, 'Enter the SMTP credential ID shown in n8n.');
  }
  if (gym.whatsappEnabled && (!/^[\w-]{1,100}$/.test(gym.whatsappCredentialId) || !gym.whatsappCredentialName ||
    !/^\d{5,25}$/.test(gym.whatsappPhoneNumberId) || !/^[a-z0-9_]{1,128}$/.test(gym.whatsappTemplate) ||
    !/^[a-z]{2,3}(?:_[A-Z]{2})?$/.test(gym.whatsappLanguage))) {
    throw new HttpError(400, 'WhatsApp requires an n8n credential ID/name, numeric phone number ID, approved template name and language such as en_US.');
  }
}

function validate(input, mode) {
  const parsed = gymInput.safeParse(input);
  if (!parsed.success) {
    const { path, message } = parsed.error.issues[0];
    throw new HttpError(400, `${path.length ? path.join('.') + ' — ' : ''}${message}`);
  }
  const gym = parsed.data;
  const requiredFields = [
    ['sheetUrl', 'Gym Sheet URL'],
    ['enquiryUrl', 'Enquiry Form URL'],
    ['signupUrl', 'Member Signup Form URL'],
  ];
  if (mode === 'connected') {
    requiredFields.push(
      ['sheetsCredentialId', 'Google Sheets credential ID'],
      ['sheetsCredentialName', 'Google Sheets credential name'],
    );
  }
  const missing = requiredFields.filter(([field]) => !gym[field]).map(([, label]) => label);
  if (missing.length) throw new HttpError(400, 'Required fields missing: ' + missing.join(', ') + '.');
  validateNotifications(gym, mode);
  const sheet = googleLink(gym.sheetUrl, 'sheet', 'Sheet');
  const enquiry = googleLink(gym.enquiryUrl, 'form', 'Enquiry Form responder');
  const signup = googleLink(gym.signupUrl, 'form', 'Signup Form responder');
  if (enquiry.id && enquiry.id === signup.id) throw new HttpError(400, 'Enquiry and Signup need separate Forms.');
  const details = {
    ...gym, ownerEmail: gym.ownerEmail.toLowerCase(), sheetUrl: sheet.url || '',
    enquiryUrl: enquiry.url || '', signupUrl: signup.url || '',
  };
  const unique = {
    sheetId: sheet.id, formIds: [enquiry.id, signup.id].filter(Boolean),
    sheetsCredentialId: gym.sheetsCredentialId || undefined, smtpCredentialId: gym.smtpCredentialId || undefined,
  };
  for (const [kind, id] of Object.entries(unique)) {
    if (kind.endsWith('CredentialId') && id && !/^[\w-]{1,100}$/.test(id)) {
      throw new HttpError(400, 'Use the credential ID shown in the n8n credential editor URL.');
    }
  }
  if (!unique.formIds.length) delete unique.formIds;
  return { ...details, ...unique };
}

const hash = value => createHash('sha256').update(value).digest();
const objectId = value => {
  if (!/^[a-f\d]{24}$/i.test(value)) throw new HttpError(404, 'Gym not found.');
  return new ObjectId(value);
};
const lifecycleInput = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('suspend'),
    reason: z.enum(['Payment pending', 'Client requested', 'Other']),
    detail: z.string().trim().max(500).optional().default(''),
  }),
  z.strictObject({ action: z.enum(['resume', 'delete', 'restore']) }),
]);
const billingInput = z.strictObject({
  feePaise: z.int().positive().max(10000000000),
  dueDate: z.iso.date(),
  paymentStatus: z.enum(['Paid', 'Unpaid']),
  revision: z.int().nonnegative(),
});

export async function initCollection(gyms) {
  await gyms.createIndexes([
    ...['sheetId', 'formIds', 'sheetsCredentialId', 'smtpCredentialId', 'workflowId', 'intakeKey'].map(key => ({
      key: { [key]: 1 }, unique: true, partialFilterExpression: { [key]: { $type: 'string' } },
    })),
    { key: { updatedAt: -1 } },
    { key: { 'billing.paymentStatus': 1, 'billing.dueDate': 1 } },
  ]);
}

export function createApp({ gyms, n8n, admin, dist, owner }) {
  const app = express();
  app.disable('x-powered-by');
  if (owner) {
    if(owner.portal) app.use('/api/member',owner.portal.memberApi);
    if(owner.attendance) app.use('/api/attendance-public',owner.attendance.publicRoutes);
    if (owner.phase4) app.use('/api/public', owner.phase4.publicRoutes);
    app.use('/api/owner', owner.routes);
    app.use('/api/integrations/gym', owner.integrations);
    if (owner.phase3) {
      app.use('/api/provider-webhooks', owner.phase3.webhooks);
      app.use('/api/automations/gym', owner.phase3.automation);
    }
    if (dist) {
      if (owner.portal) {
        app.get(['/member','/member/:page'],(_req,res)=>res.set({
          'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY','X-Content-Type-Options':'nosniff',
        }).sendFile('index.html',{root:dist}));
        app.get('/member-pwa/app.webmanifest',(req,res)=>{
          const gym=typeof req.query.gym==='string' && /^[a-zA-Z0-9-]{20,95}$/.test(req.query.gym) ? req.query.gym : '';
          res.type('application/manifest+json').set('Cache-Control','no-cache').send({
            id:'/member'+(gym?'?gym='+gym:''),name:'Gym Member Portal',short_name:'My Gym',
            start_url:'/member/dashboard'+(gym?'?gym='+gym:''),scope:'/member',display:'standalone',
            background_color:'#eff4f0',theme_color:'#12372d',
            icons:[192,512].map(size=>({src:'/member-pwa/icon-'+size+'.png',sizes:size+'x'+size,type:'image/png',purpose:'any maskable'})),
          });
        });
        app.use('/member-pwa',express.static(join(dist,'member-pwa'),{index:false,setHeaders(res) {
          res.set({'Service-Worker-Allowed':'/member','Cache-Control':'no-cache','X-Content-Type-Options':'nosniff'});
        }}));
      }
      if (owner.phase4) app.get(['/owner/setup','/join/:slug'], (_req,res) => res.set({'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY','X-Content-Type-Options':'nosniff'}).sendFile('index.html',{root:dist}));
      if(owner.attendance) app.get('/attendance/:gym',(_req,res)=>res.set({'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY'}).sendFile('index.html',{root:dist}));
      app.get('/owner', (_req, res) => res.set('Cache-Control', 'no-store').sendFile('index.html', { root: dist }));
      app.use('/assets', express.static(join(dist, 'assets'), {
        fallthrough: true, maxAge: '1y', immutable: true,
      }));
    }
  }
  app.use((req, res, next) => {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' });
    if (admin) {
      const expected = 'Basic ' + Buffer.from(`${admin.username}:${admin.password}`).toString('base64');
      if (!timingSafeEqual(hash(req.get('authorization') || ''), hash(expected))) {
        return res.set('WWW-Authenticate', 'Basic realm="Gym Administration", charset="UTF-8"')
          .status(401).json({ error: 'Admin sign-in required.' });
      }
    }
    next();
  });
  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (['POST', 'PATCH'].includes(req.method) && req.get('X-Gym-Admin') !== '1' &&
        !/^\/(owner|automations|provider-webhooks)\//.test(req.path)) {
      throw new HttpError(403, 'Open the admin panel to make changes.');
    }
    next();
  });
  if (owner?.phase4 && admin) app.use('/api/phase4-admin', owner.phase4.admin);
  app.use(express.json({ limit: '12kb' }));
  if (owner?.phase4) app.use('/api/gyms/:id', async (req,_res,next)=>{
    if(req.method!=='GET' && /^[a-f0-9]{24}$/i.test(req.params.id) && await gyms.findOne({_id:objectId(req.params.id),'phase4.jobId':{$exists:true}},{projection:{_id:1}})) {
      throw new HttpError(409,'Manage this gym from its onboarding details.');
    }
    next();
  });
  if (owner?.phase3 && admin) app.use('/api/phase3-admin', owner.phase3.admin);
  async function protectManagedSheet(sheetId) {
    if (sheetId && await owner?.tenants.findOne({ 'connection.sheetId': sheetId }, { projection: { _id: 1 } })) {
      throw new HttpError(409, 'This workbook belongs to the MongoDB-backed owner workspace.');
    }
  }

  function view(gym) {
    const { _id, formIds, intakeKey, provisionToken, provisionUntil, provisionName, suspendedVersionId, serviceState, billing, ...rest } = gym;
    const invoice = billing && { ...billing, paymentHistory: paymentHistory(billing) };
    return { ...rest, billing: invoice, state: serviceState || gym.state, willRepublish: Boolean(suspendedVersionId),
      id: _id.toString(), workflowUrl: gym.workflowId ? n8n.link(gym.workflowId) || gym.externalWorkflowUrl || null : null };
  }

  async function getGym(value) {
    const gym = await gyms.findOne({ _id: objectId(value) });
    if (!gym) throw new HttpError(404, 'Gym not found.');
    return gym;
  }

  async function intakeKeyUpdate(name, ownerEmail, gym) {
    const intakeKey = intakeIdentity(name, ownerEmail);
    if (gym && intakeIdentity(gym.name, gym.ownerEmail) === intakeKey) return {};
    const other = await gyms.findOne({ name, ownerEmail, ...(gym ? { _id: { $ne: gym._id } } : {}) },
      { collation: { locale: 'en', strength: 2 } });
    if (other) throw new HttpError(409, duplicateIntake);
    return { intakeKey };
  }

  app.get('/api/gyms', async (_req, res) => {
    const rows = await gyms.find().sort({ updatedAt: -1 }).toArray();
    res.json({ mode: n8n.mode, today: todayInIndia(new Date()), gyms: rows.map(view),
      ...(owner?.phase3 ? { phase3: true } : {}), ...(owner?.phase4 ? { phase4: true } : {}) });
  });
  async function createGym(fields, res) {
    const gym = {
      ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)),
      _id: new ObjectId(), state: 'Not set up', createdAt: new Date(), updatedAt: new Date(),
    };
    await gyms.insertOne(gym);
    res.status(201).json(view(gym));
  }
  app.post('/api/gyms', async (req, res) => {
    const fields = validate(req.body, n8n.mode);
    await protectManagedSheet(fields.sheetId);
    await n8n.validateCredentials(fields);
    await createGym(fields, res);
  });
  app.post('/api/gyms/intake', async (req, res) => {
    const result = intakeInput.safeParse(req.body);
    if (!result.success) throw new HttpError(400, 'Enter a gym name and valid owner email. Check the length of the optional fields.');
    const { name } = result.data;
    const ownerEmail = result.data.ownerEmail.toLowerCase();
    await createGym({
      ...result.data, ownerEmail, ...await intakeKeyUpdate(name, ownerEmail),
      reportHour: 8, createdViaIntake: true,
    }, res);
  });
  app.patch('/api/gyms/:id/intake', async (req, res) => {
    const parsed = intakeInput.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, 'Enter a gym name and valid owner email. Check the length of the optional fields.');
    const gym = await getGym(req.params.id);
    if (!gym.createdViaIntake || gym.workflowId === currentWorkflowId) throw new HttpError(404, 'Intake client not found.');
    if (gym.serviceState === 'Archived') throw new HttpError(409, 'Restore this gym before editing it.');
    const ownerEmail = parsed.data.ownerEmail.toLowerCase();
    if (gym.workflowId && ownerEmail !== gym.ownerEmail.toLowerCase()) {
      throw new HttpError(409, 'The owner email is already used by the n8n workflow. Edit the recipient in n8n.');
    }
    const identity = await intakeKeyUpdate(parsed.data.name, ownerEmail, gym);
    const saved = await gyms.findOneAndUpdate({
      _id: gym._id, name: gym.name, ownerEmail: gym.ownerEmail, workflowId: gym.workflowId ?? { $exists: false },
      serviceState: { $ne: 'Archived' }, ...unlockedAt(new Date()),
    }, {
      $set: { ...parsed.data, ownerEmail: gym.workflowId ? gym.ownerEmail : ownerEmail, ...identity, updatedAt: new Date() },
    }, { returnDocument: 'after' });
    if (!saved) throw new HttpError(409, 'The gym changed or another action is in progress. Reopen the client before saving.');
    res.json(view(saved));
  });
  app.patch('/api/gyms/:id', async (req, res) => {
    const gym = await getGym(req.params.id);
    if (gym.serviceState === 'Archived') throw new HttpError(409, 'Restore this gym before editing it.');
    const editingMissing = n8n.mode === 'connected' && gym.state === 'Missing' && !gym.serviceState &&
      gym.workflowId && gym.workflowId !== currentWorkflowId;
    if (gym.workflowId && !editingMissing) {
      const result = z.strictObject({
        name: z.string().trim().min(2).max(80).optional(), ...contactFields, notes: z.string().trim().max(500),
      }).safeParse(req.body);
      if (!result.success) throw new HttpError(409, 'After provisioning, edit the display name, contact details and notes here. Change workflow settings in n8n.');
      const identity = gym.createdViaIntake && result.data.name ? await intakeKeyUpdate(result.data.name, gym.ownerEmail, gym) : {};
      const saved = await gyms.findOneAndUpdate({ _id: gym._id, serviceState: { $ne: 'Archived' }, ...unlockedAt(new Date()) }, {
        $set: { ...result.data, ...identity, updatedAt: new Date() },
      }, { returnDocument: 'after' });
      if (!saved) throw new HttpError(409, 'Another action is in progress. Refresh the gym before editing.');
      return res.json(view(saved));
    }
    const fields = validate(req.body, n8n.mode);
    await protectManagedSheet(fields.sheetId);
    await n8n.validateCredentials(fields);
    if (editingMissing && (await n8n.status(gym)).state !== 'Missing') {
      throw new HttpError(409, 'The workflow is available again. Refresh its status before editing.');
    }
    const identity = gym.createdViaIntake ? await intakeKeyUpdate(fields.name, fields.ownerEmail, gym) : {};
    const entries = Object.entries({ ...fields, ...identity });
    const editable = editingMissing
      ? { workflowId: gym.workflowId, state: 'Missing', serviceState: { $exists: false } }
      : { workflowId: { $exists: false }, serviceState: { $ne: 'Archived' } };
    const saved = await gyms.findOneAndUpdate({ _id: gym._id, ...editable, ...unlockedAt(new Date()) }, {
      $set: { ...Object.fromEntries(entries.filter(([, value]) => value !== undefined)), updatedAt: new Date() },
      $unset: Object.fromEntries(entries.filter(([, value]) => value === undefined).map(([key]) => [key, 1])),
    }, { returnDocument: 'after' });
    if (!saved) throw new HttpError(409, 'Draft provisioning is in progress. Refresh the gym before editing.');
    res.json(view(saved));
  });

  app.post('/api/gyms/:id/setup', async (req, res) => {
    const id = objectId(req.params.id);
    const token = randomUUID();
    const now = new Date();
    const gym = await gyms.findOneAndUpdate({ _id: id, serviceState: { $exists: false },
      $and: [unlockedAt(now)],
      $or: [
        { workflowId: { $exists: false } },
        ...(n8n.mode === 'connected' ? [{ workflowId: { $type: 'string', $ne: currentWorkflowId }, state: 'Missing' }] : []),
      ],
    }, [{ $set: { provisionToken: token, provisionUntil: new Date(now.getTime() + 60000),
      provisionName: { $ifNull: ['$provisionName', '$name'] } } }], { returnDocument: 'after' });
    if (!gym) {
      const existing = await getGym(req.params.id);
      if (existing.workflowId === currentWorkflowId) throw new HttpError(409, 'The existing gym workflow is protected.');
      if (existing.serviceState) throw new HttpError(409, 'Resume this gym before creating a workflow.');
      if (existing.state === 'Missing' && n8n.mode === 'connected') {
        throw new HttpError(409, 'Draft recreation is in progress. Refresh in a moment.');
      }
      if (existing.workflowId) return res.json(view(existing));
      throw new HttpError(409, 'Draft provisioning is in progress. Refresh in a moment.');
    }
    try {
      if (gym.workflowId) {
        const { state } = await n8n.status(gym);
        if (state !== 'Missing') {
          const restored = await gyms.findOneAndUpdate({ _id: id, provisionToken: token }, {
            $set: { state, checkedAt: new Date() },
          }, { returnDocument: 'after' });
          if (!restored) throw new HttpError(409, 'The gym changed. Refresh and retry.');
          return res.json(view(restored));
        }
      }
      if (!gym.sheetId || !gym.enquiryUrl || !gym.signupUrl) {
        throw new HttpError(400, 'Save the Sheet and both Form responder links before creating a draft.');
      }
      await protectManagedSheet(gym.sheetId);
      if (gym.sheetId === protectedSheetId || gym.formIds?.some(id => reservedForms.has(id))) {
        throw new HttpError(409, 'The existing gym’s Sheet and Forms are protected.');
      }
      if (n8n.mode === 'connected' && (!gym.sheetsCredentialId || !gym.sheetsCredentialName)) {
        throw new HttpError(400, 'Set the Google Sheets credential ID and name first.');
      }
      validateNotifications(gym, n8n.mode);
      const workflow = await n8n.create(gym);
      if (workflow.id === currentWorkflowId) throw new HttpError(409, 'The existing gym workflow is protected.');
      const saved = await gyms.findOneAndUpdate({ _id: id, provisionToken: token }, {
        $set: { workflowId: workflow.id, state: 'Draft', checkedAt: new Date(), updatedAt: new Date(),
          channels: { email: gym.emailEnabled !== false, whatsapp: gym.whatsappEnabled === true } },
        $unset: { provisionToken: 1, provisionUntil: 1, suspendedVersionId: 1 },
      }, { returnDocument: 'after' });
      if (!saved) throw new HttpError(409, 'Setup is still being reconciled. Refresh and retry.');
      res.json(view(saved));
    } finally {
      await gyms.updateOne({ _id: id, provisionToken: token }, { $unset: { provisionToken: 1, provisionUntil: 1 } });
    }
  });

  app.post('/api/gyms/:id/refresh', async (req, res) => {
    const gym = await getGym(req.params.id);
    if (!gym.workflowId || gym.workflowId === currentWorkflowId) throw new HttpError(400, 'This gym has no managed draft.');
    const { state, channels, lastExecution } = await n8n.status(gym);
    const checkedAt = new Date();
    const checked = await gyms.findOneAndUpdate({ _id: gym._id, workflowId: gym.workflowId, ...unlockedAt(checkedAt) }, {
      $set: { state, checkedAt, ...(channels !== undefined ? { channels } : {}),
        ...(lastExecution !== undefined ? { lastExecution } : {}) },
    }, { returnDocument: 'after' });
    if (!checked) throw new HttpError(409, 'Another workflow action is in progress. Refresh the gym before retrying.');
    res.json(view(checked));
  });

  app.patch('/api/gyms/:id/notifications', async (req, res) => {
    const input = notificationInput.safeParse(req.body);
    if (!input.success) throw new HttpError(400, 'Enter valid notification settings.');
    if (n8n.mode !== 'connected') throw new HttpError(409, 'Connect the panel to n8n before editing workflow notifications.');
    const id = objectId(req.params.id);
    const now = new Date();
    const token = randomUUID();
    const held = { _id: id, provisionToken: token };
    const gym = await gyms.findOneAndUpdate({ _id: id, serviceState: { $exists: false },
      workflowId: { $type: 'string', $ne: currentWorkflowId }, state: { $ne: 'Missing' }, ...unlockedAt(now),
    }, { $set: { provisionToken: token, provisionUntil: new Date(now.getTime() + 60000) } }, { returnDocument: 'after' });
    if (!gym) throw new HttpError(409, 'Open an available managed draft or published workflow to edit notifications.');
    let reservedSmtp = false;
    try {
      const { smtpCredentialId, smtpCredentialName, ...preferences } = input.data;
      if (gym.smtpCredentialId && smtpCredentialId && smtpCredentialId !== gym.smtpCredentialId) {
        throw new HttpError(409, 'Edit an already assigned SMTP credential in n8n.');
      }
      const smtp = gym.smtpCredentialId || !smtpCredentialId ? {} : { smtpCredentialId, smtpCredentialName };
      const settings = { ...gym, ...preferences, ...smtp };
      validateNotifications(settings, n8n.mode);
      if (smtpCredentialId && !gym.smtpCredentialId) {
        await n8n.validateCredentials({ ...settings, emailEnabled: true }, { channelsOnly: true });
        const reserved = await gyms.updateOne(held, { $set: smtp });
        if (!reserved.matchedCount) throw new HttpError(409, 'The gym changed. Refresh before retrying.');
        reservedSmtp = true;
      }
      const { state, channels } = await n8n.updateNotifications(gym, settings);
      const saved = await gyms.findOneAndUpdate(held, {
        $set: { ...preferences, state, channels, checkedAt: new Date(), updatedAt: new Date() },
      }, { returnDocument: 'after' });
      if (!saved) throw new HttpError(409, 'The gym changed. Refresh and check its notifications before retrying.');
      res.json(view(saved));
    } catch (error) {
      if (reservedSmtp) await gyms.updateOne(held, { $unset: { smtpCredentialId: 1, smtpCredentialName: 1 } });
      throw error;
    } finally {
      await gyms.updateOne(held, { $unset: { provisionToken: 1, provisionUntil: 1 } });
    }
  });

  app.post('/api/gyms/:id/action', async (req, res) => {
    const input = lifecycleInput.safeParse(req.body);
    if (!input.success) throw new HttpError(400, 'Select a valid action and suspension reason.');
    const { action, reason, detail } = input.data;
    if (reason === 'Other' && !detail) throw new HttpError(400, 'Enter the reason for suspending this gym.');
    const saved = await gymAction({ gyms, n8n, id: objectId(req.params.id), input: input.data });
    res.json(view(saved));
  });

  app.patch('/api/gyms/:id/billing', async (req, res) => {
    const parsed = billingInput.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, 'Enter a positive fee, a valid due date and Paid or Unpaid.');
    const now = new Date();
    const current = await getGym(req.params.id);
    const revision = current.billing?.revision;
    if (parsed.data.revision !== (revision ?? 0)) throw new HttpError(409, 'Billing changed. Reopen billing to see the latest invoice.');
    const billing = updateInvoice(current.billing, parsed.data, now);
    const canResume = current.serviceState === 'Suspended' && current.suspensionReason === 'Payment overdue' &&
      current.workflowId && current.workflowId !== currentWorkflowId && billing.dueDate >= todayInIndia(now) &&
      (parsed.data.paymentStatus === 'Paid' || current.billingResumePending);
    const saved = await gyms.findOneAndUpdate({
      _id: current._id, serviceState: { $ne: 'Archived' }, ...unlockedAt(now),
      'billing.revision': revision ?? { $exists: false },
      suspensionReason: current.suspensionReason ?? { $exists: false },
    }, {
      $set: { billing, updatedAt: now, ...(canResume ? { billingResumePending: true } : {}) },
      $unset: { billingSuspendError: 1, ...(canResume ? {} : { billingResumePending: 1 }) },
    }, { returnDocument: 'after' });
    if (!saved) throw new HttpError(409, 'The gym or invoice changed. Reopen billing before saving.');
    const resumed = canResume ? await resumePaidGym({ gyms, n8n, id: saved._id }) : null;
    res.json(view(resumed ?? saved));
  });

  app.use('/api', (_req, res) => res.status(404).json({ error: 'Unknown API route.' }));
  if (dist) {
    app.use(express.static(dist, {
      setHeaders(res, filePath) {
        const hashed = /[\\/]assets[\\/].*-[A-Za-z0-9_-]{8,}\.(js|css|woff2?|png|svg|jpg|webp)$/.test(filePath);
        res.setHeader('Cache-Control', hashed ? 'public, max-age=31536000, immutable' : 'no-store');
      },
    }));
    app.get(/^\/(?!api\/|assets\/).*/, (_req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.sendFile('index.html', { root: dist });
    });
  }
  app.use((error, _req, res, _next) => {
    if (error.code === 11000 && error.keyPattern?.intakeKey) {
      return res.status(409).json({ error: duplicateIntake });
    }
    if (error.code === 11000) return res.status(409).json({ error: 'This Sheet, Form or n8n credential is already assigned to another gym.' });
    if (error.status) return res.status(error.status).json({ error: error instanceof HttpError ? error.message : 'Invalid request.' });
    console.error('Admin request failed:', error.name);
    return res.status(500).json({ error: 'The admin server could not save this request. Check the server logs.' });
  });
  return app;
}
