import { admissionScope, headOnly } from './scopes.js';
import { createHash, createSign, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { publicRegistrationUrl } from './registration-assets.js';
import { HttpError } from '../n8n.js';
import { protectedSheetId, currentWorkflowId } from '../workflow.js';
import { admit, audit, dashboard, getMember, normalizePhone, parse, queueSync, schemas, termView, unchanged, value } from './domain.js';
import { todayInIndia } from '../lifecycle.js';

const syncTab = 'Managed Sync';
const lockName = 'GymOwnerProjectionRevision';
const googleActor = { id: 'google-intake', role: 'integration' };
const standardTabs = {
  Plans: ['Plan', 'Duration (Months)', 'Fee (INR)', 'Active'],
  'Managed Members': ['Member ID', 'Full Name', 'Phone', 'Email Address', 'Source', 'Membership ID', 'Membership Status', 'Payment Status', 'Archived'],
  'Managed Memberships': ['Membership ID', 'Member ID', 'Plan', 'Starts On', 'Expires On', 'Status', 'Payment Status', 'Total INR', 'Paid INR', 'Due INR'],
  'Managed Payments': ['Payment ID', 'Member ID', 'Membership ID', 'Amount INR', 'Method', 'Payment Date', 'Reference', 'Verification Status'],
  [syncTab]: ['Revision', 'Projection Hash'],
};
const outputCols = ['Processing Status', 'Error Reason', 'Processed At', 'Member ID'];
const jsonHash = input => createHash('sha256').update(JSON.stringify(input)).digest('hex');
const clean = input => String(input ?? '').trim();
const normalizedHeader = input => clean(input).toLowerCase();
const days = 86_400_000;
const epoch = Date.UTC(1899, 11, 30);

function base64json(input) {
  return Buffer.from(JSON.stringify(input)).toString('base64url');
}

export function makeGoogleClient(keyFile, fetchImpl = fetch) {
  if (!keyFile) return null;
  const account = JSON.parse(readFileSync(keyFile));
  let cached;
  let refresh;
  async function token() {
    const now = Math.floor(Date.now() / 1000);
    if (cached && cached.expiresAt > now + 60) return cached.token;
    refresh ??= (async () => {
      const audience = 'https://oauth2.googleapis.com/token';
      const content = base64json({ alg: 'RS256', typ: 'JWT' }) + '.' + base64json({
        iss: account.client_email, aud: audience, iat: now, exp: now + 3600,
        scope: 'https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/forms.body',
      });
      const signature = createSign('RSA-SHA256').update(content).sign(account.private_key, 'base64url');
      const response = await fetchImpl(audience, { method: 'POST', redirect: 'error',
        signal: AbortSignal.timeout(10_000), body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: content + '.' + signature,
        }),
      });
      if (!response.ok) throw new HttpError(502, 'Google OAuth failed. Check the staging service account.');
      const payload = await response.json();
      cached = { token: payload.access_token, expiresAt: now + payload.expires_in };
      return cached.token;
    })().finally(() => { refresh = null; });
    return refresh;
  }
  return async (api, path, body) => {
    const version = api === 'forms' ? 'v1' : 'v4';
    const response = await fetchImpl('https://' + api + '.googleapis.com/' + version + '/' + path, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { Authorization: 'Bearer ' + await token(), 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const data = await response.json();
    if (!response.ok) {
      const reason = data.error?.details?.find(item => item.reason)?.reason;
      throw new HttpError(502, 'Google ' + api + ' returned ' + response.status +
        (reason === 'SERVICE_DISABLED' ? ' SERVICE_DISABLED. Enable the API in the staging Google Cloud project.' : '. Check access and workbook state.'));
    }
    return data;
  };
}

export function headerMap(row, required) {
  const map = new Map();
  row.forEach((name, index) => {
    const key = normalizedHeader(name);
    if (!key) return;
    if (map.has(key)) throw new HttpError(409, 'Duplicate Google Sheet column: ' + name);
    map.set(key, index);
  });
  for (const name of required) if (!map.has(normalizedHeader(name))) {
    if (name === 'Timestamp' && map.has('टाइमस्टैम्प')) map.set('timestamp', map.get('टाइमस्टैम्प'));
    else throw new HttpError(409, 'Missing Google Sheet column: ' + name);
  }
  return map;
}

function day(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 36526 && value < 73051) {
    return new Date(epoch + Math.floor(value) * days).toISOString().slice(0, 10);
  }
  return clean(value);
}
function timestamp(value) {
  if (typeof value === 'number' && value >= 36526 && value < 73051) {
    return new Date(epoch + Math.round(value * days) - 330 * 60_000).toISOString();
  }
  if (typeof value === 'string' && /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(value) && Number.isFinite(Date.parse(value))) {
    return new Date(value).toISOString();
  }
  throw new HttpError(400, 'Invalid Forms submission timestamp.');
}
function yes(raw) {
  if (raw === true || ['yes', 'true', 'i agree', 'accepted'].includes(clean(raw).toLowerCase())) return true;
  if (raw === false || ['no', 'false'].includes(clean(raw).toLowerCase())) return false;
  throw new HttpError(400, 'Select Yes or No for consent and accept the terms.');
}

const requiredSignup = ['Timestamp', 'Full Name', 'WhatsApp Number', 'Email Address', 'Membership Plan',
  'Joining Date', 'WhatsApp Opt-in', 'Terms and Conditions'];
function signupHeaders(headers) {
  const keys = headers.map(normalizedHeader);
  return requiredSignup.map(name => name === 'Membership Plan' && keys.includes('plan') && !keys.includes('membership plan') ? 'Plan' : name);
}
export function signupInput(headers, cells, workbookId) {
  const index = headerMap(headers, signupHeaders(headers));
  const get = name => cells[index.get(normalizedHeader(name))];
  const originAt = timestamp(get('Timestamp'));
  const responseId = clean(get('Response ID'));
  const rawPhone = clean(get('WhatsApp Number'));
  const keyPhone = rawPhone.replace(/[ +()-]/g, '').replace(/^(?:0091|91|0)(?=[6-9]\d{9}$)/, '');
  const requestId = jsonHash([workbookId, responseId || [originAt, keyPhone]]);
  if (!clean(get('Email Address'))) throw new HttpError(400, 'Email Address is required for Google signup.');
  const input = parse(schemas.admission, {
    name: clean(get('Full Name')), phone: rawPhone, email: clean(get('Email Address')),
    gender: clean(get('Gender')), dob: day(get('Date of Birth')), address: clean(get('Address')),
    emergencyContact: clean(get('Emergency Contact')), notes: '', consent: yes(get('WhatsApp Opt-in')),
    terms: yes(get('Terms and Conditions')), planId: clean(get('Membership Plan') ?? get('Plan')),
    joiningDate: day(get('Joining Date')), requestId,
  });
  return { input, originAt };
}

export function signupKeyForRow(headers, cells, workbookId) {
  const input = headers.map((field, i) => outputCols.some(output => normalizedHeader(output) === normalizedHeader(field))
    ? null : cells[i] ?? null);
  return jsonHash([workbookId, input]);
}

function cell(value) {
  if (typeof value === 'boolean') return { userEnteredValue: { boolValue: value } };
  if (typeof value === 'number') return { userEnteredValue: { numberValue: value } };
  if (value === '' || value === undefined || value === null) return {};
  return { userEnteredValue: { stringValue: String(value) } };
}
function range(tab) { return "'" + tab + "'"; }
function a1Column(index) {
  let label = '';
  for (let n = index + 1; n; n = Math.floor((n - 1) / 26)) label = String.fromCharCode(65 + (n - 1) % 26) + label;
  return label;
}
function readRanges(client, base, tabs) {
  const options = new URLSearchParams({ valueRenderOption: 'UNFORMATTED_VALUE', dateTimeRenderOption: 'SERIAL_NUMBER' });
  tabs.forEach(name => options.append('ranges', range(name)));
  return client('sheets', base + '/values:batchGet?' + options);
}

export function projection(state, today) {
  return {
    Plans: [standardTabs.Plans, ...state.plans.filter(plan => plan.active)
      .map(plan => [plan.name, plan.months, plan.feePaise / 100, plan.active])],
    'Managed Members': [standardTabs['Managed Members'], ...state.members.map(member => {
      const { membership } = getMember(state, member, today);
      return [member.number, member.name, member.phone, member.email, member.source, membership?.id ?? '',
        membership?.status ?? '', membership?.paymentStatus ?? '', Boolean(member.archivedAt)];
    })],
    'Managed Memberships': [standardTabs['Managed Memberships'], ...state.memberships.map(row => {
      const term = termView(row, state, today);
      return [row.id, row.memberId, row.planName, row.startsOn, row.expiresOn, term.status, term.paymentStatus,
        row.totalPaise / 100, term.paidPaise / 100, term.duePaise / 100];
    })],
    'Managed Payments': [standardTabs['Managed Payments'], ...state.payments.map(row =>
      [row.id, row.memberId, row.membershipId, row.amountPaise / 100, row.method, row.date, row.reference, row.status])],
  };
}
function canonicalRows(rows) {
  return rows.map(row => {
    const values = [...row];
    while (values.length && (values.at(-1) === '' || values.at(-1) === undefined)) values.pop();
    return values;
  });
}
function projectionHash(matrices) {
  return jsonHash(matrices.map(canonicalRows));
}

async function syncProjection(client, base, state, today) {
  const tables = projection(state, today);
  const tabs = Object.keys(tables);
  const metas = await client('sheets', base + '?fields=sheets(properties(sheetId,title,gridProperties)),namedRanges(namedRangeId,name),properties(timeZone)');
  if (metas.properties?.timeZone !== 'Asia/Kolkata') throw new HttpError(409, 'The staging workbook timezone must be Asia/Kolkata.');
  const properties = new Map(metas.sheets?.map(item => [item.properties.title, item.properties]));
  const { valueRanges = [] } = await readRanges(client, base, [...tabs, syncTab]);
  if (valueRanges.length !== tabs.length + 1 || [...tabs, syncTab].some(tab => !properties.has(tab))) {
    throw new HttpError(409, 'Missing managed projection or control tab.');
  }
  const hash = projectionHash(Object.values(tables));
  const current = valueRanges.slice(0, -1).map(item => item.values ?? []);
  const control = valueRanges.at(-1).values ?? [];
  const revision = control[1]?.[0];
  const currentHash = projectionHash(current);
  const lock = metas.namedRanges?.find(row => row.name === lockName);
  const bootstrap = revision === 0 && !lock && !control[1]?.[1];
  if (!Number.isSafeInteger(revision) || revision < 0 || !Number.isSafeInteger(revision + 1) ||
      JSON.stringify(control[0]) !== JSON.stringify(standardTabs[syncTab]) || (!bootstrap && !lock)) {
    throw new HttpError(409, 'Managed Sync revision is missing or inconsistent.');
  }
  if (!bootstrap && control[1][1] !== currentHash) throw new HttpError(409, 'Managed Sheet changes conflict with the last projection. Reconcile them before retry.');
  if (bootstrap && current.some((rows, i) => rows.length !== 1 ||
      JSON.stringify(rows[0]) !== JSON.stringify(standardTabs[tabs[i]]))) {
    throw new HttpError(409, 'Initialize managed tabs with only the exact headers before first projection.');
  }
  if (!bootstrap && currentHash === hash) return { hash, revision };
  const next = revision + 1;
  const controlSheet = properties.get(syncTab);
  const requests = [];
  // Replace one named revision token atomically. A stale writer cannot remove the current token.
  if (lock) requests.push({ deleteNamedRange: { namedRangeId: lock.namedRangeId } });
  requests.push({ addNamedRange: { namedRange: {
    namedRangeId: 'GymOwnerProjection_' + next, name: lockName, range: {
      sheetId: controlSheet.sheetId, startRowIndex: 1, endRowIndex: 2, startColumnIndex: 0, endColumnIndex: 2,
    },
  } } });
  for (const [tab, values] of [...Object.entries(tables), [syncTab, [standardTabs[syncTab], [next, hash]]]]) {
    const { sheetId, gridProperties } = properties.get(tab);
    const oldRows = tab === syncTab ? control.length : current[tabs.indexOf(tab)].length;
    const rows = Math.max(values.length, oldRows);
    if (rows > gridProperties.rowCount) requests.push({ appendDimension: {
      sheetId, dimension: 'ROWS', length: rows - gridProperties.rowCount,
    } });
    requests.push({ updateCells: {
      range: { sheetId, startRowIndex: 0, endRowIndex: rows, startColumnIndex: 0, endColumnIndex: values[0].length },
      rows: values.map(row => ({ values: row.map(cell) })), fields: 'userEnteredValue',
    } });
  }
  if (Buffer.byteLength(JSON.stringify(requests)) > 1_900_000) {
    throw new HttpError(409, 'Projection exceeds the Sheets batch budget. Contact the platform administrator.');
  }
  await client('sheets', base + ':batchUpdate', { requests });
  return { hash, revision: next };
}

export function googleSync({ store, gyms, client }) {
  async function target(state) {
    if (!client) throw new HttpError(503, 'Google staging credentials are not configured.');
    const id = state.connection?.sheetId;
    const gym = await store.gym(state._id);
    if (!id || id === protectedSheetId || !gym || gym.workflowId === currentWorkflowId ||
        await gyms.findOne({ sheetId: id }, { projection: { _id: 1 } })) {
      throw new HttpError(409, 'Use a separate workbook that has no legacy workflow assignment.');
    }
    return 'spreadsheets/' + encodeURIComponent(id);
  }

  async function forms(state, changeOptions) {
    const { sheetId, signupFormId, enquiryFormId, updateFormChoices } = state.connection;
    if (!signupFormId || !enquiryFormId) return 'Form editor IDs missing. Verify both response destinations and update dropdown choices manually.';
    const [signup, enquiry] = await Promise.all([signupFormId, enquiryFormId].map(id => client('forms', 'forms/' + encodeURIComponent(id))));
    if (signup.linkedSheetId !== sheetId || enquiry.linkedSheetId !== sheetId) {
      throw new HttpError(409, 'Both Forms must link to the approved staging workbook.');
    }
    if(state.connection.signupUrl && (!signup.responderUri ||
      publicRegistrationUrl(signup.responderUri)!==publicRegistrationUrl(state.connection.signupUrl))) {
      throw new HttpError(409,'The public signup URL does not match the selected editor Form.');
    }
    if (!changeOptions || !updateFormChoices) return 'Workbook links verified. Confirm the two response tabs and update plan choices manually.';
    const options = state.plans.filter(plan => plan.active).map(plan => ({ value: plan.name }));
    const index = signup.items?.findIndex(item => ['membership plan', 'plan'].includes(normalizedHeader(item.title)) &&
      item.questionItem?.question?.choiceQuestion?.type === 'DROP_DOWN');
    if (!options.length || !Number.isInteger(index) || index < 0 || !signup.revisionId) {
      return 'Plan dropdown could not be synchronized. Verify the active plans and Signup Form manually.';
    }
    const item = signup.items[index];
    const current = item.questionItem.question.choiceQuestion.options;
    if (JSON.stringify(current.map(option => option.value)) !== JSON.stringify(options.map(option => option.value))) {
      item.questionItem.question.choiceQuestion.options = options;
      await client('forms', 'forms/' + encodeURIComponent(signupFormId) + ':batchUpdate', {
        writeControl: { requiredRevisionId: signup.revisionId },
        requests: [{ updateItem: { item, location: { index }, updateMask: 'questionItem.question.choiceQuestion.options' } }],
      });
    }
    return 'Workbook links and active Signup choices verified. Confirm exact response tabs manually.';
  }

  return {
    async verifyConnection(connection) {
      if(!client) throw new HttpError(503,'Google staging credentials are not configured.');
      const state={connection};
      const base='spreadsheets/'+encodeURIComponent(connection.sheetId);
      const [meta,ranges]=await Promise.all([
        client('sheets',base+'?fields=properties(timeZone)'),
        readRanges(client,base,['Signups','Enquiries',...Object.keys(standardTabs)]),
        forms(state,false),
      ]);
      if(meta.properties?.timeZone!=='Asia/Kolkata') throw new HttpError(409,'Set the staging workbook timezone to Asia/Kolkata.');
      const [signup,enquiry,...managed]=ranges.valueRanges||[];
      const headers=signup?.values?.[0]||[];
      headerMap(headers,[...signupHeaders(headers),...outputCols]);
      headerMap(enquiry?.values?.[0]||[],['Timestamp','Full Name','Mobile Number','Visit Date','Interested Plan','Notes','WhatsApp Follow-up Permission','Status']);
      Object.values(standardTabs).forEach((expected,index)=>headerMap(managed[index]?.values?.[0]||[],expected));
      return {verification:'Verified'};
    },
    async verify(gymId, provider) {
      const state = await store.load(gymId);
      const base = await target(state);
      if (provider === 'forms') {
        if (!state.connection?.signupFormId || !state.connection.enquiryFormId) throw new HttpError(409, 'Both staging Form editor IDs are required.');
        await forms(state, false);
      } else {
        const { properties } = await client('sheets', base + '?fields=properties(timeZone)');
        if (properties?.timeZone !== 'Asia/Kolkata') throw new HttpError(409, 'Set the staging workbook timezone to Asia/Kolkata.');
      }
      return { verification: 'Verified' };
    },
    async intake(gymId, dryRun, now = new Date()) {
      const actor = { ...googleActor, gym: await store.gym(gymId) };
      const state = await store.load(gymId);
      const base = await target(state);
      if (state.connection.signupFormId && state.connection.enquiryFormId) await forms(state, false);
      const meta = await client('sheets', base + '?fields=properties(timeZone)');
      if (meta.properties?.timeZone !== 'Asia/Kolkata') throw new HttpError(409, 'Set the Forms workbook timezone to Asia/Kolkata.');
      const names = ['Signups', 'Enquiries'];
      const { valueRanges = [] } = await readRanges(client, base, names);
      const tally = { admitted: 0, reviews: 0, errors: 0, enquiries: 0, candidates: 0, dryRun };
      const preview = dryRun ? structuredClone(state) : null;
      for (const [tabIndex, tab] of names.entries()) {
        const [headers = [], ...rows] = valueRanges[tabIndex]?.values ?? [];
        const enquiryFields = ['Timestamp', 'Full Name', 'Mobile Number', 'Visit Date', 'Interested Plan', 'Notes',
          'WhatsApp Follow-up Permission', 'Status'];
        const columns = headerMap(headers, tab === 'Signups' ? [...signupHeaders(headers), ...outputCols] : enquiryFields);
        for (const [rowIndex, cells] of rows.entries()) {
          const rowNum = rowIndex + 2;
          const status = columns.get(tab === 'Signups' ? 'processing status' : 'status');
          if (!cells.some(item => item !== '' && item !== undefined) ||
              (cells[status] && !['RETRY', 'REVIEW_EXISTING'].includes(cells[status]) && tab === 'Signups')) continue;
          tally.candidates++;
          if (tab === 'Enquiries') {
            const get = name => cells[columns.get(normalizedHeader(name))];
            try {
              const id = signupKeyForRow(headers.filter(h => normalizedHeader(h) !== 'status'),
                cells.filter((_, i) => i !== status), state.connection.sheetId);
              const input = parse(schemas.enquiry, { name: clean(get('Full Name')), phone: normalizePhone(clean(get('Mobile Number'))),
                date: day(get('Visit Date')), plan: clean(get('Interested Plan')), notes: clean(get('Notes')),
                consent: yes(get('WhatsApp Follow-up Permission')), requestId: id });
              if (!dryRun && await store.change(gymId, current => {
                if (current.enquiries.some(row => row.id === id)) return unchanged(false);
                current.enquiries.push({ ...input, id, status: 'New', source: 'Google Form', createdAt: timestamp(get('Timestamp')) });
                audit(current, googleActor, 'Enquiry received', id, now);
                return value(true);
              })) tally.enquiries++;
            } catch (error) {
              if (!(error instanceof HttpError) || error.status >= 500) throw error;
              tally.errors++;
            }
            continue;
          }

          const rowHash = signupKeyForRow(headers, cells, state.connection.sheetId);
          let outcome;
          let reason = '';
          try {
            const data = signupInput(headers, cells, state.connection.sheetId);
            outcome = dryRun ? admit(preview, data.input, actor, now, { source: 'Google Form', originAt: data.originAt }).value
              : await store.change(gymId, current => admit(current, data.input, actor, now, { source: 'Google Form', originAt: data.originAt }), admissionScope(data.input, 'Google Form'));
          } catch (error) {
            if (!(error instanceof HttpError) || error.status >= 500) throw error;
            outcome = { status: 'ERROR' };
            reason = error.message;
          }
          if (outcome?.status === 'PROCESSED') tally.admitted++;
          if (outcome?.status === 'REVIEW_EXISTING') tally.reviews++;
          if (outcome?.status === 'ERROR') tally.errors++;
          if (dryRun || outcome.status === cells[status]) continue;
          const row = await client('sheets', base + '/values/' + encodeURIComponent('Signups!' + rowNum + ':' + rowNum) + '?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=SERIAL_NUMBER');
          if (signupKeyForRow(headers, row.values?.[0] ?? [], state.connection.sheetId) !== rowHash) {
            throw new HttpError(409, 'A Signup row moved or changed after intake. Keep Form rows append-only and reconcile.');
          }
          const values = [outcome.status, reason || (outcome.reviewId ? 'See owner admission reviews.' : ''),
            now.toISOString(), outcome.memberId || ''];
          await client('sheets', base + '/values:batchUpdate', { valueInputOption: 'RAW',
            data: outputCols.map((name, index) => ({
              range: 'Signups!' + a1Column(columns.get(normalizedHeader(name))) + rowNum, values: [[values[index]]],
            })),
          });
        }
      }
      if (!dryRun) await store.change(gymId, current => {
        current.lastIntakeAt = now.toISOString();
        current.intakeHealth = { errors: tally.errors, reviews: tally.reviews };
      });
      return tally;
    },

    async recalculate(gymId, dryRun, now = new Date()) {
      const day = todayInIndia(now);
      if (dryRun) return dashboard(await store.load(gymId), now).stats;
      return store.change(gymId, state => {
        if (state.calculatedDay === day) return unchanged({ day, changed: false });
        state.calculatedDay = day;
        queueSync(state, now);
        return value({ day, changed: true });
      }, headOnly);
    },

    async deliver(gymId, dryRun, { retry = false, now = new Date() } = {}) {
      const state = await store.load(gymId);
      if (dryRun) {
        await target(state);
        return { dryRun: true, revision: state.sync.desired, rows: Object.fromEntries(
          Object.entries(projection(state, todayInIndia(now))).map(([tab, rows]) => [tab, rows.length - 1])) };
      }
      const job = randomUUID();
      const start = now.toISOString();
      const claimed = await store.change(gymId, current => {
        const sync = current.sync;
        if (sync.applied === sync.desired || (sync.leaseUntil > start) ||
            (sync.status === 'Failed' && (!retry || sync.retryAt > start || sync.attempts >= 8))) return unchanged(null);
        Object.assign(sync, { lease: job, leaseUntil: new Date(+now + 120_000).toISOString() });
        return value(current);
      });
      if (!claimed) return { status: 'Idle' };
      try {
        const base = await target(claimed);
        const result = await syncProjection(client, base, claimed, todayInIndia(now));
        let formsStatus;
        try { formsStatus = await forms(claimed, true); }
        catch (error) { formsStatus = error instanceof HttpError ? error.message : 'Forms request failed. Verify routing and choices manually.'; }
        await store.change(gymId, current => {
          if (current.sync.lease !== job) return unchanged(null);
          Object.assign(current.sync, {
            applied: claimed.sync.desired, sheetRevision: result.revision, lastSyncAt: now.toISOString(),
            attempts: 0, lastError: '', lease: null, leaseUntil: null,
            status: current.sync.desired === claimed.sync.desired ? 'Synced' : 'Pending',
          });
          current.formsStatus = formsStatus;
        }, headOnly);
        return { status: 'Synced', revision: result.revision, formsStatus };
      } catch (error) {
        const message = error instanceof HttpError ? error.message : 'Google request failed or timed out. Retry from a fresh read.';
        await store.change(gymId, current => {
          if (current.sync.lease !== job) return unchanged(null);
          const attempts = current.sync.attempts + 1;
          Object.assign(current.sync, { lease: null, leaseUntil: null, attempts, status: 'Failed', lastError: message,
            retryAt: new Date(+now + Math.min(3_600_000, 30000 * 2 ** attempts)).toISOString() });
        }, headOnly);
        throw new HttpError(error instanceof HttpError ? error.status : 502, message);
      }
    },
  };
}

export { standardTabs, syncProjection };
