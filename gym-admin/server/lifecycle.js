import { randomUUID } from 'node:crypto';
import { HttpError } from './n8n.js';
import { currentWorkflowId } from './workflow.js';

const dateFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
});

export const todayInIndia = now => dateFormat.format(now);
export const unlockedAt = now => ({
  $or: [{ provisionUntil: { $exists: false } }, { provisionUntil: { $lte: now } }],
});

export async function gymAction({ gyms, n8n, id, input, now = new Date(), condition = {}, automatic = false }) {
  const { action, reason, detail } = input;
  const token = randomUUID();
  const held = { _id: id, provisionToken: token };
  const lockNow = new Date();
  const gym = await gyms.findOneAndUpdate(
    { _id: id, ...condition, ...unlockedAt(lockNow) },
    { $set: { provisionToken: token, provisionUntil: new Date(lockNow.getTime() + 60000) } },
    { returnDocument: 'after' },
  );
  if (!gym) {
    if (automatic) return null;
    if (!await gyms.findOne({ _id: id })) throw new HttpError(404, 'Gym not found.');
    throw new HttpError(409, 'Another action is in progress. Refresh the gym before retrying.');
  }
  try {
    if (gym.workflowId === currentWorkflowId) throw new HttpError(409, 'The existing gym workflow is protected.');
    if ((action === 'restore') !== (gym.serviceState === 'Archived')) {
      throw new HttpError(409, 'This action cannot be applied to the gym’s current status.');
    }
    if (action === 'resume' && gym.serviceState !== 'Suspended') throw new HttpError(409, 'This gym is not suspended.');
    if (action === 'resume' && gym.billing?.paymentStatus === 'Unpaid' && gym.billing.dueDate < todayInIndia(now)) {
      throw new HttpError(409, 'Mark the overdue invoice Paid or update the due date before resuming.');
    }
    const $set = { updatedAt: now };
    const $unset = { provisionToken: 1, provisionUntil: 1, billingSuspendError: 1, billingResumePending: 1 };
    if (action === 'suspend' || action === 'delete') {
      if (gym.workflowId) {
        await n8n.stop(gym, async versionId => {
          const result = await gyms.updateOne(held, { $set: { suspendedVersionId: versionId } });
          if (!result.matchedCount) throw new HttpError(409, 'The gym changed while pausing. Refresh and retry.');
        });
        $set.checkedAt = now;
      }
      $set.serviceState = action === 'delete' ? 'Archived' : 'Suspended';
      $set.suspensionReason = action === 'delete' ? gym.suspensionReason || 'Removed from directory' : reason;
      $set.suspensionDetail = action === 'delete' ? gym.suspensionDetail || '' : detail;
    } else if (action === 'restore') {
      $set.serviceState = 'Suspended';
    } else {
      const result = gym.workflowId ? await n8n.resume(gym) : { state: 'Not set up' };
      $set.state = result.state;
      if (result.channels !== undefined) $set.channels = result.channels;
      if (gym.workflowId) $set.checkedAt = now;
      Object.assign($unset, { serviceState: 1, suspensionReason: 1, suspensionDetail: 1, suspendedVersionId: 1 });
    }
    const saved = await gyms.findOneAndUpdate(held, { $set, $unset }, { returnDocument: 'after' });
    if (!saved) throw new HttpError(409, 'The gym changed during this action. Refresh and retry.');
    return saved;
  } finally {
    await gyms.updateOne(held, { $unset: { provisionToken: 1, provisionUntil: 1 } });
  }
}

export async function suspendOverdueGyms({ gyms, n8n, now = new Date(), onError = console.error }) {
  const condition = {
    'billing.paymentStatus': 'Unpaid',
    'billing.dueDate': { $type: 'string', $lt: todayInIndia(now) },
    serviceState: { $exists: false },
    workflowId: { $type: 'string', $ne: currentWorkflowId, ...(n8n.mode === 'demo' ? { $regex: /^demo-/ } : {}) },
  };
  let suspended = 0;
  for await (const { _id: id, billing } of gyms.find(condition, { projection: { billing: 1 } })) {
    try {
      const saved = await gymAction({
        gyms, n8n, id, now, condition, automatic: true,
        input: { action: 'suspend', reason: 'Payment overdue', detail: 'Monthly fee was unpaid after the due date.' },
      });
      if (saved) suspended++;
    } catch (error) {
      onError('Automatic billing suspension failed:', error.message);
      await gyms.updateOne({ _id: id, ...condition, 'billing.dueDate': billing.dueDate }, {
        $set: { billingSuspendError: true },
      });
    }
  }
  return suspended;
}
