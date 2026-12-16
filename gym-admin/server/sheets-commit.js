export function prepareSheetsCommit(plan, spreadsheet, revision) {
  if (plan.dryRun || !plan.updates.length) return [];
  if (!Number.isSafeInteger(revision) || revision < 0 || revision >= Number.MAX_SAFE_INTEGER) {
    throw new Error('Automation!A2 must contain the current non-negative integer revision.');
  }
  const sheetIds = new Map(spreadsheet.sheets?.map(({ properties }) => [properties.title, properties.sheetId]));
  const automationId = sheetIds.get('Automation');
  if (!Number.isInteger(automationId)) throw new Error('Missing Automation tab.');

  const next = revision + 1;
  // The unique named range and every cell write succeed or fail in the same Sheets batch.
  const claim = 'GymAutomationRevision_' + next;
  const requests = [{ addNamedRange: { namedRange: {
    namedRangeId: claim,
    name: claim,
    range: { sheetId: automationId, startRowIndex: 1, endRowIndex: 2, startColumnIndex: 0, endColumnIndex: 1 },
  } } }];
  const writes = [...plan.updates, { range: 'Automation!A2', values: [[next]] }];
  for (const { range, values } of writes) {
    const match = /^([A-Za-z]+)!([A-Z])([1-9]\d*)(?::[A-Z][1-9]\d*)?$/.exec(range);
    if (!match || !sheetIds.has(match[1])) throw new Error('Invalid update range: ' + range);
    const [, tab, column, row] = match;
    requests.push({ updateCells: {
      start: { sheetId: sheetIds.get(tab), rowIndex: Number(row) - 1, columnIndex: column.charCodeAt(0) - 65 },
      fields: 'userEnteredValue',
      rows: values.map(cells => ({ values: cells.map(value => ({ userEnteredValue:
        typeof value === 'number' ? { numberValue: value }
          : typeof value === 'boolean' ? { boolValue: value } : { stringValue: String(value) },
      })) })),
    } });
  }
  return [{ json: { requests } }];
}
