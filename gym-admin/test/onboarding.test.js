import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { MongoClient, ObjectId } from 'mongodb';
import { createApp, initCollection } from '../server/app.js';
import { paymentHistory, updateInvoice } from '../server/billing.js';
import { n8nClient } from '../server/n8n.js';
import { belongsToGym, currentWorkflowId, makeDraft, protectedSheetId } from '../server/workflow.js';
import { suspendOverdueGyms, todayInIndia } from '../server/lifecycle.js';

test('paid invoices advance by one month and return to the original billing day', () => {
  const now = new Date('2026-01-31T10:00:00Z');
  const first = updateInvoice(null, { feePaise: 125000, dueDate: '2026-01-31', paymentStatus: 'Paid' }, now);
  assert.equal(first.dueDate, '2026-02-28');
  assert.equal(first.paymentStatus, 'Unpaid');
  assert.equal(first.lastPayment.dueDate, '2026-01-31');
  const second = updateInvoice(first, { feePaise: 125000, dueDate: first.dueDate, paymentStatus: 'Paid' }, now);
  assert.equal(second.dueDate, '2026-03-31');
  assert.equal(second.revision, 2);
});

test('billing history retains the legacy payment and the fee and date recorded for each month', () => {
  const january = { dueDate: '2026-01-10', feePaise: 125000, paidAt: new Date('2026-01-08T12:00:00Z') };
  const legacy = { dueDate: '2026-02-10', feePaise: 125000, paymentStatus: 'Unpaid', lastPayment: january };
  const paidAt = new Date('2026-02-09T12:00:00Z');
  const february = updateInvoice(legacy, { dueDate: legacy.dueDate, feePaise: 150000, paymentStatus: 'Paid' }, paidAt);
  const changed = updateInvoice(february, { dueDate: '2026-03-10', feePaise: 180000, paymentStatus: 'Unpaid' }, paidAt);
  assert.deepEqual(paymentHistory(legacy), [january]);
  assert.deepEqual(paymentHistory(changed), [january, { dueDate: '2026-02-10', feePaise: 150000, paidAt }]);
  assert.throws(() => updateInvoice(changed, { dueDate: '2026-02-20', feePaise: 150000, paymentStatus: 'Paid' }, paidAt), /already paid/);
});

const settings = {
  name: 'Dummy Gym', ownerEmail: 'owner@example.test', fromEmail: 'reports@example.test',
  reportHour: 8,
  sheetUrl: 'https://docs.google.com/spreadsheets/d/synthetic-sheet-for-dummy-test/edit',
  enquiryUrl: 'https://docs.google.com/forms/d/e/synthetic-enquiry-form-id-for-dummy/viewform',
  signupUrl: 'https://docs.google.com/forms/d/e/synthetic-signup-form-id-for-dummy/viewform',
};

test('source template produces a credential-free, scoped draft without WhatsApp nodes', () => {
  const gym = { ...settings, _id: 'fixture', sheetId: 'synthetic-sheet-for-dummy-test', name: "Dummy Gym's" };
  const draft = makeDraft(gym);
  assert.equal(draft.id, undefined);
  assert.equal(draft.active, undefined);
  assert(!JSON.stringify(draft).includes(protectedSheetId));
  assert(draft.nodes.every(node => !node.credentials && !node.name.includes('WhatsApp')));
  const code = draft.nodes.find(node => node.name === 'Gym Settings').parameters.jsCode;
  assert.deepEqual(new Function(code)()[0].json.ownerEmail, settings.ownerEmail);
  assert.equal(new Function(code)()[0].json.dryRun, true);
  assert.equal(belongsToGym({ ...draft, id: 'unrelated' }, { _id: 'other' }), false);
});

test('dummy onboarding, uniqueness, approval boundary and isolated n8n draft lifecycle', {
  skip: !process.env.TEST_MONGODB_URI,
}, async t => {
  const client = await new MongoClient(process.env.TEST_MONGODB_URI).connect();
  const db = client.db('gym_admin_test_' + randomUUID().replaceAll('-', ''));
  t.after(async () => { await db.dropDatabase(); await client.close(); });
  const gyms = db.collection('gyms');
  await initCollection(gyms);
  const endpoint = process.env.TEST_N8N_URL;
  const key = process.env.TEST_N8N_API_KEY;
  if (endpoint) assert.equal(new URL(endpoint).origin, 'http://127.0.0.1:15679');
  const n8n = n8nClient(endpoint
    ? { mode: 'connected', endpoint, key, editorUrl: endpoint }
    : { mode: 'demo' });
  const admin = { username: 'test-admin', password: 'test-password-long-enough' };
  const auth = 'Basic ' + Buffer.from(`${admin.username}:${admin.password}`).toString('base64');
  const app = createApp({ gyms, n8n, admin });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const request = async (path, method = 'GET', body, expected = 200) => {
    const response = await fetch(base + path, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', 'X-Gym-Admin': '1', Authorization: auth },
    });
    const result = await response.json();
    assert.equal(response.status, expected, result.error);
    return result;
  };
  assert.equal((await fetch(base + '/gyms')).status, 401);
  assert.equal((await fetch(base + '/gyms', { method: 'POST', headers: { Authorization: auth } })).status, 403);
  const scopedCredentials = endpoint
    ? {
      sheetsCredentialId: process.env.TEST_SHEETS_ID, sheetsCredentialName: process.env.TEST_SHEETS_NAME,
      smtpCredentialId: process.env.TEST_SMTP_ID, smtpCredentialName: process.env.TEST_SMTP_NAME,
    } : {};
  const input = { ...settings, ...scopedCredentials };
  for (const field of [
    'name', 'ownerEmail', 'reportHour', 'sheetUrl', 'enquiryUrl', 'signupUrl',
    ...(endpoint ? ['fromEmail', ...Object.keys(scopedCredentials)] : []),
  ]) {
    const { [field]: _omitted, ...incomplete } = input;
    await request('/gyms', 'POST', incomplete, 400);
  }
  assert.equal((await request('/gyms')).gyms.length, 0);
  if (endpoint) {
    await request('/gyms', 'POST', { ...input, sheetsCredentialId: 'missing-credential' }, 400);
    await request('/gyms', 'POST', { ...input, sheetsCredentialId: scopedCredentials.smtpCredentialId }, 400);
    await request('/gyms', 'POST', { ...input, smtpCredentialName: 'Wrong name' }, 400);
  }
  await request('/gyms', 'POST', { ...input, sheetUrl: `https://docs.google.com/spreadsheets/d/${protectedSheetId}/edit` }, 400);
  const gym = await request('/gyms', 'POST', { ...settings, ...scopedCredentials }, 201);
  await request('/gyms', 'POST', { ...input, name: 'Duplicated Sheet' }, 409);
  const second = {
    ...settings, name: 'Second Gym', ownerEmail: 'second@example.test',
    sheetUrl: settings.sheetUrl.replace('dummy', 'second'),
    enquiryUrl: settings.enquiryUrl.replace('dummy', 'second'),
    signupUrl: settings.signupUrl.replace('dummy', 'second'),
    ...(endpoint ? {
      sheetsCredentialId: process.env.TEST_SECOND_SHEETS_ID, sheetsCredentialName: process.env.TEST_SECOND_SHEETS_NAME,
      smtpCredentialId: process.env.TEST_SECOND_SMTP_ID, smtpCredentialName: process.env.TEST_SECOND_SMTP_NAME,
    } : {}),
  };
  await request('/gyms', 'POST', { ...second, enquiryUrl: settings.signupUrl }, 409);
  await request('/gyms', 'POST', second, 201);
  await request(`/gyms/${gym.id}`, 'PATCH', { ...input, signupUrl: '  ' }, 400);
  assert.equal((await request('/gyms')).gyms.find(item => item.id === gym.id).signupUrl, settings.signupUrl);
  const saved = await request(`/gyms/${gym.id}`, 'PATCH', { ...settings, ...scopedCredentials, reportHour: 9 });
  assert.equal(saved.reportHour, 9);
  if (endpoint) {
    await gyms.updateOne({ _id: new ObjectId(gym.id) }, { $set: { smtpCredentialId: 'removed-credential' } });
    await request(`/gyms/${gym.id}/setup`, 'POST', undefined, 400);
    await request(`/gyms/${gym.id}`, 'PATCH', { ...settings, ...scopedCredentials, reportHour: 9 });
  }
  const ready = await request(`/gyms/${gym.id}/setup`, 'POST');
  assert.equal(ready.state, 'Draft');
  assert.equal((await request(`/gyms/${gym.id}/setup`, 'POST')).workflowId, ready.workflowId);
  assert.equal((await request(`/gyms/${gym.id}/refresh`, 'POST')).state, 'Draft');
  await request(`/gyms/${gym.id}`, 'PATCH', { ...second }, 409);
  const edited = await request(`/gyms/${gym.id}`, 'PATCH', { name: 'Dummy Gym Edited', notes: 'Ready for a manual dry run.' });
  assert.equal(edited.name, 'Dummy Gym Edited');
  assert.equal(edited.sheetUrl, settings.sheetUrl);
  assert.equal((await request('/gyms')).gyms.length, 2);
  const action = (action, extras = {}, expected = 200) =>
    request(`/gyms/${gym.id}/action`, 'POST', { action, ...extras }, expected);
  await action('suspend', { reason: 'Other' }, 400);
  assert.equal((await action('suspend', { reason: 'Payment pending' })).state, 'Suspended');
  await request(`/gyms/${gym.id}/setup`, 'POST', undefined, 409);
  assert.equal((await action('resume')).state, 'Draft');

  if (endpoint) {
    const remote = async (path, method = 'GET', body) => {
      const response = await fetch(endpoint + '/api/v1' + path, {
        method, headers: { 'X-N8N-API-KEY': key, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      assert.equal(response.status, 200);
      return response.json();
    };
    const draft = await remote(`/workflows/${ready.workflowId}`);
    assert.equal(draft.active, false);
    const config = new Function(draft.nodes.find(node => node.name === 'Gym Settings').parameters.jsCode)()[0].json;
    assert.equal(config.ownerEmail, settings.ownerEmail);
    assert.equal(config.reportHour, 9);
    assert.equal(config.dryRun, true);
    assert.equal(config.sendWhatsApp, false);
    assert.equal(draft.nodes.find(node => node.name === 'Read Gym Sheets').credentials.googleSheetsOAuth2Api.id, scopedCredentials.sheetsCredentialId);
    assert.equal(draft.nodes.find(node => node.name === 'Send Owner Email').credentials.smtp.id, scopedCredentials.smtpCredentialId);
    await gyms.updateOne({ _id: new ObjectId(gym.id) }, { $unset: { workflowId: 1 }, $set: { name: gym.name } });
    assert.equal((await request(`/gyms/${gym.id}/setup`, 'POST')).workflowId, ready.workflowId);
    assert.equal((await remote('/workflows')).data.filter(workflow => workflow.name.includes(gym.id)).length, 1);
    const workflowPath = `/workflows/${ready.workflowId}`;
    const channelsPath = `/gyms/${gym.id}/notifications`;
    const channels = { fromEmail: settings.fromEmail, reportHour: 9, emailEnabled: false, whatsappEnabled: true,
      whatsappCredentialId: process.env.TEST_WHATSAPP_ID, whatsappCredentialName: process.env.TEST_WHATSAPP_NAME,
      whatsappPhoneNumberId: '123456789', whatsappTemplate: 'gym_expiry', whatsappLanguage: 'en_US', whatsappHour: 10 };
    await request(channelsPath, 'PATCH', { ...channels, whatsappTemplate: '' }, 400);
    await request(channelsPath, 'PATCH', { ...channels, whatsappCredentialId: scopedCredentials.smtpCredentialId }, 400);
    const whatsAppDraft = await request(channelsPath, 'PATCH', channels);
    assert.equal(whatsAppDraft.state, 'Draft');
    assert.deepEqual(whatsAppDraft.channels, { email: false, whatsapp: true });
    const withWhatsApp = await remote(workflowPath);
    assert.equal(withWhatsApp.active, false);
    assert.equal(withWhatsApp.nodes.find(node => node.name === 'Send WhatsApp Template').credentials.whatsAppApi.id, channels.whatsappCredentialId);
    const onlyEmail = await request(channelsPath, 'PATCH', { ...channels, emailEnabled: true, whatsappEnabled: false });
    assert.deepEqual(onlyEmail.channels, { email: true, whatsapp: false });
    assert.equal((await remote(workflowPath)).nodes.some(node => node.name === 'Send WhatsApp Template'), false);
    await remote(workflowPath + '/activate', 'POST', { versionId: (await remote(workflowPath)).versionId });
    assert.equal((await request(`/gyms/${gym.id}/refresh`, 'POST')).state, 'Published (dry run)');
    const { name: draftName, nodes: draftNodes, connections: draftConnections, settings: draftSettings } = await remote(workflowPath);
    await remote(workflowPath + '/deactivate', 'POST');
    const draftConfig = draftNodes.find(node => node.name === 'Gym Settings').parameters;
    draftConfig.jsCode = draftConfig.jsCode.replace('"dryRun": true', '"dryRun": false');
    const live = await remote(workflowPath, 'PUT', { name: draftName, nodes: draftNodes, connections: draftConnections, settings: draftSettings });
    assert.equal((await request(`/gyms/${gym.id}/refresh`, 'POST')).state, 'Draft');
    await remote(workflowPath + '/activate', 'POST', { versionId: live.versionId });
    assert.equal((await request(`/gyms/${gym.id}/refresh`, 'POST')).state, 'Published');
    const enabledLive = await request(channelsPath, 'PATCH', { ...channels, emailEnabled: true });
    assert.deepEqual(enabledLive.channels, { email: true, whatsapp: true });
    assert.equal(enabledLive.state, 'Published');
    const disabledLive = await request(channelsPath, 'PATCH', { ...channels, emailEnabled: true, whatsappEnabled: false });
    assert.deepEqual(disabledLive.channels, { email: true, whatsapp: false });
    const published = await remote(workflowPath);
    assert(published.activeVersionId);
    const paused = await action('suspend', { reason: 'Payment pending', detail: 'Invoice due' });
    assert.equal(paused.state, 'Suspended');
    assert.equal(paused.willRepublish, true);
    assert.equal((await remote(workflowPath)).active, false);
    const { name, nodes, connections, settings: workflowSettings } = await remote(workflowPath);
    const configNode = nodes.find(node => node.name === 'Gym Settings').parameters;
    configNode.jsCode = configNode.jsCode.replace('"dryRun": false', '"dryRun": true');
    const updatedDraft = await remote(workflowPath, 'PUT', { name, nodes, connections, settings: workflowSettings });
    assert.notEqual(updatedDraft.versionId, published.activeVersionId);
    assert.equal((await action('resume')).state, 'Published');
    assert.equal((await remote(workflowPath)).activeVersionId, published.activeVersionId);
    const now = new Date();
    const today = todayInIndia(now);
    const yesterday = todayInIndia(new Date(now.getTime() - 86_400_000));
    const billingPath = `/gyms/${gym.id}/billing`;
    const invoice = { feePaise: 125000, dueDate: yesterday, paymentStatus: 'Unpaid' };
    const sweep = () => suspendOverdueGyms({ gyms, n8n, now });
    let revision = 0;
    async function saveBilling(fields, expected = 200) {
      const result = await request(billingPath, 'PATCH', { ...invoice, revision, ...fields }, expected);
      if (expected === 200) revision = result.billing.revision;
      return result;
    }
    await saveBilling({ feePaise: 0 }, 400);
    await saveBilling({ dueDate: '2026-02-31' }, 400);
    await saveBilling({ dueDate: today });
    assert.equal(await sweep(), 0);
    assert.equal((await remote(workflowPath)).active, true);
    const protectedId = new ObjectId();
    await gyms.insertOne({ _id: protectedId, workflowId: currentWorkflowId, billing: invoice });
    await request(`/gyms/${protectedId}/notifications`, 'PATCH', channels, 409);
    await saveBilling({});
    assert.equal(await sweep(), 1);
    assert.equal(await sweep(), 0);
    assert.equal((await remote(workflowPath)).active, false);
    assert.equal((await gyms.findOne({ _id: new ObjectId(gym.id) })).suspensionReason, 'Payment overdue');
    assert.equal((await gyms.findOne({ _id: protectedId })).serviceState, undefined);
    await action('resume', {}, 409);
    const oldRevision = revision;
    const paid = await saveBilling({ paymentStatus: 'Paid' });
    assert.equal(paid.state, 'Published');
    assert.equal(paid.billing.lastPayment.dueDate, yesterday);
    assert.equal(paid.billing.paymentHistory.length, 1);
    assert(paid.billing.dueDate > today);
    assert.equal(paid.billing.paymentStatus, 'Unpaid');
    assert.equal((await remote(workflowPath)).activeVersionId, published.activeVersionId);
    await saveBilling({ paymentStatus: 'Paid', revision: oldRevision }, 409);
    await action('suspend', { reason: 'Client requested' });
    const manuallySuspended = await saveBilling({ dueDate: paid.billing.dueDate, feePaise: 150000, paymentStatus: 'Paid' });
    assert.equal(manuallySuspended.state, 'Suspended');
    assert.deepEqual(manuallySuspended.billing.paymentHistory.map(entry => [entry.dueDate, entry.feePaise]),
      [[yesterday, 125000], [paid.billing.dueDate, 150000]]);
    assert.equal((await remote(workflowPath)).active, false);
    await gyms.deleteOne({ _id: protectedId });
    assert.equal((await action('delete')).state, 'Archived');
    assert.equal((await remote(workflowPath)).active, false);
  } else {
    assert.equal((await action('delete')).state, 'Archived');
  }
  await action('resume', {}, 409);
  assert.equal((await action('restore')).state, 'Suspended');
  assert.equal((await request('/gyms')).gyms.find(item => item.id === gym.id).workflowId, ready.workflowId);
  assert.equal((await request('/gyms')).gyms.find(item => item.id !== gym.id).state, 'Not set up');

  await request('/gyms/intake', 'POST', { name: 'Incomplete Intake' }, 400);
  const intake = await request('/gyms/intake', 'POST', {
    name: 'Dummy Intake Client', ownerEmail: 'Intake@example.test',
    contactName: 'Dummy Contact', city: 'Pune',
  }, 201);
  assert.equal(intake.ownerEmail, 'intake@example.test');
  assert.equal(intake.state, 'Not set up');
  assert.equal(intake.workflowId, undefined);
  assert.equal(intake.createdViaIntake, true);
  await request('/gyms/intake', 'POST', { name: ' dummy intake client ', ownerEmail: 'INTAKE@example.test' }, 409);
  const intakePath = `/gyms/${intake.id}/intake`;
  const editedIntake = { name: 'Updated Intake Gym', ownerEmail: 'Updated@example.test', contactName: 'New Contact',
    phone: '12345678', city: 'Pune', notes: 'Updated before setup' };
  const editedWithoutSetup = await request(intakePath, 'PATCH', editedIntake);
  assert.equal(editedWithoutSetup.state, 'Not set up');
  assert.equal(editedWithoutSetup.id, intake.id);
  assert.equal(editedWithoutSetup.ownerEmail, 'updated@example.test');
  assert.equal(editedWithoutSetup.notes, editedIntake.notes);
  assert.equal(editedWithoutSetup.workflowId, undefined);
  await request('/gyms/intake', 'POST', { name: 'updated intake gym', ownerEmail: 'UPDATED@example.test' }, 409);
  const previousIdentity = await request('/gyms/intake', 'POST', { name: intake.name, ownerEmail: intake.ownerEmail }, 201);
  await request(intakePath, 'PATCH', { ...editedIntake, name: intake.name, ownerEmail: intake.ownerEmail }, 409);
  await request(`/gyms/${previousIdentity.id}/action`, 'POST', { action: 'delete' });
  await request(`/gyms/${previousIdentity.id}/intake`, 'PATCH', editedIntake, 409);
  await gyms.deleteOne({ _id: new ObjectId(previousIdentity.id) });
  await request(`/gyms/${gym.id}/intake`, 'PATCH', editedIntake, 404);
  const raceInput = { name: 'Parallel Intake', ownerEmail: 'parallel@example.test' };
  const statuses = await Promise.all(Array.from({ length: 2 }, () => fetch(base + '/gyms/intake', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Gym-Admin': '1', Authorization: auth },
    body: JSON.stringify(raceInput),
  }).then(response => response.status)));
  assert.deepEqual(statuses.sort(), [201, 409]);
  await gyms.deleteOne({ ownerEmail: raceInput.ownerEmail });
  await request(`/gyms/${intake.id}/setup`, 'POST', undefined, 400);
  const setup = await request(`/gyms/${intake.id}`, 'PATCH', {
    ...settings, name: editedIntake.name, ownerEmail: editedIntake.ownerEmail,
    sheetUrl: settings.sheetUrl.replace('dummy', 'intake'),
    enquiryUrl: settings.enquiryUrl.replace('dummy', 'intake'),
    signupUrl: settings.signupUrl.replace('dummy', 'intake'),
    ...(endpoint ? {
      sheetsCredentialId: process.env.TEST_INTAKE_SHEETS_ID, sheetsCredentialName: process.env.TEST_INTAKE_SHEETS_NAME,
      smtpCredentialId: process.env.TEST_INTAKE_SMTP_ID, smtpCredentialName: process.env.TEST_INTAKE_SMTP_NAME,
    } : {}),
    contactName: editedIntake.contactName, city: editedIntake.city,
  });
  assert.equal(setup.id, intake.id);
  assert.equal(setup.city, 'Pune');
  const editedSetup = await request(intakePath, 'PATCH', { ...editedIntake, city: 'Mumbai' });
  assert.equal(editedSetup.city, 'Mumbai');
  assert.equal(editedSetup.sheetUrl, setup.sheetUrl);
  assert.equal((await request('/gyms')).gyms.length, 3);
  if (endpoint) {
    await gyms.updateOne({ _id: new ObjectId(intake.id) }, { $set: { workflowId: 'missing-fixture-id', state: 'Published' } });
    assert.equal((await request(`/gyms/${intake.id}/refresh`, 'POST')).state, 'Missing');
    const recreated = await request(`/gyms/${intake.id}/setup`, 'POST');
    assert.equal(recreated.state, 'Draft');
    assert.notEqual(recreated.workflowId, 'missing-fixture-id');
    assert.equal((await request(`/gyms/${intake.id}/setup`, 'POST')).workflowId, recreated.workflowId);
    await gyms.updateOne({ _id: new ObjectId(intake.id) }, { $set: { state: 'Missing' } });
    const recovered = await request(`/gyms/${intake.id}/setup`, 'POST');
    assert.equal(recovered.state, 'Draft');
    assert.equal(recovered.workflowId, recreated.workflowId);
    await request(intakePath, 'PATCH', { ...editedIntake, ownerEmail: 'other@example.test' }, 409);
    const editedDraft = await request(intakePath, 'PATCH', { ...editedIntake, notes: 'Updated after draft' });
    assert.equal(editedDraft.workflowId, recreated.workflowId);
    assert.equal(editedDraft.ownerEmail, 'updated@example.test');
  }
  if (n8n.mode === 'demo') {
    const externalWorkflowUrl = 'http://127.0.0.1:15678/workflow/verified-dummy-ref';
    await gyms.updateOne({ _id: new ObjectId(intake.id) }, {
      $set: { workflowId: 'verified-dummy-ref', state: 'Draft', externalWorkflowUrl },
    });
    const linked = (await request('/gyms')).gyms.find(gym => gym.id === intake.id);
    assert.equal(linked.workflowUrl, externalWorkflowUrl);
    await request(`/gyms/${intake.id}/action`, 'POST', { action: 'suspend', reason: 'Client requested' }, 409);
    assert.equal((await request('/gyms')).gyms.find(gym => gym.id === intake.id).state, 'Draft');
  }
});
