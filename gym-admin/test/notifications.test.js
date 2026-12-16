import assert from 'node:assert/strict';
import test from 'node:test';
import { makeDraft, readGymSettings } from '../server/workflow.js';

const gym = {
  _id: 'qa-notifications', name: 'QA Gym', sheetId: 'qa-sheet',
  ownerEmail: 'owner@example.test', fromEmail: 'reports@example.test', reportHour: 8,
  sheetsCredentialId: 'qa-sheets-id', sheetsCredentialName: 'QA Sheets',
  smtpCredentialId: 'qa-smtp-id', smtpCredentialName: 'QA SMTP',
  whatsappEnabled: true, whatsappPhoneNumberId: '123456789', whatsappTemplate: 'membership_expiry',
  whatsappLanguage: 'en_US', whatsappHour: 9, whatsappCredentialId: 'qa-meta-id', whatsappCredentialName: 'QA Meta',
};
const workbook = {
  Signups: [['Timestamp', 'Full Name', 'WhatsApp Number', 'Plan', 'Joining Date', 'WhatsApp Opt-in']],
  Members: [
    ['Member ID', 'Full Name', 'WhatsApp Number', 'Plan', 'Joining Date', 'Expiry Date', 'WhatsApp Opt-in', 'Joining Balance', 'Renewal Credit', 'Plan Fee', 'Plan Months', 'Signup Key', 'Last Payment Date', 'Next Plan', 'Renewal Plan', 'Renewal Fee', 'Renewal Months'],
    ['GYM-F00002', 'Opted In', '9999999999', 'Monthly', '2026-11-16', '2026-12-16', 'Yes', 0, 0, 1000, 1],
    ['GYM-F00003', 'Opted Out', '9888888888', 'Monthly', '2026-11-16', '2026-12-16', 'No', 0, 0, 1000, 1],
  ],
  Payments: [['Member ID', 'Amount', 'Method', 'Reference', 'Payment Date', 'Verified', 'Status', 'Note', 'Processed At', 'Renewal Plan']],
  Notifications: [['Key', 'Channel', 'Date', 'Status', 'Provider ID', 'Note']],
  Plans: [['Plan', 'Duration (Months)', 'Fee (INR)', 'Active']],
  Enquiries: [['Timestamp', 'Full Name', 'Mobile Number', 'Visit Date', 'Interested Plan', 'Next Follow-up Date', 'WhatsApp Follow-up Permission', 'Notes', 'Status']],
};
const js = (draft, name) => draft.nodes.find(node => node.name === name).parameters.jsCode;
function plan(draft, instant, overrides = {}, source = workbook) {
  class RunDate extends Date {
    constructor(...args) { super(...(args.length ? args : [instant])); }
  }
  return new Function('$', '$input', 'Date', js(draft, 'Plan Gym Updates'))(
    () => ({ first: () => ({ json: { ...readGymSettings(draft), ...overrides } }) }),
    { first: () => ({ json: { valueRanges: Object.values(source).map(values => ({ values })) } }) }, RunDate,
  )[0].json;
}

test('WhatsApp is opt-in and scheduled independently from email; dry-run sends neither', () => {
  const draft = makeDraft(gym);
  const atEight = plan(draft, '2026-12-14T02:31:00Z');
  assert.deepEqual(atEight.notices.map(n => n.channel), ['EMAIL']);
  const atNine = plan(draft, '2026-12-14T03:31:00Z');
  const messages = atNine.notices.filter(n => n.channel === 'WHATSAPP');
  assert.equal(messages.length, 1);
  assert.equal(messages[0].body.to, '919999999999');
  assert.deepEqual(messages[0].body.template.components[0].parameters.map(p => p.text), ['Opted In', '2026-12-16']);
  assert.equal(draft.nodes.find(n => n.name === 'Send WhatsApp Template').credentials.whatsAppApi.id, gym.whatsappCredentialId);
  const gate = new Function('$input', js(draft, 'Write Gate - Dry Run Safe'));
  assert.deepEqual(gate({ first: () => ({ json: atNine }) }), []);
  const noEmail = plan(makeDraft({ ...gym, emailEnabled: false }), '2026-12-14T03:31:00Z', { dryRun: false });
  assert.deepEqual(noEmail.notices.map(n => n.channel), ['WHATSAPP']);
  assert.equal(gate({ first: () => ({ json: noEmail }) }).length, 1);
  const seen = { ...workbook, Notifications: [...workbook.Notifications, ['WA|GYM-F00002|2026-12-16', 'WHATSAPP', '2026-12-14', 'ACCEPTED']] };
  assert.deepEqual(plan(draft, '2026-12-14T03:32:00Z', {}, seen).notices.map(n => n.channel), ['EMAIL']);
  assert.equal(makeDraft({ ...gym, whatsappEnabled: false }).nodes.some(node => node.name === 'Send WhatsApp Template'), false);
  const signup = ['test-time', 'New Member', '9777777777', 'Monthly', '2026-12-14', 'No'];
  const bothOff = plan(makeDraft({ ...gym, emailEnabled: false, whatsappEnabled: false }), '2026-12-14T03:31:00Z',
    { dryRun: false }, { ...workbook, Signups: [...workbook.Signups, signup], Plans: [...workbook.Plans, ['Monthly', 1, 1000, true]] });
  assert.deepEqual(bothOff.notices, []);
  assert.equal(bothOff.summary.added, 1);
  assert.ok(bothOff.updates.some(update => update.range === 'Members!A4:Q4'));
});

test('WhatsApp provider results update their own notification rows', () => {
  const output = new Function('$', '$input', js(makeDraft(gym), 'Collect WhatsApp Status'))(
    () => ({ itemMatching: index => ({ json: { row: [7, 8, 11][index] } }) }),
    { all: () => [
      { json: { body: { messages: [{ id: 'wamid.example' }] }, statusCode: 200 } },
      { json: { body: { error: { code: 100 } }, statusCode: 400 } },
      { json: { statusCode: 503 } },
    ] },
  );
  assert.deepEqual(output[0].json.updates.map(update => [update.range, ...update.values[0].slice(0, 2)]), [
    ['Notifications!D7:F7', 'ACCEPTED', 'wamid.example'],
    ['Notifications!D8:F8', 'FAILED', ''],
    ['Notifications!D11:F11', 'UNKNOWN', ''],
  ]);
});
