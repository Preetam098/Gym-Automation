import { fileURLToPath } from 'node:url';
import { makeDraft } from '../server/workflow.js';

export function makeIsolatedRegistrationWorkflow() {
  const draft = makeDraft({
    _id: 'phase-one-fixture',
    name: 'Gym Registration Phase 1',
    sheetId: 'REPLACE_WITH_TEST_WORKBOOK_ID',
    emailEnabled: false,
    whatsappEnabled: false,
    reportHour: 8,
  }, { phaseOne: true });
  const retained = new Set([
    'Manual Test', 'Gym Settings', 'Read Gym Tab Metadata', 'Read Gym Sheets',
    'Plan Gym Updates', 'Write Gate - Dry Run Safe', 'Commit Rows and Reserve Notifications',
  ]);
  const nodes = draft.nodes.filter(({ name }) => retained.has(name));
  const connections = Object.fromEntries(Object.entries(draft.connections)
    .filter(([name]) => retained.has(name))
    .map(([name, { main }]) => [name, { main: main.map(output => output.filter(edge => retained.has(edge.node))) }])
    .filter(([, { main }]) => main.some(output => output.length)));
  return { name: 'Gym Registration Phase 1 - isolated test', active: false, nodes, connections, settings: draft.settings };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.stdout.write(JSON.stringify(makeIsolatedRegistrationWorkflow(), null, 2) + '\n');
}
