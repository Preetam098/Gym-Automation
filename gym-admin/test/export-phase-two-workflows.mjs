import { mkdirSync, writeFileSync } from 'node:fs';

const workflows = [
  ['WF-01', 'Google Form Registration Intake', 'intake'],
  ['WF-02', 'Dashboard to Google Sheets Sync', 'projection'],
  ['WF-03', 'Membership Status Recalculation', 'recalculate'],
  ['WF-04', 'Manual Payment Status Sync', 'payments'],
  ['WF-05', 'Failed Sync Retry and Error Handling', 'retry'],
];

const directory = new URL('../../phase-2-workflows/', import.meta.url);
mkdirSync(directory, { recursive: true });
for (const [id, name, task] of workflows) {
  const config = 'Configure staging gym and dry run';
  const check = 'Validate staging configuration';
  const request = 'Call authenticated gym API';
  const outcome = 'Record synchronization result';
  const node = (name, type, position, parameters, typeVersion = 2) =>
    ({ id: id + '-' + position, name, type: 'n8n-nodes-base.' + type, position: [position, 320], typeVersion, parameters });
  const nodes = [
    node('Manual staging run', 'manualTrigger', 0, {}, 1),
    node(config, 'code', 240, { jsCode: `return [{json:{apiBase:"http://gym-admin:4173",gymId:"REPLACE_WITH_STAGING_GYM_ID",dryRun:true,task:"${task}"}}];` }),
    node(check, 'code', 480, { jsCode: `const input = $input.first().json;
if (!/^https?:\\/\\/[a-zA-Z0-9.-]+(?::[0-9]+)?$/.test(input.apiBase) || !/^[a-f0-9]{24}$/.test(input.gymId) || typeof input.dryRun !== 'boolean') { throw new Error('Configure the staging API origin, staging gym ID and boolean dry-run setting.'); }
return [{json: input}];` }),
    node(request, 'httpRequest', 720, {
      method: 'POST',
      url: '={{ $json.apiBase + "/api/integrations/gym/" + $json.gymId + "/" + $json.task }}',
      authentication: 'genericCredentialType', genericAuthType: 'httpHeaderAuth',
      sendBody: true, specifyBody: 'json', jsonBody: '={{ ({ dryRun: $json.dryRun }) }}',
      options: { timeout: 120000 },
    }, 4.2),
    node(outcome, 'code', 960, { jsCode: 'return [{json:{result:$input.first().json,at:new Date().toISOString()}}];' }),
  ];
  const connections = Object.fromEntries(nodes.slice(0, -1).map((item, index) =>
    [item.name, { main: [[{ node: nodes[index + 1].name, type: 'main', index: 0 }]] }]));
  const exportData = { id: 'GymPhaseTwo' + id.replace('-', ''), name: id + ' ' + name, active: false, nodes,
    connections, settings: { timezone: 'Asia/Kolkata', executionOrder: 'v1', saveDataSuccessExecution: 'all', saveDataErrorExecution: 'all' } };
  writeFileSync(new URL(id + '.json', directory), JSON.stringify(exportData, null, 2) + '\n');
}
