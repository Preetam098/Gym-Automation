import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

const endpoint = 'http://127.0.0.1:15679';
const settingsResponse = await fetch(endpoint + '/rest/settings');
const settings = await settingsResponse.json();
if (!settings?.data?.userManagement?.showSetupOnFirstLoad) {
  throw Error('Use a fresh disposable n8n container on 15679 for this test.');
}
async function post(path, body, headers = {}) {
  const response = await fetch(endpoint + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  if (!response.ok) throw Error(`${path} returned HTTP ${response.status}`);
  return response;
}
const owner = await post('/rest/owner/setup', {
  email: 'dummy-admin@example.test', firstName: 'Dummy', lastName: 'Admin', password: 'D0ck-' + randomUUID(),
});
const cookie = owner.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
const keyResponse = await post('/rest/api-keys', {
  label: 'Disposable Gym Test', scopes: [
    'workflow:create', 'workflow:read', 'workflow:list', 'workflow:update',
    'workflow:activate', 'workflow:deactivate', 'credential:create', 'credential:list', 'execution:list',
  ],
  expiresAt: Math.floor(Date.now() / 1000) + 3600,
}, { Cookie: cookie });
const apiKey = (await keyResponse.json()).data.rawApiKey;
if (!apiKey) throw Error('Local test API key was not created.');
const credential = async (name, type, data) => (await (await post('/api/v1/credentials', { name, type, data }, {
  'X-N8N-API-KEY': apiKey,
})).json()).id;
const sheets = 'Dummy Gym Google';
const smtp = 'Dummy Gym SMTP';
const sheetsId = await credential(sheets, 'googleSheetsOAuth2Api', { clientId: 'synthetic-id', clientSecret: 'synthetic-secret' });
const smtpId = await credential(smtp, 'smtp', { user: 'dummy', password: 'synthetic-password', host: 'mail.example.test', port: 465, secure: true });
const secondSheets = sheets + ' 2';
const secondSmtp = smtp + ' 2';
const secondSheetsId = await credential(secondSheets, 'googleSheetsOAuth2Api', { clientId: 'synthetic-id', clientSecret: 'synthetic-secret' });
const secondSmtpId = await credential(secondSmtp, 'smtp', { user: 'dummy', password: 'synthetic-password', host: 'mail.example.test', port: 465, secure: true });
const intakeSheets = sheets + ' Intake';
const intakeSmtp = smtp + ' Intake';
const intakeSheetsId = await credential(intakeSheets, 'googleSheetsOAuth2Api', { clientId: 'synthetic-id', clientSecret: 'synthetic-secret' });
const intakeSmtpId = await credential(intakeSmtp, 'smtp', { user: 'dummy', password: 'synthetic-password', host: 'mail.example.test', port: 465, secure: true });
const whatsAppName = 'Dummy WhatsApp';
const whatsAppId = await credential(whatsAppName, 'whatsAppApi', { accessToken: 'synthetic-token', businessAccountId: '123456789' });
const test = spawn(process.execPath, ['--test', 'test/onboarding.test.js', 'test/notifications.test.js'], {
  stdio: 'inherit',
  env: { ...process.env, TEST_N8N_URL: endpoint, TEST_N8N_API_KEY: apiKey,
    TEST_MONGODB_URI: process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27028',
    TEST_SHEETS_ID: sheetsId, TEST_SHEETS_NAME: sheets, TEST_SMTP_ID: smtpId, TEST_SMTP_NAME: smtp,
    TEST_SECOND_SHEETS_ID: secondSheetsId, TEST_SECOND_SHEETS_NAME: secondSheets, TEST_SECOND_SMTP_ID: secondSmtpId, TEST_SECOND_SMTP_NAME: secondSmtp,
    TEST_INTAKE_SHEETS_ID: intakeSheetsId, TEST_INTAKE_SHEETS_NAME: intakeSheets, TEST_INTAKE_SMTP_ID: intakeSmtpId, TEST_INTAKE_SMTP_NAME: intakeSmtp,
    TEST_WHATSAPP_ID: whatsAppId, TEST_WHATSAPP_NAME: whatsAppName },
});
const [code] = await once(test, 'exit');
process.exitCode = code ?? 1;
