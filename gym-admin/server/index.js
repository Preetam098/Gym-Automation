import { createPhase8 } from './phase8/routes.js';
import { createPhase7 } from './phase7/routes.js';
import { fileURLToPath } from 'node:url';
import { isIP } from 'node:net';
import { MongoClient } from 'mongodb';
import { createApp, initCollection } from './app.js';
import { retryPaidResumes } from './billing.js';
import { suspendOverdueGyms } from './lifecycle.js';
import { n8nClient } from './n8n.js';
import { initOwnerCollections, ownerCollections, ownerStore } from './owner/store.js';
import { makeIntegrationRoutes, makeOwnerRoutes } from './owner/routes.js';
import { googleSync, makeGoogleClient } from './owner/google.js';
import { createFinance } from './finance/routes.js';
import { createAttendance } from './attendance/routes.js';
import { createPhase4 } from './phase4/routes.js';
import { createPhase3 } from './phase3/routes.js';
import { assertReplicaSet } from './owner/migration.js';
import { initLedger } from './owner/normalized-store.js';

const mode = process.env.N8N_MODE || 'demo';
const host = process.env.ADMIN_HOST || '127.0.0.1';
const port = Number(process.env.ADMIN_PORT || 4173);
const admin = process.env.ADMIN_PASSWORD
  ? { username: process.env.ADMIN_USERNAME || 'admin', password: process.env.ADMIN_PASSWORD } : null;
if (!['demo', 'connected'].includes(mode)) throw new Error('N8N_MODE must be demo or connected.');
if ((mode === 'connected' || host !== '127.0.0.1') && (!admin || admin.password.length < 16)) {
  throw new Error('Set ADMIN_PASSWORD to at least 16 characters for connected or remote mode.');
}
function webUrl(value) {
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Use an HTTP(S) n8n base URL without login information, query or fragment.');
  }
  return url.href.replace(/\/$/, '');
}
const options = { mode, registrationPhaseOne: process.env.GYM_REGISTRATION_PHASE_ONE === 'true' };
if (mode === 'connected') {
  options.endpoint = webUrl(process.env.N8N_BASE_URL);
  options.editorUrl = webUrl(process.env.N8N_EDITOR_URL || options.endpoint);
  options.key = process.env.N8N_API_KEY;
  if (!options.key) throw new Error('Set N8N_API_KEY before starting connected mode.');
}
const client = new MongoClient(process.env.MONGODB_URI || 'mongodb://127.0.0.1:27028', {
  serverSelectionTimeoutMS: 5000,
});
await client.connect();
const db = client.db(process.env.MONGODB_DB || `gym_admin_${mode}`);
const gyms = db.collection('gyms');
await initCollection(gyms);
const n8n = n8nClient(options);
let owner;
const schedule = process.env.GYM_PHASE_4_SCHEDULER === 'true';
if (process.env.GYM_OWNER_ENABLED === 'true') {
  const collections = ownerCollections(db);
  await initOwnerCollections(collections);
  const normalized = process.env.GYM_NORMALIZED_LEDGER === 'true' ? { client, db } : undefined;
  if (normalized) {
    await assertReplicaSet(db);
    await initLedger(db);
  }
  const store = ownerStore(collections.tenants, gyms, normalized);
  const sync = googleSync({ store, gyms, client: makeGoogleClient(process.env.GYM_GOOGLE_SERVICE_ACCOUNT_FILE) });
  const stage = mode === 'demo' && /^gym_owner_staging(?:_[a-z0-9_]+)?$/.test(db.databaseName);
  const attendance=process.env.GYM_PHASE_5_ENABLED==='true'?await createAttendance({
    db,store,users:collections.users,key:process.env.GYM_INTEGRATION_KEY,publicOrigin:process.env.GYM_PUBLIC_ORIGIN,staging:stage,
  }):undefined;
  const finance=process.env.GYM_PHASE_6_ENABLED==='true'?await createFinance({db,store,users:collections.users}):undefined;
  const phase3 = process.env.GYM_PHASE_3_ENABLED === 'true' ? await createPhase3({
    db, store, sync, attendance, finance, encryptionKey: process.env.GYM_INTEGRATION_KEY, mode: process.env.GYM_PROVIDER_TRAFFIC,
    origin: process.env.GYM_PUBLIC_ORIGIN, smtpHosts: process.env.GYM_APPROVED_SMTP_HOSTS?.split(',').map(host => host.trim()),
  }) : undefined;
  const phase7Enabled = process.env.GYM_PHASE_7_ENABLED === 'true';
  if (phase7Enabled && (!stage || !normalized || !phase3 || process.env.GYM_PROVIDER_TRAFFIC !== 'mock')) {
    throw new Error('Phase 7 requires isolated staging, normalized storage and mock providers.');
  }
  const phase7 = phase7Enabled ? await createPhase7({ db, store, users: collections.users, finance, notifications: phase3.notifications }) : undefined;
  if (phase7) phase3.bindPhase7(phase7);
  const portalEnabled = process.env.GYM_PHASE_8_ENABLED === 'true';
  if (portalEnabled && (!stage || !attendance || !phase7)) {
    throw new Error('Phase 8 requires isolated normalized staging with attendance and Phase 7.');
  }
  const portal = portalEnabled ? await createPhase8({ db, store, attendance, phase3, phase7 }) : undefined;
  if (portal) phase3.bindPortal(portal);
  const phase4 = process.env.GYM_PHASE_4_ENABLED === 'true'
    ? await createPhase4({ db, gyms, ...collections, store, sync, phase3, attendance, finance, phase7, portal, publicOrigin:process.env.GYM_PUBLIC_ORIGIN, staging:stage, schedule })
    : undefined;
  if(phase4 && !admin) throw new Error('Phase 4 requires an authenticated Super Admin.');
  owner = { tenants: collections.tenants, phase4,
    phase3, attendance, portal, routes: makeOwnerRoutes({ ...collections, store, sync, phase3, phase4, attendance, finance, phase7, portal,
      secureCookies: Boolean(process.env.GYM_PUBLIC_ORIGIN) || process.env.GYM_OWNER_INSECURE_LOCAL !== 'true' }),
    integrations: makeIntegrationRoutes({ store, sync, phase3 }),
  };
}
const app = createApp({ gyms, n8n, admin, owner, dist: fileURLToPath(new URL('../dist/', import.meta.url)) });
const proxyIp = process.env.GYM_TRUST_PROXY_IP;
if (proxyIp) {
  if (!isIP(proxyIp) || !process.env.GYM_PUBLIC_ORIGIN) {
    throw new Error('Set GYM_TRUST_PROXY_IP to the exact IP of the approved HTTPS proxy peer.');
  }
  app.set('trust proxy', proxyIp);
}
const server = app.listen(port, host, () => console.log(`Gym Administration — http://${host}:${port} (${mode})`));
let currentSweep;
function checkBilling() {
  if (currentSweep) return;
  currentSweep = retryPaidResumes({ gyms, n8n })
    .then(() => suspendOverdueGyms({ gyms, n8n }))
    .catch(error => console.error('Could not complete the billing check:', error.message))
    .finally(() => { currentSweep = undefined; });
}
const billingTimer = setInterval(checkBilling, 60_000);
checkBilling();
const tick = () => owner?.phase4?.tick()?.catch(() => console.error('Shared automation sweep failed.'));
const scheduler = schedule && owner?.phase4 ? setInterval(tick, 60_000) : null;
if(scheduler) tick();
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => {
    clearInterval(billingTimer);
    if(scheduler) clearInterval(scheduler);
    server.close(async () => { await currentSweep; await owner?.phase4?.active(); await client.close(); });
  });
}
