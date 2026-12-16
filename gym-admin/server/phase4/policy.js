import { HttpError } from '../n8n.js';
import { todayInIndia } from '../lifecycle.js';
import { dateAfter } from '../owner/domain.js';

export const features = ['whatsapp', 'email', 'payments', 'reports', 'google', 'attendance'];

export function lifecycle(gym, now = new Date()) {
  if (gym.serviceState) return gym.serviceState;
  const terms = gym.saas;
  if (!terms) return gym.state;
  const today = todayInIndia(now);
  if (terms.trialUntil && today < terms.trialUntil) return 'Trial';
  if (today < terms.nextBillingDate) return terms.paymentStatus === 'Paid' ? 'Active' : 'Payment Pending';
  if (today <= dateAfter(terms.nextBillingDate, 7)) return 'Grace Period';
  return 'Expired';
}

export const workspaceAvailable = (gym, now) => gym && (gym.phase4
  ? !['Archived', 'Suspended', 'Provisioning', 'Draft', 'Expired'].includes(lifecycle(gym, now))
  : !['Archived', 'Suspended'].includes(gym.serviceState));

export const entitled = (gym, feature) => !gym?.saas || gym.saas.entitlements[feature] === true;

export function requireFeature(gym, feature) {
  if (!entitled(gym, feature)) throw new HttpError(403, 'This feature is unavailable on the gym subscription.');
}
