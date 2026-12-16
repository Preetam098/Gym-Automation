import express from 'express';
import { ObjectId } from 'mongodb';
import { z } from 'zod';
import QRCode from 'qrcode';
import { HttpError } from '../n8n.js';
import { digest, hashPassword, matches } from '../owner/auth.js';
import { parse } from '../owner/domain.js';
import { entitled, requireFeature } from '../phase4/policy.js';
import { renderPdf } from '../phase3/documents.js';
import { apiId, attendanceService, cardPdf, opaque, settingsInput, windowFrom } from './service.js';

const memberKey = z.string().min(1).max(80);
const code = z.string().regex(/^gymcard1_[A-Za-z0-9_-]{43}$/);
const secret = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const passport = z.string().min(14).max(128);
const memberSessionCookie = 'gym_member_attendance';
const portalCookie = 'gym_member_portal';
const inputSchema = z.union([z.strictObject({memberId:memberKey}),z.strictObject({code})]);
const selfKey = z.string().regex(/^[A-Za-z0-9-]{20,95}$/);
const stamp = z.iso.datetime({offset:true});
const csv = value => {
  const text=String(value??'');
  return '"'+(/^[\s]*[=+@|-]/.test(text)?"'"+text:text).replaceAll('"','""')+'"';
};
const pdfOptions = filename=>({'Content-Type':'application/pdf','Content-Disposition':'inline; filename="'+filename+'"'});

export async function createAttendance({db,store,users,key,publicOrigin,staging=false,now}) {
  if (publicOrigin && (new URL(publicOrigin).origin !== publicOrigin || !publicOrigin.startsWith('https://'))) {
    throw new Error('GYM_PUBLIC_ORIGIN must be an HTTPS origin.');
  }
  const service=await attendanceService({db,store,key,now});
  const {c}=service;
  const owner=express.Router(),publicRoutes=express.Router();
  let notifications;
  const bindNotifications = engine => { notifications=engine; };
  const cookieOptions={httpOnly:true,sameSite:'strict',secure:Boolean(publicOrigin)||!staging,path:'/api/attendance-public'};
  const origin=req=>{
    if(publicOrigin)return publicOrigin;
    const host=req.get('host')||'';
    if(staging&&/^(localhost|127\.0\.0\.1)(:\d{1,5})?$/.test(host))return 'http://'+host;
    throw new HttpError(409,'Set an approved HTTPS origin for member links.');
  };
  const optionsFor=req=>req.memberPortal ? {...cookieOptions,path:'/api'} : cookieOptions;
  const cookieFor=req=>req.memberPortal ? portalCookie : memberSessionCookie;
  const cookieToken=(req,name)=>(req.headers.cookie||'').split(/;\s*/).find(row=>row.startsWith(name+'='))?.slice(name.length+1);
  const publicGymKey=gym=>gym.publicSlug||String(gym._id);
  const throttle=async(req,scope,cap)=>{
    const at=service.now(), bucket=Math.floor(+at/900000);
    const _id=digest(JSON.stringify([scope,req.ip,bucket]));
    const tracker=await c.limits.findOneAndUpdate({_id},{$inc:{count:1},$setOnInsert:{expiresAt:new Date((bucket+2)*900000)}},
      {upsert:true,returnDocument:'after'});
    if(tracker.count>cap)throw new HttpError(429,'Too many attendance requests. Try again in 15 minutes.');
  };
  async function identify(gymKey){
    const value=parse(selfKey,gymKey);
    const gyms=db.collection('gyms');
    const gym=/^[a-f0-9]{24}$/.test(value)?await gyms.findOne({_id:apiId(value)}):await gyms.findOne({publicSlug:value});
    if(!gym)throw new HttpError(404,'Member self check-in unavailable.');
    return service.context(gym._id,'self');
  }
  function visitor(state,memberId){
    return state.members.find(row=>row.id===memberId&&!row.archivedAt&&!row.frozenAt);
  }
  async function authenticate(req,Gym) {
    const match=cookieToken(req,cookieFor(req)) || (!req.memberPortal && cookieToken(req,portalCookie));
    const gymId=Gym.gym._id;
    const session=secret.safeParse(match).success&&await c.sessions.findOne({_id:digest(match),gymId,expiresAt:{$gt:service.now()}});
    const account=session&&await c.accounts.findOne({_id:session.accountId,gymId,active:true,disabledAt:{$exists:false},version:session.version});
    const member=account && (Gym.state ? visitor(Gym.state,account.memberId) :
      visitor(await store.load(gymId,fetch=>fetch('members',{key:account.memberId})), account.memberId));
    if(!account||!member)throw new HttpError(401,'Sign in with your membership ID.');
    return { ...account, sessionId:session._id };
  }

  publicRoutes.use(express.json({limit:'8kb'}),(req,res,next)=>{
    res.set({'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY'});
    if(req.method!=='GET'&&req.get('X-Gym-Attendance')!=='1')throw new HttpError(403,'Open the attendance page to continue.');
    next();
  });
  publicRoutes.get('/:gym',async(req,res)=>{
    const Gym=await identify(req.params.gym);
    let signedIn=false;
    try{await authenticate(req,Gym);signedIn=true;}
    catch(error){if(error.status!==401)throw error;}
    res.json({gymName:Gym.state.settings.name||Gym.gym.name,signedIn});
  });
  const activate=async(req,res)=>{
    await throttle(req,'activate',14);
    const Gym=req.memberPortal || await identify(req.params.gym);
    const gymId=Gym.gym._id;
    const {token,password,confirmation}=parse(z.strictObject({token:secret,password:passport,confirmation:passport}),req.body);
    if(password!==confirmation)throw new HttpError(400,'Passwords must match.');
    const filter={gymId:Gym.gym._id,disabledAt:{$exists:false},'link.hash':digest(token),'link.expiresAt':{$gt:service.now()}};
    const account=await c.accounts.findOne(filter);
    const member=account && (Gym.state ? visitor(Gym.state,account.memberId) :
      visitor(await store.load(gymId,fetch=>fetch('members',{key:account.memberId})), account.memberId));
    if(!account||!member)throw new HttpError(400,'Invalid, expired or already used activation link.');
    const hashed=await hashPassword(password);
    const updated=await c.accounts.findOneAndUpdate({...filter,_id:account._id,'link.expiresAt':{$gt:service.now()}},
      {$set:{password:hashed,active:true},$unset:{link:1},$inc:{version:1}},{returnDocument:'after'});
    if(!updated)throw new HttpError(400,'Invalid, expired or already used activation link.');
    await c.sessions.deleteMany({gymId:Gym.gym._id,accountId:account._id,version:{$ne:updated.version}});
    res.status(204).end();
  };
  const login=async(req,res)=>{
    await throttle(req,'login',16);
    const Gym=req.memberPortal || await identify(req.params.gym);
    const {number,password}=parse(z.strictObject({number:z.string().trim().min(1).max(50),password:passport}),req.body);
    const gymId=Gym.gym._id;
    const account=await c.accounts.findOne({gymId,number:number.toUpperCase(),active:true,disabledAt:{$exists:false}});
    if(!await matches(password,account?.password)||!account||!visitor(Gym.state || await store.load(gymId,fetch=>fetch('members',{key:account.memberId})),account.memberId)) {
      throw new HttpError(401,'Member sign-in failed.');
    }
    const prior=cookieToken(req,cookieFor(req));
    if(secret.safeParse(prior).success) await c.sessions.deleteOne({_id:digest(prior)});
    await c.accounts.updateOne({_id:account._id},{$set:{lastLoginAt:service.now()}});
    const token=opaque(), maxAge=4*60*60_000;
    await c.sessions.insertOne({_id:digest(token),gymId,accountId:account._id,version:account.version,
      expiresAt:new Date(+service.now()+maxAge)});
    res.cookie(cookieFor(req),token,{...optionsFor(req),maxAge}).json({signedIn:true});
  };
  const logout=async(req,res)=>{
    const token=cookieToken(req,cookieFor(req));
    if(secret.safeParse(token).success) await c.sessions.deleteOne({_id:digest(token)});
    if(!req.memberPortal){
      const other=cookieToken(req,portalCookie);
      if(secret.safeParse(other).success)await c.sessions.deleteOne({_id:digest(other)});
      res.clearCookie(portalCookie,{...cookieOptions,path:'/api'});
    }
    res.clearCookie(cookieFor(req),optionsFor(req)).status(204).end();
  };
  publicRoutes.post('/:gym/activate',activate);
  publicRoutes.post('/:gym/login',login);
  publicRoutes.post('/:gym/logout',logout);
  publicRoutes.post('/:gym/visit',async(req,res)=>{
    await throttle(req,'visit',35);
    const Gym=await identify(req.params.gym);
    const account=await authenticate(req,Gym);
    const {challenge,action}=parse(z.strictObject({challenge:secret,action:z.enum(['in','out'])}),req.body);
    const gymId=Gym.gym._id, challengeId=digest(challenge);
    const actor={id:String(account._id),role:'member'};
    const before=async at=>{
      const active=await c.challenges.findOne({_id:challengeId,gymId,expiresAt:{$gt:at}});
      if(!active)return false;
      try{
        await c.used.insertOne({_id:digest(challengeId+':'+account._id),gymId,accountId:account._id,expiresAt:active.expiresAt});
        return true;
      } catch(error){if(error.code===11000)return false;throw error;}
    };
    await service.visit(gymId,{memberId:account.memberId},actor,'self',action,{before});
    res.json({status:action==='in'?'Checked in':'Checked out'});
  });

  async function available(actor){
    if(!entitled(actor.gym,'attendance'))return false;
    if(actor.role==='owner')return true;
    const settings=await service.settings(actor.gymId);
    return settings.enabled&&settings.staff.includes(actor.id);
  }
  owner.use(async(req,res,next)=>{
    res.set('Cache-Control','no-store');
    if(!await available(req.owner))throw new HttpError(403,'Attendance permission or entitlement required.');
    next();
  });
  const ownerOnly=(req,_res,next)=>{
    if(req.owner.role!=='owner')throw new HttpError(403,'Gym owner permission required.');
    next();
  };
  owner.get('/settings',async(req,res)=>{
    const config=await service.settings(req.owner.gymId);
    if(req.owner.role!=='owner')return res.json({enabled:config.enabled,manual:config.manual,qr:config.qr,mode:config.mode});
    const staff=await users.find({gymId:req.owner.gymId,role:'staff',disabledAt:null},{projection:{email:1}}).limit(1000).toArray();
    res.json({...config,staffAccounts:staff});
  });
  owner.put('/settings',ownerOnly,async(req,res)=>{
    const input=parse(settingsInput,req.body),gymId=req.owner.gymId;
    const target=[...new Set(input.staff)].map(apiId);
    if(await users.countDocuments({_id:{$in:target},gymId,role:'staff',disabledAt:null})!==target.length) {
      throw new HttpError(409,'Choose active staff from this gym.');
    }
    await c.config.updateOne({_id:gymId},{$set:{...input,staff:target.map(String),thresholds:input.thresholds.sort((a,b)=>a-b),
      updatedAt:service.now()}},{upsert:true});
    res.json({saved:true});
  });
  owner.get('/overview',async(req,res)=>res.json(await service.overview(req.owner.gymId,req.owner)));
  owner.get('/live',async(req,res)=>res.json(await service.live(req.owner.gymId,req.owner)));
  owner.get('/members',async(req,res)=>res.json(await service.search(req.owner.gymId,req.owner,String(req.query.q||''))));
  owner.get('/history',async(req,res)=>res.json(await service.history(req.owner.gymId,req.owner,req.query)));
  owner.get('/history/:id/corrections',ownerOnly,async(req,res)=>{
    await service.context(req.owner.gymId);
    res.json(await c.corrections.find({gymId:req.owner.gymId,sessionId:apiId(req.params.id)}).sort({at:-1}).limit(100).toArray());
  });
  owner.post('/inspect',async(req,res)=>res.json(await service.inspect(req.owner.gymId,parse(inputSchema,req.body),req.owner)));
  owner.post('/visit/:action',async(req,res)=>{
    const action=parse(z.enum(['in','out']),req.params.action);
    const input=parse(inputSchema,req.body);
    res.json(await service.visit(req.owner.gymId,input,req.owner,input.code?'qr':'manual',action));
  });
  owner.post('/bulk',ownerOnly,async(req,res)=>{
    const ids=parse(z.array(z.string()).min(1).max(200),req.body);
    res.json(await service.bulk(req.owner.gymId,[...new Set(ids)].map(apiId),req.owner));
  });
  owner.post('/history/:id/corrections',ownerOnly,async(req,res)=>{
    const input=parse(z.strictObject({checkIn:stamp,checkOut:stamp,reason:z.string().trim().min(5).max(300)}),req.body);
    res.json(await service.correct(req.owner.gymId,apiId(req.params.id),input,req.owner));
  });
  owner.get('/inactive',ownerOnly,async(req,res)=>{
    const rows=await service.inactive(req.owner.gymId);
    const phase3=notifications;
    const statuses=phase3?await phase3.jobStates(req.owner.gymId,'inactive'):new Map();
    res.json(rows.map(row=>{
      const delivery=statuses.get(digest(JSON.stringify([req.owner.gymId,row.memberId,row.anchor,row.threshold])));
      return delivery?{...row,followup:delivery.status,followupAt:delivery.at}:row;
    }));
  });
  owner.post('/inactive/run',ownerOnly,async(req,res)=>{
    const {dryRun}=parse(z.strictObject({dryRun:z.boolean()}),req.body);
    res.json(await service.jobs(req.owner.gymId,'attendance-inactive',dryRun,notifications));
  });

  async function getStats(req){
    const {state}=await service.context(req.owner.gymId);
    const range=windowFrom(req.query,service.now());
    const stats=await service.analytics(req.owner.gymId,range);
    const inactive=(await service.inactive(req.owner.gymId)).length;
    return {stats:{...stats,inactive},range,state};
  }
  owner.get('/analytics',ownerOnly,async(req,res)=>{const {stats,range}=await getStats(req);res.json({stats,range});});
  owner.get('/analytics.csv',ownerOnly,async(req,res)=>{
    const {stats}=await getStats(req);
    const headings=['Date (IST)','Visits','Unique visitors'];
    const rows=stats.daily.map(row=>[row._id,row.visits,row.unique]);
    const summary=[['Unique visitors',stats.unique],['Check-ins',stats.checkIns],['Check-outs',stats.checkOuts],
      ['Average verified duration (seconds)',stats.averageSeconds],['Peak hour',stats.peak],['Inactive now',stats.inactive],
      ['First-time',stats.firstTime],['Returning',stats.returning]];
    const content=[headings,...rows,[],['Summary','Value'],...summary].map(row=>row.map(csv).join(',')).join('\r\n');
    res.type('text/csv').attachment('attendance.csv').send(content);
  });
  owner.get('/analytics.pdf',ownerOnly,async(req,res)=>{
    const {stats,range,state}=await getStats(req);
    const lines=[['Date range (IST)',range.from+' to '+range.to],['Unique visitors',stats.unique],['Total visits',stats.checkIns],
      ['Check-outs',stats.checkOuts],['Peak attendance hour',stats.peak],['Average verified minutes',stats.averageSeconds===null?'Unavailable':Math.round(stats.averageSeconds/60)],
      ['First-time visitors',stats.firstTime],['Returning visitors',stats.returning],['Inactive now',stats.inactive],
      ...stats.daily.map(row=>[row._id,row.visits+' visits · '+row.unique+' distinct visitors'])];
    res.set(pdfOptions('attendance.pdf')).send(await renderPdf('Attendance analytics',state.settings,lines));
  });
  owner.post('/cards/:memberId',ownerOnly,async(req,res)=>{
    const {action,photo}=parse(z.strictObject({action:z.enum(['preview','rotate','revoke']),photo:z.string().max(370000).optional()}),req.body);
    res.json(await service.cardRecord(req.owner.gymId,parse(memberKey,req.params.memberId),req.owner,action,photo));
  });
  owner.get('/cards/:memberId/pdf',ownerOnly,async(req,res)=>{
    const card=await service.cardRecord(req.owner.gymId,parse(memberKey,req.params.memberId),req.owner,'preview');
    res.set(pdfOptions('membership-card.pdf')).send(await cardPdf(card));
  });
  owner.post('/cards/:memberId/send',ownerOnly,async(req,res)=>{
    if(!notifications)throw new HttpError(409,'Notification engine unavailable.');
    const card=await service.cardRecord(req.owner.gymId,parse(memberKey,req.params.memberId),req.owner,'preview');
    if(!card.code)throw new HttpError(409,'Regenerate the revoked QR before sending.');
    const result=await notifications.queueCard(req.owner.gymId,card,digest(card.code),service.now());
    if(!result)throw new HttpError(409,'No eligible enabled channel, or this card was already queued.');
    res.status(202).json({queued:result});
  });
  owner.post('/self/challenge',async(req,res)=>{
    const {config,gym}=await service.context(req.owner.gymId,'self');
    service.access(config,req.owner);
    const root=origin(req);
    const at=service.now(),token=opaque(),expiresAt=new Date(+at+90_000);
    await c.challenges.insertOne({_id:digest(token),gymId:gym._id,expiresAt,issuedBy:req.owner.id});
    const url=root+'/attendance/'+publicGymKey(gym)+'#'+token;
    res.json({qr:await QRCode.toDataURL(url,{width:350,margin:4}),expiresAt});
  });
  owner.post('/self/accounts/:memberId',ownerOnly,async(req,res)=>{
    const {action}=parse(z.strictObject({action:z.enum(['issue','disable'])}),req.body);
    const {gym,state}=await service.context(req.owner.gymId,'self');
    const member=visitor(state,parse(memberKey,req.params.memberId));
    if(!member)throw new HttpError(404,'Active member record not found.');
    const query={gymId:gym._id,memberId:member.id};
    if(action==='disable'){
      const account=await c.accounts.findOneAndUpdate(query,{$set:{active:false},$unset:{link:1},$inc:{version:1}},{returnDocument:'after'});
      if(account)await c.sessions.deleteMany({gymId:gym._id,accountId:account._id});
      return res.json({disabled:true});
    }
    if(await c.accounts.findOne({...query,disabledAt:{$exists:true}}))throw new HttpError(409,'Restore the member account in Member Portal settings first.');
    const base=origin(req), token=opaque(),expiresAt=new Date(+service.now()+30*60_000);
    await c.accounts.updateOne(query,{$set:{number:member.number.toUpperCase(),link:{hash:digest(token),expiresAt}},
      $setOnInsert:{active:false,version:0,createdAt:service.now()}},{upsert:true});
    res.json({url:base+'/attendance/'+publicGymKey(gym)+'#setup='+token,expiresAt});
  });
  const cardDocument=async(gymId,memberId,expected)=>{
    const card=await service.cardRecord(gymId,memberId,{role:'owner',id:'attendance-worker'},'preview');
    return card.code&&digest(card.code)===expected?await cardPdf(card):null;
  };
  return {...service,owner,publicRoutes,available,bindNotifications,cardDocument,memberAuth:{authenticate,activate,login,logout,throttle,origin}};
}
