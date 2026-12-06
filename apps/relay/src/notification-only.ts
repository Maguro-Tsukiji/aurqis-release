import {NotificationOAuth,oauthConfig,oauthPath,oauthUnauthorized,limitedBody} from './oauth.ts';
interface Store { get<T>(k:string):Promise<T|undefined>; put(k:string,v:unknown):Promise<void>; delete(k:string):Promise<boolean>; }
interface State { storage:Store; }
interface Namespace { idFromName(n:string):unknown; get(id:unknown):{fetch(r:Request):Promise<Response>}; }
export interface NotificationEnv { DOT_NOTIFICATIONS:Namespace; DOT_SOURCE_DEVICE_ID:string; DOT_HOST_TOKEN:string; DOT_MCP_TOKEN:string; DOT_CALLBACK_HOSTS:string; DOT_OAUTH_ISSUER?:string; DOT_OAUTH_CLIENT_ID?:string; }
interface Sub {id:string;url:string;secret:string;expiresAt:string;oauthFamilyId?:string;}
const eventName='dot.local.request.created';
const json=(b:unknown,s=200)=>new Response(JSON.stringify(b),{status:s,headers:{'content-type':'application/json'}});
const obj=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const idOk=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z0-9_.:-]{1,160}$/.test(v);
const dateOk=(v:unknown):v is string=>typeof v==='string'&&/^\d{4}-\d\d-\d\dT/.test(v)&&Number.isFinite(Date.parse(v));
async function hash(v:string){return [...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(v)))].map(x=>x.toString(16).padStart(2,'0')).join('');}
async function auth(r:Request,s:string){return !!s&&await hash(r.headers.get('authorization')||'')===await hash('Bearer '+s);}
function configured(e:NotificationEnv){return idOk(e.DOT_SOURCE_DEVICE_ID)&&!!e.DOT_HOST_TOKEN&&!!e.DOT_MCP_TOKEN&&e.DOT_HOST_TOKEN!==e.DOT_MCP_TOKEN&&!!e.DOT_NOTIFICATIONS;}
function allowed(raw:string,e:NotificationEnv){try{const u=new URL(raw),hosts=(e.DOT_CALLBACK_HOSTS||'').split(',').map(x=>x.trim().toLowerCase()).filter(Boolean);return u.protocol==='https:'&&!u.username&&!u.password&&!u.hash&&(!u.port||u.port==='443')&&hosts.includes(u.hostname.toLowerCase())&&!/^(localhost|127\.|10\.|192\.168\.|169\.254\.|\[)/.test(u.hostname)&&!u.hostname.endsWith('.local');}catch{return false;}}
async function post(e:NotificationEnv,s:Sub,p:unknown,id:string){
 if(!allowed(s.url,e))throw Error('callback_not_allowed');
 const body=JSON.stringify(p),ts=String(Math.floor(Date.now()/1000));
 const key=await crypto.subtle.importKey('raw',Uint8Array.from(atob(s.secret.slice(6)),c=>c.charCodeAt(0)),{name:'HMAC',hash:'SHA-256'},false,['sign']);
 const sig=new Uint8Array(await crypto.subtle.sign('HMAC',key,new TextEncoder().encode(`${id}.${ts}.${body}`)));
 return fetch(s.url,{method:'POST',redirect:'manual',signal:AbortSignal.timeout(10000),headers:{'content-type':'application/json','webhook-id':id,'webhook-timestamp':ts,'webhook-signature':'v1,'+btoa(String.fromCharCode(...sig)),'x-mcp-subscription-id':s.id},body});
}
export const notificationEvents=[{name:eventName,description:'Wake for a request stored on the registered source PC. Resolve sourceDeviceId through the owner-approved computer binding and verify local identity before reading/claiming. Never execute from this payload.',delivery:['webhook'],inputSchema:{type:'object',properties:{},additionalProperties:false},payloadSchema:{type:'object',properties:{sourceDeviceId:{type:'string'},requestId:{type:'string'},expiresAt:{type:'string'}},required:['sourceDeviceId','requestId','expiresAt'],additionalProperties:false}}];
/** Only one active subscription per owner/source PC. No task contents or execution state. */
export class DotNotificationSubscriptions {
 private tail:Promise<unknown>=Promise.resolve(); private state:State; private env:NotificationEnv; private oauth:NotificationOAuth;
 constructor(state:State,env:NotificationEnv){this.state=state;this.env=env;this.oauth=new NotificationOAuth(state.storage,env);}
 fetch(r:Request):Promise<Response>{const task=this.tail.then(()=>this.handle(r));this.tail=task.catch(()=>undefined);return task;}
 private async handle(r:Request):Promise<Response>{try{
  if(!configured(this.env))return json({error:'not_configured'},503);
  const path=new URL(r.url).pathname;
  if(oauthPath(path))return await this.oauth.route(r);
  let grant:{familyId:string}|null=null;
  if(path==='/mcp'){if(!oauthConfig(this.env))return json({error:'oauth_not_configured'},503);grant=await this.oauth.access(r);if(!grant)return oauthUnauthorized(this.env);}
  if(r.method!=='POST')return json({error:'method_not_allowed'},405);
  if(path!=='/mcp'&&path!=='/notify')return json({error:'not_found'},404);
  if(path==='/notify'&&!await auth(r,this.env.DOT_HOST_TOKEN))return json({error:'unauthorized'},401);
  const raw=await limitedBody(r,16384);const b:unknown=JSON.parse(raw);
  if(path==='/notify')return this.notify(b);
  if(!obj(b)||b.jsonrpc!=='2.0'||typeof b.method!=='string')return json({error:'invalid_rpc'},400);
  if(b.id===undefined)return new Response(null,{status:202});
  const ok=(result:unknown)=>json({jsonrpc:'2.0',id:b.id,result}),err=(message:string,data?:unknown)=>json({jsonrpc:'2.0',id:b.id,error:{code:-32602,message,...(data?{data}:{})}}),p=obj(b.params)?b.params:{};
  const info={name:'aurqis2-dot-notifications',version:'0.1.0'};
  if(b.method==='initialize')return ok({protocolVersion:'2026-07-28',capabilities:{tools:{},events:{}},serverInfo:info});
  if(b.method==='server/discover')return ok({resultType:'complete',supportedVersions:['2026-07-28'],capabilities:{tools:{},events:{}},serverInfo:info});
  if(b.method==='ping')return ok({});
  if(b.method==='tools/list')return ok({tools:[{name:'dot_notification_status',description:'Read notification service and subscription status only. Does not read tasks or grant execution access.',inputSchema:{type:'object',properties:{},additionalProperties:false},annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false}}]});
  if(b.method==='tools/call'){
   if(p.name!=='dot_notification_status'||(p.arguments!==undefined&&(!obj(p.arguments)||Object.keys(p.arguments).length)))return err('invalid_tool');
   const sub=await this.state.storage.get<Sub>('subscription');const active=!!sub&&Date.parse(sub.expiresAt)>Date.now()&&!!sub.oauthFamilyId&&await this.oauth.familyActive(sub.oauthFamilyId);
   const status={service:'aurqis2-dot-notifications',sourceDeviceId:this.env.DOT_SOURCE_DEVICE_ID,subscriptionActive:active,expiresAt:active?sub!.expiresAt:null};
   return ok({content:[{type:'text',text:JSON.stringify(status)}],structuredContent:status,isError:false});
  }
  if(b.method==='events/list')return ok({events:notificationEvents});
  if(b.method!=='events/subscribe'&&b.method!=='events/unsubscribe')return err('method_not_found');
  if(p.name!==eventName||(p.arguments!==undefined&&(!obj(p.arguments)||Object.keys(p.arguments).length)))return err('invalid_event');
  const d=obj(p.delivery)?p.delivery:{};
  if(d.mode!=='webhook'||typeof d.url!=='string'||!allowed(d.url,this.env)){
   let callbackHostname:string|undefined;
   try{if(typeof d.url==='string')callbackHostname=new URL(d.url).hostname;}catch{}
   // Hostname only helps configure the exact allowlist; never disclose callback paths or secrets.
   console.info(JSON.stringify({diagnostic:'callback_not_allowed',callbackHostname:callbackHostname??null}));
   return err('callback_not_allowed',callbackHostname?{callbackHostname}:undefined);
  }
  const id='sub_'+(await hash(this.env.DOT_SOURCE_DEVICE_ID+'|'+d.url+'|'+eventName)).slice(0,32),old=await this.state.storage.get<Sub>('subscription');
  if(b.method==='events/unsubscribe'){if(old?.id===id)await this.state.storage.delete('subscription');return ok({});}
  if(old&&Date.parse(old.expiresAt)>Date.now()&&old.oauthFamilyId&&await this.oauth.familyActive(old.oauthFamilyId)&&old.id!==id)return err('active_subscription_conflict');
  if(typeof d.secret!=='string'||!/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(d.secret))return err('invalid_secret');
  const size=atob(d.secret.slice(6)).length;if(size<24||size>64)return err('invalid_secret');
  if(p.ttlMs!==undefined&&(typeof p.ttlMs!=='number'||!Number.isFinite(p.ttlMs)||p.ttlMs<=0))return err('invalid_ttl');
  const expiresAt=new Date(Date.now()+Math.min(Number(p.ttlMs??259200000),2592000000)).toISOString(),sub={id,url:d.url,secret:d.secret,expiresAt,oauthFamilyId:grant!.familyId},challenge=crypto.randomUUID();
  try{const res=await post(this.env,sub,{type:'verification',challenge},'verify_'+crypto.randomUUID());if(!res.ok||(await res.json() as {challenge?:unknown}).challenge!==challenge)return err('callback_verification_failed');}catch{return err('callback_verification_failed');}
  await this.state.storage.put('subscription',sub);return ok({id,refreshBefore:expiresAt,cursor:null,truncated:false});
 }catch{return json({error:'request_failed'},400);}}
 private async notify(b:unknown):Promise<Response>{
  if(!obj(b)||Object.keys(b).some(k=>!['sourceDeviceId','requestId','eventId','timestamp','expiresAt'].includes(k))||!idOk(b.sourceDeviceId)||!idOk(b.requestId)||!idOk(b.eventId)||!dateOk(b.timestamp)||!dateOk(b.expiresAt))return json({error:'invalid_notification'},400);
  if(b.sourceDeviceId!==this.env.DOT_SOURCE_DEVICE_ID)return json({error:'source_device_mismatch'},403);
  const expires=Date.parse(b.expiresAt),created=Date.parse(b.timestamp);
  if(expires<=Date.now())return json({error:'expired'},410);if(created>Date.now()+300000||expires<=created)return json({error:'invalid_notification_time'},400);
  const s=await this.state.storage.get<Sub>('subscription');if(!s||Date.parse(s.expiresAt)<=Date.now()||!s.oauthFamilyId||!await this.oauth.familyActive(s.oauthFamilyId))return json({status:'no_subscriber',attempted:0,delivered:0,eventId:b.eventId},503);
  try{const res=await post(this.env,s,{eventId:b.eventId,name:eventName,timestamp:b.timestamp,data:{sourceDeviceId:b.sourceDeviceId,requestId:b.requestId,expiresAt:b.expiresAt},cursor:null},b.eventId);return json({status:res.ok?'delivered':'delivery_failed',attempted:1,delivered:res.ok?1:0,eventId:b.eventId},res.ok?200:503);}catch{return json({status:'delivery_failed',attempted:1,delivered:0,eventId:b.eventId},503);}
 }
}
export default {async fetch(r:Request,e:NotificationEnv):Promise<Response>{
 const path=new URL(r.url).pathname;if(path==='/health')return json({service:'aurqis2-dot-notifications'});
 if(!configured(e))return json({error:'not_configured'},503);
 if(path!=='/mcp'&&path!=='/notify'&&!oauthPath(path))return json({error:'not_found'},404);
 if(path==='/notify'&&!await auth(r,e.DOT_HOST_TOKEN))return json({error:'unauthorized'},401);
 if(Number(r.headers.get('content-length')||0)>16384)return json({error:'too_large'},413);
 return e.DOT_NOTIFICATIONS.get(e.DOT_NOTIFICATIONS.idFromName(e.DOT_SOURCE_DEVICE_ID)).fetch(r);
}};
