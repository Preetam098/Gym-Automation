import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { makeDraft, protectedSheetId, readGymSettings } from '../server/workflow.js';
import { makeIsolatedRegistrationWorkflow } from './export-phase-one-workflow.mjs';

const json = path => JSON.parse(readFileSync(new URL(path, import.meta.url)));
const baseHeaders = json('../shared/tracker-headers.json');
const additions = json('../shared/phase-one-headers.json');
const headers = { ...baseHeaders, ...Object.fromEntries(Object.entries(additions)
  .map(([tab, cols]) => [tab, [...(baseHeaders[tab] ?? []), ...cols]])) };
const workflow = json('../../PHASE_1_TEST_WORKFLOW.json');
const spreadsheet = {
  sheets: Object.keys(headers).map((title, sheetId) => ({ properties: { title, sheetId } })),
};
const config = readGymSettings(workflow);
const node = name => workflow.nodes.find(candidate => candidate.name === name);
const evalCode = (name, ...args) => new Function('$', '$input', 'Date', node(name).parameters.jsCode)(...args);
const timestamp = '2026-12-01T04:00:00Z';

function signup({ submitted = timestamp, name = 'Synthetic Member', phone = '+91 90000-00001', plan = 'Monthly',
  start = '2026-12-01', consent = 'Yes', email = '' } = {}) {
  return [submitted, name, phone, plan, start, consent, email];
}

function fixture(...signups) {
  const workbook = Object.fromEntries(Object.entries(headers).map(([tab, columns]) => [tab, [columns]]));
  workbook.Signups.push(...signups);
  workbook.Plans.push(['Monthly', 1, 1000, true], ['Quarterly', 3, 2700, 'Yes'],
    ['Half Yearly', 6, 5000, true], ['Yearly', 12, 9000, true]);
  workbook.Automation.push([0]);
  return { workbook, claims: new Set() };
}

function calculate(state, { instant = '2026-12-15T08:00:00Z', settings = {} } = {}) {
  class FixtureDate extends Date {
    constructor(...args) { super(...(args.length ? args : [instant])); }
  }
  const valueRanges = Object.keys(headers).map(tab => ({ values: state.workbook[tab] }));
  const planInput = { first: () => ({ json: { valueRanges } }) };
  const select = name => ({ first: () => ({ json: {
    'Gym Settings': { ...config, dryRun: false, ...settings },
    'Read Gym Tab Metadata': spreadsheet,
    'Read Gym Sheets': { valueRanges },
  }[name] }) });
  const plan = evalCode('Plan Gym Updates', select, planInput, FixtureDate)[0].json;
  const batch = evalCode('Write Gate - Dry Run Safe', select, { first: () => ({ json: plan }) }, FixtureDate);
  return { plan, requests: batch[0]?.json.requests ?? [] };
}

// Mock Google's documented all-or-nothing transaction and duplicate named-range rejection.
function commit(state, requests, { fail = false, loseResponse = false } = {}) {
  if (!requests.length) return;
  const workbook = structuredClone(state.workbook);
  const claims = new Set(state.claims);
  for (const request of requests) {
    if (request.addNamedRange) {
      const { namedRangeId } = request.addNamedRange.namedRange;
      if (claims.has(namedRangeId)) throw new Error('400 duplicate namedRangeId');
      claims.add(namedRangeId);
      continue;
    }
    const { start: { sheetId, rowIndex, columnIndex }, rows } = request.updateCells;
    const tab = spreadsheet.sheets[sheetId].properties.title;
    rows.forEach(({ values }, rowOffset) => {
      const row = workbook[tab][rowIndex + rowOffset] ??= [];
      values.forEach(({ userEnteredValue }, columnOffset) => {
        row[columnIndex + columnOffset] = Object.values(userEnteredValue)[0];
      });
    });
  }
  if (fail) throw new Error('503 synthetic batch failed');
  state.workbook = workbook;
  state.claims = claims;
  if (loseResponse) throw new Error('Synthetic timeout after commit');
}

function run(state, options) {
  const { plan, requests } = calculate(state, options);
  commit(state, requests);
  return plan;
}

function payment(state, amount, method = 'Cash', ref = 'TEST-REF-1', date = '2026-12-15') {
  state.workbook.Payments.push(['GYM-F00002', amount, method, ref, date, true]);
}

function signupStatus(state, row = 1) {
  return state.workbook.Signups[row][7];
}

function memberStates(state) {
  return state.workbook.Members[1].slice(19, 21);
}

for (const [id, plan, price, expiry] of [
  ['TC01', 'Monthly', 1000, '2027-01-01'],
  ['TC02', 'Quarterly', 2700, '2027-03-01'],
  ['TC03', '  HALF-yearly ', 5000, '2027-06-01'],
  ['TC04', 'Yearly', 9000, '2027-12-01'],
]) {
  test(id + ' valid registration ' + plan.trim(), () => {
    const state = fixture(signup({ plan, email: 'Member@example.test' }));
    assert.equal(run(state).summary.added, 1);
    const member = state.workbook.Members[1];
    assert.deepEqual([member[0], member[2], member[5], member[7]], ['GYM-F00002', '919000000001', expiry, price]);
    assert.deepEqual(member.slice(17, 22), [timestamp, 'member@example.test', 'Pending', 'Unpaid', '2026-12-01']);
    assert.deepEqual(state.workbook.Signups[1].slice(7), ['PROCESSED', '', '2026-12-15T08:00:00.000Z', 'GYM-F00002']);
  });
}

test('TC05 repeat response is marked duplicate', () => {
  const state = fixture(signup(), signup({ phone: '09000000001' }));
  const plan = run(state);
  assert.equal(plan.summary.added, 1);
  assert.equal(plan.summary.duplicateSignups, 1);
  assert.equal(signupStatus(state, 2), 'DUPLICATE');
  assert.equal(state.workbook.Signups[2][10], 'GYM-F00002');
});

test('TC06 returning customer or renewal request needs staff review', () => {
  const state = fixture(signup({ email: 'member@example.test' }));
  run(state);
  const existing = structuredClone(state.workbook.Members[1]);
  state.workbook.Signups.push(signup({ submitted: '2026-12-15T01:05:00Z', plan: 'Yearly', name: 'Changed Name' }));
  state.workbook.Signups.push(signup({ submitted: '2026-12-15T02:05:00Z', phone: '9000000002', email: 'MEMBER@example.test' }));
  assert.equal(run(state).summary.returningSignups, 2);
  assert.equal(signupStatus(state, 2), 'REVIEW_EXISTING');
  assert.equal(signupStatus(state, 3), 'REVIEW_EXISTING');
  assert.deepEqual(state.workbook.Members, [headers.Members, existing]);
});

for (const [id, label, data, message] of [
  ['TC07', 'foreign phone', { phone: '+1 (555) 123-4567' }, /Indian mobile/],
  ['TC08', 'blank name', { name: '   ' }, /customer name/],
  ['TC09', 'unknown plan', { plan: 'Trial' }, /active Plans catalogue/],
  ['TC11', 'inactive plan', { plan: 'Monthly' }, /inactive/],
  ['TC12', 'impossible date', { start: '2026-02-29' }, /valid joining date/],
]) {
  test(id + ' ' + label, () => {
    const state = fixture(signup(data));
    if (id === 'TC11') state.workbook.Plans[1][3] = false;
    const { summary } = run(state);
    assert.equal(summary.added, 0);
    assert.equal(summary.rejectedSignups, 1);
    assert.equal(summary.businessStatus, 'REVIEW_REQUIRED');
    assert.equal(signupStatus(state), 'ERROR');
    assert.match(state.workbook.Signups[1][8], message);
    assert.equal(state.workbook.Members.length, 1);
  });
}

test('TC10 header-only Plans stops the workflow with a configuration error', () => {
  const state = fixture(signup());
  state.workbook.Plans.length = 1;
  assert.throws(() => run(state), /Plans catalogue is empty/);
  assert.equal(state.workbook.Automation[1][0], 0);
  assert.equal(state.claims.size, 0);
});

for (const [id, consent, expected] of [['TC13', 'Yes', true], ['TC14', 'No', false]]) {
  test(id + ' consent ' + consent, () => {
    const state = fixture(signup({ consent }));
    run(state);
    assert.equal(state.workbook.Members[1][6], expected);
    assert.equal(state.workbook.Notifications.length, 1);
  });
}

test('TC15 unpaid stays Pending and is excluded from the active count', () => {
  const state = fixture(signup());
  const plan = calculate(state, { settings: { sendEmail: true } }).plan;
  assert.match(plan.notices[0].text, /Active memberships: 0/);
  run(state);
  assert.deepEqual(memberStates(state), ['Pending', 'Unpaid']);
  assert.equal(state.workbook.Members[1][7], 1000);
});

test('TC16 cash part-payment remains Pending', () => {
  const state = fixture(signup());
  payment(state, 400);
  run(state);
  assert.deepEqual(memberStates(state), ['Pending', 'Partially Paid']);
  assert.equal(state.workbook.Members[1][7], 600);
  assert.equal(state.workbook.Payments[1][6], 'PROCESSED');
});

for (const [id, method] of [['TC17', 'Cash'], ['TC18', 'UPI']]) {
  test(id + ' verified full ' + method + ' activates a started membership', () => {
    const state = fixture(signup());
    payment(state, 1000, method);
    assert.equal(run(state).summary.processed, 1);
    assert.deepEqual(memberStates(state), ['Active', 'Paid']);
    assert.equal(state.workbook.Members[1][7], 0);
    assert.equal(state.workbook.Payments[1][6], 'PROCESSED');
  });
}

test('TC19 repeated reference does not allocate a second payment or renew', () => {
  const state = fixture(signup());
  payment(state, 1000, 'UPI');
  run(state);
  payment(state, 1000, 'upi', 'test-ref-1');
  assert.equal(run(state).summary.processed, 0);
  assert.equal(state.workbook.Payments[2][6], 'ERROR');
  assert.match(state.workbook.Payments[2][7], /reference already used/);
  assert.equal(state.workbook.Members[1][5], '2027-01-01');
});

test('TC20 lost commit response and workflow retry do not duplicate member or payment', () => {
  const state = fixture(signup());
  payment(state, 1000);
  const first = calculate(state);
  assert.throws(() => commit(state, first.requests, { loseResponse: true }), /timeout after commit/);
  assert.throws(() => commit(state, first.requests), /duplicate namedRangeId/);
  const retry = calculate(state);
  assert.equal(retry.plan.summary.added, 0);
  assert.equal(retry.plan.summary.processed, 0);
  assert.equal(retry.requests.length, 0);
  assert.equal(state.workbook.Members.length, 2);
  assert.equal(state.workbook.Automation[1][0], 1);
});

for (const [id, start, expiry] of [['TC21', '2026-01-31', '2026-02-28'], ['TC22', '2028-01-31', '2028-02-29']]) {
  test(id + ' calendar expiry ' + expiry, () => {
    const state = fixture(signup({ start }));
    run(state);
    assert.equal(state.workbook.Members[1][5], expiry);
  });
}

test('TC23 a Sheets read failure stops before planner and write, and read can recover within 3 tries', () => {
  const state = fixture(signup());
  const read = node('Read Gym Sheets');
  assert.equal(read.retryOnFail, true);
  assert.equal(read.maxTries, 3);
  function mockedExecution(responses) {
    for (let attempt = 0; attempt < read.maxTries; attempt++) {
      if (responses.shift() === 200) return run(state);
    }
    throw new Error('503 synthetic read failed');
  }
  assert.throws(() => mockedExecution([503, 503, 503]), /read failed/);
  assert.equal(state.workbook.Members.length, 1);
  assert.equal(state.claims.size, 0);
  assert.equal(mockedExecution([503, 503, 200]).summary.added, 1);
});

test('TC24 verified prepayment stays Scheduled until the requested IST start date', () => {
  const state = fixture(signup({ start: '2027-01-01' }));
  payment(state, 1000);
  run(state, { instant: '2026-12-31T18:29:59Z' });
  assert.deepEqual(memberStates(state), ['Scheduled', 'Paid']);
  run(state, { instant: '2026-12-31T18:30:00Z' });
  assert.deepEqual(memberStates(state), ['Active', 'Paid']);
});

test('TC25 competing snapshots cannot commit twice, and a second response can be reconsidered on fresh read', () => {
  const state = fixture(signup());
  const earlier = calculate(state);
  state.workbook.Signups.push(signup({ submitted: '2026-12-15T01:00:00Z', phone: '00919000000001' }));
  const overlapping = calculate(state);
  assert.equal(earlier.plan.summary.added, 1);
  assert.equal(overlapping.plan.summary.added, 1);
  commit(state, earlier.requests);
  assert.throws(() => commit(state, overlapping.requests), /duplicate namedRangeId/);
  const result = run(state);
  assert.equal(result.summary.returningSignups, 1);
  assert.equal(signupStatus(state, 2), 'REVIEW_EXISTING');
  assert.equal(state.workbook.Members.length, 2);
});

test('Additional - invalid price, wrong duration, duplicate tier, and all-inactive catalogue are visible', () => {
  for (const [replace, error] of [
    [['Monthly', 1, 0, true], /positive INR/],
    [['Monthly', 1, 10.123, true], /two decimals/],
    [['Monthly', 2, 1000, true], /duration must be 1 month/],
    [['Quarterly', 3, 2700, true], /duplicate plan name/],
    [['Monthly', 1, 1000, 'Maybe'], /Active must be Yes/],
  ]) {
    const state = fixture(signup());
    state.workbook.Plans[1] = replace;
    assert.throws(() => run(state), error);
  }
  const state = fixture();
  state.workbook.Plans.slice(1).forEach(row => { row[3] = false; });
  assert.throws(() => run(state), /no active plans/);
});

test('Additional - missing headers, invalid revision and failed writes leave records untouched', () => {
  const state = fixture(signup());
  state.workbook.Signups[0] = [...headers.Signups.slice(0, 2), 'Phone', ...headers.Signups.slice(3)];
  assert.throws(() => run(state), /Header mismatch in Signups/);
  state.workbook.Signups[0] = headers.Signups;
  state.workbook.Automation[1][0] = '0';
  assert.throws(() => run(state), /integer revision/);
  state.workbook.Automation[1][0] = 0;
  const attempted = calculate(state);
  assert.throws(() => commit(state, attempted.requests, { fail: true }), /503/);
  assert.equal(state.claims.size, 0);
  assert.equal(state.workbook.Members.length, 1);
  assert.equal(state.workbook.Automation[1][0], 0);
  assert.equal(run(state).summary.added, 1);
});

test('Additional - invalid optional email and consent can be corrected with RETRY', () => {
  const state = fixture(signup({ email: 'a..b@example.test', consent: '' }));
  run(state);
  assert.match(state.workbook.Signups[1][8], /valid email/);
  assert.equal(run(state).summary.previouslyFlaggedSignups, 1);
  state.workbook.Signups[1][6] = '';
  state.workbook.Signups[1][7] = 'RETRY';
  run(state);
  assert.match(state.workbook.Signups[1][8], /consent/);
  state.workbook.Signups[1][5] = 'No';
  state.workbook.Signups[1][7] = 'RETRY';
  assert.equal(run(state).summary.added, 1);
});

test('Additional - expiry is inclusive, legacy timestamps stay blank and old dates are preserved', () => {
  const state = fixture();
  state.workbook.Members.push(['GYM-F00006', 'Fixture Legacy', '9000000005', 'Monthly',
    '2026-12-01', '2027-01-01', false, 0, 0, 1000, 1]);
  run(state, { instant: '2027-01-01T18:29:59Z' });
  assert.deepEqual(memberStates(state), ['Active', 'Paid']);
  run(state, { instant: '2027-01-01T18:30:00Z' });
  assert.deepEqual(memberStates(state), ['Expired', 'Paid']);
  assert.deepEqual(state.workbook.Members[1].slice(4, 6), ['2026-12-01', '2027-01-01']);
  assert.equal(state.workbook.Members[1][17], undefined);
});

test('Additional - split renewal preserves legacy start and extends from the prior expiry', () => {
  const state = fixture(signup());
  payment(state, 1000);
  run(state);
  payment(state, 400, 'UPI', 'RENEW-1');
  run(state);
  assert.equal(state.workbook.Members[1][8], 400);
  assert.deepEqual(memberStates(state), ['Active', 'Paid']);
  payment(state, 600, 'UPI', 'RENEW-2');
  run(state);
  assert.equal(state.workbook.Members[1][8], 0);
  assert.equal(state.workbook.Members[1][5], '2027-02-01');
  assert.equal(state.workbook.Members[1][4], '2026-12-01');
});

test('Additional - native Forms serial timestamp and date are preserved or mapped to the correct cells', () => {
  const serial = 46357.25;
  const state = fixture(signup({ submitted: serial, start: Math.floor(serial) }));
  state.workbook.Signups[0] = ['टाइमस्टैम्प', ...headers.Signups.slice(1)];
  run(state);
  assert.equal(state.workbook.Members[1][17], serial);
  assert.equal(state.workbook.Members[1][4], '2026-12-01');
});

test('Additional - import is current, dry-run only by default and has no schedule or notification route', () => {
  assert.deepEqual(workflow, makeIsolatedRegistrationWorkflow());
  assert.equal(workflow.active, false);
  assert.equal(config.dryRun, true);
  assert.ok(workflow.nodes.every(n => !n.credentials && !/email|whatsapp|schedule/i.test(n.type)));
  assert.equal(calculate(fixture(signup()), { settings: { dryRun: true } }).requests.length, 0);
  assert.match(node('Read Gym Sheets').parameters.url, /Signups!A:K.*Members!A:V.*Automation!A:A/);
  assert.match(node('Commit Rows and Reserve Notifications').parameters.url, /":batchUpdate"/);
  assert.throws(() => makeDraft({ sheetId: protectedSheetId }, { phaseOne: true }), /separate tracker/);
});
