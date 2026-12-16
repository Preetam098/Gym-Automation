import { readFileSync } from 'node:fs';
import { planGymUpdates } from './plan-gym-updates.js';
import { prepareSheetsCommit } from './sheets-commit.js';

const template = JSON.parse(readFileSync(new URL('./workflow-template.json', import.meta.url)));
const trackerHeaders = JSON.parse(readFileSync(new URL('../shared/tracker-headers.json', import.meta.url)));
const registrationHeaders = JSON.parse(readFileSync(new URL('../shared/phase-one-headers.json', import.meta.url)));
export const currentWorkflowId = 'TyGQp5DrJM0qSCCE';
export const protectedSheetId = '1573ILbU4dDxhVDtVn_A3KcIxp_Oo9C-vHJjQywpxHCM';

export function workflowName(gym) {
  return `${gym.provisionName || gym.name} · Gym Administration [${gym._id}]`;
}

export function readGymSettings(workflow) {
  const code = workflow.nodes?.find(node => node.name === 'Gym Settings')?.parameters?.jsCode;
  const json = typeof code === 'string' && code.match(/^\s*(?:\/\/[^\n]*\n\s*)*return\s*\[\s*\{\s*json\s*:\s*(\{[\s\S]*?\})\s*\}\s*\]\s*;?\s*(?:\/\/[^\n]*(?:\n\s*|$))*$/)?.[1];
  if (!json) return null;
  try { return JSON.parse(json); } catch { return null; }
}

const link = node => ({ node, type: 'main', index: 0 });
const connect = node => ({ main: [[link(node)]] });
const whatsappNodes = ['WhatsApp Queue', 'Send WhatsApp Template', 'Collect WhatsApp Status', 'Log WhatsApp Status'];

export function configureNotifications(workflow, gym, config) {
  const emailEnabled = gym.emailEnabled !== false;
  const whatsappEnabled = gym.whatsappEnabled === true;
  const settings = workflow.nodes.find(node => node.name === 'Gym Settings');
  const email = workflow.nodes.find(node => node.name === 'Send Owner Email');
  const log = workflow.nodes.find(node => node.name === 'Log Email Status');
  const commit = workflow.connections['Commit Rows and Reserve Notifications'];
  if (!settings || !email || !log || !Array.isArray(commit?.main?.[0])) return false;

  const next = { ...config, fromEmail: gym.fromEmail || config.fromEmail, reportHour: gym.reportHour,
    sendEmail: emailEnabled, sendWhatsApp: whatsappEnabled };
  if (whatsappEnabled) {
    next.reminderHour = gym.whatsappHour;
    next.whatsapp = { phoneNumberId: gym.whatsappPhoneNumberId, template: gym.whatsappTemplate, language: gym.whatsappLanguage };
  } else {
    delete next.reminderHour;
    delete next.whatsapp;
  }
  settings.parameters.jsCode = `// Gym Administration · ${gym._id}\nreturn [{ json: ${JSON.stringify(next, null, 2)} }];\n`;
  if (gym.smtpCredentialId) email.credentials = { smtp: { id: gym.smtpCredentialId, name: gym.smtpCredentialName } };
  if (emailEnabled) delete email.disabled;
  else email.disabled = true;

  workflow.nodes = workflow.nodes.filter(node => !whatsappNodes.includes(node.name));
  for (const name of whatsappNodes) delete workflow.connections[name];
  for (const connection of Object.values(workflow.connections)) {
    if (connection.main) connection.main = connection.main.map(output => output?.filter(edge => !whatsappNodes.includes(edge.node)) ?? []);
  }
  if (!whatsappEnabled) return true;

  const [queue, send, collect, record] = whatsappNodes;
  workflow.nodes.push(
    { id: '0b006407-dba2-4b1d-b082-477a5ad5ba14', name: queue, type: 'n8n-nodes-base.code', typeVersion: 2, position: [1456, 816], parameters: {
      jsCode: `return $('Plan Gym Updates').first().json.notices
  .filter(notice => notice.channel === 'WHATSAPP')
  .map(notice => ({ json: notice, pairedItem: { item: 0 } }));`,
    } },
    { id: '511d13fd-97f4-41af-8181-406ed132835b', name: send, type: 'n8n-nodes-base.httpRequest', typeVersion: 4.2,
      position: [1696, 816], onError: 'continueRegularOutput',
      credentials: { whatsAppApi: { id: gym.whatsappCredentialId, name: gym.whatsappCredentialName } },
      parameters: {
        method: 'POST', url: `={{ 'https://graph.facebook.com/v27.0/' + $('Gym Settings').first().json.whatsapp.phoneNumberId + '/messages' }}`,
        authentication: 'predefinedCredentialType', nodeCredentialType: 'whatsAppApi',
        sendBody: true, specifyBody: 'json', jsonBody: '={{ $json.body }}',
        options: { timeout: 25000, response: { response: { fullResponse: true, neverError: true } } },
      } },
    { id: 'be1dc27d-0b61-4d86-9d50-b20a2312f493', name: collect, type: 'n8n-nodes-base.code', typeVersion: 2,
      position: [1936, 816], parameters: {
        jsCode: `const queue = $('WhatsApp Queue');
const updates = $input.all().map((item, index) => {
  const { row } = queue.itemMatching(index).json;
  const { body, statusCode } = item.json;
  const providerId = body?.messages?.[0]?.id;
  const status = providerId ? 'ACCEPTED' : statusCode >= 400 && statusCode < 500 ? 'FAILED' : 'UNKNOWN';
  const note = status === 'FAILED' ? 'Meta rejected request. Code: ' + (body?.error?.code ?? statusCode) :
    status === 'UNKNOWN' ? 'Check Meta before retrying.' : '';
  return { range: 'Notifications!D' + row + ':F' + row, values: [[status, providerId ?? '', note]] };
});
return [{ json: { updates } }];`,
      } },
    { ...structuredClone(log), id: '710fca1c-7e11-429b-82cd-364d4a0b76bc', name: record, position: [2176, 816] },
  );
  commit.main[0].push(link(queue));
  Object.assign(workflow.connections, { [queue]: connect(send), [send]: connect(collect), [collect]: connect(record) });
  return true;
}

function configureRegistration(workflow, headers) {
  const { nodes, connections } = workflow;
  const read = nodes.find(node => node.name === 'Read Gym Sheets');
  const gate = nodes.find(node => node.name === 'Write Gate - Dry Run Safe');
  const commit = nodes.find(node => node.name === 'Commit Rows and Reserve Notifications');
  const metadata = 'Read Gym Tab Metadata';
  nodes.push({
    ...structuredClone(read), id: '3d85ffa8-02ec-4343-94bc-001b40a56a5a', name: metadata,
    position: [480, 680],
    parameters: { ...read.parameters,
      url: '={{ "https://sheets.googleapis.com/v4/spreadsheets/" + $json.spreadsheetId + "?fields=sheets(properties(sheetId,title))" }}',
    },
  });
  connections['Gym Settings'] = connect(metadata);
  connections[metadata] = connect(read.name);
  const ranges = Object.entries(headers).map(([tab, columns]) =>
    'ranges=' + tab + '!A:' + String.fromCharCode(64 + columns.length)).join('&');
  read.parameters.url = `={{ "https://sheets.googleapis.com/v4/spreadsheets/" + $('Gym Settings').first().json.spreadsheetId + "/values:batchGet?${ranges}&valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=SERIAL_NUMBER" }}`;
  gate.parameters.jsCode = `const spreadsheet = $('${metadata}').first().json;
const revision = $('Read Gym Sheets').first().json.valueRanges[${Object.keys(headers).indexOf('Automation')}].values?.[1]?.[0];
return (${prepareSheetsCommit.toString()})($input.first().json, spreadsheet, revision);`;
  commit.parameters.url = '={{ "https://sheets.googleapis.com/v4/spreadsheets/" + $(\'Gym Settings\').first().json.spreadsheetId + ":batchUpdate" }}';
  commit.parameters.jsonBody = '={{ ({ requests: $json.requests }) }}';
}

export function makeDraft(gym, { phaseOne = false } = {}) {
  if (phaseOne && gym.sheetId === protectedSheetId) throw new Error('Use a separate tracker for the Phase 1 draft.');
  const { nodes, connections } = structuredClone(template);
  const headers = structuredClone(trackerHeaders);
  const config = {
    gymName: gym.name, spreadsheetId: gym.sheetId, ownerEmail: gym.ownerEmail,
    fromEmail: gym.fromEmail || gym.ownerEmail, dryRun: true, timezone: 'Asia/Kolkata',
  };
  if (phaseOne) {
    config.registrationPolicy = { requireFullPayment: true, expireUnpaid: true };
    for (const [tab, columns] of Object.entries(registrationHeaders)) {
      headers[tab] = [...(headers[tab] ?? []), ...columns];
    }
  }
  for (const node of nodes) {
    if (node.name === 'Plan Gym Updates') {
      node.parameters.jsCode = `return (${planGymUpdates.toString()})($, $input, ${JSON.stringify(headers, null, 2)});`;
    }
    if (['Read Gym Sheets', 'Commit Rows and Reserve Notifications', 'Log Email Status'].includes(node.name) && gym.sheetsCredentialId) {
      node.credentials = { googleSheetsOAuth2Api: { id: gym.sheetsCredentialId, name: gym.sheetsCredentialName } };
    }
  }
  const draft = { name: workflowName(gym), nodes, connections, settings: { executionOrder: 'v1', timezone: 'Asia/Kolkata' } };
  if (phaseOne) configureRegistration(draft, headers);
  configureNotifications(draft, gym, config);
  return draft;
}

export function belongsToGym(workflow, gym) {
  const settings = workflow.nodes?.find(node => node.name === 'Gym Settings');
  return workflow.id !== currentWorkflowId &&
    settings?.parameters?.jsCode?.startsWith(`// Gym Administration · ${gym._id}\n`);
}
