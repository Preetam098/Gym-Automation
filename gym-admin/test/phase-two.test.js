import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import jsQR from 'jsqr';
import pngjs from 'pngjs';
import { addMonths, admit, dashboard, renew, termView } from '../server/owner/domain.js';
import { emptyTenant } from '../server/owner/store.js';
import { signupInput } from '../server/owner/google.js';
import { publicRegistrationUrl, registrationPng } from '../server/owner/registration-assets.js';
import { currentWorkflowId, makeDraft, protectedSheetId } from '../server/workflow.js';
import { ObjectId } from 'mongodb';
import { date, formUrl, googleFixture, newMember, newPlan, openMongo, ownerFixture, token } from './owner-fixtures.mjs';

test('TC19/20 calendar month-end and leap-year expiry', () => {
  assert.equal(addMonths('2026-01-31', 1), '2026-02-28');
  assert.equal(addMonths('2028-01-31', 1), '2028-02-29');
  assert.equal(addMonths('2024-02-29', 12), '2025-02-28');
  const term = { id: 'm', totalPaise: 100, startsOn: '2026-01-31', expiresOn: '2026-02-28' };
  const context = { payments: [{ membershipId: 'm', amountPaise: 100, status: 'Verified' }], settings: {} };
  assert.equal(termView(term, context, '2026-02-28').status, 'Active');
  assert.equal(termView(term, context, '2026-03-01').status, 'Expired');
});

test('TC17/18 renewals preserve inclusive expiry and use the newly agreed late start', () => {
  const now = new Date('2026-02-10T08:00:00Z');
  for (const [start, expected] of [['2026-01-31', '2026-03-01'], ['2025-12-31', '2026-02-12']]) {
    const state = emptyTenant(new ObjectId());
    state.plans.push({ id: 'plan', ...newPlan() });
    const actor = { id: 'fixture', role: 'owner' };
    const { memberId } = admit(state, newMember('plan', 1, { joiningDate: start }), actor, now, { source: 'Owner Dashboard' }).value;
    const old = structuredClone(state.memberships[0]);
    state.payments.push({ membershipId: old.id, amountPaise: old.totalPaise, status: 'Verified' });
    const next = renew(state, memberId, { planId: 'plan', joiningDate: '2026-02-12', requestId: 'renew-fixture' }, actor, now).value;
    assert.equal(next.startsOn, expected);
    assert.deepEqual(state.memberships[0], old);
    assert.equal(dashboard(state, now).stats.renewals, 1);
  }
});

test('TC27 generated QR PNG decodes to the configured public form', async () => {
  const bytes = await registrationPng(formUrl);
  const png = pngjs.PNG.sync.read(bytes);
  assert.equal(jsQR(new Uint8ClampedArray(png.data), png.width, png.height)?.data, formUrl);
  for (const url of ['https://docs.google.com/forms/d/secret/edit', formUrl + '?token=work', 'https://other.test/admin']) {
    assert.throws(() => publicRegistrationUrl(url));
  }
});

test('TC40 imports are inactive and credential-free, and W01 still has its protection', () => {
  for (let i = 1; i <= 5; i++) {
    const workflow = JSON.parse(readFileSync(new URL('../../phase-2-workflows/WF-0' + i + '.json', import.meta.url)));
    assert.equal(workflow.active, false);
    assert.ok(workflow.nodes.every(node => !node.credentials && !node.type.includes('schedule')));
    assert.ok(!JSON.stringify(workflow).includes(protectedSheetId));
    assert.ok(!JSON.stringify(workflow).includes(currentWorkflowId));
    assert.match(workflow.nodes[1].parameters.jsCode, /dryRun:true/);
  }
  assert.throws(() => makeDraft({ sheetId: protectedSheetId }, { phaseOne: true }), /separate tracker/);
});

test('Signup header-based mapping validates terms, email, and timestamp', () => {
  const mock = googleFixture();
  const header = mock.workbook.Signups[0];
  const row = ['Synthetic User', 46357.25, 'test@example.test', '9000000001', 'Monthly', 46357, 'No', 'I agree', 'form-response-id'];
  const result = signupInput(header, row, 'fixture-spreadsheet');
  assert.equal(result.originAt, '2026-12-01T00:30:00.000Z');
  assert.equal(result.input.joiningDate, '2026-12-01');
  assert.equal(result.input.consent, false);
  assert.equal(result.input.requestId, signupInput(header, [...row.slice(0, 1), 46357.5, ...row.slice(2)], 'fixture-spreadsheet').input.requestId);
  assert.throws(() => signupInput(header, [...row.slice(0, 7), 'No', row[8]], 'fixture-spreadsheet'), /terms/);
});

test('Owner API and Google mock against isolated MongoDB', { skip: !process.env.GYM_PHASE2_MONGOD }, async t => {
  const mongo = await openMongo(process.env.GYM_PHASE2_MONGOD);
  t.after(mongo.close);
  const google = googleFixture();
  const f = await ownerFixture(mongo.client, { google });
  t.after(f.close);
  const cookie = await f.login();
  const otherCookie = await f.login(f.otherEmail);
  const request = (path, method = 'GET', body, c = cookie) => f.req('/api/owner' + path, { method, body, cookie: c });
  const plan = (await request('/plans', 'POST', newPlan())).body;
  assert.ok(plan.id);
  let first;
  let payId;
  const check = async (path, method, input, expected = 200, as = cookie) => {
    const result = await request(path, method, input, as);
    assert.equal(result.status, expected, JSON.stringify(result.body));
    return result.body;
  };
  const register = (n, extra) => check('/members', 'POST', newMember(plan.id, n, extra), 201);
  const get = id => check('/members/' + id);
  async function pay(id, amount, ref, method = 'Cash', verify = true) {
    const member = await get(id);
    const payment = await check('/members/' + id + '/payments', 'POST', {
      membershipId: member.history[0].id, amountPaise: amount, reference: ref, method,
      date, notes: '', requestId: 'payment-' + ref,
    }, 201);
    if (verify) await check('/payments/' + payment.id + '/decision', 'POST', { action: 'verify' });
    return payment;
  }
  await t.test('TC01/03 Google Form intake and replay via authenticated integration route', async () => {
    google.workbook.Signups.push(['Form Member', '2026-12-15T00:00:00Z', 'form@example.test', '9000000020',
      'Monthly', date, 'No', 'Yes', 'stable-form-response-id']);
    const intake = () => f.req('/api/integrations/gym/' + f.id + '/intake', { method: 'POST', body: { dryRun: false }, auth: 'Bearer ' + token });
    assert.equal((await intake()).body.admitted, 1);
    google.workbook.Signups[1][9] = '';
    assert.equal((await intake()).status, 200);
    assert.equal((await check('/members')).filter(row => row.source === 'Google Form').length, 1);
    assert.equal(google.workbook.Signups[1][9], 'PROCESSED');
  });
  await t.test('TC02/04 dashboard admission and request replay', async () => {
    first = (await register(1)).memberId;
    assert.equal((await register(1)).memberId, first);
    assert.equal((await get(first)).membership.status, 'Pending');
  });
  await t.test('TC05 same contact across sources goes to manual review', async () => {
    const review = await register(2, { email: 'form@example.test' });
    assert.equal(review.status, 'REVIEW_EXISTING');
    await check('/reviews/' + review.reviewId, 'POST', { action: 'dismiss' });
    assert.equal((await check('/workspace')).reviews.length, 0);
  });
  await t.test('TC06/07/08 invalid data or plan cannot register', async () => {
    await check('/members', 'POST', newMember(plan.id, 3, { phone: '1234567' }), 400);
    await check('/members', 'POST', newMember(plan.id, 3, { email: 'bad' }), 400);
    await check('/members', 'POST', newMember('not-a-plan', 3), 409);
    const inactive = await check('/plans', 'POST', newPlan({ name: 'Inactive', active: false }));
    await check('/members', 'POST', newMember(inactive.id, 3), 409);
  });
  await t.test('TC09/10 custom plans and price snapshot', async () => {
    const custom = await check('/plans', 'POST', newPlan({ name: 'Two months', months: 2 }));
    assert.equal(custom.months, 2);
    await check('/plans/' + plan.id, 'PATCH', newPlan({ feePaise: 120000 }));
    assert.equal((await get(first)).membership.feePaise, 100000);
    await check('/plans/' + plan.id, 'PATCH', newPlan());
  });
  await t.test('TC11/12 Cash and direct UPI paid memberships', async () => {
    payId = (await pay(first, 100000, 'CASH-001')).id;
    assert.equal((await get(first)).membership.status, 'Active');
    const upi = (await register(4)).memberId;
    await pay(upi, 100000, 'UPI-001', 'UPI');
    assert.equal((await get(upi)).membership.paymentStatus, 'Paid');
  });
  await t.test('TC13/14/15 partial policy, minimum, then full balance', async () => {
    const member = (await register(6)).memberId;
    await pay(member, 25000, 'PART-01');
    assert.equal((await get(member)).membership.status, 'Pending');
    await f.store.change(f.id, state => { state.settings.partialAllowed = true; state.settings.minimumPartialPaise = 30000; });
    assert.equal((await get(member)).membership.status, 'Pending');
    await pay(member, 5000, 'PART-02', 'UPI');
    assert.equal((await get(member)).membership.status, 'Active');
    await pay(member, 70000, 'PART-03', 'UPI');
    const result = await get(member);
    assert.equal(result.membership.paymentStatus, 'Paid');
    assert.equal(result.membership.duePaise, 0);
  });
  await t.test('TC16 future joining date gives Scheduled only when paid', async () => {
    const futureDate = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
    const member = (await register(7, { joiningDate: futureDate })).memberId;
    assert.equal((await get(member)).membership.status, 'Pending');
    await pay(member, 100000, 'FUTURE-1');
    assert.equal((await get(member)).membership.status, 'Scheduled');
  });
  await t.test('TC21 real Mongo-backed dashboard counts and collections', async () => {
    const stats = (await check('/dashboard')).stats;
    assert.deepEqual({ total: stats.total, paid: stats.collection, active: stats.active, scheduled: stats.scheduled, pending: stats.pending },
      { total: 5, paid: 400000, active: 3, scheduled: 1, pending: 1 });
  });
  await t.test('TC22/23/24 controlled Sheets sync, conflict and retry', async () => {
    google.fail = true;
    await check('/sync/retry', 'POST', {}, 502);
    assert.equal((await check('/workspace')).sync.status, 'Failed');
    google.fail = false;
    await check('/sync/retry', 'POST', {});
    assert.equal(google.workbook['Managed Members'].length, 6);
    assert.equal(google.workbook['Managed Payments'].length, 7);
    assert.equal(google.workbook['Managed Sync'][1][0], 1);
    google.workbook['Managed Members'][1][1] = 'Manual external change';
    await check('/sync/retry', 'POST', {}, 409);
    assert.notEqual((await get(first)).name, 'Manual external change');
    google.workbook['Managed Members'][1][1] = 'Form Member';
    await check('/sync/retry', 'POST', {});
    assert.equal(google.workbook['Managed Sync'][1][0], 1);
  });
  await t.test('TC25 concurrent admissions serialize by Mongo version and identity', async () => {
    const calls = await Promise.all([register(8), register(8), register(8, { requestId: 'distinct-duplicate' })]);
    assert.equal((await check('/members')).filter(row => row.name === 'Synthetic Member 8').length, 1);
    assert.ok(calls.some(result => result.status === 'REVIEW_EXISTING'));
  });
  await t.test('TC26 duplicate transaction and simultaneous verification do not double allocate', async () => {
    const member = (await register(9)).memberId;
    const term = (await get(member)).membership;
    await check('/members/' + member + '/payments', 'POST', { membershipId: term.id, amountPaise: 1,
      method: 'Cash', date, reference: 'cash-001', notes: '', requestId: 'duplicate-payment' }, 409);
    assert.equal((await check('/payments/' + payId + '/decision', 'POST', { action: 'verify' })).status, 'Verified');
    const one = await pay(member, 100000, 'NEW-ONE', 'Cash', false);
    const two = await pay(member, 100000, 'NEW-TWO', 'Cash', false);
    const attempts = await Promise.all([one, two].map(p => request('/payments/' + p.id + '/decision', 'POST', { action: 'verify' })));
    assert.deepEqual(attempts.map(r => r.status).sort(), [200, 409]);
    assert.equal((await get(member)).membership.paidPaise, 100000);
  });
  await t.test('TC28 PDF download contains binary PDF', async () => {
    const r = await request('/registration.pdf');
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-disposition'), /gym-registration-poster.pdf/);
    assert.equal(Buffer.from(r.body).subarray(0, 5).toString(), '%PDF-');
  });
  await t.test('TC29/30/31/32 login, staff, cross-gym and unauthenticated APIs', async () => {
    assert.equal((await check('/me')).role, 'owner');
    const result = await f.req('/api/owner/members');
    assert.equal(result.status, 401);
    await check('/members/' + first, 'GET', undefined, 404, otherCookie);
    await check('/payments/' + payId + '/decision', 'POST', { action: 'verify' }, 404, otherCookie);
    const staffEmail = 'staff-' + f.id + '@example.test';
    const staff = await check('/staff', 'POST', { email: staffEmail, password: 'Staging Test Password 24!' }, 201);
    const staffCookie = await f.login(staffEmail);
    await check('/settings', 'PATCH', {}, 403, staffCookie);
    await check('/members.csv', 'GET', undefined, 403, staffCookie);
    await check('/payments/' + payId + '/decision', 'POST', { action: 'verify' }, 403, staffCookie);
    const row = await check('/members/' + first, 'GET', undefined, 200, staffCookie);
    assert.equal(row.payments, undefined);
    assert.equal(row.email, undefined);
    await check('/staff/' + staff.id, 'PATCH', { disabled: true });
    await check('/me', 'GET', undefined, 401, staffCookie);
    assert.equal((await f.req('/api/gyms')).status, 401);
    assert.equal((await f.req('/api/gyms', { auth: 'Basic ' + Buffer.from('fixture:Staging Test Password 24!').toString('base64') })).status, 200);
    assert.equal((await f.req('/api/integrations/gym/' + f.other + '/intake', { method: 'POST', body: { dryRun: true }, auth: 'Bearer ' + token })).status, 401);
  });
  await t.test('TC33/34/35/36 edit, soft archive, search, CSV protects formula inputs', async () => {
    await check('/members/' + first, 'PATCH', { name: '=Synthetic Owner', phone: '9000000001',
      email: 'member1@example.test', notes: 'Fixture note', consent: false });
    assert.equal((await get(first)).name, '=Synthetic Owner');
    assert.equal((await check('/members?q=synthetic+owner&status=Active')).length, 1);
    const csv = await request('/members.csv?q=synthetic+owner');
    assert.match(Buffer.from(csv.body).toString(), /"'=Synthetic Owner"/);
    await check('/members/' + first + '/archive', 'POST', { archive: true });
    assert.equal((await check('/members?status=Archived')).length, 1);
    await check('/members/' + first + '/archive', 'POST', { archive: false });
    assert.equal((await get(first)).payments.length, 1);
  });
  await t.test('Lost Google response recovery and protected workbook rejection', async () => {
    google.lose = true;
    await check('/sync/retry', 'POST', {}, 502);
    const revision = google.workbook['Managed Sync'][1][0];
    google.lose = false;
    await check('/sync/retry', 'POST', {});
    assert.equal(google.workbook['Managed Sync'][1][0], revision);
    await f.store.change(f.id, state => { state.connection.sheetId = protectedSheetId; });
    await check('/sync/retry', 'POST', {}, 409);
  });
});
