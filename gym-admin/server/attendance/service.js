import { memberHistory } from '../owner/scopes.js';
import { createHmac, randomBytes } from 'node:crypto';
import { ObjectId } from 'mongodb';
import { z } from 'zod';
import QRCode from 'qrcode';
import PDFDocument from 'pdfkit';
import { HttpError } from '../n8n.js';
import { todayInIndia } from '../lifecycle.js';
import { dateAfter, getMember, parse } from '../owner/domain.js';
import { digest } from '../owner/auth.js';
import { entitled, requireFeature } from '../phase4/policy.js';
import { logoBuffer } from '../owner/registration-assets.js';
import { cutoffAt } from '../phase3/documents.js';

const dayMs = 86_400_000;
const minuteMs = 60_000;
const tz = 'Asia/Kolkata';
export const clock = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
export const apiId = value => {
  if (!/^[a-f0-9]{24}$/i.test(value || '')) throw new HttpError(404, 'Attendance record not found.');
  return new ObjectId(value);
};
export const opaque = () => randomBytes(32).toString('base64url');
export const defaults = {
  enabled:false, qr:true, manual:true, self:false, multiple:true, auto:'off',
  maximumMinutes:180, opening:'05:00', closing:'23:00', warningDays:7, thresholds:[7,15,30],
  followups:false, mode:'confirm', staff:[],
};
export const settingsInput = z.strictObject({
  enabled:z.boolean(), qr:z.boolean(), manual:z.boolean(), self:z.boolean(), multiple:z.boolean(),
  auto:z.enum(['off','maximum','closing']), maximumMinutes:z.int().min(15).max(1440), opening:clock, closing:clock,
  warningDays:z.int().min(0).max(60), thresholds:z.array(z.int().min(1).max(365)).min(1).max(8)
    .refine(list=>new Set(list).size===list.length),
  followups:z.boolean(), mode:z.enum(['confirm','automatic']),
  staff:z.array(z.string().regex(/^[a-f0-9]{24}$/)).max(1000),
}).refine(value=>value.opening!==value.closing,{path:['closing']});

const filters = z.object({
  from:z.iso.date().refine(date=>date>='2000-01-01'&&date<='2099-12-31'),
  to:z.iso.date().refine(date=>date>='2000-01-01'&&date<='2099-12-31'),
});
export function windowFrom(query, now = new Date()) {
  const today=todayInIndia(now);
  const {from,to}=parse(filters,{from:query.from||today,to:query.to||today});
  if(to<from||Date.parse(to)-Date.parse(from)>365*dayMs) throw new HttpError(400,'Select an attendance range of up to 366 days.');
  return {from,to,start:cutoffAt(from,'00:00'),end:cutoffAt(dateAfter(to,1),'00:00')};
}
const visitDayAt = date => todayInIndia(date);
const between = (start,end) => ({$gte:start,$lt:end});
const groupCount = {$sum:1};
const localDate = format => ({$dateToString:{date:'$checkIn',timezone:tz,format}});
const elapsed = (from,to) => Math.max(0,Math.floor((to-from)/1000));
const identity = actor => ({id:actor.id,role:actor.role});
const staleAt = (row,settings) => {
  if(settings.auto==='closing'){
    const first=cutoffAt(visitDayAt(row.checkIn),settings.closing);
    return first>row.checkIn?first:cutoffAt(dateAfter(visitDayAt(row.checkIn),1),settings.closing);
  }
  return new Date(+row.checkIn+settings.maximumMinutes*minuteMs);
};
const memberView = (state, person, now) => {
  const row=getMember(state,person,todayInIndia(now));
  const term=row.membership;
  const frozen=Boolean(person.frozenAt||term?.frozenAt);
  return {
    memberId:person.id, name:person.name, number:person.number,
    membershipId:term?.id, plan:term?.planName||'—', startsOn:term?.startsOn, expiresOn:term?.expiresOn,
    status:person.archivedAt?'Archived':frozen?'Frozen':term?.status||'No membership',
    remaining:term?Math.round((Date.parse(term.expiresOn)-Date.parse(todayInIndia(now)))/dayMs):null,
    eligible:Boolean(!person.archivedAt&&!frozen&&term?.trialAttendance!==false&&['Active','Trial'].includes(term?.status)),
  };
};

export async function attendanceService({db,store,key, now = () => new Date()}) {
  if(!key||Buffer.from(key,'base64').length!==32) throw Error('Attendance requires a 32-byte integration key.');
  const sign=(scope,message)=>createHmac('sha256',Buffer.from(key,'base64')).update(scope+'\0'+message).digest('base64url');
  const c=Object.fromEntries(Object.entries({
    visits:'attendanceSessions', attempts:'attendanceEvents', cards:'memberQrCredentials', corrections:'attendanceCorrections',
    config:'attendanceSettings', accounts:'attendanceMemberAccounts', sessions:'memberAccessSessions',
    challenges:'attendanceChallenges', used:'attendanceChallengeUses', limits:'attendanceRequestLimits', inactivity:'inactivityEvents',
  }).map(([key,name])=>[key,db.collection(name)]));
  await Promise.all([
    c.visits.createIndex({gymId:1,memberId:1},{unique:true,partialFilterExpression:{status:'Open'},name:'one_open_visit'}),
    c.visits.createIndex({gymId:1,memberId:1,singleDay:1},{unique:true,partialFilterExpression:{singleDay:{$type:'string'}},name:'one_restricted_day'}),
    c.visits.createIndex({gymId:1,memberId:1,checkIn:-1}),
    c.visits.createIndex({gymId:1,checkIn:-1}),
    c.visits.createIndex({gymId:1,checkOut:-1}),
    c.visits.createIndex({gymId:1,status:1,checkIn:1}),
    c.cards.createIndex({gymId:1,memberId:1},{unique:true}),
    c.cards.createIndex({gymId:1,tokenHash:1},{unique:true,partialFilterExpression:{tokenHash:{$type:'string'}}}),
    c.corrections.createIndex({gymId:1,sessionId:1,at:-1}),
    c.attempts.createIndex({gymId:1,at:-1}),
    c.accounts.createIndex({gymId:1,memberId:1},{unique:true}),
    c.accounts.createIndex({gymId:1,number:1},{unique:true}),
    c.sessions.createIndex({gymId:1,accountId:1}),
    c.inactivity.createIndex({gymId:1,firstDue:1}),
    c.inactivity.createIndex({gymId:1,memberId:1,detectedAt:-1}),
    ...[c.sessions,c.challenges,c.used,c.limits].map(col=>col.createIndex({expiresAt:1},{expireAfterSeconds:0})),
  ]);

  async function settings(gymId){
    const row=await c.config.findOne({_id:gymId},{projection:{_id:0,updatedAt:0}});
    return Object.fromEntries(Object.entries(defaults).map(([name,fallback])=>[name,row?.[name]??fallback]));
  }
  async function context(gymId, mode, includeState = true) {
    const gym=await store.gym(gymId);
    if(!gym) throw new HttpError(404,'Attendance workspace unavailable.');
    requireFeature(gym,'attendance');
    const config=await settings(gymId);
    if(!config.enabled||mode&&!config[mode]) throw new HttpError(409,'This attendance method is disabled.');
    return {gym,config,state:includeState ? await store.load(gymId) : undefined};
  }
  function access(config,actor) {
    if(actor.role!=='owner' && !config.staff.includes(actor.id)) throw new HttpError(403,'Attendance permission required.');
  }
  async function person(gymId, input, state) {
    if(!input.code) {
      const found=state.members.find(row=>row.id===input.memberId);
      if(!found) throw new HttpError(404,'Member not found.');
      return found;
    }
    const hash=digest(input.code);
    const card=await c.cards.findOne({gymId,tokenHash:hash,revokedAt:{$exists:false}});
    const found=card&&state.members.find(row=>row.id===card.memberId);
    if(!found) throw new HttpError(404,'Invalid or revoked membership QR.');
    return found;
  }
  async function visitMember(gymId, input) {
    let id = input.memberId;
    if (input.code) {
      const card = await c.cards.findOne({ gymId, tokenHash: digest(input.code), revokedAt: { $exists: false } });
      if (!card) throw new HttpError(404, 'Invalid or revoked membership QR.');
      id = card.memberId;
    }
    const state = await store.load(gymId, memberHistory(id));
    const member = state.members.find(row => row.id === id);
    if (!member) throw new HttpError(404, input.code ? 'Invalid or revoked membership QR.' : 'Member not found.');
    return { state, member };
  }
  async function inspect(gymId,input,actor) {
    const {config}=await context(gymId,input.code?'qr':'manual',false);
    access(config,actor);
    const {state,member}=await visitMember(gymId,input);
    const [open,card]=await Promise.all([
      c.visits.findOne({gymId,memberId:member.id,status:'Open'}),
      c.cards.findOne({gymId,memberId:member.id},{projection:{photo:1}}),
    ]);
    const data=memberView(state,member,now());
    return {...data, photo:card?.photo, open:Boolean(open), sessionId:open?String(open._id):undefined,
      warning:data.eligible&&data.remaining<=config.warningDays, mode:config.mode};
  }
  async function deny(gymId,memberId,status,actor,at) {
    await c.attempts.insertOne({gymId,memberId,kind:'Rejected check-in',status,recordedBy:identity(actor),at});
  }
  async function visit(gymId,input,actor,method,action, options = {}) {
    const {config}=await context(gymId,action==='out'&&method!=='self'?undefined:method,false);
    if(method!=='self') access(config,actor);
    const at=now();
    if(options.before&&!await options.before(at)) throw new HttpError(409,'This gym QR has expired or was already used.');
    const {state,member}=await visitMember(gymId,input);
    const data=memberView(state,member,at);
    const filter={gymId,memberId:member.id,status:'Open'};
    if(action==='out') {
      const open=await c.visits.findOne(filter);
      if(!open) throw new HttpError(409,'No open attendance session.');
      return close(open,at,actor,method);
    }
    if(!data.eligible) {
      await deny(gymId,member.id,data.status,actor,at);
      throw new HttpError(409,'Check-in blocked: '+data.status+'.');
    }
    const day=visitDayAt(at);
    if(!config.multiple&&await c.visits.findOne({gymId,memberId:member.id,day})) throw new HttpError(409,'This member already visited today.');
    const record={gymId,memberId:member.id,membershipId:data.membershipId,day,checkIn:at,checkOut:null,status:'Open',
      entryMethod:method,recordedBy:identity(actor),automatic:false,createdAt:at,updatedAt:at,revision:0,
      ...(!config.multiple?{singleDay:day}:{})};
    try { await c.visits.insertOne(record); }
    catch(error) {
      if(error.code===11000) throw new HttpError(409,error.keyPattern?.singleDay?'This member already visited today.':'Member is already checked in.');
      throw error;
    }
    return {id:String(record._id),member:data, at,status:'Open'};
  }

  async function close(row,at,actor,method) {
    const effective=new Date(Math.max(+row.checkIn,+at));
    const saved=await c.visits.findOneAndUpdate({_id:row._id,gymId:row.gymId,status:'Open',revision:row.revision},
      {$set:{checkOut:effective,status:'Closed',exitMethod:method,checkedOutBy:identity(actor),
        durationSeconds:elapsed(row.checkIn,effective),automatic:method==='automatic',updatedAt:now()},$inc:{revision:1}},
      {returnDocument:'after'});
    if(!saved) throw new HttpError(409,'Attendance session changed. Refresh and try again.');
    return saved;
  }
  async function bulk(gymId, ids, actor) {
    const {config}=await context(gymId);
    access(config,actor);
    if(actor.role!=='owner') throw new HttpError(403,'Only an owner can approve bulk checkout.');
    const rows=await c.visits.find({gymId,_id:{$in:ids},status:'Open'}).toArray();
    const at=now();
    const outcomes=await Promise.allSettled(rows.map(row=>close(row,at,actor,'bulk')));
    const closed=outcomes.filter(value=>value.status==='fulfilled').length;
    return {closed,skipped:ids.length-closed};
  }
  async function correct(gymId,id,input,actor){
    const {config}=await context(gymId);
    access(config,actor);
    if(actor.role!=='owner') throw new HttpError(403,'Only an owner can correct attendance.');
    const previous=await c.visits.findOne({_id:id,gymId});
    if(!previous) throw new HttpError(404,'Attendance session not found.');
    const at=now(), checkIn=new Date(input.checkIn), checkOut=new Date(input.checkOut);
    if(previous.status!=='Closed'||checkIn>=checkOut||checkOut>at||checkIn>at||checkOut-checkIn>2*dayMs||
      visitDayAt(checkIn)!==previous.day||+at-previous.createdAt>30*dayMs) {
      throw new HttpError(400,'Correct a closed visit from the past 30 days. Keep the original entry date and valid times.');
    }
    const overlap=await c.visits.findOne({_id:{$ne:id},gymId,memberId:previous.memberId,
      checkIn:{$lt:checkOut},$or:[{status:'Open'},{checkOut:{$gt:checkIn}}]});
    if(overlap) throw new HttpError(409,'Correction would overlap another visit.');
    const before={checkIn:previous.checkIn,checkOut:previous.checkOut,automatic:previous.automatic,
      durationSeconds:previous.durationSeconds,exitMethod:previous.exitMethod};
    const after={checkIn,checkOut,automatic:false,durationSeconds:elapsed(checkIn,checkOut),exitMethod:'corrected'};
    const audit={_id:new ObjectId(),gymId,sessionId:id,at,actor:identity(actor),reason:input.reason,before,after,status:'Prepared'};
    await c.corrections.insertOne(audit);
    const changed=await c.visits.updateOne({_id:id,gymId,revision:previous.revision},
      {$set:{...after,updatedAt:at,lastCorrectionId:audit._id},$inc:{revision:1}});
    await c.corrections.updateOne({_id:audit._id,gymId},{$set:{status:changed.matchedCount?'Applied':'Rejected'}});
    if(!changed.matchedCount) throw new HttpError(409,'Attendance changed. Reload before correcting.');
    return {id:String(audit._id)};
  }
  async function cardRecord(gymId,memberId,actor,operation,photo) {
    const self=actor.role==='member' && actor.memberId===memberId && operation==='preview' && photo===undefined;
    const {state,config,gym}=await context(gymId,undefined,!self);
    if(!self) access(config,actor);
    if(!self && actor.role!=='owner') throw new HttpError(403,'Only an owner can manage membership cards.');
    const scoped=state || await store.load(gymId,memberHistory(memberId));
    const member=await person(gymId,{memberId},scoped);
    if(photo!==undefined) logoBuffer(photo);
    const query={gymId,memberId};
    if(operation==='revoke') {
      await c.cards.updateOne(query,{$set:{revokedAt:now()},$unset:{seed:1,tokenHash:1}});
      return {revoked:true};
    }
    const update={updatedAt:now()};
    if(photo!==undefined) update.photo=photo;
    const encode=seed=>'gymcard1_'+sign('attendance-card',gymId+':'+memberId+':'+seed);
    function credential(){
      const seed=opaque();
      return {seed,tokenHash:digest(encode(seed))};
    }
    let card=await c.cards.findOne(query);
    if(!card) {
      try {
        card={...query,...update,...credential(),createdAt:now()};
        await c.cards.insertOne(card);
      } catch(error) {
        if(error.code!==11000) throw error;
        card=await c.cards.findOne(query);
      }
    }
    if(operation==='rotate'||photo!==undefined) {
      card=await c.cards.findOneAndUpdate(query,operation==='rotate'?
        {$set:{...update,...credential()},$unset:{revokedAt:1}}:{$set:update},{returnDocument:'after'});
    }
    const code=card.seed&&!card.revokedAt?encode(card.seed):null;
    const data=memberView(scoped,member,now());
    return {...data, gymName:scoped.settings.name||gym.name, logo:scoped.settings.logo||'',photo:card.photo||'',code,
      qr:code?await QRCode.toDataURL(code,{width:280,margin:4,errorCorrectionLevel:'M'}):null};
  }
  async function live(gymId, actor) {
    const {config,state}=await context(gymId);
    access(config,actor);
    const people=new Map(state.members.map(row=>[row.id,row]));
    const at=now();
    const open=await c.visits.find({gymId,status:'Open'}).sort({checkIn:1}).toArray();
    return open.map(row=>{
      const person=people.get(row.memberId);
      return {...row,person:person?memberView(state,person,at):{},stale:staleAt(row,config)<=at,seconds:elapsed(row.checkIn,at)};
    });
  }
  async function search(gymId,actor,q='') {
    const {state,config}=await context(gymId);
    access(config,actor);
    const term=q.toLowerCase().trim().slice(0,120);
    return state.members.filter(row=>[row.name,row.number,row.phone].some(field=>field?.toLowerCase().includes(term)))
      .slice(0,35).map(person=>memberView(state,person,now()));
  }
  async function history(gymId,actor,query){
    const {config,state}=await context(gymId);
    access(config,actor);
    const range=windowFrom(query,now());
    const cap=String(query.memberId||'').slice(0,80);
    const match={gymId,checkIn:between(range.start,range.end),...(cap?{memberId:cap}:{})};
    if(query.before)match._id={$lt:apiId(query.before)};
    const rows=await c.visits.find(match).sort({_id:-1}).limit(51).toArray();
    const people=new Map(state.members.map(row=>[row.id,{name:row.name,number:row.number}]));
    return {rows:rows.slice(0,50).map(row=>({...row,person:people.get(row.memberId)})),
      next:rows.length>50?rows[49]._id:null};
  }

  async function analytics(gymId,range) {
    const {start,end}=range;
    const entry={gymId,checkIn:between(start,end)};
    const confirmed={gymId,status:'Closed',automatic:false,exitMethod:{$ne:'bulk'},checkOut:between(start,end)};
    const [rollup,out,inside,ended,expired,newlyInactive]=await Promise.all([
      c.visits.aggregate([{$match:entry},{$facet:{
        people:[{$group:{_id:'$memberId',count:groupCount}},{$sort:{count:-1,_id:1}}],
        daily:[{$group:{_id:{day:localDate('%Y-%m-%d'),member:'$memberId'},count:groupCount}},
          {$group:{_id:'$_id.day',visits:{$sum:'$count'},unique:groupCount}},{$sort:{_id:1}}],
        weekly:[{$group:{_id:{week:localDate('%G-W%V'),member:'$memberId'},count:groupCount}},
          {$group:{_id:'$_id.week',visits:{$sum:'$count'},unique:groupCount}},{$sort:{_id:1}}],
        monthly:[{$group:{_id:{month:localDate('%Y-%m'),member:'$memberId'},count:groupCount}},
          {$group:{_id:'$_id.month',visits:{$sum:'$count'},unique:groupCount}},{$sort:{_id:1}}],
        hours:[{$group:{_id:localDate('%H'),visits:groupCount}},{$sort:{visits:-1,_id:1}}],
        weekdays:[{$group:{_id:{$isoDayOfWeek:{date:'$checkIn',timezone:tz}},visits:groupCount}},{$sort:{_id:1}}],
      }}]).next(),
      c.visits.countDocuments({gymId,checkOut:between(start,end)}),
      c.visits.countDocuments({gymId,checkIn:{$lt:end},$or:[{status:'Open'},{checkOut:{$gte:end}}]}),
      c.visits.aggregate([{$match:confirmed},{$group:{_id:null,average:{$avg:'$durationSeconds'},count:groupCount}}]).next(),
      c.attempts.countDocuments({gymId,status:'Expired',at:between(start,end)}),
      c.inactivity.distinct('memberId',{gymId,firstDue:between(start,end)}),
    ]);
    const stats=rollup||{people:[],daily:[],hours:[],weekdays:[]};
    const prior=stats.people.length?await c.visits.aggregate([{$match:{gymId,checkIn:{$lt:start}}},{$group:{_id:'$memberId'}}]).toArray():[];
    const returned=new Set(prior.map(row=>row._id));
    const returning=stats.people.filter(row=>returned.has(row._id)).length;
    const ids = stats.people.slice(0,20).map(row => row._id);
    const state=await store.load(gymId, fetch => fetch('members', { key: { $in: ids } }));
    const names=new Map(state.members.map(m=>[m.id,{name:m.name,number:m.number}]));
    return {unique:stats.people.length,checkIns:stats.people.reduce((sum,row)=>sum+row.count,0),checkOuts:out,inside,
      averageSeconds:ended?Math.round(ended.average):null,verifiedVisits:ended?.count||0,peak:stats.hours[0]?stats.hours[0]._id+':00 IST':null,
      firstTime:stats.people.length-returning,returning,expired,newlyInactive:newlyInactive.length,
      daily:stats.daily,weekly:stats.weekly,monthly:stats.monthly,hours:stats.hours,weekdays:stats.weekdays,
      top:stats.people.slice(0,20).map(row=>({memberId:row._id,count:row.count,...names.get(row._id)}))};
  }
  async function inactive(gymId,at=now()){
    const {state,config}=await context(gymId);
    const [lastVisits, log] = await Promise.all([
      c.visits.aggregate([{$match:{gymId,checkIn:{$lte:at}}},{$sort:{checkIn:-1,_id:-1}},{$group:{_id:'$memberId',last:{$first:'$$ROOT'}}}]).toArray(),
      c.inactivity.aggregate([{$match:{gymId}},{$sort:{detectedAt:-1}},{$group:{_id:'$memberId',last:{$first:'$$ROOT'}}}]).toArray(),
    ]);
    const last=new Map(lastVisits.map(row=>[row._id,row.last])), previous=new Map(log.map(row=>[row._id,row.last]));
    const today=todayInIndia(at);
    const rows=state.members.flatMap(person=>{
      const membership=memberView(state,person,at);
      if(!membership.eligible)return [];
      const visit=last.get(person.id);
      if(visit?.status==='Open')return [];
      const start=visitDayAt(visit?.checkIn||cutoffAt(membership.startsOn,'00:00'));
      const absence=Math.round((Date.parse(today)-Date.parse(start))/dayMs);
      const due=config.thresholds.filter(limit=>limit<=absence);
      if(!due.length)return [];
      const anchor=visit?String(visit._id):'never:'+membership.membershipId;
      const latest=previous.get(person.id);
      const prefs=person.notificationPreferences||{};
      return [{...membership,last:visit?.checkIn,absence,never:!visit,anchor,threshold:Math.max(...due),
        baseDay:start,contact:prefs.promotional===true&&Boolean((person.consent&&prefs.whatsapp!==false)||(person.email&&prefs.email!==false)),
        followup:latest?.anchor===anchor?latest.status:'Not recorded',followupAt:latest?.anchor===anchor?(latest.queuedAt||latest.detectedAt):undefined}];
    });
    return rows.sort((a,b)=>b.absence-a.absence||a.name.localeCompare(b.name));
  }
  async function followupCurrent(gymId,job,at) {
    const gym=await store.gym(gymId);
    if(!gym||!entitled(gym,'attendance'))return false;
    const config=await settings(gymId);
    if(!config.enabled||!config.followups)return false;
    const state=await store.load(gymId);
    const member=state.members.find(row=>row.id===job.memberId);
    if(!member||!member.notificationPreferences?.promotional)return false;
    const membership=memberView(state,member,at);
    if(!membership.eligible)return false;
    const latest=await c.visits.findOne({gymId,memberId:member.id,checkIn:{$lte:at}},{sort:{checkIn:-1,_id:-1}});
    const anchor=latest?String(latest._id):'never:'+membership.membershipId;
    const absenceDays=Math.round((Date.parse(todayInIndia(at))-Date.parse(latest?visitDayAt(latest.checkIn):membership.startsOn))/dayMs);
    return latest?.status!=='Open'&&anchor===job.absenceAnchor&&absenceDays>=job.absenceThreshold;
  }
  async function jobs(gymId,task,dryRun,notifications,at=now()){
    const gym=await store.gym(gymId);
    if(!gym||!entitled(gym,'attendance'))return {skipped:'Attendance unavailable'};
    const config=await settings(gymId);
    if(!config.enabled)return {skipped:'Attendance disabled'};
    if(task==='attendance-inactive'){
      const rows=await inactive(gymId,at);
      if(dryRun)return {eligible:rows.length};
      let queued=0;
      for(const row of rows){
        const _id=digest(JSON.stringify([gymId,row.memberId,row.anchor,row.threshold]));
        await c.inactivity.updateOne({_id,gymId},{$setOnInsert:{gymId,memberId:row.memberId,anchor:row.anchor,
          threshold:row.threshold,firstDue:cutoffAt(dateAfter(row.baseDay,Math.min(...config.thresholds)),'00:00'),
          detectedAt:at,status:'Detected'}},{upsert:true});
        if(!notifications||!config.followups||!row.contact)continue;
        const record=await c.inactivity.findOne({_id,gymId});
        if(record.status==='Queued')continue;
        const added=await notifications.enqueue(gymId,{event:'inactive',sourceKey:_id,at,memberId:row.memberId,membershipId:row.membershipId,
          absenceAnchor:row.anchor,absenceThreshold:row.threshold,daysAbsent:row.absence},at);
        queued+=added;
        const existing=added||await notifications.hasJob(gymId,'inactive',_id);
        if(existing)await c.inactivity.updateOne({_id,gymId},{$set:{status:'Queued',queuedAt:at}});
      }
      return {eligible:rows.length,queued};
    }
    if(task==='attendance-cleanup'){
      if(config.auto==='off')return {skipped:'Auto checkout is disabled'};
      const rows=await c.visits.find({gymId,status:'Open'}).sort({checkIn:1}).toArray();
      const stale=rows.filter(row=>staleAt(row,config)<=at);
      if(dryRun)return {eligible:stale.length};
      let closed=0;
      for(const row of stale){
        try {await close(row,staleAt(row,config),{id:'attendance-worker',role:'automation'},'automatic');closed++;}
        catch(error){if(error.status!==409)throw error;}
      }
      return {eligible:stale.length,closed};
    }
    if(task==='attendance-reports'){
      const range=windowFrom({from:dateAfter(todayInIndia(at),-6)},at);
      const stats=await analytics(gymId,range);
      if(!dryRun)await c.config.updateOne({_id:gymId},{$set:{analyticsPreparedAt:at}});
      return {prepared:true,checkIns:stats.checkIns,dryRun};
    }
    throw new HttpError(404,'Unknown attendance task.');
  }
  async function report(gymId,window) {
    const gym=await store.gym(gymId);
    if(!gym||!entitled(gym,'attendance')||!(await settings(gymId)).enabled)return {attendance:'Unavailable'};
    const stats=await analytics(gymId,{start:new Date(window.start),end:new Date(window.end)});
    return {attendanceUniqueVisitors:stats.unique,attendanceCheckIns:stats.checkIns,attendanceCheckOuts:stats.checkOuts,
      attendanceInsideAtCutoff:stats.inside,averageVerifiedWorkoutMinutes:stats.averageSeconds===null?'Unavailable':Math.round(stats.averageSeconds/60),
      peakAttendanceHour:stats.peak||'Unavailable',newlyInactiveMembers:stats.newlyInactive};
  }
  async function overview(gymId,actor) {
    const current=await context(gymId);
    access(current.config,actor);
    const at=now(),today=todayInIndia(at),yesterday=dateAfter(today,-1);
    const [stats,prior,monthly,inactiveRows,currentLive]=await Promise.all([
      analytics(gymId,windowFrom({},at)),analytics(gymId,windowFrom({from:yesterday,to:yesterday},at)),
      analytics(gymId,windowFrom({from:today.slice(0,7)+'-01',to:today},at)),inactive(gymId,at),live(gymId,actor),
    ]);
    return {unique:stats.unique,inside:currentLive.length,checkIns:stats.checkIns,checkOuts:stats.checkOuts,
      averageSeconds:stats.averageSeconds,yesterday:prior.unique,monthly:monthly.unique,inactive:inactiveRows.length,expired:stats.expired};
  }
  async function summary(gymId, start) {
    if (!(await settings(gymId)).enabled) return null;
    const at = now();
    const [visitors, inside] = await Promise.all([
      c.visits.distinct('memberId', { gymId, checkIn: { $gte: start, $lte: at } }),
      c.visits.countDocuments({ gymId, status: 'Open' }),
    ]);
    return { visitors: visitors.length, inside };
  }
  return {c,now,settings,context,access,inspect,visit,bulk,correct,live,cardRecord,search,history,analytics,inactive,jobs,report,overview,summary,followupCurrent};
}

export async function cardPdf(card) {
  const qr=card.qr?Buffer.from(card.qr.split(',')[1],'base64'):null;
  return new Promise((resolve,reject)=>{
    const doc=new PDFDocument({size:[340,215],margin:16});
    const chunks=[];
    doc.on('data',chunk=>chunks.push(chunk));
    doc.on('error',reject);
    doc.on('end',()=>resolve(Buffer.concat(chunks)));
    doc.rect(0,0,340,215).fill('#edf7f0');
    doc.rect(0,0,340,49).fill('#174933');
    if(card.logo) {try{doc.image(logoBuffer(card.logo),16,10,{fit:[34,28]});}catch{/* Unsupported image */}}
    doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(15).text(card.gymName,58,16,{width:267,lineBreak:false});
    doc.fillColor('#164532').fontSize(19).text(card.name,16,63,{width:200,ellipsis:true});
    doc.fontSize(11).text(card.number,16,91).font('Helvetica').text(card.plan,16,112,{width:205,ellipsis:true});
    doc.text((card.startsOn||'—')+' to '+(card.expiresOn||'—'),16,129,{width:205});
    doc.text(card.status,16,151);
    if(card.photo) {try{doc.image(logoBuffer(card.photo),167,141,{fit:[38,39]});}catch{/* Unsupported image */}}
    if(qr)doc.image(qr,225,66,{width:101});
    doc.fontSize(8).text('Membership is verified at entry.',16,195,{width:304});
    doc.end();
  });
}
