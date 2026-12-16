import { MongoClient, ObjectId } from 'mongodb';
import { z } from 'zod';
import { parse, unchanged } from './domain.js';
import { createGymUser, digest } from './auth.js';
import { emptyTenant, initOwnerCollections, ownerCollections, ownerStore } from './store.js';
import { initLedger } from './normalized-store.js';
import { assertReplicaSet } from './migration.js';
import { headOnly } from './scopes.js';
import { publicRegistrationUrl } from './registration-assets.js';
import { currentWorkflowId, protectedSheetId } from '../workflow.js';

const {
  MONGODB_URI, MONGODB_DB, GYM_STAGING_ID, GYM_STAGING_NAME, GYM_OWNER_EMAIL, GYM_OWNER_PASSWORD,
  GYM_STAGING_SHEET_ID, GYM_STAGING_INTEGRATION_TOKEN, GYM_STAGING_REGISTRATION_URL,
  GYM_STAGING_SIGNUP_FORM_ID, GYM_STAGING_ENQUIRY_FORM_ID, GYM_STAGING_UPDATE_FORM_CHOICES,
} = process.env;
if (!MONGODB_URI || !/^gym_owner_staging(?:_[a-z0-9_]+)?$/.test(MONGODB_DB || '')) {
  throw Error('Use a separate MongoDB URI/database named gym_owner_staging or gym_owner_staging_<suffix>.');
}
const config = parse(z.strictObject({
  email: z.email(), password: z.string().min(14).max(128),
  sheet: z.string().regex(/^[\w-]{20,160}$/).optional(), token: z.string().regex(/^[a-zA-Z0-9_-]{32,128}$/).optional(),
  signupFormId: z.string().regex(/^[\w-]{20,160}$/).optional(), enquiryFormId: z.string().regex(/^[\w-]{20,160}$/).optional(),
}), { email: GYM_OWNER_EMAIL, password: GYM_OWNER_PASSWORD, sheet: GYM_STAGING_SHEET_ID, token: GYM_STAGING_INTEGRATION_TOKEN,
  signupFormId: GYM_STAGING_SIGNUP_FORM_ID, enquiryFormId: GYM_STAGING_ENQUIRY_FORM_ID });
const registrationUrl = GYM_STAGING_REGISTRATION_URL ? publicRegistrationUrl(GYM_STAGING_REGISTRATION_URL) : '';
if ((config.sheet && !config.token) || config.sheet === protectedSheetId) {
  throw Error('A staging workbook requires its own integration token. A token alone can be used for Phase 3 workflow tests.');
}
const id = GYM_STAGING_ID ? new ObjectId(GYM_STAGING_ID) : new ObjectId();
const mongo = await new MongoClient(MONGODB_URI, { serverSelectionTimeoutMS: 5000 }).connect();
try {
  const db = mongo.db(MONGODB_DB);
  const gyms = db.collection('gyms');
  const collections = ownerCollections(db);
  await initOwnerCollections(collections);
  const normalized = process.env.GYM_NORMALIZED_LEDGER === 'true' ? { client: mongo, db } : undefined;
  if (normalized) {
    await assertReplicaSet(db);
    await initLedger(db);
  }
  const store = ownerStore(collections.tenants, gyms, normalized);
  const existing = await gyms.findOne({ _id: id });
  if (existing?.workflowId || (config.sheet && await gyms.findOne({ sheetId: config.sheet }))) {
    throw Error('Cannot attach the owner workspace to a workbook already assigned to legacy automation.');
  }
  if (await collections.users.findOne({ email: config.email.toLowerCase() })) {
    throw Error('This owner email already exists. Create a different staging account.');
  }
  await gyms.updateOne({ _id: id }, { $setOnInsert: {
    name: (GYM_STAGING_NAME || 'Staging Gym').slice(0, 80), ownerEmail: config.email,
    state: 'Not set up', createdAt: new Date(), updatedAt: new Date(),
  } }, { upsert: true });
  const initial = emptyTenant(id);
  initial.settings.registrationUrl = registrationUrl;
  await store.createWorkspace(initial);
  if (config.token) {
    await store.change(id, state => {
      if (state.sync.applied !== -1) return unchanged();
      state.connection = {
        ...state.connection, integrationHash: digest(config.token),
        ...(config.sheet ? { sheetId: config.sheet } : {}),
        ...(config.signupFormId ? { signupFormId: config.signupFormId } : {}),
        ...(config.enquiryFormId ? { enquiryFormId: config.enquiryFormId } : {}),
        updateFormChoices: GYM_STAGING_UPDATE_FORM_CHOICES === 'true',
      };
    }, headOnly);
  }
  await createGymUser(collections.users, id, { email: config.email, password: config.password }, 'owner');
  console.log('Staging gym owner created. Gym ID ' + id.toHexString());
} finally {
  await mongo.close();
}
