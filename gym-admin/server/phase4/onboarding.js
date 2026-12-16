import { randomBytes, randomUUID } from 'node:crypto';
import { ObjectId } from 'mongodb';
import { z } from 'zod';
import { HttpError } from '../n8n.js';
import { digest, hashPassword } from '../owner/auth.js';
import { dateAfter, normalizePhone, parse, schemas } from '../owner/domain.js';
import { logoBuffer, publicRegistrationUrl } from '../owner/registration-assets.js';
import { emptyTenant } from '../owner/store.js';
import { features } from './policy.js';

export const id = (value) => {
  if (!/^[a-f0-9]{24}$/i.test(value || '')) throw new HttpError(404, 'Record not found.');
  return new ObjectId(value);
};
export const secret = () => randomBytes(32).toString('base64url');
const text = max => z.string().trim().min(1).max(max);
const opt = max => z.string().trim().max(max).default('');
const money = z.int().min(0).max(1000000000);
const clock = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const date = z.iso.date().refine(value => value >= '2000-01-01' && value <= '2098-12-31');
const identifier = z.string().regex(/^[a-f0-9]{24}$/i);
const entitlementSchema = z.strictObject({maxMembers: z.int().min(1).max(100000), maxStaff: z.int().min(0).max(1000),
  ...Object.fromEntries(features.map(key => [key, z.boolean()])), memberPortal:z.boolean().optional()});
export const planInput = z.strictObject({name:text(60), monthlyPaise:money.min(1), yearlyPaise:money.min(1),
  trialDays:z.int().min(0).max(365), active:z.boolean(), entitlements:entitlementSchema});
const business = z.strictObject({plans:z.array(schemas.plan).max(12), partialAllowed:z.boolean(), minimumPartialPaise:money,
  reminderTime:clock, reportTime:clock, activationPolicy:z.enum(['full','partial'])});
const google = z.strictObject({mode:z.enum(['none','existing','create']), sheetId:opt(160), signupFormId:opt(160),
  enquiryFormId:opt(160), signupUrl:opt(500)});
export const steps = [
  z.strictObject({name:text(100), logo:opt(470000), email:z.email().max(254), phone:text(32),
    address:text(300), city:text(100), state:text(100), pin:z.string().regex(/^\d{6}$/),
    country:z.literal('India'), timezone:z.literal('Asia/Kolkata'), currency:z.literal('INR')}),
  z.strictObject({name:text(120), email:z.email().max(254), phone:text(32), language:z.enum(['English','Hindi','Hinglish'])}),
  z.strictObject({planId:identifier, cycle:z.enum(['monthly','yearly']), feePaise:money.min(1), discountPaise:money,
    trialDays:z.int().min(0).max(365), startDate:date, nextBillingDate:date, paymentStatus:z.enum(['Paid','Unpaid'])}),
  business,
  google,
];
export const labels = ['Gym Created','Database Initialized','Owner Account Created','Subscription Assigned','Membership Plans Initialized',
  'Automation Configured','Registration Setup','Google Sheets Setup','Google Forms Setup','Owner Invitation','Workspace Ready'];
const statuses = () => labels.map(label => ({ label, status:'Pending' }));
const draftView = row => ({id:row._id.toString(), gymId:row.gymId.toString(), state:row.state, steps:row.steps,
  draft:row.draft, updatedAt:row.updatedAt, current:row.current, error:row.error, lastAttempt:row.lastAttempt});
const subscription = (input, plan) => {
  const trialUntil = input.trialDays ? dateAfter(input.startDate,input.trialDays) : '';
  if (input.discountPaise >= input.feePaise || input.nextBillingDate <= input.startDate ||
      (trialUntil && input.nextBillingDate < trialUntil)) {
    throw new HttpError(400, 'Check subscription discount, start date, trial length and next billing date.');
  }
  return {...input, trialUntil, planName:plan.name, entitlements:plan.entitlements};
};

export function validateStep(index, value) {
  if (!steps[index]) throw new HttpError(400,'Unknown onboarding step.');
  const data = parse(steps[index],value);
  if (index === 0) logoBuffer(data.logo);
  if (index === 0 || index === 1) {
    data.email = data.email.toLowerCase();
    data.phone = normalizePhone(data.phone);
  }
  if (index === 3) {
    if (new Set(data.plans.map(p=>p.name.toLowerCase())).size !== data.plans.length ||
        (data.activationPolicy === 'partial' && (!data.partialAllowed || !data.minimumPartialPaise))) {
      throw new HttpError(400,'Use unique plan names and a positive minimum for partial activation.');
    }
  }
  if (index === 4 && data.mode === 'existing') {
    if (![data.sheetId,data.signupFormId,data.enquiryFormId].every(value => /^[\w-]{20,160}$/.test(value)) ||
      data.signupFormId === data.enquiryFormId) throw new HttpError(400,'Enter the staging workbook and two distinct Form editor IDs.');
    data.signupUrl = publicRegistrationUrl(data.signupUrl);
  }
  return data;
}

export async function createProvisioning({ db, gyms, users, sessions, store, phase3, staging }) {
  const jobs=db.collection('gymOnboarding');
  const plans=db.collection('saasPlans');
  const ledger=db.collection('saasSubscriptionPayments');
  const audit=db.collection('saasActivity');
  await Promise.all([
    jobs.createIndex({state:1,updatedAt:-1}),
    jobs.createIndex({gymId:1},{unique:true}),
    plans.createIndex({key:1},{unique:true}),
    users.createIndex({'setup.digest':1},{unique:true,partialFilterExpression:{'setup.digest':{$type:'string'}}}),
    gyms.createIndex({publicSlug:1},{unique:true,partialFilterExpression:{publicSlug:{$type:'string'}}}),
    gyms.createIndex({'phase4.ownerKey':1},{unique:true,partialFilterExpression:{'phase4.ownerKey':{$type:'string'}}}),
    ledger.createIndex({gymId:1,at:-1}),
    audit.createIndex({gymId:1,at:-1}),
  ]);
  if (staging) {
    for (const [name, monthlyPaise, maxMembers, maxStaff] of [['Basic',99900,125,1],['Standard',199900,600,5],['Premium',399900,5000,30]]) {
      const key=name.toLowerCase();
      await plans.updateOne({key},{$setOnInsert:{key,name,monthlyPaise,yearlyPaise:monthlyPaise*10,trialDays:14,active:true,
        entitlements:{maxMembers,maxStaff,whatsapp:name!=='Basic',email:true,payments:name!=='Basic',reports:true,google:name!=='Basic',attendance:false}}},{upsert:true});
    }
  }
  const log = (gymId,action) => audit.insertOne({gymId,action,at:new Date()});
  async function loadPlan(planId) {
    const plan=await plans.findOne({_id:id(planId),active:true});
    if(!plan) throw new HttpError(400,'Choose an active SaaS plan.');
    return plan;
  }
  async function loadJob(jobId) {
    const job=await jobs.findOne({_id:id(jobId)});
    if(!job) throw new HttpError(404,'Onboarding draft not found.');
    return job;
  }
  async function saveDraft(jobId, index, value) {
    const data=validateStep(index,value);
    if(index===2) subscription(data,await loadPlan(data.planId));
    const row=await jobs.findOneAndUpdate({_id:id(jobId),state:'Draft'},{$set:{['draft.'+index]:data,updatedAt:new Date()}},{returnDocument:'after'});
    if(!row) throw new HttpError(409,'Only drafts can be edited.');
    return draftView(row);
  }
  async function createDraft(requestId) {
    const jobId=id(requestId);
    await jobs.updateOne({_id:jobId},{$setOnInsert:{gymId:new ObjectId(),userId:new ObjectId(),draft:{},steps:statuses(),
      state:'Draft',createdAt:new Date(),updatedAt:new Date()}},{upsert:true});
    return draftView(await loadJob(requestId));
  }
  async function run(jobId) {
    const now=new Date();
    const original=await loadJob(jobId);
    if(original.state==='Completed') return draftView(original);
    const lease=randomUUID();
    const job=await jobs.findOneAndUpdate({_id:original._id,state:{$ne:'Completed'},$or:[{leaseUntil:{$lte:now}},{leaseUntil:{$exists:false}}]},
      {$set:{lease,leaseUntil:new Date(+now+120000),state:'Running',lastAttempt:now,updatedAt:now},$unset:{error:1}},{returnDocument:'after'});
    if(!job) return draftView(await loadJob(jobId));
    const key={_id:job._id,lease};
    const gymId=job.gymId;
    let current=-1;
    async function step(index, action, complete='Completed') {
      current=index;
      if(['Completed','Skipped','Requires Configuration'].includes(job.steps[index].status)) return;
      const prefix='steps.'+index+'.';
      await jobs.updateOne(key,{$set:{current:index,[prefix+'status']:'Running',[prefix+'at']:new Date()}});
      const detail=await action();
      await jobs.updateOne(key,{$set:{[prefix+'status']:complete,[prefix+'detail']:detail || '',updatedAt:new Date()}});
    }
    try {
      const [gym,owner,invoice,settings,googlePlan]=steps.map((_,index)=>validateStep(index,job.draft[index]));
      const terms=job.terms || subscription(invoice,await loadPlan(invoice.planId));
      await jobs.updateOne(key,{$set:{terms}});
      const slug=(gym.name.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'').slice(0,55)||'gym')+'-'+gymId;
      const intakeKey=JSON.stringify([gym.name.toLowerCase(),owner.email]);
      await step(0,async()=>{
        const existing=await users.findOne({email:owner.email});
        if(existing&&!existing._id.equals(job.userId)) throw new HttpError(409,'This owner email already has a gym login.');
        await gyms.updateOne({_id:gymId},{$setOnInsert:{
          name:gym.name, ownerEmail:owner.email, contactName:owner.name, phone:gym.phone, city:gym.city, intakeKey,
          profile:gym, ownerProfile:owner, phase4:{jobId:job._id,ownerKey:owner.email,googleMode:googlePlan.mode},
          publicSlug:slug, state:'Provisioning', serviceState:'Provisioning', createdAt:now, updatedAt:now,
        }},{upsert:true});
      });
      await step(1,async()=>{
        const workspace=emptyTenant(gymId,now);
        Object.assign(workspace.settings,{name:gym.name, logo:gym.logo, email:gym.email, ownerName:owner.name, contactNumber:gym.phone,
          address:gym.address+', '+gym.city+', '+gym.state+' '+gym.pin, partialAllowed:settings.partialAllowed,
          minimumPartialPaise:settings.minimumPartialPaise, activationPolicy:settings.activationPolicy, reportTime:settings.reportTime,
          registrationSource:'built-in', environment:staging?'staging':'live'});
        await store.createWorkspace(workspace);
      });
      await step(2,async()=>{
        await users.updateOne({_id:job.userId},{$setOnInsert:{gymId,email:owner.email,role:'owner',needsSetup:true,authVersion:0,
          createdAt:now,updatedAt:now}},{upsert:true});
      });
      await step(3,async()=>{
        await gyms.updateOne({_id:gymId,saas:{$exists:false}},{$set:{saas:terms}});
        if(terms.paymentStatus==='Paid') {
          await ledger.updateOne({_id:job._id},{$setOnInsert:{gymId,at:now,amountPaise:terms.feePaise-terms.discountPaise,
            planName:terms.planName,cycle:terms.cycle,source:'Onboarding payment recorded'}},{upsert:true});
        }
      });
      await step(4,async()=>{
        const seeded=settings.plans.map((plan,index)=>({...plan,id:job._id+'-'+index,createdAt:now.toISOString(),updatedAt:now.toISOString()}));
        await store.change(gymId,state=>{
          if(state.initialPlans) return {unchanged:true};
          state.plans.push(...seeded);
          state.settings.defaultPlanId=seeded.find(plan=>plan.active)?.id || '';
          state.initialPlans=true;
        });
      });
      await step(5,async()=>{
        await store.change(gymId,state=>{
          if(state.connection?.integrationHash) return {unchanged:true};
          state.connection={...state.connection,integrationHash:digest(secret())};
        });
        if(phase3) await phase3.c.preferences.updateOne({_id:gymId},{$setOnInsert:{reminders:{time:settings.reminderTime}}},{upsert:true});
        return 'Gym-scoped authentication prepared. Shared scheduler execution appears in Automation health.';
      });
      await step(6,async()=> 'Built-in registration is available at /join/'+slug+'.');
      await step(7,async()=>googlePlan.mode==='none'?'Dashboard-only selected.':'Complete and verify the isolated workbook in Gym details.',
        googlePlan.mode==='none'?'Skipped':'Requires Configuration');
      await step(8,async()=>googlePlan.mode==='none'?'Built-in registration active.':'Verify linked destinations after connecting the staging Forms.',
        googlePlan.mode==='none'?'Skipped':'Requires Configuration');
      await step(9,async()=> 'Owner account is ready for a single-use activation link.', 'Requires Configuration');
      await step(10,async()=>{
        await gyms.updateOne({_id:gymId,serviceState:'Provisioning'},{$set:{state:'Ready',updatedAt:new Date()},$unset:{serviceState:1}});
      });
      await jobs.updateOne(key,{$set:{state:'Completed',updatedAt:new Date()}});
      await audit.updateOne({_id:job._id},{$setOnInsert:{gymId,action:'Gym workspace provisioned',at:new Date()}},{upsert:true});
    } catch(error) {
      const message=error instanceof HttpError?error.message : error.code===11000?'Gym name or owner email is already assigned.':
        'Provisioning could not finish. Retry after the service recovers.';
      const fields={state:'Failed',error:message,updatedAt:new Date()};
      if(current>=0) Object.assign(fields,{['steps.'+current+'.status']:'Failed',['steps.'+current+'.detail']:message});
      await jobs.updateOne(key,{$set:fields});
    } finally {
      await jobs.updateOne(key,{$unset:{lease:1,leaseUntil:1}});
    }
    return draftView(await loadJob(jobId));
  }
  const ownerQuery = gymId => ({gymId,role:'owner'});
  async function invite(gymId,requestedKind) {
    const gym=await gyms.findOne({_id:gymId,'phase4.jobId':{$exists:true},serviceState:{$nin:['Provisioning','Archived','Suspended']}});
    if(!gym) throw new HttpError(409,'Provision the workspace before issuing an owner link.');
    const owner=await users.findOne(ownerQuery(gymId));
    const kind=requestedKind==='auto'?(owner?.needsSetup?'activate':'reset'):requestedKind;
    if(!owner||owner.disabledAt||(kind==='activate'&&!owner.needsSetup)||(kind==='reset'&&owner.needsSetup)) {
      throw new HttpError(409,'This owner account cannot use that link.');
    }
    const token=secret(),expiresAt=new Date(Date.now()+30*60_000);
    const updated=await users.updateOne({_id:owner._id,disabledAt:{$exists:false},needsSetup:kind==='activate'},
      {$set:{setup:{digest:digest(token),kind,expiresAt}}});
    if(!updated.matchedCount) throw new HttpError(409,'The owner account changed. Try again.');
    await jobs.updateOne({gymId},{$set:{'steps.9.status':'Completed','steps.9.detail':'Link issued for manual sharing.','steps.9.at':new Date()}});
    await log(gymId,kind==='activate'?'Owner invitation issued':'Owner reset link issued');
    return {path:'/owner/setup#'+token,expiresAt,kind};
  }
  const tokenQuery = (token) => ({'setup.digest':digest(token),'setup.expiresAt':{$gt:new Date()},role:'owner',disabledAt:{$exists:false}});
  async function finish(token,password) {
    const query=tokenQuery(token);
    const candidate=await users.findOne(query);
    if(!candidate||!await store.gym(candidate.gymId)) throw new HttpError(400,'This link is invalid, expired or already used.');
    const hashed=await hashPassword(password);
    const user=await users.findOneAndUpdate({...tokenQuery(token),_id:candidate._id},
      {$set:{password:hashed,needsSetup:false,updatedAt:new Date()},$inc:{authVersion:1},$unset:{setup:1,resetRequestedAt:1}},{returnDocument:'after'});
    if(!user) throw new HttpError(400,'This link is invalid, expired or already used.');
    await sessions.deleteMany({userId:user._id,authVersion:{$ne:user.authVersion}});
    await log(user.gymId,candidate.setup.kind==='activate'?'Owner activated':'Owner password reset');
  }
  async function manageOwner(gymId,action) {
    const query=ownerQuery(gymId);
    const isDisable=action==='disable';
    const change=isDisable?{$set:{disabledAt:new Date()},$unset:{setup:1},$inc:{authVersion:1}}:
      {$unset:{[action==='enable'?'disabledAt':'setup']:1}};
    const user=await users.findOneAndUpdate(query,change,{returnDocument:'after'});
    if(!user) throw new HttpError(404,'Owner account not found.');
    if(isDisable) await sessions.deleteMany({userId:user._id});
    if(action==='revoke'||isDisable) await jobs.updateOne({gymId},{$set:{'steps.9.status':'Requires Configuration','steps.9.detail':'Link revoked.'}});
    await log(gymId,'Owner access: '+action);
  }
  async function updateSubscription(gym,input) {
    if(!gym.saas) throw new HttpError(409,'Use legacy billing for this gym.');
    const previous=gym.saas;
    const updated=subscription(input,await loadPlan(input.planId));
    const changed=await gyms.updateOne({_id:gym._id,saas:previous},{$set:{saas:updated,updatedAt:new Date()}});
    if(!changed.matchedCount) throw new HttpError(409,'Subscription changed. Reload and try again.');
    await log(gym._id,'Subscription terms updated');
  }
  return {jobs,plans,ledger,audit,log,loadPlan,loadJob,createDraft,saveDraft,run,invite,finish,manageOwner,tokenQuery,updateSubscription,
    view:draftView,subscriptionInput:steps[2]};
}
