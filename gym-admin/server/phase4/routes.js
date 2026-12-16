import { portalTasks } from '../phase8/routes.js';
import { phase7Tasks } from '../phase7/automation.js';
import { admissionScope, plansOnly } from '../owner/scopes.js';
import express from 'express';
import { fileURLToPath } from 'node:url';
import { ObjectId } from 'mongodb';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { HttpError } from '../n8n.js';
import { todayInIndia } from '../lifecycle.js';
import { addMonths, admit, dateAfter, parse, schemas } from '../owner/domain.js';
import { publicRegistrationUrl } from '../owner/registration-assets.js';
import { protectedSheetId } from '../workflow.js';
import { digest } from '../owner/auth.js';
import { createProvisioning, id, planInput, secret, validateStep } from './onboarding.js';
import { entitled, lifecycle, requireFeature } from './policy.js';

const token = z.string().regex(/^[a-zA-Z0-9_-]{43}$/);
const password = z.string().min(14).max(128);
const slug = z.string().regex(/^[a-z0-9-]{26,90}$/);
const taskNames = ['intake','projection','recalculate','sync-retry','notifications','expiry','dues','reports','reconcile','retry','health'];
const workflowCatalog = [
  ['Registration intake', 'Import new Google Form responses', 'intake', 'Google Forms and Sheets'],
  ['Sheets projection', 'Sync current gym data to the workbook', 'projection', 'Google Sheets'],
  ['Membership recalculation', 'Refresh membership status', 'recalculate'],
  ['Payment projection', 'Sync verified payments to the workbook', 'projection', 'Google Sheets'],
  ['Failed sync retry', 'Retry failed workbook updates', 'sync-retry', 'Google Sheets'],
  ['Notification dispatcher', 'Process pending deliveries', 'notifications', 'Channel configuration'],
  ['Expiry reminders', 'Queue eligible membership reminders', 'expiry', 'Channel configuration'],
  ['Pending payment reminders', 'Queue eligible dues reminders', 'dues', 'Channel configuration'],
  ['Daily owner report', 'Generate the daily owner report', 'reports'],
  ['Weekly and monthly reports', 'Generate periodic owner reports', 'reports'],
  ['Provider reconciliation', 'Process delivery updates and check pending payments', 'reconcile', 'WhatsApp or Razorpay'],
  ['Failed notification retry', 'Retry eligible notification failures', 'retry', 'Channel configuration'],
  ['Automation heartbeat', 'Record shared scheduler activity', 'health'],
  ['Inactive member detection', 'Find eligible inactive members', 'attendance-inactive', 'Attendance'],
  ['Attendance cleanup', 'Close stale sessions under the gym policy', 'attendance-cleanup', 'Attendance'],
  ['Attendance report preparation', 'Prepare attendance analytics', 'attendance-reports', 'Attendance'],
  ['Recurring expense generation', 'Generate due expense drafts', 'finance-recurring', 'Finance'],
  ['Expense and salary reminders', 'Queue eligible financial reminders', 'finance-due', 'Finance'],
  ['Budget alerts', 'Check expense budget thresholds', 'finance-budget', 'Finance'],
  ['Monthly financial report', 'Prepare monthly finance results', 'finance-monthly', 'Finance'],
  ...[
    ['Membership freeze', 'Resume approved freezes and queue relevant updates'],
    ['Trial lifecycle', 'Process trial eligibility and follow-ups'],
    ['Lead follow-ups', 'Queue assigned lead follow-up tasks'],
    ['Referral rewards', 'Process verified referrals and reversals'],
    ['Birthdays and anniversaries', 'Check opted-in members for greetings'],
    ['Member win-back', 'Queue opted-in post-expiry follow-ups'],
    ['Offer expiry', 'Retire expired offers and record upcoming expiry'],
  ].map(([name, purpose], index) => [name, purpose, phase7Tasks[index], 'Phase 7']),
  ...['Member invitations', 'Member requests', 'Training reminders', 'Portal maintenance']
    .map((name,index)=>[name,'Process member portal records',portalTasks[index],'Member portal']),
];
const setupOptions = z.enum(['complete','later']);
const authHash = text => createHash('sha256').update(text).digest('hex');
function requireWrite(header) {
  return (req, res, next) => {
    res.set({'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY'});
    if(req.method!=='GET'&&req.get(header)!=='1') throw new HttpError(403,'Open the dashboard to make changes.');
    next();
  };
}

export async function createPhase4({db,gyms,store,users,sessions,phase3,sync,attendance,finance,phase7,portal,publicOrigin,staging,schedule}) {
  if(publicOrigin && (new URL(publicOrigin).origin!==publicOrigin||!publicOrigin.startsWith('https://'))) {
    throw new Error('GYM_PUBLIC_ORIGIN must be an HTTPS origin.');
  }
  const financeTasks=['finance-recurring','finance-due','finance-budget','finance-monthly'];
  const attendanceTasks=['attendance-inactive','attendance-cleanup','attendance-reports'];
  const service=await createProvisioning({db,gyms,users,sessions,store,phase3,staging});
  const {jobs,plans,ledger,audit,log}=service;
  const limits=db.collection('gymPublicRequestLimits');
  const health=db.collection('gymSharedAutomation');
  await limits.createIndex({expiresAt:1},{expireAfterSeconds:0});
  const admin=express.Router(), publicRoutes=express.Router(), owner=express.Router();
  admin.use(requireWrite('X-Gym-Admin'),express.json({limit:'540kb'}));
  publicRoutes.use(requireWrite('X-Gym-Public'),express.json({limit:'12kb'}));
  owner.use(requireWrite('X-Gym-Owner'));
  async function healthStatus(gymId) {
    return await health.findOne({ _id: gymId }, { projection: { _id: 0, tasks: 1, lastAttempt: 1 } }) || { tasks: {} };
  }
  owner.get('/automation-health', async (req, res) => {
    const snapshot = await healthStatus(req.owner.gymId);
    const cards = phase3 ? await phase3.registry.list(req.owner.gymId) : [];
    res.json({
      environment: staging ? 'Staging' : 'Configured environment',
      scheduled: Boolean(schedule && req.owner.gym.phase4),
      lastAttempt: snapshot.lastAttempt,
      rows: workflowCatalog.slice(0, portal ? 31 : phase7 ? 27 : 20).map(([name, purpose, task, integration], index) => {
        const status = snapshot.tasks?.[task];
        return {
          id: 'WF-' + String(index + 1).padStart(2, '0'), name, purpose, integration,
          status: status?.status, lastAttempt: status?.at,
          lastSuccess: status?.lastSuccess || (status?.status === 'Completed' ? status.at : undefined),
          lastError: status?.error,
          sharedResult: ['projection', 'reports'].includes(task),
        };
      }),
      providers: cards.map(card => ({ provider: card.provider, state: card.state, verification: card.verification })),
    });
  });

  function origin(req) {
    if(publicOrigin) return publicOrigin;
    const host=req.get('host') || '';
    if(staging && /^(localhost|127\.0\.0\.1)(:\d{1,5})?$/.test(host)) return 'http://'+host;
    throw new HttpError(409,'Configure the approved public HTTPS origin to create customer and owner links.');
  }
  function registrationAddress(req, state) {
    const settings=state.settings;
    if(settings.registrationSource==='built-in' && req.owner.gym.publicSlug) {
      return origin(req)+'/join/'+req.owner.gym.publicSlug;
    }
    return settings.registrationUrl || '';
  }
  async function throttle(req,scope,ceiling) {
    const bucket=Math.floor(Date.now()/900000);
    const _id=authHash(JSON.stringify([req.ip,scope,bucket]));
    const row=await limits.findOneAndUpdate({_id},{$inc:{count:1},$setOnInsert:{expiresAt:new Date((bucket+2)*900000)}},
      {upsert:true,returnDocument:'after'});
    if(row.count>ceiling) throw new HttpError(429,'Too many requests. Try again in 15 minutes.');
  }
  async function joinGym(value) {
    const gym=await gyms.findOne({publicSlug:parse(slug,value)});
    if(!gym||!await store.gym(gym._id)) throw new HttpError(404,'Registration is unavailable for this gym.');
    const state=await store.load(gym._id,plansOnly);
    if(state.settings.registrationSource!=='built-in') throw new HttpError(404,'This gym uses a different registration form.');
    return {gym,state};
  }
  async function managed(value) {
    const gym=await gyms.findOne({_id:id(value),'phase4.jobId':{$exists:true}});
    if(!gym) throw new HttpError(404,'Portal-managed gym not found.');
    return gym;
  }
  publicRoutes.get('/capabilities',(_,res)=>res.json({phase4:true}));
  publicRoutes.get('/join/:slug',async(req,res)=>{
    const {gym,state}=await joinGym(req.params.slug);
    res.json({name:state.settings.name||gym.name,logo:state.settings.logo||'',today:todayInIndia(new Date()),
      plans:state.plans.filter(p=>p.active).map(p=>({id:p.id,name:p.name,feePaise:p.feePaise,joiningFeePaise:p.joiningFeePaise}))});
  });
  publicRoutes.post('/join/:slug',async(req,res)=>{
    await throttle(req,'join',35);
    const {gym}=await joinGym(req.params.slug);
    const { referral, ...details } = req.body ?? {};
    const input=parse(schemas.admission,details);
    const now=new Date();
    const today=todayInIndia(now);
    if(input.joiningDate<today || input.joiningDate>dateAfter(today,90)) throw new HttpError(400,'Choose a joining date in the next 90 days.');
    if (referral !== undefined) {
      if (!phase7) throw new HttpError(409, 'Referrals are unavailable for this gym.');
      const code = parse(z.string().regex(/^[A-F0-9]{32}$/), referral);
      await phase7.publicAdmission({ id: 'public-registration', role: 'customer', gym, gymId: gym._id }, input, code);
      return res.status(202).json({ received: true });
    }
    await store.change(gym._id,state=>{
      if(state.settings.registrationSource!=='built-in') throw new HttpError(404,'Registration is unavailable.');
      return admit(state,input,{id:'public-registration',role:'customer',gym},now,{source:'Public Registration'});
    },admissionScope(input,'Public Registration'));
    res.status(202).json({received:true});
  });
  publicRoutes.post('/owner-link/check',async(req,res)=>{
    await throttle(req,'owner-link',30);
    const input=parse(z.strictObject({token}),req.body);
    const user=await users.findOne(service.tokenQuery(input.token));
    const gym=user&&await store.gym(user.gymId);
    if(!gym) throw new HttpError(400,'This link is invalid, expired or already used.');
    res.json({gymName:gym.name,kind:user.setup.kind});
  });
  publicRoutes.post('/owner-link/complete',async(req,res)=>{
    await throttle(req,'owner-link',30);
    const input=parse(z.strictObject({token,password,confirmation:password}),req.body);
    if(input.password!==input.confirmation) throw new HttpError(400,'Passwords must match.');
    await service.finish(input.token,input.password);
    res.status(204).end();
  });
  publicRoutes.post('/forgot',async(req,res)=>{
    await throttle(req,'forgot',8);
    const {email}=parse(z.strictObject({email:z.email().max(254)}),req.body);
    await users.updateOne({email:email.toLowerCase(),role:'owner',needsSetup:false,disabledAt:{$exists:false}},{$set:{resetRequestedAt:new Date()}});
    res.status(202).json({received:true});
  });

  owner.get('/setup',async(req,res)=>{
    const state=await store.load(req.owner.gymId);
    const prefs=phase3?await phase3.notifications.preferences(req.owner.gymId):{};
    const cards=phase3?await phase3.registry.list(req.owner.gymId):[];
    const active=provider=>cards.some(item=>item.provider===provider&&item.enabled);
    res.json({preference:state.settings.setupPreference || '', items:[
      ['profile','Complete gym profile','settings',Boolean(state.settings.address&&state.settings.contactNumber)],
      ['logo','Upload gym logo','settings',Boolean(state.settings.logo)],
      ['plans','Configure membership plans','plans',state.plans.some(p=>p.active)],
      ['methods','Configure payment methods','payments',true],
      ['upi','Configure Direct UPI','integrations',active('upi')],
      ['registration','Configure registration form','qr',Boolean(state.settings.registrationSource==='built-in'||state.settings.registrationUrl)],
      ['qr','Generate registration QR','qr',Boolean(state.settings.registrationQrGeneratedAt)],
      ['whatsapp','Configure WhatsApp','integrations',active('whatsapp')],
      ['email','Configure email','integrations',active('smtp')],
      ['google','Connect Google integration','integrations',active('sheets')&&active('forms')],
      ['razorpay','Configure Razorpay','integrations',active('razorpay')],
      ['reminders','Configure reminders','reminders',Boolean(prefs.time)],
      ['reports','Configure owner reports','reports',Boolean(state.settings.reportTime)],
      ['members','Add first member','admission',state.members.some(m=>!m.archivedAt)],
    ]});
  });
  owner.post('/setup',async(req,res)=>{
    const {preference}=parse(z.strictObject({preference:setupOptions}),req.body);
    await store.change(req.owner.gymId,state=>{state.settings.setupPreference=preference;});
    res.json({preference});
  });
  owner.put('/registration',async(req,res)=>{
    const {source}=parse(z.strictObject({source:z.enum(['built-in','google'])}),req.body);
    if(source==='google') requireFeature(req.owner.gym,'google');
    if(source==='built-in'&&!req.owner.gym.publicSlug) throw new HttpError(409,'Built-in registration is available to portal-onboarded gyms.');
    await store.change(req.owner.gymId,state=>{
      if(source==='google'&&!state.settings.registrationUrl) throw new HttpError(409,'Save a public Google Form URL in Settings.');
      state.settings.registrationSource=source;
      delete state.settings.registrationQrGeneratedAt;
    });
    res.json({source});
  });
  owner.post('/registration/qr-ready',async(req,res)=>{
    await store.change(req.owner.gymId,state=>{
      if(!registrationAddress(req,state)) throw new HttpError(409,'Configure registration before generating a QR.');
      state.settings.registrationQrGeneratedAt=new Date().toISOString();
    });
    res.status(204).end();
  });

  admin.get('/google-setup-script',(_req,res)=>res.download(fileURLToPath(new URL('./ProvisionStagingGym.gs',import.meta.url)),'ProvisionStagingGym.gs'));
  admin.get('/plans',async(_,res)=>res.json(await plans.find().sort({name:1}).toArray()));
  admin.post('/plans',async(req,res)=>{
    const data=parse(planInput,req.body);
    const record={...data,key:data.name.toLowerCase(),createdAt:new Date()};
    try {
      const {insertedId}=await plans.insertOne(record);
      res.status(201).json({...record,_id:insertedId});
    } catch(error) {
      if(error.code===11000) throw new HttpError(409,'A SaaS plan with that name already exists.');
      throw error;
    }
  });
  admin.put('/plans/:id',async(req,res)=>{
    const data=parse(planInput,req.body);
    try {
      const plan=await plans.findOneAndUpdate({_id:id(req.params.id)},{$set:{...data,key:data.name.toLowerCase(),updatedAt:new Date()}},{returnDocument:'after'});
      if(!plan) throw new HttpError(404,'Plan not found.');
      res.json(plan);
    } catch(error) {
      if(error.code===11000) throw new HttpError(409,'A SaaS plan with that name already exists.');
      throw error;
    }
  });
  admin.post('/drafts',async(req,res)=>res.status(201).json(await service.createDraft(req.body.id)));
  admin.get('/drafts',async(_,res)=>res.json((await jobs.find().sort({updatedAt:-1}).limit(100).toArray()).map(service.view)));
  admin.get('/drafts/:id',async(req,res)=>res.json(service.view(await service.loadJob(req.params.id))));
  admin.put('/drafts/:id/:step',async(req,res)=>res.json(await service.saveDraft(req.params.id,Number(req.params.step),req.body)));
  admin.post('/drafts/:id/run',async(req,res)=>{
    const draft=await service.loadJob(req.params.id);
    if(draft.state==='Draft') for(let index=0;index<5;index++) validateStep(index,draft.draft[index]);
    res.json(await service.run(req.params.id));
  });
  admin.get('/overview',async(_,res)=>{
    const rows=await gyms.find({},{projection:{name:1,phase4:1,saas:1,state:1,serviceState:1,createdAt:1,ownerEmail:1}}).toArray();
    const today=todayInIndia(new Date());
    const summaries=rows.map(gym=>({id:gym._id.toString(),name:gym.name,ownerEmail:gym.ownerEmail,status:lifecycle(gym),
      managed:Boolean(gym.phase4),saas:gym.saas,createdAt:gym.createdAt}));
    const recurring=summaries.filter(gym=>gym.saas&&['Active','Payment Pending','Grace Period'].includes(gym.status)&&gym.saas.paymentStatus==='Paid');
    res.json({gyms:summaries,today,metrics:{
      total:rows.length,active:summaries.filter(row=>row.status==='Active'||row.status==='Published').length,
      trial:summaries.filter(row=>row.status==='Trial').length,suspended:summaries.filter(row=>row.status==='Suspended').length,
      expired:summaries.filter(row=>row.status==='Expired').length,newThisMonth:rows.filter(row=>row.createdAt&&todayInIndia(new Date(row.createdAt)).slice(0,7)===today.slice(0,7)).length,
      mrr:Math.round(recurring.reduce((n,row)=>n+(row.saas.feePaise-row.saas.discountPaise)/(row.saas.cycle==='yearly'?12:1),0)),
      outstanding:summaries.filter(row=>row.saas&&row.status!=='Trial'&&row.status!=='Archived'&&
        (row.saas.paymentStatus==='Unpaid'||row.saas.nextBillingDate<=today)).reduce((n,row)=>n+row.saas.feePaise-row.saas.discountPaise,0),
      failedJobs:await jobs.countDocuments({state:'Failed'}),
      connectedIntegrations:phase3?await phase3.c.configs.countDocuments({status:{$in:['Connected','Active']}}):0,
      recentAutomation:await health.countDocuments({lastSuccess:{$gte:new Date(Date.now()-86400000)}}),
    }});
  });
  admin.get('/activity',async(_,res)=>res.json(await audit.find().sort({at:-1}).limit(100).toArray()));
  admin.get('/automation',async(_,res)=>res.json({scheduled:Boolean(schedule),rows:await health.find().limit(150).toArray(),
    gyms:await gyms.find({'phase4.jobId':{$exists:true}},{projection:{name:1,publicSlug:1,serviceState:1,saas:1}}).limit(150).toArray()}));
  admin.get('/gyms/:id',async(req,res)=>{
    const gym=await managed(req.params.id),gymId=gym._id;
    const [account,state,job,history,activity,automation,integrations]=await Promise.all([
      users.findOne({gymId,role:'owner'},{projection:{email:1,needsSetup:1,lastLoginAt:1,disabledAt:1,resetRequestedAt:1}}),
      store.load(gymId).catch(error=>{if(error.status===404)return null;throw error;}),
      jobs.findOne({gymId}),ledger.find({gymId}).sort({at:-1}).limit(100).toArray(),
      audit.find({gymId}).sort({at:-1}).limit(40).toArray(), health.findOne({_id:gymId}),
      phase3&&await store.gym(gymId)&&store.load(gymId).then(()=>phase3.registry.list(gymId)).catch(error=>{if(error.status===404)return [];throw error;}),
    ]);
    const {key,...billing}=gym.saas||{};
    res.json({id:gymId.toString(),name:gym.name,profile:gym.profile,ownerProfile:gym.ownerProfile,status:lifecycle(gym),billing,
      account,job:job&&service.view(job),history,activity,automation,totalMembers:state?.members.filter(m=>!m.archivedAt).length,
      registrationSource:state?.settings.registrationSource,registrationPath:'/join/'+gym.publicSlug,
      googleDraft:job?.draft?.[4],
      integrations:integrations?.map(row=>({name:row.name,state:row.state,enabled:row.enabled,lastSuccess:row.lastSuccess,lastError:row.lastError}))||[]});
  });
  admin.put('/gyms/:id/profile',async(req,res)=>{
    const gym=await managed(req.params.id), profile=validateStep(0,req.body);
    const intakeKey=JSON.stringify([profile.name.toLowerCase(),gym.ownerEmail]);
    await gyms.updateOne({_id:gym._id},{$set:{profile,name:profile.name,phone:profile.phone,city:profile.city,intakeKey,updatedAt:new Date()}});
    await store.change(gym._id,state=>{Object.assign(state.settings,{name:profile.name,logo:profile.logo,email:profile.email,
      contactNumber:profile.phone,address:profile.address+', '+profile.city+', '+profile.state+' '+profile.pin});});
    await log(gym._id,'Gym profile edited');
    res.json({saved:true});
  });
  admin.post('/gyms/:id/invite',async(req,res)=>{
    const gym=await managed(req.params.id);
    const {kind,email}=parse(z.strictObject({kind:z.enum(['activate','reset']).optional(),email:z.boolean().default(false)}).refine(input=>input.email||input.kind),req.body);
    const base=origin(req);
    if(email) {
      requireFeature(gym,'email');
      const smtp=await phase3?.registry.internal(gym._id,'smtp');
      if(!smtp?.enabled) throw new HttpError(409,'Enable a verified SMTP relay or copy the link manually.');
    }
    const data=await service.invite(gym._id,email?'auto':kind);
    const url=base+data.path;
    if(email) {
      const delivery=await phase3.notifications.invitationEmail(gym._id,gym.ownerEmail,url,data.kind);
      await log(gym._id,delivery.simulated?'Owner invitation email simulated':'Owner invitation email accepted');
      return res.json({...delivery,expiresAt:data.expiresAt});
    }
    res.json({url,expiresAt:data.expiresAt});
  });
  admin.post('/gyms/:id/owner',async(req,res)=>{
    const gym=await managed(req.params.id);
    const {action}=parse(z.strictObject({action:z.enum(['disable','enable','revoke'])}),req.body);
    await service.manageOwner(gym._id,action);
    res.json({saved:true});
  });
  admin.post('/gyms/:id/action',async(req,res)=>{
    const gym=await managed(req.params.id);
    if(gym.serviceState==='Provisioning') throw new HttpError(409,'Complete provisioning first.');
    const {action,days}=parse(z.strictObject({action:z.enum(['suspend','resume','archive','restore','extend-trial']),days:z.int().min(1).max(90).optional()}),req.body);
    const state=gym.serviceState;
    if((state==='Archived'&&action!=='restore')||(action==='restore'&&state!=='Archived')||(action==='resume'&&state!=='Suspended')||
       (action==='extend-trial'&&!gym.saas)) throw new HttpError(409,'That action is unavailable for the current gym status.');
    const base={updatedAt:new Date()};
    let change={$set:base};
    if(['resume','restore'].includes(action)) change.$unset={serviceState:1};
    if(['suspend','archive'].includes(action)) base.serviceState=action==='archive'?'Archived':'Suspended';
    if(action==='extend-trial') {
      const today=todayInIndia(new Date());
      const trial=dateAfter(gym.saas.trialUntil>today?gym.saas.trialUntil:today,days||7);
      base['saas.trialUntil']=trial;
      if(trial>gym.saas.nextBillingDate) base['saas.nextBillingDate']=trial;
    }
    const result=await gyms.updateOne({_id:gym._id,serviceState:state??{$exists:false},...(gym.saas?{saas:gym.saas}:{})},change);
    if(!result.matchedCount) throw new HttpError(409,'Gym changed. Reload and try again.');
    if(['suspend','archive'].includes(action)) await sessions.deleteMany({gymId:gym._id});
    await log(gym._id,'Gym lifecycle: '+action);
    res.json({saved:true});
  });
  admin.put('/gyms/:id/subscription',async(req,res)=>{
    const gym=await managed(req.params.id);
    await service.updateSubscription(gym,parse(service.subscriptionInput,req.body));
    res.json({saved:true});
  });
  admin.post('/gyms/:id/subscription/payment',async(req,res)=>{
    const gym=await managed(req.params.id);
    const {requestId,reference}=parse(z.strictObject({requestId:z.string().regex(/^[a-f0-9]{24}$/i),reference:z.string().trim().min(1).max(100)}),req.body);
    const key=id(requestId);
    if(!gym.saas) throw new HttpError(409,'Subscription setup is incomplete.');
    const current=gym.saas;
    const old=await ledger.findOne({_id:key});
    if(old&&(!old.gymId.equals(gym._id)||old.reference!==reference)) throw new HttpError(409,'This payment request was already used.');
    if(old?.status==='Recorded') return res.json({saved:true});
    const at=new Date();
    const today=todayInIndia(at);
    const next=addMonths(current.nextBillingDate>today?current.nextBillingDate:today,current.cycle==='monthly'?1:12);
    await ledger.updateOne({_id:key},{$setOnInsert:{gymId:gym._id,at,reference,status:'Pending',planName:current.planName,
      cycle:current.cycle,amountPaise:current.feePaise-current.discountPaise,period:current.nextBillingDate}},{upsert:true});
    if(current.lastPaymentId!==requestId) {
      const query={_id:gym._id,saas:current};
      if(old&&old.period!==current.nextBillingDate) throw new HttpError(409,'This billing period changed. Check the existing ledger.');
      const updated=await gyms.updateOne(query,{$set:{'saas.paymentStatus':'Paid','saas.nextBillingDate':next,'saas.lastPaymentId':requestId,updatedAt:at}});
      if(!updated.matchedCount) throw new HttpError(409,'Subscription changed. Retry or check the ledger.');
    }
    await ledger.updateOne({_id:key,gymId:gym._id},{$set:{status:'Recorded'}});
    await log(gym._id,'Subscription payment recorded');
    res.json({saved:true});
  });
  admin.post('/gyms/:id/automation-token',async(req,res)=>{
    const gym=await managed(req.params.id);
    if(!await store.gym(gym._id)) throw new HttpError(409,'The workspace must be available to rotate its token.');
    const token=secret();
    await store.change(gym._id,state=>{state.connection={...state.connection,integrationHash:digest(token)};});
    await log(gym._id,'Gym integration token rotated');
    res.json({token});
  });
  admin.post('/gyms/:id/google',async(req,res)=>{
    const gym=await managed(req.params.id);
    requireFeature(gym,'google');
    const input=validateStep(4,{...req.body,mode:'existing'});
    if(!await store.gym(gym._id)) throw new HttpError(409,'Resume the gym before connecting Google.');
    if(input.sheetId===protectedSheetId||await gyms.findOne({sheetId:input.sheetId})) throw new HttpError(409,'Use a separate staging workbook.');
    let result;
    try {
      result=await sync.verifyConnection({sheetId:input.sheetId,signupFormId:input.signupFormId,enquiryFormId:input.enquiryFormId,signupUrl:input.signupUrl});
    } catch(error) {
      const reason=error instanceof HttpError?error.message:'Google verification could not finish.';
      await jobs.updateOne({gymId:gym._id,'steps.7.status':{$ne:'Completed'}},{$set:{
        'steps.7.status':'Requires Configuration','steps.8.status':'Requires Configuration',
        'steps.7.detail':reason,'steps.8.detail':reason,'steps.7.at':new Date(),'steps.8.at':new Date()}});
      throw error;
    }
    await store.change(gym._id,state=>{
      if(state.connection.sheetId && state.connection.sheetId!==input.sheetId) throw new HttpError(409,'Changing a bound workbook requires migration review.');
      Object.assign(state.connection,{sheetId:input.sheetId,signupFormId:input.signupFormId,enquiryFormId:input.enquiryFormId});
      state.settings.registrationUrl=publicRegistrationUrl(input.signupUrl);
      state.formsStatus='Response destinations and required workbook tabs verified.';
    });
    await jobs.updateOne({gymId:gym._id},{$set:{'steps.7.status':'Completed','steps.7.detail':'Workbook verified.',
      'steps.8.status':'Completed','steps.8.detail':'Both response destinations verified.'}});
    await log(gym._id,'Staging Google response destinations verified');
    res.json({saved:true,result});
  });

  async function runTasks(gym) {
    if(!await store.gym(gym._id)) return;
    const now=new Date();
    const lock=new ObjectId();
    const key={_id:gym._id};
    await health.updateOne(key,{$setOnInsert:{createdAt:now}},{upsert:true});
    const lease=await health.findOneAndUpdate({...key,$or:[{leaseUntil:{$lte:now}},{leaseUntil:{$exists:false}}]},
      {$set:{lease:lock,leaseUntil:new Date(+now+300000),lastAttempt:now}},{returnDocument:'after'});
    if(!lease)return;
    let failed=false;
    try {
    const state=await store.load(gym._id);
    const switchedOff=phase3?await phase3.c.configs.find({gymId:gym._id,status:'Disabled'}).toArray():[];
    const disabled=new Set(switchedOff.map(row=>row.provider));
    const google=Boolean(state.connection?.sheetId&&entitled(gym,'google')&&!disabled.has('sheets'));
    const automatic=phase3&&!disabled.has('n8n');
    const operations={
      intake: google ? ()=>sync.intake(gym._id,false,now) : null,
      projection: google ? ()=>sync.deliver(gym._id,false,{now}) : null,
      recalculate: ()=>sync.recalculate(gym._id,false,now),
      'sync-retry': google&&state.sync.status==='Failed' ? ()=>sync.deliver(gym._id,false,{retry:true,now}) : null,
      notifications: automatic ? async()=>{await phase3.notifications.generate(gym._id,'events',false,now);await phase3.notifications.dispatch(gym._id,false,{now});} : null,
      expiry: automatic ? ()=>phase3.notifications.generate(gym._id,'expiry',false,now) : null,
      dues: automatic ? ()=>phase3.notifications.generate(gym._id,'dues',false,now) : null,
      reports: automatic&&entitled(gym,'reports') ? async()=>{for(const period of ['daily','weekly','monthly']) await phase3.notifications.report(gym._id,period,false,now);} : null,
      reconcile: automatic ? async()=>{await phase3.notifications.statusEvents(gym._id);if(entitled(gym,'payments')) await phase3.payments.reconcilePending(gym._id);} : null,
      retry: automatic ? ()=>phase3.notifications.dispatch(gym._id,false,{retry:true,now}) : null,
      health: async()=>{},
      ...Object.fromEntries(portalTasks.map(task=>[task,portal&&automatic?()=>portal.run(gym._id,task,false):null])),
      ...Object.fromEntries(phase7Tasks.map(task => [task, phase7 && automatic ? () => phase7.run(gym._id, task) : null])),
      ...Object.fromEntries(financeTasks.map(task=>[task,finance&&automatic&&(task!=='finance-monthly'||entitled(gym,'reports'))?()=>finance.tasks(gym._id,task,false,phase3.notifications,now):null])),
      ...Object.fromEntries(attendanceTasks.map(task=>[task,attendance&&automatic?()=>attendance.jobs(gym._id,task,false,phase3.notifications,now):null])),
    };
      for(const task of [...(portal ? portalTasks : []),...(phase7 ? phase7Tasks : []),...(finance?financeTasks:[]),...(attendance?attendanceTasks:[]),...taskNames]) {
        const operation=operations[task];
        const result={at:now,status:operation?'Completed':'Skipped'};
        try {
          if(operation) await operation();
        } catch(error) {
          result.status='Failed';
          result.error=error instanceof HttpError?error.message:'Automation task failed.';
          failed=true;
        }
        result.lastSuccess = result.status === 'Completed' ? now
          : lease.tasks?.[task]?.lastSuccess || (lease.tasks?.[task]?.status === 'Completed' ? lease.tasks[task].at : null);
        await health.updateOne({...key,lease:lock},{$set:{['tasks.'+task]:result}});
      }
      await health.updateOne({...key,lease:lock},{$set:{[failed?'lastFailure':'lastSuccess']:now}});
    } catch(error) {
      await health.updateOne({...key,lease:lock},{$set:{lastFailure:now}});
      throw error;
    } finally {
      await health.updateOne({...key,lease:lock},{$unset:{lease:1,leaseUntil:1}});
    }
  }
  let sweep;
  function tick() {
    if(sweep) return sweep;
    sweep=(async()=>{
      const cursor=gyms.find({'phase4.jobId':{$exists:true},serviceState:{$exists:false}}).sort({_id:1});
      for await(const gym of cursor) {
        try {await runTasks(gym);} catch {console.error('Shared automation could not finish for a gym.');}
      }
    })().finally(()=>{sweep=undefined;});
    return sweep;
  }
  return {admin,publicRoutes,owner,registrationAddress,origin,tick,healthStatus,active:()=>sweep};
}
