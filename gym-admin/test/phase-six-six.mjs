import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { BSON, MongoClient, ObjectId } from 'mongodb';
import { chromium } from 'playwright-core';
import { initCollection, createApp } from '../server/app.js';
import { ownerCollections, initOwnerCollections, emptyTenant, ownerStore } from '../server/owner/store.js';
import { ledgerCollections, ledgerScope, wrapRow, initLedger } from '../server/owner/normalized-store.js';
import { migrationService } from '../server/owner/migration.js';
import { admit, changePayment, dashboard, registerPlan, renew, recordPayment, dateAfter } from '../server/owner/domain.js';
import { admissionScope, paymentRecordScope, paymentDecisionScope, renewalScope } from '../server/owner/scopes.js';
import { createGymUser, hashPassword } from '../server/owner/auth.js';
import { makeOwnerRoutes, makeIntegrationRoutes } from '../server/owner/routes.js';
import { createAttendance } from '../server/attendance/routes.js';
import { defaults } from '../server/attendance/service.js';
import { createFinance } from '../server/finance/routes.js';
import { createPhase3 } from '../server/phase3/routes.js';
import { googleSync } from '../server/owner/google.js';
import { n8nClient } from '../server/n8n.js';
import { todayInIndia } from '../server/lifecycle.js';
import { openMongo, password, newMember } from './owner-fixtures.mjs';

const { GYM_PHASE2_MONGOD: mongod, GYM_PHASE2_CHROMIUM: chromiumPath,
  GYM_PHASE66_BUILD: dist, GYM_PHASE66_OUT: out } = process.env;
assert.ok(mongod && chromiumPath && dist && out);
const bin = mongod.slice(0, mongod.lastIndexOf('/') + 1);
const exec = promisify(execFile);
const runs = [], measurements = [];
await mkdir(out, { recursive: true });
const archiveDir = await mkdtemp(join(tmpdir(), 'gym66-private-backup-'));
const archive = join(archiveDir, 'isolated.gz');
const mongo = await openMongo(mongod, { replicaSet: true });
const dbName = 'gym_owner_staging_scale_qa';
const now = new Date();
const day = todayInIndia(now);
const key = Buffer.alloc(32, 76).toString('base64');
const servers = [];
let browser, restored;
const options = { env: process.env, timeout: 65000 };
async function check(name, fn) {
  try {
    runs.push({ id: 'P66-' + String(runs.length + 1).padStart(2, '0'), name, status: 'Pass', evidence: await fn() });
  } catch (error) {
    runs.push({ id: 'P66-' + String(runs.length + 1).padStart(2, '0'), name, status: 'Fail',
      evidence: String(error.message).replace(/\x1b\[[\d;]*m/g, '').slice(0, 950) });
  }
  console.log(runs.at(-1));
  await writeFile(join(out, 'results.json'), JSON.stringify({ runs, measurements }, null, 2));
}
async function environment(client, name) {
  const db = client.db(name);
  const gyms = db.collection('gyms');
  const cols = ownerCollections(db);
  await initCollection(gyms);
  await initOwnerCollections(cols);
  await initLedger(db);
  const store = ownerStore(cols.tenants, gyms, { client, db });
  const sync = googleSync({ store, gyms, client: null });
  const attendance = await createAttendance({ db, store, users: cols.users, key, staging: true });
  const finance = await createFinance({ db, store, users: cols.users });
  const phase3 = await createPhase3({ db, store, sync, encryptionKey: key, mode: 'mock', attendance, finance });
  const app = createApp({ gyms, n8n: n8nClient({ mode: 'demo' }), admin: { username: 'staging-admin', password }, dist,
    owner: { tenants: cols.tenants, attendance, phase3,
      routes: makeOwnerRoutes({ ...cols, store, sync, attendance, finance, phase3, secureCookies: false }),
      integrations: makeIntegrationRoutes({ store, sync, phase3 }) } });
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  return { db, gyms, cols, store, attendance, finance, phase3, base: 'http://127.0.0.1:' + server.address().port,
    migrator: migrationService({ client, db }) };
}
function actor(gymId) { return { id: 'synthetic-owner', email: 'owner@example.test', role: 'owner', gymId }; }
function fixture(id, count) {
  const tenant = emptyTenant(id, now);
  tenant.settings.name = 'Synthetic Scale ' + count;
  const plan = registerPlan(tenant, { name: 'Monthly', months: 1, feePaise: 100000, joiningFeePaise: 0,
    active: true, partialEligible: true }, actor(id), now).value;
  for (let i = 1; i <= count; i++) {
    const at = i % 3 === 0 ? new Date(+now - 86400000) : now;
    const one = emptyTenant(id, at);
    one.settings = tenant.settings;
    one.plans = [plan];
    one.memberSequence = i - 1;
    const phone = '900' + String(i).padStart(7, '0');
    const email = 'fixture-' + i + '@example.test';
    const name = 'Synthetic Member ' + i;
    const joiningDate = i % 13 === 0 ? dateAfter(day, -45) : i % 17 === 0 ? dateAfter(day, 3) : day;
    const memberId = admit(one, newMember(plan.id, i, { phone, email, name, joiningDate }), actor(id), at, {
      source: 'Owner Dashboard',
    }).value.memberId;
    const [member] = one.members;
    if (i % 5) {
      const payment = recordPayment(one, memberId, { membershipId: one.memberships[0].id, amountPaise: i % 7 ? 100000 : 50000,
        reference: 'QASCALE' + i, method: i % 3 ? 'Cash' : 'UPI', date: todayInIndia(at), requestId: 'qa-fixture-pay-' + i,
        notes: '' }, actor(id), at).value;
      changePayment(one, payment.id, 'verify', actor(id), at);
      if (i % 29 === 0) changePayment(one, payment.id, 'refund', actor(id), at);
      if (i % 23 === 0 && one.payments[0].status === 'Verified' && payment.amountPaise === 100000) {
        renew(one, memberId, { planId: plan.id, joiningDate: day, requestId: 'qa-fixture-renew-' + i }, actor(id), at);
      }
    }
    if (i % 47 === 0) member.archivedAt = now.toISOString();
    for (const field of ['members','memberships','payments','intake','audit']) tenant[field].push(...one[field]);
  }
  tenant.memberSequence = count;
  return tenant;
}
async function install(env, state, large = false) {
  const id = state._id;
  await env.gyms.insertOne({ _id: id, name: state.settings.name, state: 'Ready', phone: '+919000000001',
    ownerEmail: String(id) + '@example.test' });
  await createGymUser(env.cols.users, id, { email: String(id) + '@example.test', password }, 'owner');
  await env.attendance.c.config.insertOne({ _id: id, ...defaults, enabled: true });
  if (!large) {
    await env.cols.tenants.insertOne(state);
    return;
  }
  const { ...head } = state;
  const sequences = {};
  head.ledger = { generation: new ObjectId(), sequences };
  const scope = ledgerScope(head);
  // Populate the disposable benchmark while its workspace remains unavailable.
  for (const field of Object.keys(ledgerCollections)) {
    sequences[field] = state[field].length;
    for (let i = 0; i < sequences[field]; i += 1000) {
      await env.store.ledger.tables[field].insertMany(state[field].slice(i, i + 1000)
        .map((row, offset) => wrapRow(field, scope, row, i + offset + 1)));
    }
    delete head[field];
  }
  await env.cols.tenants.insertOne(head);
}
async function login(env, id, page) {
  if (page) {
    await page.goto(env.base + '/owner#dashboard');
    await page.getByLabel('Email address', { exact: true }).fill(String(id) + '@example.test');
    await page.getByLabel('Password', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByRole('button', { name: /Active Members/ }).waitFor();
    return;
  }
  const response = await fetch(env.base + '/api/owner/login', { method: 'POST',
    headers: { 'X-Gym-Owner': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: String(id) + '@example.test', password }) });
  assert.equal(response.status, 200);
  return response.headers.getSetCookie()[0].split(';')[0];
}
async function api(env, cookie, path, method = 'GET', data) {
  const res = await fetch(env.base + '/api/owner' + path, { method,
    headers: { Cookie: cookie, 'X-Gym-Owner': '1', 'Content-Type': 'application/json' },
    body: data === undefined ? undefined : JSON.stringify(data) });
  return { status: res.status, type: res.headers.get('content-type'), body: new Uint8Array(await res.arrayBuffer()) };
}
async function memberLogin(env, id, number) {
  const response = await fetch(env.base + '/api/attendance-public/' + id + '/login', {
    method: 'POST', headers: { 'X-Gym-Attendance': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify({ number, password }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { signedIn: true });
}
const payload = response => JSON.parse(Buffer.from(response.body).toString());
async function seedHistories(env, state) {
  const gymId = state._id;
  const memberTerms = Map.groupBy(state.memberships, term => term.memberId);
  const visits = state.members.filter((_, index) => index % 2 === 0).map((member, index) => {
    const visitDay = dateAfter(day, -(index % 7 + 1));
    const checkIn = new Date(visitDay + 'T08:00:00+05:30');
    const checkOut = new Date(+checkIn + 3600000);
    return { gymId, memberId: member.id, membershipId: memberTerms.get(member.id)[0].id, day: visitDay,
      checkIn, checkOut, durationSeconds: 3600, status: 'Closed', entryMethod: 'manual', exitMethod: 'manual',
      automatic: false, revision: 0, createdAt: checkIn, updatedAt: checkOut };
  });
  await env.attendance.c.visits.insertMany(visits);
  const n = Math.ceil(state.members.length / 20);
  const category = (await env.finance.categories(gymId)).find(item => item.name === 'Miscellaneous');
  const start = dateAfter(day, -1);
  const sample = await env.finance.createExpense(actor(gymId), { title: 'Synthetic operating expense', categoryId: category._id,
    amountPaise: 16500, date: start, dueDate: start, description: '', vendor: 'Synthetic vendor', kind: 'Operating' }, 'benchmark-base-expense');
  await env.finance.decide(actor(gymId), String(sample._id), 'approve', {});
  await env.finance.payExpense(actor(gymId), String(sample._id), { amountPaise: 16500, mode: 'Cash', date: start,
    reference: 'BENCH-EXP-BASE', key: 'bench-base-expense-payment', type: 'Payment' });
  const { _id, ...template } = await env.finance.c.expenses.findOne({ _id: sample._id });
  await env.finance.c.expenses.insertMany(Array.from({ length: n - 1 }, (_, index) => {
    const paidDay = dateAfter(day, -(index % 7 + 1));
    const at = new Date(paidDay + 'T11:00:00+05:30');
    const reference = 'BENCH-EXPENSE-' + index;
    return { ...template, date: paidDay, dueDate: paidDay, requestKey: reference, paymentRefs: [reference],
      approvedAt: at, createdAt: at, updatedAt: at, payments: template.payments.map(payment => ({
        ...payment, reference, paymentId: reference, at,
      })) };
  }));
  return { attendanceRows: visits.length, expenseRows: n };
}
async function catalog(db) {
  const names = (await db.listCollections({}, { nameOnly: true }).toArray()).map(col => col.name).sort();
  return Object.fromEntries(await Promise.all(names.map(async name => {
    const col = db.collection(name);
    return [name, { count: await col.countDocuments(), indexes: (await col.indexes()).map(index => ({
      name: index.name, key: index.key, unique: index.unique, expireAfterSeconds: index.expireAfterSeconds,
      partialFilterExpression: index.partialFilterExpression,
    })).sort((a,b) => a.name.localeCompare(b.name)) }];
  })));
}
try {
  const env = await environment(mongo.client, dbName);
  const id = new ObjectId(), otherId = new ObjectId();
  const original = fixture(id, 500);
  await install(env, original);
  await install(env, fixture(otherId, 3));
  const firstMember = original.members[0];
  await env.attendance.c.config.updateOne({ _id: id }, { $set: { self: true } });
  await env.attendance.c.accounts.insertOne({ gymId: id, memberId: firstMember.id, number: firstMember.number,
    password: await hashPassword(password), active: true, version: 1, createdAt: now });
  const cookie = await login(env, id);
  const before = await env.migrator.analyze(id);
  const sample = original.members[0].id;
  const baselineMember = payload(await api(env, cookie, '/members/' + sample));
  const baselineStats = payload(await api(env, cookie, '/dashboard')).stats;
  const baselineExport = await api(env, cookie, '/members.csv?status=Active');
  const baselineReport = payload(await api(env, cookie, '/phase3/reports/monthly/preview'));
  const receipt = payload(await api(env, cookie, '/phase3/receipts'))[0];
  const beforeShape = await catalog(env.db);

  await check('Dump and restore original workspace to separate replica set', async () => {
    await exec(bin + 'mongodump', ['--uri', mongo.uri, '--db', dbName, '--archive=' + archive, '--gzip'], options);
    const hash = createHash('sha256');
    for await (const buffer of createReadStream(archive)) hash.update(buffer);
    const size = (await stat(archive)).size;
    assert.ok(size > 0);
    restored = await openMongo(mongod, { replicaSet: true });
    const name = dbName + '_restored';
    await exec(bin + 'mongorestore', ['--uri', restored.uri, '--archive=' + archive, '--gzip',
      '--nsFrom', dbName + '.*', '--nsTo', name + '.*', '--stopOnError'], options);
    assert.deepEqual(await catalog(restored.client.db(name)), beforeShape);
    const test = await environment(restored.client, name);
    const auth = await login(test, id);
    await memberLogin(test, id, firstMember.number);
    assert.deepEqual(payload(await api(test, auth, '/members/' + sample)), baselineMember);
    assert.deepEqual(payload(await api(test, auth, '/dashboard')).stats, baselineStats);
    assert.equal((await api(test, auth, '/phase3/receipts/' + receipt.number + '/pdf')).type, 'application/pdf');
    return { archiveBytes: size, sha256: hash.digest('hex'), collectionsAndIndexes: Object.keys(beforeShape).length,
      receipt: 'Same receipt number served after restore', auth: 'Existing owner and self-check-in member signed in after restore' };
  });

  await check('Read-only analysis and dry run', async () => {
    const result = await env.migrator.migrate(id, { dryRun: true });
    assert.deepEqual(result, before);
    assert.equal(await env.migrator.status(id), null);
    return result;
  });

  await check('Interrupt migration, fence writes and resume across a restarted client', async () => {
    const copy = await env.migrator.migrate(id, { stepLimit: 1 });
    assert.equal(copy.state, 'Copying');
    assert.ok(Object.values(copy.done).some(Boolean));
    assert.equal(await env.store.ledger.page(id, { search: '', status: '', includeEmail: true, page: 1, today: day }), null);
    await assert.rejects(env.store.change(id, state => { state.settings.name = 'Must not persist'; }), /being migrated/);
    const resumedClient = await new MongoClient(mongo.uri).connect();
    try {
      const restarted = migrationService({ client: resumedClient, db: resumedClient.db(dbName) });
      const completed = await restarted.migrate(id);
      assert.equal(completed.state, 'Completed');
      assert.equal(await env.db.collection('gymLedgerLegacySnapshots').countDocuments({ gymId: id }), 1);
      assert.equal((await restarted.verify(id)).copyMatches, true);
      return { checkpoint: copy.done, preserved: completed.done, activeHeadBytes: completed.headBytes };
    } finally { await resumedClient.close(); }
  });

  browser = await chromium.launch({ executablePath: chromiumPath, args: ['--no-sandbox'] });
  const owner = await browser.newPage({ viewport: { width: 1440, height: 950 } });
  await check('Actual owner browser after migration and parity with legacy responses', async () => {
    await login(env, id, owner);
    await owner.getByRole('button', { name: /Active Members/ }).click();
    await owner.getByLabel('Membership filter').waitFor();
    assert.equal(await owner.getByLabel('Membership filter').inputValue(), 'Active');
    await owner.getByRole('textbox', { name: 'Search members' }).fill('GYM-000001');
    await owner.getByText('Synthetic Member 1', { exact: true }).waitFor({ timeout: 8000 });
    await owner.screenshot({ path: join(out, 'migrated-member-search.png') });
    assert.deepEqual(payload(await api(env, cookie, '/members/' + sample)), baselineMember);
    assert.deepEqual(payload(await api(env, cookie, '/dashboard')).stats, baselineStats);
    assert.deepEqual((await api(env, cookie, '/members.csv?status=Active')).body, baselineExport.body);
    assert.deepEqual(payload(await api(env, cookie, '/phase3/reports/monthly/preview')).lines, baselineReport.lines);
    assert.equal((await api(env, cookie, '/phase3/receipts/' + receipt.number + '/pdf')).status, 200);
    return 'Same member history, dashboard totals, monthly report and original private receipt.';
  });

  await check('Mongo pagination and calculated filters match legacy search at cutover', async () => {
    for (const suffix of ['', '&status=Active','&status=Pending','&status=Scheduled','&status=Expired','&status=Archived','&q=member%205','&q=fixture-25%40example.test']) {
      const [page, legacy] = await Promise.all([
        api(env, cookie, '/members?page=1' + suffix),
        api(env, cookie, '/members?' + suffix.slice(1)),
      ]);
      assert.equal(page.status, 200);
      const rows = payload(legacy);
      assert.deepEqual(payload(page), { rows: rows.slice(0,25), total: rows.length });
    }
    const different = original.members[0].id;
    const outsider = await login(env, otherId);
    assert.equal((await api(env, outsider, '/members/' + different)).status, 404);
    assert.equal((await api(env, outsider, '/phase3/receipts/' + receipt.number + '/pdf')).status, 404);
    return 'Eight filter/search variants matched the legacy shape. Cross-tenant member and receipt remained private.';
  });

  let added;
  await check('Concurrent admission idempotency and payment verification', async () => {
    const input = newMember(original.plans[0].id, 1, { phone: '9888000100', email: 'duplicate-request@example.test',
      name: 'Concurrent Synthetic', joiningDate: day, requestId: 'normalized-concurrent-intake' });
    const responses = await Promise.all(Array.from({ length: 5 }, () => api(env, cookie, '/members', 'POST', input)));
    responses.forEach(response => assert.equal(response.status, 201));
    const members = new Set(responses.map(response => payload(response).memberId));
    assert.equal(members.size, 1);
    added = [...members][0];
    const row = payload(await api(env, cookie, '/members/' + added));
    const term = row.history[0].id;
    const payment = async suffix => payload(await api(env, cookie, '/members/' + added + '/payments', 'POST', {
      membershipId: term, amountPaise: 60000, method: 'Cash', reference: 'COLLISION-' + suffix,
      date: day, requestId: 'normalized-concurrent-payment-' + suffix, notes: '',
    }));
    const [first, second] = await Promise.all([payment('a'), payment('b')]);
    const decisions = await Promise.all([first,second].map(p => api(env, cookie, '/payments/' + p.id + '/decision', 'POST', { action: 'verify' })));
    assert.deepEqual(decisions.map(result => result.status).sort(), [200,409]);
    const updated = payload(await api(env, cookie, '/members/' + added));
    assert.equal(updated.history[0].duePaise, 40000);
    assert.equal(updated.payments.filter(item => item.status === 'Verified').length, 1);
    return 'Five repeats created one member, and two competing 60% payments could not both settle.';
  });

  await check('Rollback preserves writes made after cutover and allows a clean rerun', async () => {
    const stats = payload(await api(env, cookie, '/dashboard')).stats;
    const member = payload(await api(env, cookie, '/members/' + added));
    assert.equal((await env.migrator.rollback(id)).state, 'RolledBack');
    assert.deepEqual(payload(await api(env, cookie, '/members/' + added)), member);
    assert.deepEqual(payload(await api(env, cookie, '/dashboard')).stats, stats);
    assert.equal((await env.migrator.migrate(id)).state, 'Completed');
    assert.deepEqual(payload(await api(env, cookie, '/members/' + added)), member);
    return 'Rolled back from current records and re-migrated with the same post-cutover member and payment history.';
  });

  await check('Tampered copy blocks cutover and abort releases the write fence', async () => {
    const copy = await env.migrator.migrate(otherId, { stepLimit: 1 });
    const scope = { gymId: otherId, generation: copy.generation };
    await env.store.ledger.tables.plans.updateOne(scope, { $set: { 'data.name': 'Synthetic mismatch' } });
    await assert.rejects(env.migrator.migrate(otherId), /Reconciliation mismatch/);
    assert.equal((await env.migrator.analyze(otherId)).mode, 'legacy');
    await env.migrator.rollback(otherId);
    await env.store.change(otherId, state => { state.settings.name = 'Writable after abort'; });
    return 'Bad row could not activate a generation. Rollback released the fence with the original tenant intact.';
  });

  await check('Restore the normalized database with indexes and start the restored application', async () => {
    assert.ok(restored, 'Initial restore server required');
    const catalogBefore = await catalog(env.db);
    const stats = payload(await api(env, cookie, '/dashboard')).stats;
    const file = join(archiveDir, 'normalized.gz');
    await exec(bin + 'mongodump', ['--uri', mongo.uri, '--db', dbName, '--archive=' + file, '--gzip'], options);
    const name = dbName + '_normalized_restore';
    await exec(bin + 'mongorestore', ['--uri', restored.uri, '--archive=' + file, '--gzip',
      '--nsFrom', dbName + '.*', '--nsTo', name + '.*', '--stopOnError'], options);
    assert.deepEqual(await catalog(restored.client.db(name)), catalogBefore);
    const recovered = await environment(restored.client, name);
    const newCookie = await login(recovered, id);
    await memberLogin(recovered, id, firstMember.number);
    assert.equal((await recovered.migrator.analyze(id)).mode, 'normalized');
    assert.deepEqual(payload(await api(recovered, newCookie, '/dashboard')).stats, stats);
    assert.deepEqual(payload(await api(recovered, newCookie, '/members/' + added)), payload(await api(env, cookie, '/members/' + added)));
    assert.equal((await api(recovered, newCookie, '/phase3/receipts/' + receipt.number + '/pdf')).status, 200);
    return { collectionsAndIndexes: Object.keys(catalogBefore).length, archiveBytes: (await stat(file)).size,
      recoveredPostCutoverWrites: true };
  });

  await check('Indexed reads and transactional writes through 25,000 members', async () => {
    const summarize = values => {
      const sorted = values.sort((a,b) => a-b);
      return { p50: +sorted[Math.ceil(sorted.length * .5) - 1].toFixed(1),
        p95: +sorted[Math.ceil(sorted.length * .95) - 1].toFixed(1) };
    };
    for (const size of [100,500,1000,5000,10000,25000]) {
      const gymId = new ObjectId();
      const state = fixture(gymId, size);
      const bytes = BSON.calculateObjectSize(state);
      await install(env, state, bytes > 15 * 1024 * 1024);
      const planId = state.plans[0].id;
      const paths = { search: '/members?page=1&q=Synthetic%20Member%201',
        page: '/members?page=1', dashboard: '/dashboard', workspace: '/workspace?compact=1',
        report: '/phase3/reports/daily/preview' };
      const time = async (label, fn, count = 10) => {
        const values = [];
        for (let attempt = 0; attempt <= count; attempt++) {
          const start = performance.now();
          await fn(attempt);
          if (attempt) values.push(performance.now() - start);
        }
        return [label, summarize(values)];
      };
      const history = await seedHistories(env, state);
      const sampleData = { size, legacyBsonBytes: bytes, membershipRows: state.memberships.length,
        paymentRows: state.payments.length, auditRows: state.audit.length, ...history };
      let writeRun = 0;
      const measure = async (mode, measuredGymId) => {
        const gymId = measuredGymId;
        const auth = await login(env, gymId);
        const row = { mode, headBytes: (await env.migrator.analyze(gymId)).headBytes };
        for (const [name,path] of Object.entries(paths)) {
          const [label,value] = await time(name, async () => assert.equal((await api(env, auth, path)).status, 200));
          row[label] = value;
        }
        const ownerActor = actor(gymId);
        const addedMembers = [];
        const run = ++writeRun;
        const collect = await time('create', async i => {
          const data = newMember(planId, i, { phone: '995500' + String(run * 100 + i).padStart(4, '0'),
            email: 'create-' + run + '-' + i + '@example.test', name: 'Benchmark admission ' + i,
            requestId: 'benchmark-new-' + run + '-' + i, joiningDate: day });
          const res = await api(env, auth, '/members', 'POST', data);
          assert.equal(res.status, 201);
          addedMembers.push(payload(res).memberId);
        }, 5);
        row[collect[0]] = collect[1];
        const createdPayments = [];
        for (const [i, memberId] of addedMembers.entries()) {
          const member = payload(await api(env, auth, '/members/' + memberId));
          const payment = await api(env, auth, '/members/' + memberId + '/payments', 'POST', {
            membershipId: member.membership.id, amountPaise: 100000, method: 'Cash', date: day,
            reference: 'WARM-VERIFY-' + run + '-' + i, requestId: 'bench-pay-' + run + '-' + i, notes: '',
          });
          assert.equal(payment.status, 201);
          createdPayments.push(payload(payment));
        }
        const verify = await time('verify', async i => {
          const result = await api(env, auth, '/payments/' + createdPayments[i].id + '/decision', 'POST', { action: 'verify' });
          assert.equal(result.status, 200);
        }, 5);
        row[verify[0]] = verify[1];
        const visits = await time('checkIn', async i => {
          await env.attendance.visit(gymId, { memberId: addedMembers[i] }, ownerActor, 'manual', 'in');
        }, 5);
        row[visits[0]] = visits[1];
        row.nodeRssMiB = +(process.memoryUsage.rss() / 1048576).toFixed(1);
        return row;
      };
      const isLegacy = !(await env.cols.tenants.findOne({ _id: gymId })).ledger;
      let target = gymId;
      if (isLegacy) {
        sampleData.legacy = await measure('legacy', gymId);
        target = new ObjectId();
        const twin = { ...state, _id: target };
        await install(env, twin);
        await seedHistories(env, twin);
        const beforeMigration = (await env.migrator.analyze(target)).paymentTotals;
        await env.migrator.migrate(target);
        assert.deepEqual((await env.migrator.analyze(target)).paymentTotals, beforeMigration);
      } else sampleData.legacy = 'Fixture exceeds legacy write cap';
      sampleData.normalized = await measure('normalized', target);
      const head = await env.cols.tenants.findOne({ _id: target });
      let largestRow = BSON.calculateObjectSize(head);
      for (const col of Object.values(env.store.ledger.tables)) {
        const [{ maximum } = {}] = await col.aggregate([
          { $match: ledgerScope(head) }, { $group: { _id: null, maximum: { $max: { $bsonSize: '$$ROOT' } } } },
        ]).toArray();
        largestRow = Math.max(largestRow, maximum || 0);
      }
      sampleData.largestActiveLedgerRecordBytes = largestRow;
      const plan = await env.store.ledger.tables.members.find({ ...ledgerScope(head), archived: false }).sort({ seq: -1 }).limit(25).explain('executionStats');
      sampleData.pageExecution = { keys: plan.executionStats.totalKeysExamined, docs: plan.executionStats.totalDocsExamined,
        millis: plan.executionStats.executionTimeMillis };
      measurements.push(sampleData);
      await writeFile(join(out, 'performance.json'), JSON.stringify(measurements, null, 2));
    }
    return 'Warm p50 and p95 recorded for six fixture sizes (large fixtures use direct normalized seeding).';
  });
} finally {
  if (browser) await browser.close();
  for (const server of servers) await new Promise(resolve => server.close(resolve));
  if (restored) await restored.close();
  await mongo.close();
  await rm(archiveDir, { force: true, recursive: true });
}
if (runs.some(run => run.status === 'Fail')) process.exitCode = 1;
