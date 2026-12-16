import { z } from 'zod';
import { dateAfter } from '../owner/domain.js';
import { HttpError } from '../n8n.js';

export const id = z.string().trim().min(1).max(100);
export const day = z.iso.date().refine(value => value >= '2000-01-01' && value <= '2099-12-31');
export const amount = z.int().min(0).max(1000000000);
export const short = z.string().trim().min(1).max(160);
export const fail = (message, status = 409) => { throw new HttpError(status, message); };
export const difference = (from, to) => Math.round((Date.parse(to) - Date.parse(from)) / 86400000);
export const shift = (date, days) => day.safeParse(dateAfter(date, days)).success
  ? dateAfter(date, days) : fail('The resulting date is outside the supported range.');
export const reasons = ['Vacation', 'Medical', 'Personal', 'Business Travel', 'Other'];
export const stages = ['New', 'Contacted', 'Interested', 'Trial Scheduled', 'Trial Completed',
  'Follow-up Required', 'Converted', 'Lost'];
export const sources = ['Walk-in', 'Google Form', 'Website', 'Instagram', 'Facebook', 'Referral', 'Phone Call', 'Other'];

export const freezePolicy = z.strictObject({
  enabled: z.boolean(), plans: z.array(id).max(100), minDays: z.int().min(1).max(365),
  maxDays: z.int().min(1).max(365), maxFreezes: z.int().min(1).max(24),
  totalDays: z.int().min(1).max(365), feePaise: amount, autoResume: z.boolean(),
  requireApproval: z.boolean(), reasons: z.array(z.enum(reasons)).min(1).max(5),
}).refine(value => value.minDays <= value.maxDays && value.maxDays <= value.totalDays);
export const freezeDefaults = {
  enabled: false, plans: [], minDays: 1, maxDays: 30, maxFreezes: 2, totalDays: 30,
  feePaise: 0, autoResume: true, requireApproval: true, reasons,
};

export const offer = z.strictObject({
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9_-]{1,29}$/),
  name: short, description: z.string().trim().max(600),
  kind: z.enum(['fixed', 'percent']), value: amount, maxDiscountPaise: amount,
  minimumPaise: amount, plans: z.array(id).max(100), startsOn: day, endsOn: day,
  maxUses: z.int().min(1).max(1000000), perMember: z.int().min(1).max(1000),
  newOnly: z.boolean(), renewal: z.boolean(), active: z.boolean(),
}).refine(value => value.value > 0 && (value.kind === 'fixed' || value.value <= 100) && value.startsOn <= value.endsOn);

export function discount(coupon, term, today, renewal) {
  if (!coupon?.active || today < coupon.startsOn || today > coupon.endsOn) fail('This offer is unavailable.');
  if ((renewal && (!coupon.renewal || coupon.newOnly)) ||
      (coupon.plans.length && !coupon.plans.includes(term.planId)) ||
      term.totalPaise < coupon.minimumPaise) fail('This membership does not qualify for the offer.');
  const reduction = coupon.kind === 'fixed' ? coupon.value : Math.floor(term.totalPaise * coupon.value / 100);
  return Math.min(term.totalPaise, coupon.maxDiscountPaise || term.totalPaise, reduction);
}

export function priceTerm(term, reduction, source) {
  term.originalPricePaise = term.totalPaise;
  term.discountPaise = reduction;
  term.totalPaise -= reduction;
  term.discountSource = source;
}

export const trialPolicy = z.strictObject({ enabled: z.boolean(), attendance: z.boolean(), maxDays: z.int().min(1).max(30) });
export const trialDefaults = { enabled: false, attendance: true, maxDays: 7 };
export const reward = z.strictObject({
  kind: z.enum(['days', 'fixed', 'percent', 'credit']), value: amount,
}).refine(value => (value.kind !== 'percent' || value.value <= 100) && (value.kind !== 'days' || value.value <= 365));
export const programPolicy = z.strictObject({
  enabled: z.boolean(), referrer: reward, customer: reward, minimumPaise: amount, plans: z.array(id).max(100),
  maximum: z.int().min(1).max(10000), validityDays: z.int().min(1).max(365), approval: z.boolean(),
});
export const programDefaults = {
  enabled: false, referrer: { kind: 'days', value: 7 }, customer: { kind: 'fixed', value: 0 },
  minimumPaise: 0, plans: [], maximum: 20, validityDays: 90, approval: true,
};
