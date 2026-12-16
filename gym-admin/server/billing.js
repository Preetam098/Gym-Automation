import { gymAction, todayInIndia } from './lifecycle.js';
import { HttpError } from './n8n.js';
import { currentWorkflowId } from './workflow.js';

export function nextDueDate(dueDate, billingDay) {
  const [year, month] = dueDate.split('-').map(Number);
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month, Math.min(billingDay, lastDay))).toISOString().slice(0, 10);
}

export function paymentHistory(billing) {
  return billing?.paymentHistory ?? (billing?.lastPayment ? [billing.lastPayment] : []);
}

export function updateInvoice(current, input, now) {
  const { feePaise, dueDate, paymentStatus } = input;
  const history = paymentHistory(current);
  const month = dueDate.slice(0, 7);
  if (history.some(payment => payment.dueDate.slice(0, 7) === month)) {
    throw new HttpError(409, 'This billing month is already paid. Choose a different month.');
  }
  const billingDay = current?.dueDate === dueDate && current.billingDay ? current.billingDay : Number(dueDate.slice(-2));
  const billing = {
    ...current, feePaise, dueDate, paymentStatus, billingDay,
    paymentHistory: history, revision: (current?.revision ?? 0) + 1,
  };
  if (paymentStatus === 'Paid') {
    billing.lastPayment = { dueDate, feePaise, paidAt: now };
    billing.paymentHistory = [...history, billing.lastPayment];
    const paidMonths = new Set(billing.paymentHistory.map(payment => payment.dueDate.slice(0, 7)));
    do {
      billing.dueDate = nextDueDate(billing.dueDate, billingDay);
    } while (paidMonths.has(billing.dueDate.slice(0, 7)));
    billing.paymentStatus = 'Unpaid';
  }
  return billing;
}

function resumeCondition(now) {
  return {
    billingResumePending: true,
    serviceState: 'Suspended',
    suspensionReason: 'Payment overdue',
    workflowId: { $type: 'string', $ne: currentWorkflowId },
    'billing.dueDate': { $gte: todayInIndia(now) },
  };
}

export async function resumePaidGym({ gyms, n8n, id, now = new Date(), onError = console.error }) {
  try {
    return await gymAction({
      gyms, n8n, id, now, condition: resumeCondition(now), automatic: true, input: { action: 'resume' },
    });
  } catch (error) {
    onError('Automatic billing resume failed:', error.message);
    return null;
  }
}

export async function retryPaidResumes({ gyms, n8n, now = new Date() }) {
  for await (const { _id: id } of gyms.find(resumeCondition(now), { projection: { _id: 1 } })) {
    await resumePaidGym({ gyms, n8n, id, now });
  }
}
