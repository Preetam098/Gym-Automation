import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { MongoClient, ObjectId } from 'mongodb';
import { createApp, initCollection } from '../server/app.js';
import { createGymUser, digest } from '../server/owner/auth.js';
import { ownerCollections, initOwnerCollections, emptyTenant, ownerStore } from '../server/owner/store.js';
import { makeOwnerRoutes, makeIntegrationRoutes } from '../server/owner/routes.js';
import { googleSync, standardTabs } from '../server/owner/google.js';
import { createPhase3 } from '../server/phase3/routes.js';
import { todayInIndia } from '../server/lifecycle.js';

export const date = todayInIndia(new Date());
export const password = 'Staging Test Password 24!';
export const formUrl = 'https://docs.google.com/forms/d/e/1FAIpQLSyntheticGuildRegistration123456/viewform';
export const token = 'fixture_test_token_1234567890_abcdefgh';

export async function openMongo(binary, { replicaSet = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'gym-phase2-isolated-mongo-'));
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  const log = join(directory, 'mongo.log');
  const process = spawn(binary, ['--bind_ip', '127.0.0.1', '--port', String(port),
    '--nounixsocket', '--dbpath', directory, '--logpath', log, ...(replicaSet ? ['--replSet', 'gymQa'] : [])], { stdio: 'ignore' });
  const exited = once(process, 'exit');
  const close = async () => {
    if (process.exitCode === null) process.kill();
    await exited;
    await rm(directory, { recursive: true, force: true });
  };
  try {
    let ready = false;
    for (let i = 0; i < 100; i++) {
      if (process.exitCode !== null) throw Error('Isolated Mongo process exited before startup.');
      const current = await readFile(log, 'utf8').catch(() => '');
      if (current.includes('Waiting for connections')) { ready = true; break; }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    if (!ready) throw Error('Isolated Mongo did not become ready.');
    const uri = 'mongodb://127.0.0.1:' + port;
    const client = await new MongoClient(uri + (replicaSet ? '/?directConnection=true' : ''), { serverSelectionTimeoutMS: 2000 }).connect();
    if (replicaSet) {
      try {
        await client.db('admin').command({ replSetInitiate: { _id: 'gymQa', members: [{ _id: 0, host: '127.0.0.1:' + port }] } });
        for (let attempt = 0; attempt < 60; attempt++) {
          if ((await client.db('admin').command({ hello: 1 })).isWritablePrimary) {
            return { client, uri: uri + '/?replicaSet=gymQa', close: async () => { await client.close(); await close(); } };
          }
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        throw Error('Isolated replica set did not elect a primary.');
      } catch (error) {
        await client.close();
        throw error;
      }
    }
    return { client, uri, close: async () => { await client.close(); await close(); } };
  } catch (error) { await close(); throw error; }
}

export function googleFixture() {
  const workbook = {
    Signups: [['Full Name', 'Timestamp', 'Email Address', 'WhatsApp Number', 'Membership Plan', 'Joining Date',
      'WhatsApp Opt-in', 'Terms and Conditions', 'Response ID', 'Processing Status', 'Error Reason', 'Processed At', 'Member ID']],
    Enquiries: [['Timestamp', 'Full Name', 'Mobile Number', 'Visit Date', 'Interested Plan', 'Notes', 'WhatsApp Follow-up Permission', 'Status']],
    ...Object.fromEntries(Object.entries(standardTabs).map(([tab, headings]) => [tab, [headings.slice()]])),
  };
  workbook['Managed Sync'].push([0]);
  const names = Object.keys(workbook);
  let marker = null;
  const service = { workbook, fail: false, lose: false, writes: 0 };
  service.client = async (_api, path, body) => {
    if (path.includes('?fields=')) return { properties: { timeZone: 'Asia/Kolkata' },
      namedRanges: marker ? [marker] : [], sheets: names.map((title, sheetId) => ({ properties: {
        title, sheetId, gridProperties: { rowCount: 1000 },
      } })) };
    if (path.includes('/values:batchGet')) return {
      valueRanges: new URLSearchParams(path.split('?')[1]).getAll('ranges')
        .map(tab => ({ values: structuredClone(workbook[tab.replaceAll("'", '')]) })),
    };
    if (path.includes('/values/')) {
      const n = Number(decodeURIComponent(path.split('/values/')[1].split('?')[0]).split('!')[1].split(':')[0]);
      return { values: [structuredClone(workbook.Signups[n - 1])] };
    }
    if (path.includes('/values:batchUpdate')) {
      for (const op of body.data) {
        const match = /^Signups!([A-Z])(\d+)$/.exec(op.range);
        workbook.Signups[Number(match[2]) - 1][match[1].charCodeAt(0) - 65] = op.values[0][0];
      }
      return {};
    }
    if (!path.endsWith(':batchUpdate')) throw Error('Unexpected mock API path.');
    if (service.fail) throw Error('Synthetic Sheets network failure.');
    const next = structuredClone(workbook);
    let claim = marker;
    for (const op of body.requests) {
      if (op.deleteNamedRange) {
        if (claim?.namedRangeId !== op.deleteNamedRange.namedRangeId) throw Error('Stale revision token.');
        claim = null;
      }
      if (op.addNamedRange) {
        if (claim) throw Error('Duplicate revision token.');
        claim = op.addNamedRange.namedRange;
      }
      if (op.updateCells) {
        const { rows, range } = op.updateCells;
        next[names[range.sheetId]] = rows.map(row => row.values.map(cell => Object.values(cell.userEnteredValue ?? {})[0] ?? ''));
      }
    }
    Object.assign(workbook, next);
    marker = claim;
    service.writes++;
    if (service.lose) throw Error('Synthetic timeout after write.');
    return {};
  };
  return service;
}

export async function ownerFixture(mongo, { google = null, dist, phase3Options } = {}) {
  const db = mongo.db('gym_owner_staging_tests');
  const gyms = db.collection('gyms');
  const collections = ownerCollections(db);
  await initCollection(gyms);
  await initOwnerCollections(collections);
  const id = new ObjectId();
  const other = new ObjectId();
  await gyms.insertMany([{ _id: id, name: 'Momentum Fitness' }, { _id: other, name: 'Other Gym' }]);
  const main = emptyTenant(id);
  main.settings.registrationUrl = formUrl;
  main.settings.contactNumber = '+91 90000 00000';
  if (google) main.connection = { sheetId: 'WorksheetFixture_' + id, integrationHash: digest(token) };
  await collections.tenants.insertMany([main, emptyTenant(other)]);
  const ownerEmail = 'owner-' + id + '@example.test';
  const otherEmail = 'owner-' + other + '@example.test';
  await createGymUser(collections.users, id, { email: ownerEmail, password }, 'owner');
  await createGymUser(collections.users, other, { email: otherEmail, password }, 'owner');
  const store = ownerStore(collections.tenants, gyms);
  const sync = googleSync({ store, gyms, client: google?.client });
  const phase3 = phase3Options && await createPhase3({ db, store, sync,
    encryptionKey: Buffer.alloc(32, 18).toString('base64'), ...phase3Options });
  const app = createApp({ gyms, n8n: { mode: 'demo' }, admin: { username: 'fixture', password }, dist,
    owner: { tenants: collections.tenants, phase3, routes: makeOwnerRoutes({ ...collections, store, sync, phase3, secureCookies: false }),
      integrations: makeIntegrationRoutes({ store, sync, phase3 }) },
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const close = () => new Promise(resolve => server.close(resolve));
  const req = async (path, { method = 'GET', body, cookie, auth, ownerHeader = true } = {}) => {
    const r = await fetch(base + path, { method, headers: {
      ...(ownerHeader ? { 'X-Gym-Owner': '1' } : {}), ...(cookie ? { Cookie: cookie } : {}),
      ...(auth ? { Authorization: auth } : {}), ...(body ? { 'Content-Type': 'application/json', 'X-Gym-Admin': '1' } : {}),
    }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const b = /json/.test(r.headers.get('content-type') ?? '') ? await r.json() : await r.arrayBuffer();
    return { status: r.status, headers: r.headers, body: b };
  };
  const login = async (email = ownerEmail) => {
    const res = await req('/api/owner/login', { method: 'POST', body: { email, password } });
    if (res.status !== 200) throw Error('Fixture login failed with status ' + res.status);
    return res.headers.get('set-cookie').split(';')[0];
  };
  return { id, other, ownerEmail, otherEmail, req, login, base, close, store, sync, collections, gyms, phase3 };
}

export const newPlan = ({ name = 'Monthly', feePaise = 100000, ...rest } = {}) =>
  ({ name, months: 1, feePaise, joiningFeePaise: 0, active: true, partialEligible: true, ...rest });
export const newMember = (planId, n = 1, options = {}) => ({ name: 'Synthetic Member ' + n,
  phone: '+91900000' + String(n).padStart(4, '0'), email: 'member' + n + '@example.test',
  consent: n % 2 !== 0, terms: true, joiningDate: date, planId, requestId: 'dashboard-start-' + n, ...options });
