import PDFDocument from 'pdfkit';
import { createHash } from 'node:crypto';
import { HttpError } from '../n8n.js';
import { todayInIndia } from '../lifecycle.js';
import { dateAfter, dashboard } from '../owner/domain.js';
import { logoBuffer } from '../owner/registration-assets.js';
import { insertOnce } from './registry.js';

export const inr = amount => 'INR ' + (amount / 100).toFixed(2);
export const cutoffAt = (date, time) => new Date(date + 'T' + time + ':00+05:30');

export function renderPdf(title, brand, lines) {
  return new Promise((resolve, reject) => {
    const pdf = new PDFDocument({ size: 'A4', margin: 45 });
    const chunks = [];
    pdf.on('data', chunk => chunks.push(chunk));
    pdf.on('end', () => resolve(Buffer.concat(chunks)));
    pdf.on('error', reject);
    pdf.rect(0, 0, 596, 8).fill('#176948');
    if (brand.logo) {
      try { pdf.image(logoBuffer(brand.logo), 470, 32, { fit: [77, 52] }); }
      catch { /* A historical logo may be unsupported by PDFKit. */ }
    }
    pdf.fillColor('#172e24').font('Helvetica-Bold').fontSize(23).text(title, { width: 400 });
    pdf.moveDown(.35).fontSize(13).text(brand.name || 'Gym');
    pdf.font('Helvetica').fontSize(10).fillColor('#53675d').text([brand.address, brand.phone].filter(Boolean).join(' | '), { width: 420 });
    pdf.moveDown();
    for (const [label, value] of lines) {
      pdf.fillColor('#174933').font('Helvetica-Bold').fontSize(10).text(String(label));
      pdf.fillColor('#27372e').font('Helvetica').fontSize(11).text(String(value ?? '-')).moveDown(.42);
    }
    pdf.end();
  });
}

export function receiptPdf(receipt) {
  const f = receipt.facts;
  return renderPdf('Payment receipt', receipt.brand, [
    ['Receipt number', receipt.number], ['Receipt date (IST)', todayInIndia(new Date(receipt.verifiedAt))],
    ['Member', f.memberName + ' | ' + f.memberNumber], ['Membership plan', f.planName],
    ['Membership period', f.startsOn + ' to ' + f.expiresOn], ['Total fee', inr(f.totalPaise)],
    ...(f.discountPaise ? [['Original fee', inr(f.originalPricePaise ?? f.totalPaise + f.discountPaise)], ['Discount', inr(f.discountPaise)]] : []),
    ['Previous payments', inr(f.previousPaise)], ['This payment', inr(receipt.amountPaise)],
    ['Remaining at payment date', inr(f.remainingPaise)], ['Mode / transaction reference', receipt.method + ' | ' + receipt.reference],
    ['Verification', 'Verified at issue' + (receipt.simulated ? ' | STAGING SIMULATION' : '')],
  ]);
}

export function receiptService({ c, store }) {
  function issueData(gymId, state, payment, gymName) {
    const f = payment.receiptFacts;
    const number = 'R-' + payment.verifiedAt.slice(0, 10).replaceAll('-', '') + '-' +
      createHash('sha256').update(String(gymId) + ':' + payment.id).digest('hex').slice(0, 16).toUpperCase();
    return {
      number, facts: f, brand: { name: f.gymName || gymName, address: f.gymAddress, phone: f.gymPhone, logo: state.settings.logo || '' },
      verifiedAt: payment.verifiedAt, amountPaise: payment.amountPaise, method: payment.method,
      reference: payment.reference, simulated: Boolean(payment.simulated), memberId: payment.memberId, createdAt: new Date(),
    };
  }
  return {
    async materialize(gymId, state, payment, { attach = false } = {}) {
      if (!payment.verifiedAt || !payment.receiptFacts) throw new HttpError(409, 'An immutable verification snapshot is not available for this payment.');
      const query = { gymId, paymentId: payment.id };
      const gym = await store.gym(gymId);
      await insertOnce(c.receipts, query, issueData(gymId, state, payment, gym?.name));
      const receipt = await c.receipts.findOne(query);
      return attach ? { receipt, buffer: await receiptPdf(receipt) } : receipt;
    },
    async list(gymId) {
      const [state, ids] = await Promise.all([store.load(gymId), c.receipts.distinct('paymentId', { gymId })]);
      const issued = new Set(ids);
      const missing = state.payments.filter(row => row.verifiedAt && row.receiptFacts && !issued.has(row.id));
      if (missing.length) {
        const gym = await store.gym(gymId);
        for (let i = 0; i < missing.length; i += 250) {
          const writes = missing.slice(i, i + 250).map(payment => ({ updateOne: {
            filter: { gymId, paymentId: payment.id },
            update: { $setOnInsert: issueData(gymId, state, payment, gym?.name) },
            upsert: true,
          } }));
          await c.receipts.bulkWrite(writes, { ordered: false });
        }
      }
      return c.receipts.find({ gymId }, { projection: { brand: 0 } }).sort({ verifiedAt: -1 }).limit(100).toArray();
    },
    async get(gymId, number) {
      const receipt = await c.receipts.findOne({ gymId, number });
      if (!receipt) throw new HttpError(404, 'Receipt not found.');
      return { receipt, buffer: await receiptPdf(receipt) };
    },
  };
}

export function reportWindow(period, now, cutoff) {
  const today = todayInIndia(now);
  let end = cutoffAt(today, cutoff) <= now ? today : dateAfter(today, -1);
  let start = dateAfter(end, -1);
  if (period === 'weekly') {
    const weekday = new Date(end + 'T00:00:00Z').getUTCDay();
    end = dateAfter(end, -weekday);
    start = dateAfter(end, -7);
  } else if (period === 'monthly') {
    if (dateAfter(end, 1).slice(0, 7) === end.slice(0, 7)) end = dateAfter(end.slice(0, 7) + '-01', -1);
    start = dateAfter(end.slice(0, 7) + '-01', -1);
  }
  return { period, key: period + ':' + end, cutoff, businessDate: end,
    start: cutoffAt(start, cutoff).toISOString(), end: cutoffAt(end, cutoff).toISOString() };
}

export async function ownerReport(c, gymId, state, period, now, brand, attendance, finance) {
  const window = reportWindow(period, now, state.settings.reportTime || '22:00');
  const overview = dashboard(state, now);
  const standing = overview.stats;
  const covers = iso => iso && iso >= window.start && iso < window.end;
  const collections = { Cash: 0, UPI: 0, Razorpay: 0 };
  let refunds = 0;
  for (const p of state.payments) {
    if (p.simulated) continue;
    if (covers(p.verifiedAt) && Object.hasOwn(collections, p.method)) collections[p.method] += p.amountPaise;
    if (covers(p.refundedAt)) refunds += p.amountPaise;
  }
  const total = Object.values(collections).reduce((n, amount) => n + amount, 0);
  const next = dateAfter(todayInIndia(now), 1);
  const stamp = { $gte: new Date(window.start), $lt: new Date(window.end) };
  const [failedNotifications, failedExecutions] = await Promise.all([
    c.jobs.countDocuments({ gymId, status: { $in: ['Failed', 'Unknown'] }, updatedAt: stamp }),
    c.logs.countDocuments({ gymId, action: 'Automation failed', at: stamp }),
  ]);
  const financeReport=finance&&await finance.report(gymId,window,state);
  return { ...window, brand, ...(financeReport?.detail.length?{financeDetail:financeReport.detail}:{}), generatedAt: now.toISOString(), data: {
    totalMembers: standing.total, active: standing.active, pending: standing.pending,
    scheduled: standing.scheduled, expired: standing.expired,
    admissions: state.members.filter(row => covers(row.createdAt)).length,
    renewals: state.memberships.filter(row => row.renewal && covers(row.createdAt)).length,
    cashPaise: collections.Cash, upiPaise: collections.UPI, razorpayPaise: collections.Razorpay, collectionPaise: total,
    refundsPaise: refunds, netPaise: total - refunds, duePaise: standing.dues, expiringInSevenDays: standing.expiring,
    expiringTomorrow: overview.expiring.filter(row => row.membership.expiresOn === next).length,
    failedNotifications, failedSync: state.sync.status === 'Failed' ? 1 : 0, failedExecutions,
    ...(attendance ? await attendance.report(gymId,window) : {attendance:'Unavailable'}),
    ...financeReport?.tracked,
  } };
}

export function reportLines(report) {
  return [['Report window (IST)', new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata', hourCycle: 'h23' })
    .formatRange(new Date(report.start), new Date(report.end)) + ' | End exclusive'], ['Daily cutoff', report.cutoff + ' IST'],
  ...Object.entries(report.data).map(([key, val]) => [
    key.replace(/Paise$/, '').replace(/([A-Z])/g, ' $1').replace(/^./, initial => initial.toUpperCase()),
    key.endsWith('Paise') ? inr(val) : val,
  ])];
}

export const reportPdf = report => renderPdf(report.period[0].toUpperCase() + report.period.slice(1) + ' owner report', report.brand,
  [...reportLines(report),...(report.financeDetail||[])]);
