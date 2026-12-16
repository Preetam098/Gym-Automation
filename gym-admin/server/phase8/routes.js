import express from 'express';
import { ObjectId } from 'mongodb';
import { z } from 'zod';
import QRCode from 'qrcode';
import { randomUUID } from 'node:crypto';
import { digest, hashPassword, matches } from '../owner/auth.js';
import {
  audit, dateAfter, getMember, parse, queueSync, recordPayment, renew, termView, value, unchanged,
} from '../owner/domain.js';
import { headOnly, memberHistory, memberOnly, paymentRecordScope, renewalScope } from '../owner/scopes.js';
import { logoBuffer } from '../owner/registration-assets.js';
import { cutoffAt } from '../phase3/documents.js';
import { captions } from '../phase3/notifications.js';
import { insertOnce } from '../phase3/registry.js';
import { entitled } from '../phase4/policy.js';
import { cardPdf, opaque } from '../attendance/service.js';
import { todayInIndia } from '../lifecycle.js';
import { day, difference, discount, fail, freezeDefaults, id, reasons, shift } from '../phase7/policy.js';

export const portalTasks = ['portal-invitations', 'portal-requests', 'portal-training', 'portal-maintenance'];
const flags = ['enabled', 'profile', 'renewal', 'freeze', 'training', 'referrals', 'offers', 'notifications'];
const defaults = {...Object.fromEntries(flags.map(name => [name, name !== 'enabled'])), instructions:''};
const settingsInput = z.strictObject({...Object.fromEntries(flags.map(name => [name,z.boolean()])), instructions:z.string().trim().max(300)});
const password = z.string().min(14).max(128);
const key = z.string().uuid();
const paymentChoice=z.enum(['full','deposit']).default('full');
const couponInput = z.string().trim().max(30).toUpperCase().optional().default('');
const renewalInput = z.strictObject({planId:id,coupon:couponInput});
const appointment = z.strictObject({start:z.iso.datetime({offset:true}),end:z.iso.datetime({offset:true})});
const noticeItem = row => ({id:String(row._id), title:row.title || captions[row.event] || 'Membership update',
  body:row.body || row.message || '', at:row.createdAt, action:row.action || (row.event==='payment' ? 'payments' : 'membership')});
const oid = value => /^[a-f0-9]{24}$/i.test(value) ? new ObjectId(value) : fail('Record not found.',404);
const memberPublic = person => Object.fromEntries(['name','number','email','phone','dob','address','emergencyContact','joiningDate'].map(k=>[k,person[k]]));
const termPublic = term => Object.fromEntries(['id','planId','planName','startsOn','expiresOn','status','paymentStatus','originalPricePaise',
  'discountPaise','totalPaise','paidPaise','duePaise','partialEligible','renewal','trial','groupId','groupPrimary','groupCovered'].map(k=>[k,term[k]]));
const paymentPublic = p => Object.fromEntries(['id','membershipId','date','amountPaise','method','status','verifiedAt','refundedAt','simulated'].map(k=>[k,p[k]]));

function streak(days, today) {
  let best=0, length=0, previous;
  for(const day of days){
    length=previous && difference(previous,day)===1 ? length+1 : 1;
    best=Math.max(best,length);
    previous=day;
  }
  return {best,current:previous && difference(previous,today)<=1 ? length : 0};
}

export async function createPhase8({db,store,attendance,phase3,phase7,now=()=>new Date()}) {
  const c=Object.fromEntries(['portalSettings','portalRequests','portalNotices','portalRead','portalConsent','portalProfiles'].map(name=>[name,db.collection(name)]));
  const {accounts,sessions,visits}=attendance.c;
  const auth=attendance.memberAuth;
  const p7=phase7.c;
  await Promise.all([
    c.portalRequests.createIndex({gymId:1,memberId:1,type:1,target:1},{unique:true,partialFilterExpression:{status:'Pending'}}),
    c.portalRequests.createIndex({gymId:1,status:1,createdAt:-1}),
    c.portalNotices.createIndex({gymId:1,memberId:1,key:1},{unique:true}),
    c.portalNotices.createIndex({gymId:1,memberId:1,createdAt:-1}),
    c.portalRead.createIndex({gymId:1,memberId:1,noticeId:1},{unique:true}),
    c.portalConsent.createIndex({gymId:1,memberId:1,at:-1}),
    c.portalProfiles.createIndex({gymId:1,memberId:1},{unique:true}),
    phase3.c.jobs.createIndex({gymId:1,memberId:1,createdAt:-1}),
    p7.referralRewards.createIndex({gymId:1,memberId:1}),
    p7.trainingSessions.createIndex({gymId:1,memberId:1,start:-1}),
  ]);
  const settings=async gymId=>({...defaults,...(await c.portalSettings.findOne({_id:gymId}))?.settings});
  const accessible=async gym=> Boolean(gym && gym.saas?.entitlements?.memberPortal!==false &&
    (await store.ledger.get(gym._id)).ledger);
  const notify=(gymId,memberId,key,title,body,action)=>insertOnce(c.portalNotices,{gymId,memberId,key},{title,body,action,createdAt:now()});
  const memberApi=express.Router(), owner=express.Router();
  const gymKey=gym=>gym.publicSlug || String(gym._id);
  const photo=async(gymId,memberId)=>(await c.portalProfiles.findOne({gymId,memberId}))?.photo || '';
  const person=(state,memberId)=>state.members.find(row=>row.id===memberId && !row.archivedAt) || fail('Member record not found.',404);
  const workspace=(gymId,memberId)=>store.load(gymId,renewalScope(memberId));
  function guard(res) { res.set({'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY'}); }
  memberApi.use(express.json({limit:'380kb'}),(req,res,next)=>{
    guard(res);
    if(req.method!=='GET' && req.method!=='HEAD' && req.get('X-Gym-Member')!=='1') fail('Open the member portal to continue.',403);
    next();
  });
  memberApi.use('/:gym',async(req,_res,next)=>{
    const slug=parse(z.string().regex(/^[a-zA-Z0-9-]{20,95}$/),req.params.gym);
    const row=await db.collection('gyms').findOne(/^[a-f0-9]{24}$/i.test(slug)?{_id:oid(slug)}:{publicSlug:slug},{projection:{_id:1}});
    const gym=row && await store.gym(row._id);
    if(!await accessible(gym) || !(req.portalSettings=await settings(gym._id)).enabled) fail('Member portal unavailable for this gym.',404);
    req.memberPortal={gym};
    next();
  });
  memberApi.get('/:gym',async(req,res)=>{
    const gym=req.memberPortal.gym;
    const state=await store.load(gym._id,headOnly);
    let signedIn=false;
    try { await auth.authenticate(req,req.memberPortal); signedIn=true; }
    catch(error){if(error.status!==401)throw error;}
    res.json({signedIn,brand:{name:state.settings.name||gym.name, logo:state.settings.logo},instructions:req.portalSettings.instructions});
  });
  memberApi.post('/:gym/login',auth.login);
  memberApi.post('/:gym/activate',auth.activate);
  memberApi.post('/:gym/logout',auth.logout);
  memberApi.use('/:gym',async(req,_res,next)=>{
    const account=await auth.authenticate(req,req.memberPortal);
    req.member={gymId:req.memberPortal.gym._id,gym:req.memberPortal.gym,memberId:account.memberId,id:String(account._id),role:'member'};
    req.memberAccount=account;
    if(!['GET','HEAD'].includes(req.method)) await auth.throttle(req,'portal-write:'+req.member.id,90);
    next();
  });
  function allowed(req,feature) {
    if(!req.portalSettings[feature]) fail('Your gym has disabled this feature.',403);
  }
  async function notifications(actor) {
    const {gymId,memberId}=actor;
    const [mine,engine]=await Promise.all([
      c.portalNotices.find({gymId,memberId}).sort({createdAt:-1}).limit(100).toArray(),
      phase3.c.jobs.find({gymId,memberId,channel:'app',status:'Delivered'}).sort({createdAt:-1}).limit(100).toArray(),
    ]);
    const list=[...mine,...engine].sort((a,b)=>b.createdAt-a.createdAt).slice(0,100).map(noticeItem);
    const read=new Set(await c.portalRead.distinct('noticeId',{gymId,memberId,noticeId:{$in:list.map(row=>row.id)}}));
    return list.map(row=>({...row,read:read.has(row.id)}));
  }
  memberApi.get('/:gym/dashboard',async(req,res)=>{
    const {gymId,memberId,gym}=req.member, today=todayInIndia(now());
    const monthStart=cutoffAt(today.slice(0,7)+'-01','00:00');
    const canAttend=entitled(gym,'attendance') && (await attendance.settings(gymId)).enabled;
    const [state,visitCount,training,notices,avatar]=await Promise.all([
      workspace(gymId,memberId),
      canAttend ? visits.countDocuments({gymId,memberId,checkIn:{$gte:monthStart}}) : 0,
      req.portalSettings.training ? p7.trainingSessions.findOne({gymId,memberId,status:'Scheduled',start:{$gte:now()}},{sort:{start:1}}) : null,
      req.portalSettings.notifications ? notifications(req.member) : [],
      photo(gymId,memberId),
    ]);
    const row=getMember(state,person(state,memberId),today);
    const branding={name:state.settings.name||gym.name,logo:state.settings.logo,phone:state.settings.contactNumber,
      email:state.settings.email,address:state.settings.address};
    const history=row.history.map(termPublic), payments=row.payments.slice().reverse().map(paymentPublic);
    res.json({brand:branding,member:{...memberPublic(row),photo:avatar},today,history,payments,
      current:row.membership && termPublic(row.membership),visits:canAttend?visitCount:null,
      due:history.filter(term=>term.status!=='Cancelled').reduce((sum,row)=>sum+row.duePaise,0),
      training:training && { start:training.start,end:training.end }, notices:notices.slice(0,3),
      flags:req.portalSettings,canAttend,lastLoginAt:req.memberAccount.lastLoginAt,
      preferences:row.notificationPreferences || {}, whatsappConsent:row.consent,
      plans:state.plans.filter(plan=>plan.active).map(({id,name,months,feePaise,partialEligible})=>({id,name,months,feePaise,partialEligible})),
      partialAllowed:state.settings.partialAllowed,minimumPartialPaise:state.settings.minimumPartialPaise,
    });
  });
  const card=async req=>{
    const {gymId,memberId}=req.member;
    const data=await attendance.cardRecord(gymId,memberId,req.member,'preview');
    return {...data,photo:await photo(gymId,memberId) || data.photo};
  };
  memberApi.get('/:gym/card',async(req,res)=>{
    const {code,...data}=await card(req);
    res.json(data);
  });
  memberApi.get('/:gym/card.pdf',async(req,res)=>res.type('application/pdf').attachment('membership-card.pdf').send(await cardPdf(await card(req))));
  memberApi.get('/:gym/attendance',async(req,res)=>{
    const {gymId,memberId,gym}=req.member, today=todayInIndia(now());
    const month=parse(z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])$/),req.query.month || today.slice(0,7));
    const start=month+'-01', after=new Date(Date.UTC(+month.slice(0,4),+month.slice(5),1)).toISOString().slice(0,10);
    const config=await attendance.settings(gymId);
    if(!entitled(gym,'attendance')||!config.enabled) fail('Attendance is unavailable.',403);
    const filter={gymId,memberId,checkIn:{$gte:cutoffAt(start,'00:00'),$lt:cutoffAt(after,'00:00')}};
    const fields={checkIn:1,checkOut:1,durationSeconds:1,status:1,automatic:1,exitMethod:1};
    const [rows,open,firstDays,verified]=await Promise.all([
      visits.find(filter,{projection:fields}).sort({checkIn:-1}).limit(250).toArray(),
      visits.findOne({gymId,memberId,status:'Open'},{projection:fields}),
      visits.aggregate([{$match:{gymId,memberId}},{$group:{_id:{$dateToString:{format:'%Y-%m-%d',date:'$checkIn',timezone:'Asia/Kolkata'}}}},{$sort:{_id:1}}]).toArray(),
      visits.aggregate([{$match:{...filter,status:'Closed',automatic:{$ne:true},exitMethod:{$ne:'bulk'},durationSeconds:{$type:'number'}}},{$group:{_id:null,average:{$avg:'$durationSeconds'}}}]).next(),
    ]);
    const days=firstDays.map(row=>row._id), attended=days.filter(date=>date.startsWith(month));
    const total=await visits.countDocuments(filter);
    res.json({rows,open,month,attended,total,self:config.self,verifiedAverage:verified?.average ?? null,streak:streak(days,today)});
  });
  async function request(actor,type,target,detail) {
    const query={gymId:actor.gymId,memberId:actor.memberId,type,target,status:'Pending'};
    await insertOnce(c.portalRequests,query,{detail,createdAt:now(),updatedAt:now()});
    return {status:'Pending'};
  }
  memberApi.post('/:gym/attendance/correction',async(req,res)=>{
    const input=parse(z.strictObject({session:id,reason:z.string().trim().min(5).max(300)}),req.body);
    const {gymId,memberId,gym}=req.member;
    if(!entitled(gym,'attendance') || !(await attendance.settings(gymId)).enabled) fail('Attendance is unavailable.',403);
    if(!await visits.findOne({_id:oid(input.session),gymId,memberId,status:'Closed'})) fail('Completed visit not found.',404);
    res.json(await request(req.member,'Attendance correction',input.session,input.reason));
  });
  memberApi.get('/:gym/receipts/:id.pdf',async(req,res)=>{
    const {gymId,memberId}=req.member;
    const state=await store.load(gymId,async fetch=>fetch('payments',{key:req.params.id,'data.memberId':memberId}));
    const row=state.payments[0];
    if(!row?.verifiedAt || !row.receiptFacts) fail('Receipt not found.',404);
    const {receipt,buffer}=await phase3.receipts.materialize(gymId,state,row,{attach:true});
    res.type('application/pdf').set('Content-Disposition',(req.query.download==='1'?'attachment':'inline')+'; filename="'+receipt.number+'.pdf"').send(buffer);
  });
  memberApi.get('/:gym/receipts',async(req,res)=>{
    const {gymId,memberId}=req.member;
    const state=await store.load(gymId,memberHistory(memberId));
    const result=[];
    for(const payment of state.payments.filter(row=>row.verifiedAt && row.receiptFacts).slice(-100).reverse()){
      const receipt=await phase3.receipts.materialize(gymId,state,payment);
      result.push({...paymentPublic(payment),number:receipt.number});
    }
    res.json(result);
  });
  function deposit(term,state) {
    if(!term.partialEligible || term.groupId || !state.settings.partialAllowed || state.settings.activationPolicy==='full')return 0;
    const amount=state.settings.minimumPartialPaise-term.paidPaise;
    return amount>0 && amount<term.duePaise ? amount : 0;
  }
  async function payable(req,termId) {
    const {gymId,memberId}=req.member;
    const state=await store.load(gymId,memberHistory(memberId));
    const term=state.memberships.find(row=>row.id===termId);
    if(!term || term.cancelledAt || term.trial) fail('Payable membership not found.',404);
    const resolved=termView(term,state,todayInIndia(now()));
    return {...resolved,depositPaise:deposit(resolved,state)};
  }
  memberApi.get('/:gym/payment-options/:id',async(req,res)=>{
    const term=await payable(req,req.params.id);
    const choice=parse(paymentChoice,req.query.choice), amountPaise=choice==='deposit'?term.depositPaise:term.duePaise;
    const {gymId,gym}=req.member, permitted=entitled(gym,'payments');
    const [upi,razor]=permitted ? await Promise.all(['upi','razorpay'].map(provider=>phase3.registry.internal(gymId,provider))) : [];
    const config=upi?.enabled && amountPaise>0 && upi.config;
    const uri=config && 'upi://pay?'+new URLSearchParams({pa:config.upiId,pn:config.accountName,cu:'INR',am:(amountPaise/100).toFixed(2)}).toString().replaceAll('+','%20');
    res.json({amountPaise, depositPaise:term.depositPaise, upi:uri?{qr:await QRCode.toDataURL(uri,{width:320,margin:4}),payee:config.accountName}:null,
      razorpay:Boolean(razor?.enabled && amountPaise && !term.groupId), simulated:razor?.config.adapter==='mock'});
  });
  memberApi.post('/:gym/payments/upi',async(req,res)=>{
    const {gymId,memberId,gym}=req.member;
    const input=parse(z.strictObject({membershipId:id,reference:z.string().trim().min(5).max(120),requestId:key,choice:paymentChoice}),req.body);
    if(!entitled(gym,'payments') || !(await phase3.registry.internal(gymId,'upi'))?.enabled) fail('Direct UPI is unavailable.',403);
    const requestId='portal-upi:'+input.requestId;
    const scope=paymentRecordScope(memberId,{...input,requestId,method:'UPI'});
    const row=await phase7.atomic(gymId,scope,state=>{
      const term=state.memberships.find(row=>row.id===input.membershipId && row.memberId===memberId && !row.trial);
      if(!term) fail('Payable membership not found.',404);
      const prior=state.payments.find(row=>row.requestId===requestId);
      if(prior){
        if(prior.memberId!==memberId || prior.membershipId!==term.id || prior.reference!==input.reference) fail('Payment key was reused.');
        return unchanged(prior);
      }
      if(state.payments.some(row=>row.membershipId===term.id && row.status==='Pending')) fail('A payment is already awaiting verification.');
      const today=todayInIndia(now()), resolved=termView(term,state,today);
      const {choice,...payment}=input;
      const amountPaise=choice==='deposit'?deposit(resolved,state):resolved.duePaise;
      if(!amountPaise) fail('The selected payable amount is no longer available.');
      return recordPayment(state,memberId,{...payment,requestId,amountPaise,method:'UPI',date:today,notes:'Member portal submission'},req.member,now());
    });
    if(row.status==='Pending')await request(req.member,'UPI verification',row.id,'Member-submitted UPI reference awaits ledger verification.');
    res.json(paymentPublic(row));
  });
  memberApi.post('/:gym/payments/razorpay',async(req,res)=>{
    const {gymId,memberId,gym}=req.member;
    const input=parse(z.strictObject({membershipId:id,requestId:key,choice:paymentChoice}),req.body);
    if(!entitled(gym,'payments')) fail('Online payments are unavailable.',403);
    const term=await payable(req,input.membershipId);
    const amountPaise=input.choice==='deposit'?term.depositPaise:term.duePaise;
    if(!amountPaise) fail('The selected payable amount is no longer available.');
    const intent=await phase3.payments.create(gymId,{membershipId:input.membershipId,requestId:'portal-rzp:'+input.requestId,memberId,kind:'link',amountPaise});
    res.json({id:intent._id,link:intent.link,status:intent.status,simulated:intent.simulated});
  });
  memberApi.post('/:gym/payments/razorpay/:id',async(req,res)=>{
    const actor=req.member;
    const intent=await phase3.c.intents.findOne({_id:req.params.id,gymId:actor.gymId,memberId:actor.memberId,requestId:/^portal-rzp:/});
    if(!intent || !entitled(actor.gym,'payments')) fail('Payment request not found.',404);
    const {simulate}=parse(z.strictObject({simulate:z.boolean()}),req.body);
    res.json(await phase3.payments.reconcile(actor.gymId,intent._id,simulate ? {status:'captured',amount:intent.amountPaise}:undefined));
  });
  async function couponQuote(gymId,memberId,code,term,today) {
    const offer=await p7.coupons.findOne({gymId,code});
    const reduction=discount(offer,term,today,true);
    const [count,mine]=await Promise.all([p7.couponRedemptions.countDocuments({gymId,code}),p7.couponRedemptions.countDocuments({gymId,code,memberId})]);
    if(count>=offer.maxUses || mine>=offer.perMember) fail('Coupon usage limit reached.');
    return reduction;
  }
  async function quote(req,input,requestId=randomUUID()) {
    allowed(req,'renewal');
    const {gymId,memberId}=req.member;
    const state=await workspace(gymId,memberId), today=todayInIndia(now());
    const existing=state.memberships.find(row=>row.requestId===requestId);
    if(!existing && state.memberships.some(row=>!row.cancelledAt && !row.trial && row.startsOn>today)) fail('A future membership is already scheduled.');
    if(state.memberships.some(row=>row.freeze)) fail('Resolve your membership freeze before renewing.');
    const current={planId:input.planId,joiningDate:today,requestId};
    const term=renew(state,memberId,current,req.member,now()).value;
    const discountPaise=input.coupon ? await couponQuote(gymId,memberId,input.coupon,term,today) : 0;
    return {startsOn:term.startsOn,expiresOn:term.expiresOn,totalPaise:term.totalPaise-discountPaise,discountPaise,
      partialEligible:term.partialEligible && state.settings.partialAllowed && state.settings.activationPolicy!=='full',
      minimumPartialPaise:state.settings.minimumPartialPaise};
  }
  memberApi.post('/:gym/renew/preview',async(req,res)=>res.json(await quote(req,parse(renewalInput,req.body))));
  memberApi.post('/:gym/renew',async(req,res)=>{
    allowed(req,'renewal');
    const input=parse(renewalInput.extend({requestId:key,startsOn:day,expiresOn:day,totalPaise:z.int().min(0)}),req.body);
    const {gymId,memberId}=req.member;
    const requestId='portal-renew:'+input.requestId;
    const prior=(await store.load(gymId,memberHistory(memberId))).memberships.find(row=>row.requestId===requestId);
    if(prior){
      if(prior.planId!==input.planId || prior.totalPaise!==input.totalPaise || (prior.discountSource || '')!==input.coupon) fail('Renewal key was reused.');
      return res.json(termPublic(prior));
    }
    const preview=await quote(req,input,requestId);
    if(preview.startsOn!==input.startsOn||preview.expiresOn!==input.expiresOn||preview.totalPaise!==input.totalPaise) fail('Price or dates changed. Preview again.');
    const row=await phase7.membership.renewal(req.member,memberId,{input:{planId:input.planId,joiningDate:todayInIndia(now()),requestId},
      coupon:input.coupon,quote:preview});
    if(row.planId!==input.planId || row.totalPaise!==input.totalPaise || (row.discountSource || '')!==input.coupon)fail('Renewal key was reused.');
    await notify(gymId,memberId,'renewal:'+row.id,'Renewal requested','Your new term follows the gym’s payment and activation policy.','payments');
    res.json(termPublic(row));
  });
  memberApi.get('/:gym/freezes',async(req,res)=>{
    const {gymId,memberId}=req.member;
    const [config,rows]=await Promise.all([p7.freezePolicies.findOne({gymId}),p7.membershipFreezes.find({gymId,memberId}).sort({createdAt:-1}).limit(100).toArray()]);
    res.json({policy:config?.policy || freezeDefaults,rows});
  });
  const freezeInput=z.strictObject({membershipId:id,start:day,end:day,reason:z.enum(reasons)});
  memberApi.post('/:gym/freezes/preview',async(req,res)=>{
    allowed(req,'freeze');
    const input=parse(freezeInput,req.body), {gymId,memberId}=req.member;
    const state=await store.load(gymId,memberHistory(memberId)), today=todayInIndia(now());
    const term=state.memberships.find(term=>term.id===input.membershipId);
    const rule=(await p7.freezePolicies.findOne({gymId}))?.policy || freezeDefaults;
    const previous=await p7.membershipFreezes.find({gymId,memberId,membershipId:input.membershipId,status:{$in:['Requested','Approved','Resumed']}}).toArray();
    const days=difference(input.start,input.end)+1, remaining=rule.totalDays-previous.reduce((sum,row)=>sum+row.actualDays,0);
    if(!term || term.groupId || term.trial || !rule.enabled || termView(term,state,today).status!=='Active' ||
      input.start<today || input.start>term.expiresOn || days<rule.minDays || days>rule.maxDays || days>remaining ||
      previous.length>=rule.maxFreezes || previous.some(row=>row.status!=='Resumed') ||
      (rule.plans.length && !rule.plans.includes(term.planId)) || !rule.reasons.includes(input.reason)) fail('This membership or freeze period is not eligible.');
    res.json({days,remaining:remaining-days,expectedExpiry:shift(term.expiresOn,days),feePaise:rule.feePaise});
  });
  memberApi.post('/:gym/freezes',async(req,res)=>{
    allowed(req,'freeze');
    const input=parse(freezeInput,req.body);
    const row=await phase7.membership.freeze(req.member,{...input,memberId:req.member.memberId});
    res.json(row);
  });
  memberApi.post('/:gym/freezes/:id',async(req,res)=>{
    const action=parse(z.strictObject({action:z.enum(['cancel','resume'])}),req.body).action;
    const {gymId,memberId}=req.member;
    const row=await p7.membershipFreezes.findOne({gymId,memberId,id:req.params.id});
    if(!row) fail('Freeze request not found.',404);
    if(action==='cancel') return res.json(await phase7.membership.freezeAction(req.member,row.id,'cancel'));
    if(row.status!=='Approved'||row.start>todayInIndia(now())) fail('This membership is not currently frozen.');
    res.json(await request(req.member,'Early resume',row.id,'Member requested an early resume.'));
  });
  memberApi.get('/:gym/offers',async(req,res)=>{
    allowed(req,'offers');
    const {gymId,memberId}=req.member, today=todayInIndia(now());
    const state=await workspace(gymId,memberId);
    const rows=await p7.coupons.find({gymId,active:true,renewal:true,newOnly:false,startsOn:{$lte:today},endsOn:{$gte:today}}).limit(100).toArray();
    const result=[];
    for(const row of rows){
      const plans=state.plans.filter(plan=>plan.active && (!row.plans.length || row.plans.includes(plan.id)) && plan.feePaise>=row.minimumPaise);
      if(!plans.length)continue;
      let amount;
      try{amount=await couponQuote(gymId,memberId,row.code,{planId:plans[0].id,totalPaise:plans[0].feePaise},today);}
      catch(error){if(error.status===409)continue;throw error;}
      result.push({code:row.code,name:row.name,description:row.description,kind:row.kind,value:row.value,minimumPaise:row.minimumPaise,
        maxDiscountPaise:row.maxDiscountPaise,endsOn:row.endsOn,plans:plans.map(plan=>plan.name),discountPaise:amount});
    }
    res.json(result);
  });
  memberApi.get('/:gym/referrals',async(req,res)=>{
    allowed(req,'referrals');
    const {gymId,memberId,gym}=req.member;
    const [rule,code,rewards,successful]=await Promise.all([
      p7.referralPrograms.findOne({gymId}),p7.referralCodes.findOne({gymId,memberId}),
      p7.referralRewards.find({gymId,memberId},{projection:{_id:0,perk:1,status:1,createdAt:1,validThrough:1}}).sort({createdAt:-1}).limit(100).toArray(),
      p7.referrals.countDocuments({gymId,referrerId:memberId,status:'Rewarded'}),
    ]);
    const link=code?.code && rule?.policy.enabled && gym.publicSlug ? '/join/'+gym.publicSlug+'?ref='+encodeURIComponent(code.code) : '';
    res.json({program:rule?.policy,code:link?code.code:null,link,successful,rewards,qr:link?await QRCode.toDataURL(auth.origin(req)+link,{width:320,margin:4}):null});
  });
  memberApi.post('/:gym/referrals',async(req,res)=>{
    allowed(req,'referrals');
    const result=await phase7.membership.referralCode(req.member,req.member.memberId);
    res.json({code:result.code});
  });
  memberApi.get('/:gym/training',async(req,res)=>{
    allowed(req,'training');
    const {gymId,memberId}=req.member;
    const [packages,rows]=await Promise.all([
      p7.trainingPackages.find({gymId,memberId},{projection:{_id:0,id:1,trainerId:1,name:1,sessions:1,completed:1,expiresOn:1}}).sort({createdAt:-1}).limit(100).toArray(),
      p7.trainingSessions.find({gymId,memberId},{projection:{_id:0,id:1,packageId:1,trainerId:1,start:1,end:1,status:1}}).sort({start:-1}).limit(150).toArray(),
    ]);
    const trainers=await p7.trainers.find({gymId,staffId:{$in:packages.map(row=>row.trainerId)}},{projection:{_id:0,staffId:1,displayName:1,name:1,profile:1,designation:1,weekdays:1,opensAt:1,closesAt:1}}).toArray();
    res.json({packages,rows,trainers});
  });
  memberApi.get('/:gym/training/:id/slots',async(req,res)=>{
    allowed(req,'training');
    const {gymId,memberId}=req.member;
    const date=parse(day,req.query.date);
    const pack=await p7.trainingPackages.findOne({gymId,memberId,id:req.params.id});
    if(!pack)fail('Training package not found.',404);
    const trainer=await p7.trainers.findOne({gymId,staffId:pack.trainerId});
    if(!trainer || date>pack.expiresOn || date<todayInIndia(now()) ||
      !trainer.weekdays.includes(new Date(date+'T00:00:00Z').getUTCDay()))return res.json([]);
    const start=cutoffAt(date,trainer.opensAt), end=cutoffAt(date,trainer.closesAt);
    const conflicts=await p7.trainingSessions.find({gymId,status:{$in:['Scheduled','Completed']},
      $or:[{trainerId:pack.trainerId},{memberId}],start:{$lt:end},end:{$gt:start}},{projection:{start:1,end:1}}).toArray();
    const slots=[];
    for(let at=+start;at+3600000<=+end;at+=3600000){
      const next=at+3600000;
      if(at>=+now()&&!conflicts.some(row=>+row.start<next&&+row.end>at))slots.push({start:new Date(at),end:new Date(next)});
    }
    res.json(slots);
  });
  memberApi.post('/:gym/training/:id/book',async(req,res)=>{
    allowed(req,'training');
    const result=await phase7.customers.trainingSession(req.member,req.params.id,parse(appointment,req.body));
    await notify(req.member.gymId,req.member.memberId,'training-booked:'+result.id+':'+result.start.toISOString(),'Training scheduled','Your training calendar has been updated.','training');
    res.json({id:result.id,status:result.status,start:result.start,end:result.end});
  });
  memberApi.post('/:gym/training/:id/cancel',async(req,res)=>{
    allowed(req,'training');
    const result=await phase7.customers.trainingAction(req.member,req.params.id,'cancel');
    await notify(req.member.gymId,req.member.memberId,'training-cancelled:'+result.id,'Training cancelled','The selected session was cancelled.','training');
    res.json({id:result.id,status:result.status});
  });
  memberApi.post('/:gym/training/:id/reschedule',async(req,res)=>{
    allowed(req,'training');
    const {gymId,memberId}=req.member;
    const row=await p7.trainingSessions.findOne({gymId,memberId,id:req.params.id,status:'Scheduled',start:{$gt:now()}});
    if(!row)fail('Upcoming session not found.',404);
    const desired=parse(appointment,req.body);
    const result=await phase7.customers.trainingSession(req.member,row.packageId,desired,row.id);
    await notify(req.member.gymId,req.member.memberId,'training-booked:'+result.id+':'+result.start.toISOString(),'Training scheduled','Your training calendar has been updated.','training');
    res.json({id:result.id,status:result.status,start:result.start,end:result.end});
  });
  memberApi.get('/:gym/notifications',async(req,res)=>{allowed(req,'notifications');res.json(await notifications(req.member));});
  memberApi.post('/:gym/notifications/read',async(req,res)=>{
    allowed(req,'notifications');
    const {gymId,memberId}=req.member;
    const {noticeId}=parse(z.strictObject({noticeId:id.optional()}),req.body);
    const rows=(await notifications(req.member)).filter(row=>!row.read && (!noticeId || row.id===noticeId));
    await Promise.all(rows.map(row=>insertOnce(c.portalRead,{gymId,memberId,noticeId:row.id},{readAt:now()})));
    res.json({read:rows.length});
  });
  memberApi.get('/:gym/requests',async(req,res)=>{
    const {gymId,memberId}=req.member;
    res.json(await c.portalRequests.find({gymId,memberId},{projection:{gymId:0,memberId:0}}).sort({createdAt:-1}).limit(100).toArray());
  });
  memberApi.patch('/:gym/preferences',async(req,res)=>{
    const {gymId,memberId}=req.member;
    const input=parse(z.strictObject({email:z.boolean(),whatsapp:z.boolean(),promotional:z.boolean(),offers:z.boolean(),birthday:z.boolean()}),req.body);
    await phase7.atomic(gymId,memberOnly(memberId),async(state,session)=>{
      const row=person(state,memberId), at=now();
      row.notificationPreferences={...input,source:'member portal',updatedAt:at.toISOString()};
      row.consent=input.whatsapp;
      await c.portalConsent.insertOne({gymId,memberId,preferences:input,source:'member portal',at},{session});
      audit(state,req.member,'Member preferences updated',memberId,at);
      return value(true);
    });
    res.json(input);
  });
  memberApi.patch('/:gym/profile',async(req,res)=>{
    allowed(req,'profile');
    const {gymId,memberId}=req.member;
    const {photo:avatar,...fields}=parse(z.strictObject({address:z.string().trim().max(500),emergencyContact:z.string().trim().max(100),
      photo:z.string().max(330000).optional()}),req.body);
    if(avatar!==undefined)logoBuffer(avatar);
    await phase7.atomic(gymId,memberOnly(memberId),async(state,session)=>{
      const row=person(state,memberId);
      Object.assign(row,fields,{updatedAt:now().toISOString()});
      if(avatar!==undefined)await c.portalProfiles.updateOne({gymId,memberId},{$set:{photo:avatar,updatedAt:now()}},{upsert:true,session});
      audit(state,req.member,'Member portal profile updated',memberId,now());
      queueSync(state,now());
      return value(true);
    });
    res.json({saved:true});
  });
  memberApi.post('/:gym/profile/identity',async(req,res)=>{
    allowed(req,'profile');
    const {detail}=parse(z.strictObject({detail:z.string().trim().min(5).max(300)}),req.body);
    res.json(await request(req.member,'Identity review',req.member.memberId,detail));
  });
  memberApi.post('/:gym/password',async(req,res)=>{
    await auth.throttle(req,'portal-password',12);
    const {current,next}=parse(z.strictObject({current:password,next:password}),req.body);
    const account=req.memberAccount, gymId=req.member.gymId;
    if(!await matches(current,account.password)) fail('Current password is incorrect.',403);
    const result=await accounts.updateOne({_id:account._id,gymId,version:account.version,active:true},
      {$set:{password:await hashPassword(next)},$inc:{version:1},$unset:{link:1}});
    if(!result.modifiedCount) fail('Sign in again before changing your password.',401);
    await sessions.deleteMany({gymId,accountId:account._id,version:account.version});
    await auth.logout(req,res);
  });
  memberApi.post('/:gym/logout-others',async(req,res)=>{
    const account=req.memberAccount;
    await sessions.deleteMany({gymId:req.member.gymId,accountId:account._id,_id:{$ne:account.sessionId}});
    res.json({saved:true});
  });
  owner.use(async(req,res,next)=>{
    guard(res);
    if(req.owner.role!=='owner'||!await accessible(req.owner.gym)) fail('Member portal management is unavailable.',403);
    next();
  });
  owner.get('/',async(req,res)=>{
    const {gymId,gym}=req.owner, at=now();
    const [config,total,activated,pending,recent,disabled,requests,freezes]=await Promise.all([
      settings(gymId),accounts.countDocuments({gymId}),accounts.countDocuments({gymId,active:true}),
      accounts.countDocuments({gymId,active:false,'link.expiresAt':{$gt:at}}),
      accounts.countDocuments({gymId,active:true,lastLoginAt:{$gte:new Date(+at-30*86400000)}}),
      accounts.countDocuments({gymId,disabledAt:{$type:'date'}}),
      c.portalRequests.find({gymId,status:'Pending'}).sort({createdAt:-1}).limit(80).toArray(),
      p7.membershipFreezes.find({gymId,status:'Requested'}).sort({createdAt:-1}).limit(80).toArray(),
    ]);
    const ids=[...new Set([...requests,...freezes].map(row=>row.memberId))];
    const state=await store.load(gymId,fetch=>fetch('members',{key:{$in:ids}},{projection:{'data.id':1,'data.name':1}}));
    const names=new Map(state.members.map(row=>[row.id,row.name]));
    res.json({settings:config,path:'/member/login?gym='+gymKey(gym),counts:{total,activated,pending,recent,disabled},
      requests:requests.map(row=>({...row,name:names.get(row.memberId)})),freezes:freezes.map(row=>({...row,name:names.get(row.memberId)}))});
  });
  owner.put('/settings',async(req,res)=>{
    const input=parse(settingsInput,req.body);
    await c.portalSettings.updateOne({_id:req.owner.gymId},{$set:{settings:input,updatedAt:now(),updatedBy:req.owner.id}},{upsert:true});
    res.json({saved:true});
  });
  owner.get('/accounts/:id',async(req,res)=>{
    const row=await accounts.findOne({gymId:req.owner.gymId,memberId:req.params.id});
    res.json({active:Boolean(row?.active),disabled:Boolean(row?.disabledAt),pending:row?.link?.expiresAt>now(),lastLoginAt:row?.lastLoginAt});
  });
  owner.post('/accounts/:id',async(req,res)=>{
    const {gymId,gym}=req.owner, memberId=req.params.id;
    const {action,delivery}=parse(z.strictObject({action:z.enum(['issue','reset','revoke','disable','restore']),delivery:z.enum(['manual','smtp','whatsapp']).default('manual')}),req.body);
    const row=person(await store.load(gymId,memberOnly(memberId)),memberId);
    const filter={gymId,memberId}, account=await accounts.findOne(filter);
    if(action==='revoke'){ await accounts.updateOne(filter,{$unset:{link:1}}); return res.json({revoked:true}); }
    if(action==='disable'){
      const updated=await accounts.findOneAndUpdate(filter,{$set:{active:false,disabledAt:now()},$unset:{link:1},$inc:{version:1}},{returnDocument:'after'});
      if(updated)await sessions.deleteMany({gymId,accountId:updated._id});
      return res.json({disabled:true});
    }
    if(action==='restore'){
      if(!account?.disabledAt)fail('This account is already available.');
      await accounts.updateOne({...filter,disabledAt:account.disabledAt},{$set:{active:Boolean(account.password)},$unset:{disabledAt:1,link:1},$inc:{version:1}});
      return res.json({restored:true});
    }
    if(!(await settings(gymId)).enabled || account?.disabledAt) fail('Enable the portal and restore disabled access before issuing a link.');
    if(action==='reset' && !account?.active)fail('Issue an activation link for a new account.');
    if(action==='issue' && account?.active)fail('Initiate password reset for an activated account.');
    const base=auth.origin(req), token=opaque(), expiresAt=new Date(+now()+30*60000);
    await accounts.updateOne(filter,{$set:{number:row.number.toUpperCase(),link:{hash:digest(token),expiresAt}},
      $setOnInsert:{active:false,version:0,createdAt:now()}},{upsert:true});
    const url=base+'/member/activate?gym='+gymKey(gym)+'#'+token;
    let deliveryStatus='Manual sharing';
    if(delivery!=='manual'){
      try{
        const result=await phase3.notifications.memberInvitation(gymId,memberId,delivery,url,action);
        deliveryStatus=result.simulated?'Simulated delivery':'Accepted by provider';
      }catch(error){
        deliveryStatus=error.status===409||error.status===403 ? error.message : 'Delivery could not be confirmed. Review the provider or share this link manually.';
      }
    }
    await phase3.registry.log(gymId,req.owner,'Member access link '+action,delivery,deliveryStatus);
    res.json({url,expiresAt,deliveryStatus});
  });
  owner.post('/requests/:id',async(req,res)=>{
    const {gymId}=req.owner;
    const {status,reason}=parse(z.strictObject({status:z.enum(['Approved','Rejected']),reason:z.string().trim().min(3).max(300)}),req.body);
    const row=await c.portalRequests.findOne({_id:oid(req.params.id),gymId,status:'Pending'});
    if(!row) fail('Pending request not found.',404);
    const commit=async session=>{
      const result=await c.portalRequests.updateOne({_id:row._id,gymId,status:'Pending'},
        {$set:{status,reason,reviewedBy:req.owner.id,updatedAt:now()}},{session});
      if(!result.modifiedCount)fail('Request already reviewed.');
    };
    if(row.type==='UPI verification'){
      const state=await store.load(gymId,fetch=>fetch('payments',{key:row.target}));
      if(state.payments[0]?.status!==(status==='Approved'?'Verified':'Rejected'))fail('Record the matching payment decision in the owner ledger first.');
    }
    if(status==='Approved' && row.type==='Early resume')await phase7.membership.freezeAction(req.owner,row.target,'resume',reason,commit);
    else await commit();
    await notify(gymId,row.memberId,'request:'+row._id,row.type+' '+status.toLowerCase(),reason,'profile');
    res.json({status});
  });

  async function run(gymId,task,dryRun=true) {
    if(!(await settings(gymId)).enabled)return {skipped:'Member portal disabled'};
    const at=now();
    if(task==='portal-invitations'){
      const query={gymId,'link.expiresAt':{$lte:at}};
      const expired=await accounts.countDocuments(query);
      if(!dryRun)await accounts.updateMany(query,{$unset:{link:1}});
      return {expired};
    }
    if(task==='portal-maintenance'){
      const query={gymId,expiresAt:{$lte:at}};
      const expired=await sessions.countDocuments(query);
      if(!dryRun)await sessions.deleteMany(query);
      return {expired};
    }
    if(!(await settings(gymId)).notifications)return {skipped:'Portal notifications disabled'};
    if(task==='portal-training'){
      const rows=await p7.trainingSessions.find({gymId,status:'Scheduled',start:{$gte:at,$lt:new Date(+at+86400000)}}).limit(200).toArray();
      if(!dryRun)for(const row of rows)await notify(gymId,row.memberId,'training:'+row.id+':'+row.start.toISOString(),'Training session coming up','Open your training schedule for the start time.','training');
      return {eligible:rows.length};
    }
    const rows=await p7.membershipFreezes.find({gymId,status:{$in:['Approved','Rejected','Resumed']},
      $or:[{updatedAt:{$gte:new Date(+at-7*86400000)}},{approvedAt:{$gte:new Date(+at-7*86400000)}}]}).limit(200).toArray();
    if(!dryRun)for(const row of rows)await notify(gymId,row.memberId,'freeze:'+row.id+':'+row.status,'Freeze '+row.status.toLowerCase(),row.reviewReason || 'See the freeze history for your dates.','freeze');
    return {eligible:rows.length};
  }
  return {memberApi,owner,accessible,run};
}
