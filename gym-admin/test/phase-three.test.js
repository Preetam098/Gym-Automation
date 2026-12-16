import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ObjectId } from 'mongodb';
import jsQR from 'jsqr';
import pngjs from 'pngjs';
import { vault } from '../server/phase3/registry.js';
import { providerAdapters } from '../server/phase3/providers.js';
import { cutoffAt, ownerReport, reportWindow } from '../server/phase3/documents.js';
import { offsets } from '../server/phase3/notifications.js';
import { dateAfter } from '../server/owner/domain.js';
import { todayInIndia } from '../server/lifecycle.js';
import { ownerFixture, openMongo, newPlan, newMember, googleFixture, token } from './owner-fixtures.mjs';

import { meta, email, razor, upi } from './phase-three-fixtures.mjs';

test('AES-GCM binds data to gym and provider and detects tampering', () => {
  const v = vault(Buffer.alloc(32, 5).toString('base64'));
  const a = new ObjectId();
  const envelope = v.seal(a, 'smtp', { password: email.password });
  assert.ok(!JSON.stringify(envelope).includes(email.password));
  assert.equal(v.open(a, 'smtp', envelope).password, email.password);
  assert.throws(() => v.open(new ObjectId(), 'smtp', envelope), /could not be opened/);
  assert.throws(() => v.open(a, 'whatsapp', envelope));
  assert.throws(() => v.open(a, 'smtp', { ...envelope, tag: Buffer.alloc(16).toString('base64') }));
});

test('Mock traffic is clearly marked by adapter and production traffic is blocked by default', async () => {
  let ran = false;
  const adapters = providerAdapters({ fetchImpl: () => { ran = true; } });
  await assert.rejects(adapters.verify('whatsapp', { ...meta, adapter: 'provider' }), /traffic is disabled/);
  assert.equal(ran, false);
  const info = await adapters.verify('whatsapp', meta);
  assert.equal(info.templates[0].status, 'APPROVED');
  assert.equal((await adapters.send('smtp', email, { to: 'test@example.test', pdf: Buffer.from('%PDF-') })).providerId.startsWith('mock_'), true);
  await assert.rejects(adapters.send('smtp', email, { to: 'fail@example.test' }), error => error.disposition === 'retry');
  await assert.rejects(adapters.send('smtp', email, { to: 'unknown@example.test' }), error => error.disposition === 'unknown');
});

test('Meta provider HTTP contract is checked with a stub, including business ownership and template parameters', async () => {
  const calls = [];
  const providers = providerAdapters({ mode: 'provider', fetchImpl: async (url, request) => {
    calls.push({ url, request });
    if (url.includes('/phone_numbers?')) return Response.json({ data: [{ id: meta.phoneId }] });
    if (url.includes('/message_templates?')) return Response.json({ data: [
      { name: 'receipt_notice', language: 'en_US', status: 'APPROVED', category: 'UTILITY',
        components: [{ type: 'BODY', text: 'Hello {{1}}, receipt {{2}}.' }] },
    ] });
    return Response.json({ messages: [{ id: 'provider-message-id' }] });
  } });
  const config = { ...meta, adapter: 'provider' };
  assert.equal((await providers.verify('whatsapp',config)).templates[0].parameters,2);
  await assert.rejects(providers.verify('whatsapp',{...config,phoneId:'900090009'}),/does not belong/);
  const result = await providers.send('whatsapp', config, {
    to:'+919999000001', template:'receipt_notice', language:'en_US', parameters:['Fixture','Receipt 001'],
  });
  assert.equal(result.providerId,'provider-message-id');
  assert.equal(JSON.parse(calls.at(-1).request.body).template.components[0].parameters[1].text,'Receipt 001');
});

test('Daily cutoff, weekly window, monthly leap year, and financial report accuracy', async () => {
  const now = new Date('2028-03-01T12:00:00Z');
  assert.equal(reportWindow('daily', now, '22:00').businessDate, '2028-02-29');
  assert.equal(reportWindow('monthly', now, '22:00').start, '2028-01-31T16:30:00.000Z');
  assert.equal(reportWindow('monthly', now, '22:00').end, '2028-02-29T16:30:00.000Z');
  assert.equal(reportWindow('weekly', now, '22:00').businessDate, '2028-02-27');
  const d = reportWindow('daily', now, '22:00');
  const state = { members: [], memberships: [], reviews: [], settings: { reportTime: '22:00' }, sync: { status: 'Failed' }, payments: [
    { method: 'Cash', amountPaise: 1000, verifiedAt: d.start }, { method: 'UPI', amountPaise: 1000, verifiedAt: d.end },
    { method: 'Razorpay', amountPaise: 2000, verifiedAt: d.start }, { method: 'Cash', amountPaise: 999, simulated: true, verifiedAt: d.start },
    { method: 'UPI', amountPaise: 100, refundedAt: d.start },
  ] };
  const counter = { countDocuments: async () => 2 };
  const report = await ownerReport({ jobs: counter, logs: counter }, 'gym', state, 'daily', now, { name: 'Test' });
  assert.equal(report.data.cashPaise, 1000);
  assert.equal(report.data.upiPaise, 0);
  assert.equal(report.data.razorpayPaise, 2000);
  assert.equal(report.data.netPaise, 2900);
  assert.equal(report.data.failedNotifications, 2);
  assert.equal(report.data.attendance, 'Unavailable');
});

test('Eight inactive credential-free workflow drafts', () => {
  for (let i = 6; i <= 13; i++) {
    const path = '../../phase-3-workflows/WF-' + String(i).padStart(2, '0') + '.json';
    const flow = JSON.parse(readFileSync(new URL(path, import.meta.url)));
    assert.equal(flow.active, false);
    assert.ok(flow.nodes.every(n => !n.credentials && !n.type.includes('schedule')));
    assert.match(flow.nodes[1].parameters.jsCode, /dryRun:true/);
  }
});

test('Phase 3 HTTP and provider scenarios against isolated MongoDB', { skip: !process.env.GYM_PHASE2_MONGOD }, async t => {
  const mongo = await openMongo(process.env.GYM_PHASE2_MONGOD);
  t.after(mongo.close);
  const mockOut = [];
  const f = await ownerFixture(mongo.client, { google: googleFixture(),
    phase3Options: { adapters: providerAdapters({ onMock: row => mockOut.push(row) }) } });
  t.after(f.close);
  const c = f.phase3.c;
  const owner = await f.login();
  const other = await f.login(f.otherEmail);
  const root = '/api/owner';
  const p3 = '/phase3';
  const call = (path, method = 'GET', body, cookie = owner) => f.req(root + path, { method, body, cookie });
  const ok = async (...args) => {
    const res = await call(...args);
    assert.ok(res.status < 300, JSON.stringify(res.body));
    return res.body;
  };
  const configure = async (name, config) => {
    await ok(p3 + '/integrations/' + name, 'PUT', config);
    await ok(p3 + '/integrations/' + name + '/test', 'POST', {});
    await ok(p3 + '/integrations/' + name + '/enable', 'POST', {});
  };
  const plan = await ok('/plans', 'POST', newPlan());
  async function member(n, fields = {}) {
    const admitted = await ok('/members', 'POST', newMember(plan.id, n, fields));
    assert.equal(admitted.status, 'PROCESSED');
    return ok('/members/' + admitted.memberId);
  }
  async function manual(m, amount, ref, verify = true) {
    const pay = await ok('/members/' + m.id + '/payments', 'POST', { membershipId: m.history[0].id,
      amountPaise: amount, method: 'UPI', reference: ref, date: todayInIndia(new Date()), notes: '', requestId: 'test-upi-' + ref });
    return verify ? ok('/payments/' + pay.id + '/decision', 'POST', { action: 'verify' }) : pay;
  }
  const { notifications: engine } = f.phase3;

  await t.test('Owner-only masked configs, replacement, data isolation and no enable before verification', async () => {
    assert.equal((await f.req(root + p3 + '/integrations')).status, 401);
    await ok(p3 + '/integrations/whatsapp', 'PUT', meta);
    assert.equal((await call(p3 + '/integrations/whatsapp/enable', 'POST', {})).status, 409);
    const raw = await c.configs.findOne({ gymId: f.id, provider: 'whatsapp' });
    assert.ok(raw.secret.data);
    assert.ok(!JSON.stringify(raw).includes(meta.accessToken));
    const view = (await ok(p3 + '/integrations')).find(row => row.provider === 'whatsapp');
    assert.equal(view.masked.appSecret, '••••••••');
    assert.equal(view.config.accessToken, undefined);
    assert.equal((await ok(p3 + '/integrations','GET',undefined,other)).find(row => row.provider === 'whatsapp').state, 'Not Configured');
    await ok(p3 + '/integrations/whatsapp', 'PUT', { ...meta, accessToken: 'synthetic-replacement-876' });
    assert.notEqual(raw.secret.data, (await c.configs.findOne({ gymId: f.id, provider: 'whatsapp' })).secret.data);
    assert.equal((await f.phase3.registry.internal(f.id,'whatsapp')).config.accessToken, 'synthetic-replacement-876');
    await ok('/staff', 'POST', { email: 'phase3.staff@example.test', password: 'Staging Test Password 24!' });
    const staff = await f.login('phase3.staff@example.test');
    assert.equal((await call(p3 + '/integrations', 'GET', undefined, staff)).status, 403);
    assert.equal((await call(p3 + '/payment-intents', 'POST', { memberId:'member000', membershipId:'membership000', amountPaise:1000, kind:'link', requestId:'intent-no-key-1' })).status, 409);
  });

  await t.test('Missing SMTP and configured-but-disabled WhatsApp skip once; enabling does not resend', async () => {
    const m = await member(101);
    await engine.generate(f.id, 'events', false);
    await engine.dispatch(f.id, false);
    const rows = await c.jobs.find({ gymId:f.id, memberId:m.id, event:'registration' }).toArray();
    assert.match(rows.find(r => r.channel === 'smtp').reason, /missing/);
    assert.match(rows.find(r => r.channel === 'whatsapp').reason, /disabled/);
    await configure('smtp', email);
    await configure('whatsapp', meta);
    await engine.generate(f.id, 'events', false);
    await engine.dispatch(f.id, false);
    assert.equal(await c.jobs.countDocuments({ gymId:f.id, memberId:m.id, status:'Sent' }), 0);
    assert.equal(rows.length, 3);
  });

  await t.test('Simulated WhatsApp, bad mapping, opt-out, SMTP retry, unknown and signed status callback', async () => {
    const base = await f.phase3.notifications.template(f.id,'registration');
    await ok(p3 + '/templates/registration','PUT',{ ...base, mapping:{ name:'not_approved', language:'en_US', parameters:['member_name'] } });
    const wrong = await member(103);
    await engine.generate(f.id,'events',false);
    await engine.dispatch(f.id,false);
    assert.match((await c.jobs.findOne({ gymId:f.id, memberId:wrong.id,channel:'whatsapp' })).reason,/mapping/);
    await ok(p3 + '/templates/registration','PUT',{ ...base, mapping:{ name:'mock_member_update', language:'en_US', parameters:['member_name'] } });
    const opted = await member(105,{consent:false});
    const valid = await member(107);
    const transient = await member(109,{email:'fail@example.test',phone:'919111110000'});
    const unknown = await member(111,{email:'unknown@example.test'});
    await engine.generate(f.id,'events',false);
    await engine.dispatch(f.id,false);
    const query = (m, channel) => ({ gymId:f.id, memberId:m.id, event:'registration',channel });
    assert.equal((await c.jobs.findOne(query(opted,'whatsapp'))).status,'Skipped');
    const sent = await c.jobs.findOne(query(valid,'whatsapp'));
    assert.equal(sent.status,'Sent');
    assert.equal(sent.simulated,true);
    assert.equal((await c.jobs.findOne(query(transient,'smtp'))).status,'Retry');
    assert.equal((await c.jobs.findOne(query(transient,'whatsapp'))).status,'Retry');
    assert.equal((await c.jobs.findOne(query(unknown,'smtp'))).status,'Unknown');
    const body = JSON.stringify({ entry:[{id:meta.businessId, changes:[{value:{metadata:{phone_number_id:meta.phoneId},statuses:[
      {id:sent.providerId,status:'delivered',timestamp:'1000'},{id:sent.providerId,status:'read',timestamp:'1001'},
    ]}}]}] });
    const url = f.base + '/api/provider-webhooks/' + f.id + '/whatsapp';
    const send = signed => fetch(url,{ method:'POST', headers:{'Content-Type':'application/json',
      'X-Hub-Signature-256':'sha256=' + (signed ? createHmac('sha256',meta.appSecret).update(body).digest('hex') : '0'.repeat(64))},body });
    assert.equal((await send(false)).status,401);
    assert.equal((await send(true)).status,200);
    assert.equal((await send(true)).status,200);
    assert.equal(await c.events.countDocuments({gymId:f.id,provider:'whatsapp'}),2);
    assert.equal((await c.jobs.findOne(query(valid,'whatsapp'))).status,'Read');
    await engine.dispatch(f.id,false,{retry:true,now:new Date(Date.now()+90000)});
    assert.equal((await c.jobs.findOne(query(transient,'smtp'))).attempts,2);
    assert.equal((await c.jobs.findOne(query(unknown,'smtp'))).attempts,1);
  });

  await t.test('Verified partial and full receipt, attachment, UPI rejection and original snapshot stability', async () => {
    await configure('upi', upi);
    const image = await call(p3 + '/upi-qr?amountPaise=100000');
    assert.equal(image.headers.get('content-type'),'image/png');
    const png = pngjs.PNG.sync.read(Buffer.from(image.body));
    const target = new URL(jsQR(new Uint8ClampedArray(png.data),png.width,png.height).data);
    assert.equal(target.searchParams.get('pa'),upi.upiId);
    assert.equal(target.searchParams.get('am'),'1000.00');
    const m = await member(115);
    const rejected = await manual(m,1000,'REJECT-001',false);
    await ok('/payments/' + rejected.id + '/decision','POST',{action:'reject'});
    assert.equal((await call('/payments/' + rejected.id + '/decision','POST',{action:'verify'})).status,409);
    const one = await manual(m,25000,'UPI-PART');
    const two = await manual(m,75000,'UPI-FINAL');
    const results = (await ok(p3 + '/receipts')).filter(r => r.memberId === m.id);
    assert.equal(results.length,2);
    const first = results.find(r => r.paymentId === one.id);
    const final = results.find(r => r.paymentId === two.id);
    assert.equal(first.facts.remainingPaise,75000);
    assert.equal(final.facts.previousPaise,25000);
    assert.equal(final.facts.remainingPaise,0);
    assert.equal((await ok('/members/' + m.id)).membership.paymentStatus,'Paid');
    const route = p3 + '/receipts/' + first.number + '/pdf';
    assert.equal(Buffer.from(await ok(route)).subarray(0,5).toString(),'%PDF-');
    assert.equal((await call(route,'GET',undefined,other)).status,404);
    await engine.generate(f.id,'events',false);
    await engine.dispatch(f.id,false);
    assert.ok(mockOut.some(m => m.channel === 'smtp' && m.filename?.includes(first.number) && m.pdf.subarray(0,5).toString() === '%PDF-'));
  });

  await t.test('Razorpay wrong amount and failure do not allocate; one concurrent capture creates one receipt', async () => {
    await configure('razorpay',razor);
    const m = await member(117);
    const intent = await ok(p3+'/payment-intents','POST',{ memberId:m.id,membershipId:m.history[0].id,kind:'link',amountPaise:100000,requestId:'mock-payment-117' });
    const path = p3+'/payment-intents/'+intent._id+'/reconcile';
    assert.equal((await call(path,'POST',{simulation:{amount:100001,status:'captured'}})).status,409);
    assert.equal((await ok(path,'POST',{simulation:{amount:100000,status:'failed'}})).status,'Not captured');
    assert.equal((await ok('/members/' + m.id)).membership.status,'Pending');
    const attempts = await Promise.all([ok(path,'POST',{simulation:{amount:100000,status:'captured'}}),
      ok(path,'POST',{simulation:{amount:100000,status:'captured'}})]);
    assert.equal(attempts[0].paymentId,attempts[1].paymentId);
    assert.equal(await c.receipts.countDocuments({gymId:f.id,memberId:m.id}),1);
    assert.equal((await ok('/members/' + m.id)).membership.status,'Active');
  });

  await t.test('All expiry offsets, renewal and payment stop reminders, and report history deduplicates', async () => {
    const m = await member(121);
    await manual(m,100000,'TEST-EXPIRY-001');
    const state = await f.store.load(f.id);
    const term = state.memberships.find(row => row.memberId === m.id);
    const list = [];
    for (const offset of offsets) {
      const when = cutoffAt(dateAfter(term.expiresOn,offset),'09:00');
      const job = (await engine.generate(f.id,'expiry',true,when)).find(row => row.membershipId === term.id);
      assert.ok(job);
      list.push(job.event);
    }
    assert.equal(new Set(list).size,7);
    await f.store.change(f.id, current => {
      current.memberships.push({...term,id:'fixture-renewal-121',startsOn:dateAfter(term.expiresOn,1),expiresOn:dateAfter(term.expiresOn,31)});
      current.payments.push({membershipId:'fixture-renewal-121',status:'Verified',amountPaise:100000,method:'UPI'});
    });
    const when = cutoffAt(dateAfter(term.expiresOn,-1),'09:00');
    assert.ok(!(await engine.generate(f.id,'expiry',true,when)).some(row => row.membershipId === term.id));
    const settings = await ok(p3+'/reminders');
    await ok(p3+'/reminders','PUT',{...settings,dueEnabled:true,interval:1,maximum:2,weekly:true,monthly:true});
    const dueWhen = cutoffAt(dateAfter(todayInIndia(new Date()),1),'09:00');
    assert.ok(!(await engine.generate(f.id,'dues',true,dueWhen)).some(row => row.membershipId === term.id));
    const reportNow = cutoffAt(todayInIndia(new Date()),'22:00');
    for (const period of ['daily','weekly','monthly']) {
      await engine.report(f.id,period,false,reportNow);
      await engine.report(f.id,period,false,reportNow);
    }
    assert.equal(await c.reports.countDocuments({gymId:f.id,period:'daily'}),1);
    const scheduled = [
      ['weekly', '2028-02-27'],
      ['monthly', '2028-02-29'],
    ];
    for (const [period, businessDate] of scheduled) {
      const cutoff = cutoffAt(businessDate, '22:00');
      const query = { gymId: f.id, key: period + ':' + businessDate };
      await engine.report(f.id, period, false, new Date(+cutoff - 1));
      assert.equal(await c.reports.countDocuments(query), 0);
      await engine.report(f.id, period, false, cutoff);
      await engine.report(f.id, period, false, cutoff);
      assert.equal(await c.reports.countDocuments(query), 1);
    }
    const r=await ok(p3+'/reports/daily/preview.pdf');
    assert.equal(Buffer.from(r).subarray(0,5).toString(),'%PDF-');
    const dry = await f.req('/api/automations/gym/'+f.id+'/health',{method:'POST',auth:'Bearer '+token,body:{dryRun:false}});
    assert.equal(dry.status,200);
  });
});
