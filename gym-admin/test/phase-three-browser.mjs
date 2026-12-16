import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { todayInIndia } from '../server/lifecycle.js';
import { cutoffAt } from '../server/phase3/documents.js';
import { openMongo, ownerFixture, googleFixture, newPlan, newMember, password } from './owner-fixtures.mjs';
import { meta, email, razor, upi } from './phase-three-fixtures.mjs';

const { GYM_PHASE2_MONGOD, GYM_PHASE2_CHROMIUM, GYM_PHASE3_BUILD, GYM_PHASE3_SCREENSHOTS } = process.env;
if (![GYM_PHASE2_MONGOD, GYM_PHASE2_CHROMIUM, GYM_PHASE3_BUILD, GYM_PHASE3_SCREENSHOTS].every(Boolean)) throw Error('Set the isolated test executables, build and screenshot directory.');
await mkdir(GYM_PHASE3_SCREENSHOTS, { recursive: true });
const mongo = await openMongo(GYM_PHASE2_MONGOD);
let f;
let browser;
try {
  f = await ownerFixture(mongo.client, { google: googleFixture(), dist: GYM_PHASE3_BUILD,
    phase3Options: { mode: 'mock', origin: 'https://staging.example.test' } });
  const cookie = await f.login();
  const request = async (path,method='GET',body) => {
    const result = await f.req('/api/owner' + path, { method, body, cookie });
    assert.ok(result.status < 300, JSON.stringify(result.body)); return result.body;
  };
  for (const [provider, config] of Object.entries({ whatsapp: meta, smtp: email, razorpay: razor, upi })) {
    await request('/phase3/integrations/' + provider, 'PUT', config);
    await request('/phase3/integrations/' + provider + '/test', 'POST',{});
    await request('/phase3/integrations/' + provider + '/enable', 'POST',{});
  }
  const plan = await request('/plans','POST',newPlan());
  const row = await request('/members','POST',newMember(plan.id,91,{name:'Anika Sharma',email:'anika@example.test',consent:true}));
  const member = await request('/members/'+row.memberId);
  const payment = await request('/members/'+member.id+'/payments','POST',{ membershipId:member.history[0].id,
    method:'UPI', amountPaise:65000, reference:'STAGE-UPI-091', requestId:'mock-verified-upi-091', notes:'', date:todayInIndia(new Date()) });
  await request('/payments/'+payment.id+'/decision','POST',{action:'verify'});
  await f.phase3.notifications.generate(f.id,'events',false);
  await f.phase3.notifications.dispatch(f.id,false);
  await f.phase3.notifications.report(f.id,'daily',false,cutoffAt(todayInIndia(new Date()),'22:00'));
  const receipt = (await request('/phase3/receipts')).find(r => r.memberId === member.id);
  const bytes = await request('/phase3/receipts/'+receipt.number+'/pdf');
  assert.equal(Buffer.from(bytes).subarray(0,5).toString(),'%PDF-');
  await writeFile(join(GYM_PHASE3_SCREENSHOTS,'09-payment-receipt.pdf'),Buffer.from(bytes));

  browser = await chromium.launch({ headless:true, executablePath: GYM_PHASE2_CHROMIUM,
    args:['--no-sandbox','--disable-dev-shm-usage'] });
  const page = await browser.newPage({ viewport:{width:1440,height:1010} });
  const errors = [];
  page.on('pageerror', error=>errors.push(error.message));
  await page.goto(f.base+'/owner');
  await page.getByLabel('Email address').fill(f.ownerEmail);
  await page.getByLabel('Password',{exact:true}).fill(password);
  await page.getByRole('button',{name:'Sign in'}).click();
  const nav = page.getByRole('navigation',{name:'Gym navigation'});
  const go = name => nav.getByRole('link',{name,exact:true}).click();
  const save = name => page.screenshot({path:join(GYM_PHASE3_SCREENSHOTS,name+'.png'),fullPage:true,animations:'disabled'});
  await go('Integrations');
  await page.getByRole('button',{name:'Configure WhatsApp Cloud API',exact:true}).waitFor();
  await save('01-integrations');
  for (const [name,file] of [['WhatsApp Cloud API','02-whatsapp'],['Email SMTP','03-smtp'],['Razorpay','04-razorpay'],['Direct UPI','05-upi']]) {
    await page.getByRole('button',{name:'Configure '+name,exact:true}).click();
    await page.getByRole('heading',{name:name+' configuration',exact:true}).waitFor();
    if (name==='Direct UPI') {
      await page.getByLabel('QR amount (INR, optional)').fill('350');
      await page.getByRole('button',{name:'Generate UPI QR',exact:true}).click();
      await page.waitForFunction(()=>document.querySelector('img[alt="UPI payment QR code"]')?.naturalWidth > 0);
    }
    await save(file);
  }
  await go('Notification Center');
  await page.getByRole('heading',{name:'Notification history'}).waitFor();
  await page.getByRole('cell',{name:'Anika Sharma',exact:true}).first().waitFor();
  await save('06-notification-center');
  await go('Message Templates');
  await page.getByRole('button',{name:'Preview with sample data'}).click();
  await page.locator('.p3-preview').waitFor();
  await save('07-message-templates');
  await go('Reminder Settings');
  await page.getByRole('button',{name:'Preview without sending'}).click();
  await page.getByRole('heading',{name:'Upcoming reminders'}).waitFor();
  await save('08-reminder-settings');
  await go('Payment Receipts');
  await page.getByRole('link',{name:'Preview / Print'}).first().waitFor();
  await save('09-receipt-history');
  await go('Reports');
  await page.getByRole('button',{name:'Preview report'}).click();
  await page.locator('.p3-stats').waitFor();
  await save('10-daily-owner-report');
  await go('Automation Logs');
  await page.getByRole('cell',{name:'Configuration saved'}).first().waitFor();
  await save('11-automation-logs');
  await page.setViewportSize({width:390,height:844});
  await page.getByRole('button',{name:'Toggle navigation'}).click();
  await go('Integrations');
  await page.getByRole('button',{name:'Configure WhatsApp Cloud API',exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth <= window.innerWidth),true);
  await save('12-mobile-integrations');
  const admin = await browser.newPage({ httpCredentials: { username: 'fixture', password }, viewport: { width: 1440, height: 850 } });
  await admin.goto(f.base + '/#integrations');
  await admin.getByRole('heading', { name: 'Gym integrations' }).waitFor();
  await admin.getByRole('cell', { name: 'whatsapp', exact: true }).waitFor();
  await admin.screenshot({ path: join(GYM_PHASE3_SCREENSHOTS, '13-super-admin-integrations.png'), fullPage: true });
  assert.deepEqual(errors,[]);
  console.log('PASS Chromium: seven Phase 3 sections, four configuration cards, preview, UPI QR, report data and mobile. Receipt PDF bytes verified.');
} finally {
  await browser?.close(); await f?.close(); await mongo.close();
}
