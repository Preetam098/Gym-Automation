import { readFileSync } from 'node:fs';
import { headerMap, signupInput } from './google.js';

const file = process.argv[2];
if (!file) throw Error('Usage: node server/owner/tracker-reconcile.mjs /private/path/workbook-values.json');
const workbook = JSON.parse(readFileSync(file));
const expected = {
  Enquiries: ['Timestamp', 'Full Name', 'Visit Date'], Signups: ['Timestamp', 'Full Name', 'WhatsApp Number', 'Joining Date'],
  Members: ['Member ID', 'Full Name', 'Joining Date', 'Expiry Date'], Plans: ['Plan', 'Duration (Months)', 'Fee (INR)', 'Active'],
  Payments: ['Member ID', 'Amount', 'Method', 'Reference', 'Status'], Automation: ['Revision'],
};
const report = { dryRun: true, tabs: {}, validPhaseTwoSignups: 0, rejectedPhaseTwoSignups: 0,
  duplicateMemberRows: 0, orphanPaymentRows: 0, duplicatePaymentReferences: 0, verifiedLegacyPaymentPaise: 0,
  invalidPlanRows: 0, duplicatePlanRows: 0, activePlans: 0 };
const maps = new Map();
for (const [tab, required] of Object.entries(expected)) {
  const rows = workbook[tab];
  if (!Array.isArray(rows) || !Array.isArray(rows[0])) {
    report.tabs[tab] = { status: 'Missing' };
    continue;
  }
  try { maps.set(tab, headerMap(rows[0], required)); report.tabs[tab] = { status: 'Mapped', rows: rows.length - 1 }; }
  catch (error) { report.tabs[tab] = { status: 'Needs review', reason: error.message }; }
}
const ids = new Set();
if (maps.has('Members')) for (const row of workbook.Members.slice(1)) {
  const id = String(row[maps.get('Members').get('member id')] ?? '').trim().toUpperCase();
  if (!id || ids.has(id)) report.duplicateMemberRows++;
  else ids.add(id);
}
const paymentKeys = new Set();
if (maps.has('Payments')) for (const row of workbook.Payments.slice(1)) {
  const get = name => row[maps.get('Payments').get(name)];
  const id = String(get('member id') ?? '').trim().toUpperCase();
  const reference = String(get('reference') ?? '').trim().toUpperCase();
  const method = String(get('method') ?? '').trim().toUpperCase();
  const key = method + ':' + reference;
  if (!ids.has(id)) report.orphanPaymentRows++;
  if (!reference || paymentKeys.has(key)) report.duplicatePaymentReferences++;
  else if (get('status') === 'PROCESSED') {
    const formatted = String(get('amount') ?? '');
    if (/^\d+(\.\d{1,2})?$/.test(formatted) && Number.isSafeInteger(Math.round(Number(formatted) * 100))) {
      report.verifiedLegacyPaymentPaise += Math.round(Number(formatted) * 100);
    }
  }
  paymentKeys.add(key);
}
const names = new Set();
if (maps.has('Plans')) for (const row of workbook.Plans.slice(1)) {
  const get = name => row[maps.get('Plans').get(name)];
  const name = String(get('plan') ?? '').trim().toLowerCase().replace(/[-\s]+/g, ' ');
  const months = Number(get('duration (months)'));
  const fee = Number(get('fee (inr)'));
  const active = String(get('active')).trim().toLowerCase();
  if (names.has(name)) report.duplicatePlanRows++;
  else if (!name || !Number.isInteger(months) || months < 1 || months > 60 || !Number.isFinite(fee) || fee <= 0 ||
    !['true', 'false', 'yes', 'no'].includes(active)) report.invalidPlanRows++;
  else if (active === 'true' || active === 'yes') report.activePlans++;
  names.add(name);
}
if (maps.has('Signups')) for (const row of workbook.Signups.slice(1)) {
  try { signupInput(workbook.Signups[0], row, 'dry-run'); report.validPhaseTwoSignups++; }
  catch { report.rejectedPhaseTwoSignups++; }
}
console.log(JSON.stringify(report, null, 2));
