import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { date, newMember, newPlan, openMongo, ownerFixture, password } from './owner-fixtures.mjs';

const { GYM_PHASE2_MONGOD, GYM_PHASE2_CHROMIUM, GYM_PHASE2_BUILD, GYM_PHASE2_SCREENSHOTS } = process.env;
if (![GYM_PHASE2_MONGOD, GYM_PHASE2_CHROMIUM, GYM_PHASE2_BUILD, GYM_PHASE2_SCREENSHOTS].every(Boolean)) {
  throw Error('Set the isolated Mongo executable, Chromium executable, build directory, and screenshot output directory.');
}
await mkdir(GYM_PHASE2_SCREENSHOTS, { recursive: true });
const mongo = await openMongo(GYM_PHASE2_MONGOD);
let fixture;
let browser;
try {
  fixture = await ownerFixture(mongo.client, { dist: GYM_PHASE2_BUILD });
  const cookie = await fixture.login();
  async function http(path, body) {
    const result = await fixture.req('/api/owner' + path, { method: body ? 'POST' : 'GET', body, cookie });
    assert.ok(result.status < 300, JSON.stringify(result.body));
    return result.body;
  }
  const monthly = await http('/plans', newPlan());
  const quarterly = await http('/plans', newPlan({ name: 'Quarterly', months: 3, feePaise: 270000 }));
  await http('/plans', newPlan({ name: 'Half Yearly', months: 6, feePaise: 500000 }));
  await http('/plans', newPlan({ name: 'Yearly', months: 12, feePaise: 900000 }));
  const move = days => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
  for (const [i, name, membership, joinOn, amount] of [
    [1, 'Aarav Mehta', monthly, move(-27), 100000], [2, 'Diya Shah', quarterly, date, 270000],
    [3, 'Kabir Joshi', monthly, date, 35000], [4, 'Meera Patel', monthly, move(10), 100000],
    [5, 'Rohan Iyer', monthly, move(-65), 100000], [6, 'Sana Kapoor', quarterly, date, 0],
  ]) {
    const { memberId } = await http('/members', newMember(membership.id, i, { name, joiningDate: joinOn }));
    if (amount) {
      const member = await http('/members/' + memberId);
      const payment = await http('/members/' + memberId + '/payments', { membershipId: member.history[0].id,
        amountPaise: amount, method: i % 2 ? 'Cash' : 'UPI', date, reference: 'PREVIEW-' + i, notes: '',
        requestId: 'fixture-payment-' + i });
      await http('/payments/' + payment.id + '/decision', { action: 'verify' });
    }
  }

  browser = await chromium.launch({ executablePath: GYM_PHASE2_CHROMIUM, headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1050 }, acceptDownloads: true });
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.goto(fixture.base + '/owner');
  await page.getByLabel('Email address').fill(fixture.ownerEmail);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  const nav = page.getByRole('navigation', { name: 'Gym navigation' });
  const go = name => nav.getByRole('link', { name, exact: true }).click();
  const save = async name => page.screenshot({ path: join(GYM_PHASE2_SCREENSHOTS, name + '.png'), fullPage: true, animations: 'disabled' });

  await page.getByRole('heading', { name: 'Your gym at a glance' }).waitFor();
  await page.getByText('Total Members', { exact: true }).waitFor();
  await save('01-dashboard');
  await go('Members');
  await page.getByRole('button', { name: /Aarav Mehta/ }).waitFor();
  await save('02-members');
  await go('New Admission');
  await page.getByRole('heading', { name: 'Registration details' }).waitFor();
  await page.getByLabel('Full name').fill('Nisha Verma');
  await page.getByLabel('Mobile number').fill('+91 90000 00007');
  await page.getByLabel('Email address').fill('nisha@example.test');
  await page.getByLabel('Membership plan').selectOption(monthly.id);
  await page.getByLabel('Member accepted the gym terms and conditions').check();
  await save('03-new-admission');
  await page.getByRole('button', { name: 'Register member' }).click();
  await page.getByRole('heading', { name: 'Nisha Verma' }).waitFor();
  await page.getByRole('button', { name: 'Record payment' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Amount (INR)').fill('1000');
  await dialog.getByLabel('Transaction reference').fill('BROWSER-001');
  await save('05-payment-recording');
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByRole('button', { name: 'Verify', exact: true }).click();
  await dialog.getByRole('button', { name: 'Confirm', exact: true }).click();
  await page.getByRole('cell', { name: 'Verified', exact: true }).waitFor();
  await save('04-member-details');
  await go('Membership Plans');
  await page.getByRole('cell', { name: 'Quarterly', exact: true }).waitFor();
  await save('06-membership-plans');
  await go('Registration QR');
  await page.getByRole('button', { name: 'Generate QR' }).click();
  await page.getByAltText(/Registration QR/).waitFor();
  await page.waitForFunction(() => document.querySelector('.ow-poster img[alt^="Registration QR"]')?.naturalWidth > 0);
  await save('07-registration-qr');
  const pdf = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Download PDF' }).click();
  assert.equal((await pdf).suggestedFilename(), 'gym-registration-poster.pdf');
  await go('Settings');
  await page.getByRole('heading', { name: 'Gym profile and policy' }).waitFor();
  await page.getByLabel('Allow partial payments to activate eligible memberships').check();
  await page.getByLabel('Minimum partial payment (INR)').fill('300');
  await page.getByRole('button', { name: 'Save settings' }).click();
  await page.getByText('Settings saved.').waitFor();
  await save('08-gym-settings');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Toggle navigation' }).click();
  await go('Members');
  await page.getByRole('textbox', { name: 'Search members' }).fill('Nisha');
  await page.getByRole('button', { name: /Nisha Verma/ }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  await save('09-mobile-members');
  assert.deepEqual(pageErrors, []);
  console.log('PASS browser: login, admission, payment recording/verification, QR/PDF, policy save, mobile filter and 9 screenshots.');
} finally {
  await browser?.close();
  await fixture?.close();
  await mongo.close();
}
