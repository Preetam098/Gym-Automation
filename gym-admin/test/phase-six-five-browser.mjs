import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { BSON, ObjectId } from 'mongodb';
import { chromium } from 'playwright-core';
import { createApp, initCollection } from '../server/app.js';
import { n8nClient } from '../server/n8n.js';
import { createFinance } from '../server/finance/routes.js';
import { createPhase3 } from '../server/phase3/routes.js';
import { createPhase4 } from '../server/phase4/routes.js';
import { createAttendance } from '../server/attendance/routes.js';
import { defaults } from '../server/attendance/service.js';
import { initOwnerCollections, ownerCollections, ownerStore, emptyTenant } from '../server/owner/store.js';
import { makeOwnerRoutes, makeIntegrationRoutes } from '../server/owner/routes.js';
import { createGymUser } from '../server/owner/auth.js';
import { admit, registerPlan, recordPayment, changePayment, dashboard, dateAfter } from '../server/owner/domain.js';
import { googleSync } from '../server/owner/google.js';
import { todayInIndia } from '../server/lifecycle.js';
import { openMongo, password, newMember } from './owner-fixtures.mjs';

const { GYM_PHASE2_MONGOD: mongod, GYM_PHASE2_CHROMIUM: executablePath,
  GYM_PHASE65_BUILD: dist, GYM_PHASE65_OUT: out, GYM_PHASE65_BASELINE_DOMAIN: baseline } = process.env;
assert.ok(mongod && executablePath && dist && out);
await mkdir(out, { recursive: true });
const mongo = await openMongo(mongod);
const results = [], timings = [];
let browser, server;
const capture = (page, filename) => page.screenshot({ path: join(out, filename), animations: 'disabled' });
const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const round = value => Math.round(value * 10) / 10;
async function check(name, fn) {
  try { results.push({ name, status: 'Pass', evidence: await fn() }); }
  catch (error) { results.push({ name, status: 'Fail', evidence: error.message.slice(0, 800) }); }
  console.log(results.at(-1));
  await writeFile(join(out, 'results.json'), JSON.stringify({ results, timings }, null, 2));
}
try {
  const db = mongo.client.db('gym_owner_staging_product_qa');
  const gyms = db.collection('gyms');
  const collections = ownerCollections(db);
  await initCollection(gyms);
  await initOwnerCollections(collections);
  const store = ownerStore(collections.tenants, gyms);
  const sync = googleSync({ store, gyms, client: null });
  const key = Buffer.alloc(32, 75).toString('base64');
  const finance = await createFinance({ db, store, users: collections.users });
  const attendance = await createAttendance({ db, store, users: collections.users, key, staging: true });
  const phase3 = await createPhase3({ db, store, sync, encryptionKey: key, mode: 'mock', attendance, finance });
  const phase4 = await createPhase4({ db, gyms, ...collections, store, sync, phase3, attendance, finance, staging: true, schedule: false });
  const gymId = new ObjectId();
  const publicSlug = 'product-review-synthetic-gym-bbcdef';
  const now = new Date(), day = todayInIndia(now);
  const actor = { id: 'product-review-fixture', role: 'owner', gymId };
  await gyms.insertOne({ _id: gymId, name: 'PowerFit Staging Gym', phone: '+919000065021',
    ownerEmail: 'owner@example.test', publicSlug, state: 'Ready', phase4: { jobId: new ObjectId() } });
  await createGymUser(collections.users, gymId, { email: 'owner@example.test', password }, 'owner');
  await createGymUser(collections.users, gymId, { email: 'staff@example.test', password }, 'staff');
  await attendance.c.config.insertOne({ _id: gymId, ...defaults, enabled: true });
  const tenant = emptyTenant(gymId, now);
  Object.assign(tenant.settings, { name: 'PowerFit Staging Gym', registrationSource: 'built-in', setupPreference: 'complete' });
  const plan = registerPlan(tenant, { name: 'Monthly', months: 1, feePaise: 100000,
    joiningFeePaise: 0, active: true, partialEligible: false }, actor, now).value;
  const addMember = i => {
    const memberId = admit(tenant, newMember(plan.id, i, { name: i === 1 ? 'Amit Synthetic' : 'Synthetic Member ' + i,
      phone: '9001' + String(i).padStart(6, '0'), email: 'member' + i + '@example.test', joiningDate: day,
      requestId: 'product-qa-admission-' + i }), actor, now, { source: 'Owner Dashboard' }).value.memberId;
    if (i % 5) {
      const term = tenant.memberships.at(-1);
      const payment = recordPayment(tenant, memberId, { membershipId: term.id, amountPaise: 100000,
        date: day, method: 'Cash', reference: 'STAGING-' + i, requestId: 'product-qa-payment-' + i, notes: '' }, actor, now).value;
      changePayment(tenant, payment.id, 'verify', actor, now);
    }
    return memberId;
  };
  const member = addMember(1);
  for (let i = 2; i <= 100; i++) addMember(i);
  tenant.members.at(-1).archivedAt = now.toISOString();
  await collections.tenants.insertOne(tenant);
  const category = (await finance.categories(gymId)).find(item => item.name === 'Miscellaneous');
  const expense = await finance.createExpense(actor, { title: 'Synthetic cleaning bill', categoryId: category._id,
    amountPaise: 50000, vendor: 'Synthetic vendor', date: day, dueDate: day, kind: 'Operating', description: '' }, 'product-qa-expense-01');
  await finance.decide(actor, String(expense._id), 'approve', {});
  await finance.payExpense(actor, String(expense._id), { amountPaise: 50000, mode: 'Cash', date: day,
    reference: 'STAGING-EXPENSE-1', key: 'product-qa-expense-pay-01', type: 'Payment' });
  await attendance.visit(gymId, { memberId: member }, actor, 'manual', 'in');
  await phase4.tick();

  const app = createApp({ gyms, n8n: n8nClient({ mode: 'demo' }), admin: { username: 'stage-admin', password }, dist,
    owner: { tenants: collections.tenants, phase3, phase4, attendance,
      routes: makeOwnerRoutes({ ...collections, store, sync, phase3, phase4, attendance, finance, secureCookies: false }),
      integrations: makeIntegrationRoutes({ store, sync, phase3 }) } });
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch({ executablePath, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const errors = [];
  const fresh = async options => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, ...options });
    page.setDefaultTimeout(4500);
    page.on('pageerror', error => errors.push(error.message));
    return page;
  };
  const owner = await fresh(), staff = await fresh(), guest = await fresh();
  const admin = await fresh({ httpCredentials: { username: 'stage-admin', password } });
  const ownerRoutes = [['dashboard','Dashboard'],['members','Members'],['admission','New Admission'],['enquiries','Enquiries'],
    ['plans','Membership Plans'],['payments','Payments'],['dues','Pending Dues'],['expiring','Expiring Members'],
    ['qr','Registration QR'],['activity','Activity Logs'],['settings','Settings'],['first-setup','Setup checklist'],
    ['integrations','Integrations'],['notifications','Notification Center'],['templates','Message Templates'],
    ['reminders','Reminder Settings'],['receipts','Payment Receipts'],['reports','Reports'],['automation','Automation Logs'],
    ['finance','Finance'],['attendance','Attendance']];
  const title = (page, name) => page.getByRole('heading', { level: 1, name, exact: true });
  async function open(page, fragment, heading) {
    await page.goto(base + '/owner#' + encodeURI(fragment));
    if (heading) await title(page, heading).waitFor();
    await page.waitForFunction(() => !document.querySelector('.ow-content')?.textContent.includes('Loading workspace'));
  }
  async function login(page, email) {
    await page.goto(base + '/owner');
    await page.getByLabel('Email address', { exact: true }).fill(email);
    await page.getByLabel('Password', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByRole('navigation', { name: 'Gym navigation' }).waitFor();
  }
  await login(owner, 'owner@example.test');
  await login(staff, 'staff@example.test');
  const api = path => owner.request.get(base + '/api/owner' + path);
  const mobile = { width: 390, height: 844 }, desktop = { width: 1440, height: 960 };
  async function pair(page, label, settle) {
    for (const [width, viewport] of [['desktop', desktop], ['mobile', mobile]]) {
      await page.setViewportSize(viewport);
      await settle?.();
      await capture(page, label + '-' + width + '.png');
    }
    await page.setViewportSize(desktop);
  }
  await check('Owner dashboard reconciles membership, finance and occupancy', async () => {
    await open(owner, 'dashboard', 'Dashboard');
    const card = label => owner.locator('.ow-metrics article').filter({ hasText: label }).locator('strong');
    await owner.getByRole('button', { name: /Today's Net Cash Flow/ }).waitFor();
    await owner.waitForFunction(() => [...document.querySelectorAll('.ow-metrics strong')].every(node => node.textContent !== '…'));
    for (const [label, value] of [['Total Members', '99'], ["Today's Collection", '₹80,000.00'],
      ["Today's Expenses", '₹500.00'], ["Today's Net Cash Flow", '₹79,500.00'], ["Today's Attendance", '1'], ['Currently Inside', '1']]) {
      assert.equal(await card(label).textContent(), value, label);
    }
    await pair(owner, 'owner-dashboard');
    return 'Six cards reconciled to 99 non-archived members, 80 verified payments, one expense and one open visit.';
  });
  await check('All owner page bookmarks resolve', async () => {
    for (const [key, heading] of ownerRoutes) await open(owner, key, heading);
    return ownerRoutes.length + ' bookmarks opened as the owner.';
  });
  await check('Member list pagination, search, filtered metrics and browser history', async () => {
    await open(owner, 'dashboard', 'Dashboard');
    await owner.getByRole('button', { name: /Active Members/ }).click();
    assert.match(owner.url(), /members\/Active$/);
    assert.equal(await owner.getByLabel('Membership filter').inputValue(), 'Active');
    await owner.getByText('Page 1 of 4 · 80 members').waitFor();
    await owner.getByRole('button', { name: 'Next', exact: true }).click();
    await owner.getByText('Page 2 of 4 · 80 members').waitFor();
    await owner.getByRole('textbox', { name: 'Search members' }).fill('Amit Synthetic');
    await owner.getByRole('button', { name: /Amit Synthetic/ }).waitFor();
    assert.equal(await owner.locator('tbody tr').count(), 1);
    await owner.goBack();
    await title(owner, 'Dashboard').waitFor();
    return 'Dashboard opened Active filter; page changes, search reset and Back verified.';
  });
  await check('Staff navigation and direct access protect finance and archived records', async () => {
    await open(staff, 'finance', 'Members');
    assert.equal(await staff.getByRole('link', { name: 'Finance', exact: true }).count(), 0);
    for (const path of ['/finance/dashboard','/phase4/automation-health','/phase3/receipts']) {
      assert.equal((await staff.request.get(base + '/api/owner' + path)).status(), 403);
    }
    assert.deepEqual(await (await staff.request.get(base + '/api/owner/members?status=Archived&page=1')).json(), { rows: [], total: 0 });
    assert.deepEqual(await (await staff.request.get(base + '/api/owner/members?q=member1%40example.test&page=1')).json(), { rows: [], total: 0 });
    return 'Direct routes deny access as well as the menu.';
  });
  await check('Quick actions reach the scanner, expense draft and report', async () => {
    await open(owner, 'dashboard');
    await owner.getByRole('button', { name: 'Scan Attendance', exact: true }).click();
    await owner.getByRole('heading', { name: 'QR Scanner', exact: true }).waitFor();
    await pair(owner, 'attendance-scanner');
    await open(owner, 'attendance/Live Members', 'Attendance');
    await owner.getByRole('cell', { name: /^Amit Synthetic ·/ }).waitFor();
    await pair(owner, 'live-occupancy');
    await open(owner, 'dashboard');
    await owner.getByRole('button', { name: 'Add Expense', exact: true }).click();
    await owner.getByLabel('Expense title', { exact: true }).waitFor();
    await pair(owner, 'expense-management');
    await open(owner, 'finance', 'Finance');
    await owner.getByRole('heading', { name: 'Finance Overview', exact: true }).waitFor();
    await pair(owner, 'financial-dashboard');
    await open(owner, 'dashboard');
    await owner.getByRole('button', { name: 'View Daily Report', exact: true }).click();
    await owner.getByRole('button', { name: 'Preview report', exact: true }).click();
    await owner.locator('.p3-stats').waitFor();
    await pair(owner, 'daily-owner-report');
    await open(owner, 'dashboard');
    await owner.getByRole('button', { name: 'Record Payment', exact: true }).click();
    await owner.getByRole('textbox', { name: 'Search members for payment' }).fill('Amit Synthetic');
    const selector = owner.getByLabel('Find member for payment');
    await selector.locator('option').filter({ hasText: 'Amit Synthetic' }).waitFor({ state: 'attached' });
    await selector.selectOption(member);
    await owner.getByRole('dialog', { name: 'Record manual payment' }).waitFor();
    await owner.keyboard.press('Escape');
    await open(owner, 'dashboard');
    await owner.getByRole('button', { name: 'Renew Membership', exact: true }).click();
    await owner.getByRole('textbox', { name: 'Search members' }).fill('Amit Synthetic');
    await owner.getByRole('button', { name: /Amit Synthetic/ }).click();
    await owner.getByRole('dialog', { name: 'Renew membership' }).waitFor();
    await owner.keyboard.press('Escape');
    return 'Scanner, expense, daily report, payment and early-renewal entry points opened directly.';
  });
  await check('Mobile and tablet navigation plus key forms fit across viewports', async () => {
    const screens = ['dashboard','admission','members','payments','dues','attendance/QR Scanner','finance/Expenses/new','reports'];
    for (const [width, height] of [[320,760],[375,812],[390,844],[430,932],[768,1024],[1024,768],[1440,900],[844,390]]) {
      await owner.setViewportSize({ width, height });
      for (const screen of screens) {
        await open(owner, screen);
        const overflow = await owner.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        assert.ok(overflow <= 1, width + '×' + height + ' ' + screen + ' overflow ' + overflow);
      }
    }
    await owner.setViewportSize(mobile);
    await open(owner, 'dashboard');
    await owner.getByRole('button', { name: 'Toggle navigation' }).click();
    await owner.keyboard.press('Escape');
    assert.equal(await owner.getByRole('button', { name: 'Toggle navigation' }).getAttribute('aria-expanded'), 'false');
    await owner.getByRole('button', { name: 'Toggle navigation' }).click();
    await owner.getByRole('link', { name: 'Members', exact: true }).click();
    await title(owner, 'Members').waitFor();
    assert.equal(await owner.getByRole('button', { name: 'Toggle navigation' }).getAttribute('aria-expanded'), 'false');
    await admin.setViewportSize(mobile);
    await admin.goto(base + '/#overview');
    const adminToggle = admin.getByRole('button', { name: 'Toggle platform navigation' });
    await adminToggle.click();
    await admin.getByRole('navigation', { name: 'Workspace' }).getByRole('link', { name: 'Add New Gym' }).click();
    await admin.getByRole('heading', { name: 'Add New Gym', exact: true }).waitFor();
    assert.equal(await adminToggle.getAttribute('aria-expanded'), 'false');
    return '64 owner screen/viewport combinations plus both mobile drawers and keyboard dismissal.';
  });
  await check('Browser screenshots for admin, admission, member, payment and integrations', async () => {
    await admin.goto(base + '/#overview');
    await pair(admin, 'super-admin');
    await admin.goto(base + '/#onboard');
    await admin.getByRole('heading', { name: 'Gym information' }).waitFor();
    await pair(admin, 'add-new-gym');
    await guest.goto(base + '/join/' + publicSlug);
    await guest.getByRole('heading', { name: /PowerFit Staging Gym/ }).waitFor();
    await pair(guest, 'customer-registration');
    await open(owner, 'members', 'Members');
    await owner.getByRole('textbox', { name: 'Search members' }).fill('Amit Synthetic');
    const match = owner.getByRole('button', { name: /Amit Synthetic/ });
    await match.waitFor();
    await pair(owner, 'members-list');
    await match.click();
    await title(owner, 'Member details').waitFor();
    await pair(owner, 'member-details');
    await owner.getByRole('button', { name: 'Record payment', exact: true }).click();
    await owner.getByRole('dialog').waitFor();
    await pair(owner, 'payment-entry');
    await owner.keyboard.press('Escape');
    await open(owner, 'integrations', 'Integrations');
    await owner.getByText('Direct UPI', { exact: true }).first().waitFor();
    await pair(owner, 'integration-settings');
    return '14 browser screenshots captured using synthetic records.';
  });
  await check('Automation shows scoped results and named requirements', async () => {
    await open(owner, 'automation', 'Automation Logs');
    await owner.getByText('WF-20 Monthly financial report', { exact: true }).waitFor();
    const projection = owner.getByRole('row').filter({ hasText: 'WF-02 Sheets projection' });
    assert.match(await projection.textContent(), /Skipped/);
    const recalc = owner.getByRole('row').filter({ hasText: 'WF-03 Membership recalculation' });
    assert.match(await recalc.textContent(), /Completed/);
    await owner.getByRole('button', { name: 'Refresh health' }).click();
    await pair(owner, 'automation-health');
    return '20 jobs viewable. Sheets skips without credentials while independent job succeeds.';
  });
  await check('Authenticated payment receipt response and PDF evidence', async () => {
    await open(owner, 'receipts');
    const rows = await (await api('/phase3/receipts')).json();
    assert.ok(rows.length > 0);
    const path = '/api/owner/phase3/receipts/' + encodeURIComponent(rows[0].number) + '/pdf';
    const response = await owner.request.get(base + path);
    assert.equal(response.status(), 200);
    const pdf = await response.body();
    assert.equal(pdf.subarray(0, 4).toString(), '%PDF');
    assert.equal((await guest.request.get(base + path)).status(), 401);
    await writeFile(join(out, 'payment-receipt.pdf'), pdf);
    await pair(owner, 'payment-receipts');
    return 'Authenticated PDF saved, anonymous request rejected and browser list captured.';
  });
  await check('Console and exceptions', async () => {
    assert.deepEqual(errors, []);
    return 'No uncaught Chromium page exceptions.';
  });

  await check('Synthetic capacity and response timing', async () => {
    let count = 100;
    const oldDashboard = baseline && (await import(baseline)).dashboard;
    for (const size of [100,500,1000,5000]) {
      for (let i = count + 1; i <= size; i++) addMember(i);
      count = size;
      await collections.tenants.replaceOne({ _id: gymId }, tenant);
      const sample = { size, bsonBytes: BSON.calculateObjectSize(tenant) };
      for (const [name, path] of Object.entries({ dashboard: '/dashboard', memberPage: '/members?page=1',
        search: '/members?page=1&q=Amit%20Synthetic', context: '/dashboard/context', report: '/phase3/reports/daily/preview' })) {
        const values = [];
        for (let attempt = 0; attempt < 6; attempt++) {
          const start = performance.now();
          const res = await api(path);
          assert.ok(res.ok(), path + ' ' + res.status());
          const payload = await res.body();
          if (attempt) values.push(performance.now() - start);
          if (name === 'memberPage') { assert.equal(JSON.parse(payload).rows.length, 25); sample.memberPageBytes = payload.length; }
        }
        sample[name + 'Ms'] = round(median(values));
      }
      // Browser navigation and hydration on the owner home route.
      await owner.setViewportSize(desktop);
      const load = [];
      for (let i = 0; i < 4; i++) {
        const start = performance.now();
        await open(owner, 'dashboard');
        await owner.reload();
        await owner.getByRole('button', { name: /Active Members/ }).waitFor();
        if (i) load.push(performance.now() - start);
      }
      sample.browserHomeMs = round(median(load));
      sample.rssMiB = round(process.memoryUsage.rss() / (1024 * 1024));
      if (oldDashboard) {
        const prior = oldDashboard(tenant, now), current = dashboard(tenant, now);
        assert.deepEqual(prior.stats, current.stats);
        for (const [name, fn] of [['priorDomain', oldDashboard], ['currentDomain', dashboard]]) {
          const samples = [];
          for (let i = 0; i < 7; i++) {
            const start = performance.now();
            fn(tenant, now);
            samples.push(performance.now() - start);
          }
          sample[name + 'Ms'] = round(median(samples.slice(2)));
        }
      }
      timings.push(sample);
    }
    return '100, 500, 1,000 and 5,000 members in one disposable Mongo tenant. Median warm timings and BSON size saved.';
  });
  await check('Attendance and finance history capacity with concurrent reads', async () => {
    const bounds = Array.from({ length: 5 }, (_, i) => dateAfter(day, -i - 1) + 'T00:00:00+05:30');
    const visits = Array.from({ length: 10000 }, (_, i) => {
      const row = tenant.members[i % tenant.members.length];
      const checkIn = new Date(+new Date(bounds[i % bounds.length]) + (9 * 60 + i % 120) * 60000);
      const checkOut = new Date(+checkIn + 3600000);
      return { gymId, memberId: row.id, checkIn, checkOut, durationSeconds: 3600, automatic: false,
        status: 'Closed', entryMethod: 'manual', exitMethod: 'manual', createdAt: checkIn, updatedAt: checkOut };
    });
    await attendance.c.visits.insertMany(visits);
    const template = await finance.c.expenses.findOne({ _id: expense._id });
    const expenses = Array.from({ length: 1500 }, (_, i) => {
      const { _id, ...row } = template;
      const at = new Date(bounds[i % bounds.length]);
      return { ...row, createdAt: at, approvedAt: at, date: dateAfter(day, -(i % bounds.length) - 1),
        requestKey: 'history-qa-expense-' + i, paymentRefs: ['history-qa-expense-ref-' + i],
        payments: row.payments.map(payment => ({ ...payment, paymentId: 'history-qa-' + i, at })) };
    });
    await finance.c.expenses.insertMany(expenses);
    const paths = [
      '/attendance/analytics?from=' + dateAfter(day, -7) + '&to=' + day,
      '/attendance/live', '/finance/dashboard', '/finance/expenses', '/phase3/reports/weekly/preview',
    ];
    const measured = async path => {
      const start = performance.now();
      const res = await api(path);
      assert.ok(res.ok(), path + ' ' + res.status());
      await res.body();
      return round(performance.now() - start);
    };
    const serial = {};
    for (const path of paths) serial[path] = await measured(path);
    const start = performance.now();
    const batch = await Promise.all([...paths, '/dashboard', '/members?page=1', '/dashboard/context'].map(measured));
    const explain = await attendance.c.visits.find({ gymId, checkIn: { $gte: new Date(bounds[0]) } })
      .sort({ checkIn: -1 }).limit(50).explain('executionStats');
    await writeFile(join(out, 'history-load.json'), JSON.stringify({
      extraVisits: visits.length, extraExpenses: expenses.length, serial, parallelRequests: batch.length,
      parallelElapsedMs: round(performance.now() - start),
      attendanceKeysExamined: explain.executionStats.totalKeysExamined,
      attendanceDocumentsExamined: explain.executionStats.totalDocsExamined,
    }, null, 2));
    return '10,000 added visits and 1,500 added expenses, five serial routes and eight concurrent successful reads.';
  });
  await check('Read-model migration rehearsal in isolated Mongo collections', async () => {
    const shadow = db.collection('qaShadowMembers');
    const terms = db.collection('qaShadowMemberships');
    const payments = db.collection('qaShadowPayments');
    await Promise.all([shadow, terms, payments].map(collection => collection.createIndex({ gymId: 1, legacyId: 1 }, { unique: true })));
    await shadow.createIndex({ gymId: 1, archivedAt: 1, legacyId: 1 });
    await terms.createIndex({ gymId: 1, memberId: 1, startsOn: -1 });
    await payments.createIndex({ gymId: 1, membershipId: 1, status: 1 });
    for (const [collection, source] of [[shadow, tenant.members], [terms, tenant.memberships], [payments, tenant.payments]]) {
      await collection.insertMany(source.map(row => ({ ...row, legacyId: row.id, gymId })));
      assert.equal(await collection.countDocuments({ gymId }), source.length);
    }
    const earlier = dashboard(tenant, now);
    const [verified] = await payments.aggregate([
      { $match: { gymId, status: 'Verified', date: day } }, { $group: { _id: null, total: { $sum: '$amountPaise' } } },
    ]).toArray();
    assert.equal(verified.total, earlier.stats.collection);
    assert.equal(await shadow.countDocuments({ gymId, archivedAt: null }), earlier.stats.total);
    assert.equal(await shadow.countDocuments({ gymId: new ObjectId() }), 0);
    return 'Shadow collections matched member, membership and payment counts, active directory totals, verified collection and tenant filters.';
  });
} finally {
  if (browser) await browser.close();
  if (server) await new Promise(resolve => server.close(resolve));
  await mongo.close();
}
if (results.some(row => row.status === 'Fail')) process.exitCode = 1;
