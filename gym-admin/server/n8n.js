import { randomUUID } from 'node:crypto';
import { belongsToGym, configureNotifications, makeDraft, readGymSettings, workflowName } from './workflow.js';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function n8nClient({ mode, endpoint, key, editorUrl, registrationPhaseOne = false }) {
  if (mode === 'demo') {
    function requireDemoWorkflow(gym) {
      if (!gym.workflowId?.startsWith('demo-')) {
        throw new HttpError(409, 'This draft is on your n8n server. Manage it in n8n or connect this panel to that instance.');
      }
    }
    return {
      mode,
      validateCredentials: async () => {},
      create: async () => ({ id: 'demo-' + randomUUID().slice(0, 8), active: false }),
      status: async gym => { requireDemoWorkflow(gym); return { state: 'Draft' }; },
      stop: async gym => requireDemoWorkflow(gym),
      resume: async gym => { requireDemoWorkflow(gym); return { state: 'Draft' }; },
      link: () => null,
    };
  }
  async function request(path, { method = 'GET', body, idempotencyKey, access = 'workflow permissions' } = {}) {
    let response;
    try {
      response = await fetch(`${endpoint}/api/v1${path}`, {
        method, redirect: 'error', signal: AbortSignal.timeout(8000),
        headers: {
          Accept: 'application/json', 'X-N8N-API-KEY': key,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw new HttpError(502, 'Could not reach n8n. Check the server URL or tunnel, then retry.');
    }
    if (response.status === 404) throw new HttpError(404, 'This workflow could not be found in n8n.');
    if (response.status === 401 || response.status === 403) {
      throw new HttpError(502, `n8n rejected access. Check the API key and its ${access}.`);
    }
    if (!response.ok) throw new HttpError(502, `n8n returned HTTP ${response.status}. Check n8n before retrying.`);
    try {
      return await response.json();
    } catch {
      throw new HttpError(502, 'n8n returned an unexpected response. Check the server URL.');
    }
  }
  async function managedWorkflow(gym) {
    const path = '/workflows/' + encodeURIComponent(gym.workflowId);
    let workflow;
    try { workflow = await request(path); } catch (error) {
      if (error.status === 404) return { path, workflow: null };
      throw error;
    }
    if (!belongsToGym(workflow, gym)) throw new HttpError(409, 'Workflow ownership could not be verified.');
    return { path, workflow };
  }
  const running = workflow => workflow && (workflow.active || workflow.activeVersionId);
  const published = workflow => workflow.activeVersion ?? (workflow.versionId === workflow.activeVersionId ? workflow : {});
  function statusOf(workflow) {
    if (!workflow) return { state: 'Missing' };
    const active = Boolean(running(workflow));
    const version = active ? published(workflow) : workflow;
    const config = readGymSettings(version);
    const state = !active ? 'Draft' : config?.dryRun === false ? 'Published'
      : config?.dryRun === true ? 'Published (dry run)' : 'Published (unverified)';
    const email = version.nodes?.find(node => node.name === 'Send Owner Email' && !node.disabled);
    const whatsapp = version.nodes?.find(node => node.name === 'Send WhatsApp Template' && !node.disabled);
    const channels = config && { email: config.sendEmail === true && Boolean(email?.credentials?.smtp?.id),
      whatsapp: config.sendWhatsApp === true && Boolean(whatsapp?.credentials?.whatsAppApi?.id) };
    return { state, channels };
  }

  async function validateCredentials(gym, { channelsOnly = false } = {}) {
    const requirements = [
      ...(!channelsOnly ? [{ id: gym.sheetsCredentialId, name: gym.sheetsCredentialName, type: 'googleSheetsOAuth2Api', label: 'Google Sheets OAuth2' }] : []),
      ...(gym.emailEnabled !== false ? [{ id: gym.smtpCredentialId, name: gym.smtpCredentialName, type: 'smtp', label: 'SMTP' }] : []),
      ...(gym.whatsappEnabled ? [{ id: gym.whatsappCredentialId, name: gym.whatsappCredentialName, type: 'whatsAppApi', label: 'WhatsApp API' }] : []),
    ];
    if (!requirements.length) return;
    const found = new Map();
    const cursors = new Set();
    let cursor;
    do {
      const query = new URLSearchParams({ limit: '100', ...(cursor ? { cursor } : {}) });
      const page = await request('/credentials?' + query, { access: 'credential:list permission' });
      if (!Array.isArray(page.data) || (page.nextCursor && cursors.has(page.nextCursor))) {
        throw new HttpError(502, 'n8n returned an unexpected credential list.');
      }
      for (const credential of page.data) {
        if (requirements.some(item => item.id === credential.id)) found.set(credential.id, credential);
      }
      cursor = page.nextCursor;
      if (cursor) cursors.add(cursor);
    } while (cursor && requirements.some(item => !found.has(item.id)));
    for (const item of requirements) {
      const credential = found.get(item.id);
      if (!credential || credential.type !== item.type) {
        throw new HttpError(400, `The ${item.label} credential ID was not found with the expected type in n8n. Check the ID and credential access.`);
      }
      if (credential.name !== item.name) {
        throw new HttpError(400, `The ${item.label} credential name does not match that ID in n8n.`);
      }
    }
  }
  return {
    mode,
    validateCredentials,
    async create(gym) {
      await validateCredentials(gym);
      const name = workflowName(gym);
      const draft = makeDraft(gym, { phaseOne: registrationPhaseOne });
      const result = await request('/workflows?' + new URLSearchParams({ name, limit: '100' }));
      if (!Array.isArray(result.data)) throw new HttpError(502, 'n8n returned an unexpected workflow list.');
      const existing = result.data.filter(workflow => workflow.name === name);
      if (existing.length > 1) throw new HttpError(409, 'Multiple matching drafts exist in n8n. Review them before continuing.');
      const workflow = existing.length
        ? await request('/workflows/' + encodeURIComponent(existing[0].id))
        : await request('/workflows', { method: 'POST', body: draft,
          idempotencyKey: `gym-admin-${gym._id}${gym.workflowId ? `-replace-${gym.workflowId}` : ''}` });
      if (!workflow.id || !belongsToGym(workflow, gym) || workflow.active || workflow.activeVersionId) {
        throw new HttpError(409, 'Could not verify this gym’s new draft. Inspect n8n before retrying.');
      }
      const actualNodes = new Map(workflow.nodes.map(node => [node.name, node]));
      const expectedSettings = draft.nodes.find(node => node.name === 'Gym Settings').parameters.jsCode;
      if (actualNodes.get('Gym Settings')?.parameters?.jsCode !== expectedSettings ||
          draft.nodes.some(node => Object.entries(node.credentials || {}).some(([type, credential]) =>
            actualNodes.get(node.name)?.credentials?.[type]?.id !== credential.id))) {
        throw new HttpError(409, 'The n8n draft has different gym settings or credentials. Review it in n8n before continuing.');
      }
      return workflow;
    },
    async status(gym) {
      const { workflow } = await managedWorkflow(gym);
      const status = statusOf(workflow);
      if (!workflow) return { ...status, lastExecution: null };
      try {
        const query = new URLSearchParams({ workflowId: gym.workflowId, limit: '1' });
        const page = await request('/executions?' + query, { access: 'execution:list permission' });
        const latest = page.data?.[0];
        return { ...status, lastExecution: latest ? {
          status: latest.status, startedAt: latest.startedAt, stoppedAt: latest.stoppedAt,
        } : null };
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        return { ...status, lastExecution: null };
      }
    },
    async updateNotifications(gym, notificationSettings) {
      const { path, workflow } = await managedWorkflow(gym);
      if (!workflow) throw new HttpError(409, 'The workflow is missing. Recreate its draft before changing notifications.');
      const active = Boolean(running(workflow));
      if (active && (!workflow.activeVersionId || workflow.versionId !== workflow.activeVersionId)) {
        throw new HttpError(409, 'The workflow has unpublished edits in n8n. Resolve those edits before changing live notifications.');
      }
      const config = readGymSettings(workflow);
      if (!config || typeof config.dryRun !== 'boolean') {
        throw new HttpError(409, 'The workflow’s Gym Settings could not be verified. Review it in n8n.');
      }
      await validateCredentials(notificationSettings, { channelsOnly: true });
      const updated = structuredClone(workflow);
      if (!configureNotifications(updated, { ...gym, ...notificationSettings }, config)) {
        throw new HttpError(409, 'The workflow’s notification nodes could not be verified. Review it in n8n.');
      }
      if (JSON.stringify([workflow.nodes, workflow.connections]) === JSON.stringify([updated.nodes, updated.connections])) {
        return statusOf(workflow);
      }
      const { name, nodes, connections, settings } = updated;
      const saved = await request(path, { method: 'PUT', body: { name, nodes, connections, settings } });
      let observed = (await managedWorkflow(gym)).workflow;
      if (!observed || !saved.versionId || observed.versionId !== saved.versionId) {
        throw new HttpError(409, 'The workflow changed while saving. Refresh its status before retrying.');
      }
      if (active && observed.activeVersionId === workflow.activeVersionId && observed.versionId !== observed.activeVersionId) {
        await request(path + '/activate', { method: 'POST', body: { versionId: observed.versionId } });
        observed = (await managedWorkflow(gym)).workflow;
      }
      if (!observed || Boolean(running(observed)) !== active || (active && observed.activeVersionId !== saved.versionId)) {
        throw new HttpError(502, 'n8n did not confirm the notification changes. Refresh its status before retrying.');
      }
      const status = statusOf(observed);
      if (status.channels?.email !== (notificationSettings.emailEnabled !== false) ||
          status.channels?.whatsapp !== (notificationSettings.whatsappEnabled === true)) {
        throw new HttpError(502, 'n8n did not confirm both channel settings. Refresh its status before retrying.');
      }
      return status;
    },
    async stop(gym, saveVersion) {
      const { path, workflow } = await managedWorkflow(gym);
      if (!running(workflow)) return;
      if (!workflow.activeVersionId) {
        throw new HttpError(409, 'n8n did not provide the published version. Pause this workflow in n8n first.');
      }
      await saveVersion(workflow.activeVersionId);
      await request(path + '/deactivate', { method: 'POST' });
      if (running((await managedWorkflow(gym)).workflow)) throw new HttpError(502, 'n8n has not confirmed the pause. Retry the action.');
    },
    async resume(gym) {
      const { path, workflow } = await managedWorkflow(gym);
      if (!workflow) return { state: 'Missing' };
      const versionId = gym.suspendedVersionId;
      if (!versionId) return statusOf(workflow);
      if (running(workflow) && workflow.activeVersionId !== versionId) {
        throw new HttpError(409, 'A different version is already published in n8n. Review it before resuming.');
      }
      if (!running(workflow)) {
        await request(path + '/activate', { method: 'POST', body: { versionId } });
      }
      const resumed = (await managedWorkflow(gym)).workflow;
      if (!running(resumed) || resumed.activeVersionId !== versionId) {
        throw new HttpError(502, 'n8n did not confirm the previous version was resumed. Check the workflow in n8n.');
      }
      return statusOf(resumed);
    },
    link: id => `${editorUrl}/workflow/${encodeURIComponent(id)}`,
  };
}
