import { MongoClient, ObjectId } from 'mongodb';
import { admit, registerPlan, recordPayment, changePayment, renew, audit, value } from './domain.js';
import { createGymUser, digest } from './auth.js';
import { emptyTenant, initOwnerCollections, ownerCollections, ownerStore } from './store.js';
import { todayInIndia } from '../lifecycle.js';
import { addMonths, dateAfter } from './domain.js';
import { randomUUID } from 'node:crypto';

const MONGODB_URI = process.env.MONGODB_URI;
const MONGODB_DB = process.env.MONGODB_DB || 'gym_admin_connected';
const OWNER_EMAIL = process.env.DEMO_OWNER_EMAIL;
const OWNER_PASSWORD = process.env.DEMO_OWNER_PASSWORD;

if (!MONGODB_URI) throw Error('MONGODB_URI is required.');
if (!OWNER_EMAIL || !OWNER_PASSWORD) throw Error('DEMO_OWNER_EMAIL and DEMO_OWNER_PASSWORD are required.');
if (OWNER_PASSWORD.length < 14) throw Error('Demo owner password must be at least 14 characters.');

const client = await new MongoClient(MONGODB_URI, { serverSelectionTimeoutMS: 5000 }).connect();
try {
  const db = client.db(MONGODB_DB);
  const gyms = db.collection('gyms');
  const collections = ownerCollections(db);
  await initOwnerCollections(collections);
  const store = ownerStore(collections.tenants, gyms);
  const now = new Date();
  const today = todayInIndia(now);

  const existingGym = await gyms.findOne({ name: 'Demo Fitness Studio', ownerEmail: OWNER_EMAIL.toLowerCase() });
  const gymId = existingGym?._id ?? new ObjectId();
  const gym = {
    _id: gymId,
    name: 'Demo Fitness Studio',
    ownerEmail: OWNER_EMAIL.toLowerCase(),
    contactName: 'Demo Owner',
    phone: '9876543210',
    city: 'Indore',
    notes: 'Seeded demo gym for full UI verification.',
    reportHour: 8,
    createdViaIntake: false,
    state: 'Not set up',
    createdAt: now,
    updatedAt: now,
  };
  await gyms.updateOne({ _id: gymId }, { $setOnInsert: gym }, { upsert: true });

  const initial = emptyTenant(gymId, now);
  initial.settings = {
    name: gym.name, logo: '', ownerName: gym.contactName, contactNumber: gym.phone,
    email: OWNER_EMAIL, address: '12 MG Road, Indore, MP 452001',
    partialAllowed: true, minimumPartialPaise: 10000, registrationUrl: '',
    defaultPlanId: '', reportTime: '22:00', timezone: 'Asia/Kolkata', currency: 'INR', environment: 'staging',
  };
  initial.connection = { integrationHash: digest(randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '')) };
  await collections.tenants.updateOne({ _id: gymId }, { $setOnInsert: initial }, { upsert: true });

  const actor = { id: 'demo-seed', role: 'owner', email: OWNER_EMAIL.toLowerCase(), gym };
  const apply = async change => {
    const state = await collections.tenants.findOne({ _id: gymId });
    change(state);
    await collections.tenants.replaceOne({ _id: gymId }, state);
  };

  const planInputs = [
    { name: 'Monthly', months: 1, feePaise: 150000, joiningFeePaise: 50000, active: true, partialEligible: true },
    { name: 'Quarterly', months: 3, feePaise: 400000, joiningFeePaise: 50000, active: true, partialEligible: true },
    { name: 'Half Yearly', months: 6, feePaise: 750000, joiningFeePaise: 0, active: true, partialEligible: false },
    { name: 'Yearly', months: 12, feePaise: 1400000, joiningFeePaise: 0, active: true, partialEligible: false },
    { name: 'Annual Elite (retired)', months: 12, feePaise: 1800000, joiningFeePaise: 0, active: false, partialEligible: false },
  ];
  await apply(state => {
    for (const plan of planInputs) registerPlan(state, plan, actor, now);
    state.settings.defaultPlanId = state.plans.find(row => row.name === 'Monthly').id;
  });

  const plans = await collections.tenants.findOne({ _id: gymId }, { projection: { plans: 1, settings: 1 } });  const planId = name => plans.plans.find(row => row.name === name).id;

  const members = [
    { name: 'Aarav Sharma', phone: '9812345670', email: 'aarav.sharma@example.com', gender: 'Male', dob: '1994-03-12', address: '21 Vijay Nagar, Indore', notes: 'Prefers evening slot.', emergencyContact: 'Neha Sharma 9812345671', consent: true, plan: 'Quarterly', start: dateAfter(today, -20), pay: 'full' },
    { name: 'Diya Patel', phone: '9812345672', email: 'diya.patel@example.com', gender: 'Female', dob: '1997-07-04', address: '8 Palasia, Indore', notes: '', emergencyContact: 'Ravi Patel 9812345673', consent: true, plan: 'Monthly', start: dateAfter(today, -5), pay: 'partial' },
    { name: 'Kabir Verma', phone: '9812345674', email: 'kabir.verma@example.com', gender: 'Male', dob: '1990-11-23', address: '44 Scheme 54, Indore', notes: 'Knee injury history.', emergencyContact: 'Asha Verma 9812345675', consent: true, plan: 'Yearly', start: dateAfter(today, -200), pay: 'full' },
    { name: 'Isha Nair', phone: '9812345676', email: 'isha.nair@example.com', gender: 'Female', dob: '1999-01-15', address: '5 Bhanwarkua, Indore', notes: '', emergencyContact: '', consent: true, plan: 'Half Yearly', start: dateAfter(today, -100), pay: 'full' },
    { name: 'Rohan Gupta', phone: '9812345678', email: 'rohan.gupta@example.com', gender: 'Male', dob: '1988-05-30', address: '3 Sudama Nagar, Indore', notes: 'Corporate tie-up.', emergencyContact: 'Priya Gupta 9812345679', consent: false, plan: 'Monthly', start: dateAfter(today, -40), pay: 'full' },
    { name: 'Meera Joshi', phone: '9812345680', email: 'meera.joshi@example.com', gender: 'Female', dob: '2000-09-09', address: '19 Saket, Indore', notes: '', emergencyContact: '', consent: true, plan: 'Monthly', start: dateAfter(today, -2), pay: 'none' },
  ];

  const admissions = [];
  for (const member of members) {
    const input = {
      name: member.name, phone: member.phone, email: member.email, gender: member.gender, dob: member.dob,
      address: member.address, notes: member.notes, emergencyContact: member.emergencyContact, consent: member.consent,
      planId: planId(member.plan), joiningDate: member.start, terms: true, requestId: randomUUID(),
    };
    let outcome;
    await apply(state => { outcome = admit(state, input, actor, now, { source: 'Admin', originAt: now.toISOString() }).value; });
    admissions.push({ member, outcome });
  }

  const snapshot = await collections.tenants.findOne({ _id: gymId });
  const termFor = memberId => snapshot.memberships.filter(row => row.memberId === memberId && !row.cancelledAt)
    .sort((a, b) => b.startsOn.localeCompare(a.startsOn))[0];

  const paymentPlan = [
    { index: 0, amounts: [400000], method: 'UPI', verify: true },
    { index: 1, amounts: [100000], method: 'Cash', verify: true },
    { index: 1, amounts: [25000], method: 'UPI', verify: false },
    { index: 2, amounts: [1400000], method: 'UPI', verify: true },
    { index: 3, amounts: [375000], method: 'Cash', verify: true },
    { index: 3, amounts: [375000], method: 'UPI', verify: true },
    { index: 4, amounts: [150000], method: 'Cash', verify: false },
  ];

  const receipts = [];
  for (const [n, entry] of paymentPlan.entries()) {
    const { member, outcome } = admissions[entry.index];
    const term = termFor(outcome.memberId);
    for (const amount of entry.amounts) {
      const input = {
        membershipId: term.id, amountPaise: amount, method: entry.method,
        date: today, reference: entry.method + '-' + (1000 + n) + '-' + Math.floor(Math.random() * 9000 + 1000),
        notes: '', requestId: randomUUID(),
      };
      let payment;
      await apply(state => { payment = recordPayment(state, outcome.memberId, input, actor, now).value; });
      if (entry.verify) {
        await apply(state => { changePayment(state, payment.id, 'verify', actor, now); });
        receipts.push({ member: member.name, amount });
      }
    }
  }

  const renewalTarget = admissions[2];
  const renewalTerm = termFor(renewalTarget.outcome.memberId);
  await apply(state => {
    renew(state, renewalTarget.outcome.memberId, {
      planId: planId('Quarterly'), joiningDate: renewalTerm.expiresOn, requestId: randomUUID(),
    }, actor, now);
  });

  const enquiries = [
    { name: 'Sana Khan', phone: '9812345690', date: today, plan: 'Quarterly', notes: 'Walk-in enquiry, wants trial.', consent: true, status: 'New' },
    { name: 'Vikram Rao', phone: '9812345691', date: dateAfter(today, -3), plan: 'Monthly', notes: 'Called twice, no response.', consent: true, status: 'Contacted' },
    { name: 'Ananya Singh', phone: '9812345692', date: dateAfter(today, -10), plan: 'Yearly', notes: 'Joined competitor.', consent: false, status: 'Closed' },
  ];
  await apply(state => {
    for (const enquiry of enquiries) {
      const { status, ...input } = enquiry;
      const row = { ...input, status, id: randomUUID(), requestId: randomUUID(), createdAt: now.toISOString(), updatedAt: now.toISOString() };
      state.enquiries.push(row);
      audit(state, actor, 'Enquiry status changed', row.id, now);
    }
    state.intake.push({ key: 'demo:queued', hash: 'demo', outcome: { status: 'REVIEW_EXISTING', reviewId: 'demo' } });
    state.reviews.push({
      id: randomUUID(), status: 'Pending', kind: 'Duplicate contact', source: 'Google Form', originAt: now.toISOString(),
      input: { name: 'Aarav Sharma', phone: '9812345670', email: 'aarav.sharma@example.com', gender: 'Male', dob: '',
        address: '', notes: 'Second submission', emergencyContact: '', consent: true, planId: planId('Monthly'),
        joiningDate: today, terms: true, requestId: randomUUID() },
      candidateIds: [admissions[0].outcome.memberId], createdAt: now.toISOString(), key: 'demo:queued',
    });
  });

  const phase3 = {
    integrations: [
      { provider: 'whatsapp', status: 'Connected', enabled: true, verifiedAt: now },
      { provider: 'smtp', status: 'Connected', enabled: true, verifiedAt: now },
      { provider: 'razorpay', status: 'Error', enabled: false, verifiedAt: now, lastError: 'Key Secret rejected by provider.' },
      { provider: 'upi', status: 'Connected', enabled: true, verifiedAt: now },
      { provider: 'sheets', status: 'Connected', enabled: true, verifiedAt: now },
      { provider: 'forms', status: 'Unknown', enabled: false, verifiedAt: null },
      { provider: 'n8n', status: 'Connected', enabled: true, verifiedAt: now },
    ],
    jobs: [
      { channel: 'WHATSAPP', status: 'Sent', template: 'gym_expiry_reminder', to: '919812345670', reason: '', attempts: 1 },
      { channel: 'WHATSAPP', status: 'Sent', template: 'gym_payment_receipt', to: '919812345672', reason: '', attempts: 1 },
      { channel: 'EMAIL', status: 'Sent', template: 'daily_report', to: OWNER_EMAIL, reason: '', attempts: 1 },
      { channel: 'WHATSAPP', status: 'Failed', template: 'gym_expiry_reminder', to: '919812345678', reason: 'Recipient has not opted in.', attempts: 3 },
      { channel: 'EMAIL', status: 'Skipped', template: 'due_reminder', to: 'meera.joshi@example.com', reason: 'No email consent recorded.', attempts: 0 },
      { channel: 'WHATSAPP', status: 'Retry', template: 'gym_pending_due', to: '919812345672', reason: 'Provider timed out.', attempts: 2 },
    ],
    templates: [
      { event: 'registration', english: 'Welcome {{member_name}} to {{gym_name}}.', hinglish: 'Welcome {{member_name}}! {{gym_name}} me aapka swagat hai.' },
      { event: 'expiry', english: 'Hi {{member_name}}, your membership expires on {{expiry_date}}.', hinglish: 'Hi {{member_name}}, aapki membership {{expiry_date}} ko khatam ho rahi hai.' },
      { event: 'due', english: '{{member_name}}, {{pending_amount}} is pending for your membership.', hinglish: '{{member_name}}, aapki membership par {{pending_amount}} pending hai.' },
    ],
    reminders: { expiryDays: [7, 3, 1], dueDays: [3, 7, 15], sendTime: '09:00', channels: ['WHATSAPP', 'EMAIL'] },
    logs: [
      { action: 'Workflow triggered', provider: 'n8n', status: 'Success' },
      { action: 'WhatsApp template sent', provider: 'whatsapp', status: 'Success' },
      { action: 'Razorpay key verification', provider: 'razorpay', status: 'Error' },
      { action: 'Google Sheets sync', provider: 'sheets', status: 'Success' },
      { action: 'SMTP relay accepted', provider: 'smtp', status: 'Success' },
      { action: 'Forms listing failed', provider: 'forms', status: 'Error' },
    ],
    reports: ['daily', 'weekly', 'monthly'],
  };

  await db.collection('gymIntegrations').deleteMany({ gymId });
  await db.collection('gymNotificationJobs').deleteMany({ gymId });
  await db.collection('gymMessageTemplates').deleteMany({ gymId });
  await db.collection('gymNotificationPreferences').deleteMany({ gymId });
  await db.collection('gymAutomationLogs').deleteMany({ gymId });
  await db.collection('gymOwnerReports').deleteMany({ gymId });
  await db.collection('gymReceipts').deleteMany({ gymId });
  await db.collection('gymPaymentIntents').deleteMany({ gymId });

  await db.collection('gymIntegrations').insertMany(phase3.integrations.map(row => ({
    gymId, ...row, config: { adapter: 'mock', displayName: gym.name },
    createdAt: now, updatedAt: now,
  })));
  await db.collection('gymNotificationJobs').insertMany(phase3.jobs.map((row, i) => ({
    gymId, key: 'demo-' + i, createdAt: new Date(now.getTime() - i * 3_600_000),
    readyAt: now, providerId: row.status === 'Sent' ? 'demo-' + randomUUID().slice(0, 12) : '',
    updatedAt: now, ...row,
  })));
  await db.collection('gymMessageTemplates').insertMany(phase3.templates.map(row => ({ gymId, ...row, updatedAt: now })));
  await db.collection('gymNotificationPreferences').insertOne({ gymId, ...phase3.reminders, updatedAt: now });
  await db.collection('gymAutomationLogs').insertMany(phase3.logs.map((row, i) => ({
    gymId, ...row, actor: 'demo-seed', at: new Date(now.getTime() - i * 1_800_000),
  })));
  await db.collection('gymOwnerReports').insertMany(phase3.reports.map((period, i) => ({
    gymId, key: period + ':' + today, period, generatedAt: new Date(now.getTime() - i * 86_400_000), status: 'Ready',
    summary: { activeMembers: admissions.length, receipts: receipts.length },
  })));
  await db.collection('gymReceipts').insertMany(receipts.map((row, i) => ({
    gymId, number: 'R-' + today.replaceAll('-', '') + '-DEMO' + String(i + 1).padStart(4, '0'),
    paymentId: 'demo-payment-' + i, memberId: admissions[i % admissions.length].outcome.memberId,
    facts: { memberName: row.member, planName: 'Demo plan', totalPaise: row.amount },
    amountPaise: row.amount, method: 'UPI', reference: 'DEMO-' + i, simulated: true,
    verifiedAt: now, createdAt: now,
  })));

  await collections.sessions.deleteMany({ gymId });
  const existingUser = await collections.users.findOne({ email: OWNER_EMAIL.toLowerCase() });
  if (existingUser) {
    await collections.users.updateOne({ _id: existingUser._id }, {
      $set: { gymId, role: 'owner', disabledAt: null, needsSetup: false, updatedAt: now },
    });
    const { hashPassword } = await import('./auth.js');
    await collections.users.updateOne({ _id: existingUser._id }, { $set: { password: await hashPassword(OWNER_PASSWORD) } });
  } else {
    await createGymUser(collections.users, gymId, { email: OWNER_EMAIL, password: OWNER_PASSWORD }, 'owner');
  }

  const final = await collections.tenants.findOne({ _id: gymId });
  console.log(JSON.stringify({
    gymId: gymId.toHexString(), gym: gym.name, database: MONGODB_DB,
    plans: final.plans.length, members: final.members.length, memberships: final.memberships.length,
    payments: final.payments.length, verified: final.payments.filter(row => row.status === 'Verified').length,
    pending: final.payments.filter(row => row.status === 'Pending').length,
    enquiries: final.enquiries.length, reviews: final.reviews.length, audit: final.audit.length,
    receipts: receipts.length, owner: OWNER_EMAIL,
  }, null, 2));
} finally {
  await client.close();
}
