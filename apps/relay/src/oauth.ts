/** Single-owner OAuth authorization server for the notification-only MCP.
 * All methods run inside the subscription Durable Object's serialized request queue.
 * A single bounded snapshot makes code consumption / token rotation atomic on storage.put.
 */
export interface OAuthStore {get<T>(key:string):Promise<T|undefined>;put(key:string,value:unknown):Promise<void>;delete(key:string):Promise<boolean>;}
export interface OAuthEnv {DOT_OAUTH_ISSUER?:string;DOT_OAUTH_CLIENT_ID?:string;DOT_SOURCE_DEVICE_ID:string;DOT_MCP_TOKEN:string;}
export const CHATGPT_REDIRECT='https://chatgpt.com/connector_platform_oauth_redirect';
export const OAUTH_SCOPE='dot.notifications';
export async function limitedBody(r:Request,max=8192){
 if(Number(r.headers.get('content-length')||0)>max)throw Error('body_too_large');
 const reader=r.body?.getReader();if(!reader)return '';let size=0;const chunks:Uint8Array[]=[];
 try{for(;;){const part=await reader.read();if(part.done)break;size+=part.value.byteLength;if(size>max){await reader.cancel();throw Error('body_too_large');}chunks.push(part.value);}}
 finally{reader.releaseLock();}
 const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}return new TextDecoder('utf-8',{fatal:true}).decode(bytes);
}
const COOKIE='__Host-dot_oauth';
const KEY='oauth:v1';
const minute=60000;
interface Binding {clientId:string;redirect:string;resource:string;challenge:string;state:string;scope:string;}
interface Intent extends Binding {cookieHash:string;csrfHash:string;expires:number;}
interface Code extends Binding {expires:number;}
interface Family {id:string;clientId:string;resource:string;scope:string;accessHash:string;accessExpires:number;refreshHash:string;generation:number;expires:number;revoked:boolean;}
interface Snapshot {config:string;intents:Record<string,Intent>;codes:Record<string,Code>;families:Record<string,Family>;rates:Record<string,{start:number;count:number}>;}
const safeHeaders={'cache-control':'no-store','pragma':'no-cache','x-content-type-options':'nosniff','referrer-policy':'no-referrer','content-security-policy':"default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",'x-frame-options':'DENY'};
const response=(body:unknown,status=200,extra:Record<string,string>={})=>new Response(JSON.stringify(body),{status,headers:{...safeHeaders,'content-type':'application/json',...extra}});
const failure=(error:string,status=400)=>response({error},status);
// Fixed diagnostic labels only: never echo request headers, secrets, form values or URLs.
const consentFailure=(reason:string,status=403)=>response({error:'invalid_request',reason,error_description:'認可を完了できませんでした。ChatGPTの接続画面から再接続を開始し、新しい画面で許可してください。再発時は reason のみをお知らせください。'},status);
export async function oauthHash(value:string){return [...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value)))].map(x=>x.toString(16).padStart(2,'0')).join('');}
function random(){return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');}
async function same(a:string,b:string){const x=await oauthHash(a),y=await oauthHash(b);let d=0;for(let i=0;i<x.length;i++)d|=x.charCodeAt(i)^y.charCodeAt(i);return d===0;}
async function challenge(verifier:string){const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(verifier));return btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');}
function escape(v:string){return v.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]!));}
function fields(p:URLSearchParams,allowed:string[]){let valid=true;p.forEach((_value,key)=>{if(!allowed.includes(key)||p.getAll(key).length!==1)valid=false;});return valid;}
function cookie(r:Request){const entries=(r.headers.get('cookie')||'').split(';').map(x=>x.trim()).filter(x=>x.startsWith(COOKIE+'='));return entries.length===1?entries[0].slice(COOKIE.length+1):'';}
export function oauthConfig(env:OAuthEnv){
 try{const issuer=env.DOT_OAUTH_ISSUER||'',u=new URL(issuer),clientId=env.DOT_OAUTH_CLIENT_ID||'aurqis2-dot-chatgpt';
 if(u.protocol!=='https:'||u.origin!==issuer||u.username||u.password||u.hash||u.search||u.port||!/^[A-Za-z0-9_.:-]{1,128}$/.test(clientId))return null;
 return {issuer,clientId,resource:issuer+'/mcp'};
 }catch{return null;}
}
export function oauthPath(path:string){return ['/authorize','/token','/revoke','/.well-known/oauth-protected-resource','/.well-known/oauth-protected-resource/mcp','/.well-known/oauth-authorization-server'].includes(path);}
export function oauthUnauthorized(env:OAuthEnv){const c=oauthConfig(env);return response({error:'unauthorized'},401,c?{'www-authenticate':`Bearer resource_metadata="${c.issuer}/.well-known/oauth-protected-resource/mcp", scope="${OAUTH_SCOPE}"`}:{});}
export class NotificationOAuth {
 private store:OAuthStore;private env:OAuthEnv;
 constructor(store:OAuthStore,env:OAuthEnv){this.store=store;this.env=env;}
 private async read():Promise<Snapshot>{
  const c=oauthConfig(this.env);if(!c)throw Error('oauth_not_configured');
  // Changing issuer/client/device/owner key invalidates all previous grants and intent cookies.
  const config=await oauthHash(JSON.stringify({...c,device:this.env.DOT_SOURCE_DEVICE_ID,key:this.env.DOT_MCP_TOKEN}));
  const old=await this.store.get<Snapshot>(KEY);
  const s=old?.config===config?old:{config,intents:{},codes:{},families:{},rates:{}};
  for(const [k,v] of Object.entries(s.intents))if(v.expires<=Date.now())delete s.intents[k];
  for(const [k,v] of Object.entries(s.codes))if(v.expires<=Date.now())delete s.codes[k];
  for(const [k,v] of Object.entries(s.families))if(v.expires<=Date.now())delete s.families[k];
  return s;
 }
 private async save(s:Snapshot){if(JSON.stringify(s).length>110000)throw Error('oauth_capacity');await this.store.put(KEY,s);}
 private async limit(s:Snapshot,key:string,max:number,window:number){const prev=s.rates[key],now=Date.now();if(!prev||now-prev.start>=window)s.rates[key]={start:now,count:0};const rate=s.rates[key];if(rate.count>=max)return false;rate.count++;await this.save(s);return true;}
 async familyActive(id:string){const s=await this.read(),f=s.families[id];return !!f&&!f.revoked&&f.expires>Date.now();}
 async access(r:Request):Promise<{familyId:string}|null>{
  const raw=r.headers.get('authorization')||'';if(!/^Bearer [A-Za-z0-9_-]{43}$/.test(raw))return null;
  const hashed=await oauthHash(raw.slice(7)),s=await this.read();for(const f of Object.values(s.families))if(!f.revoked&&f.expires>Date.now()&&f.accessExpires>Date.now()&&f.accessHash===hashed&&f.scope===OAUTH_SCOPE&&f.resource===oauthConfig(this.env)!.resource)return {familyId:f.id};return null;
 }
 async route(r:Request):Promise<Response>{
  const c=oauthConfig(this.env);if(!c)return failure('oauth_not_configured',503);
  const u=new URL(r.url);if(u.origin!==c.issuer)return failure('invalid_origin',400);
  const path=u.pathname;
  if(path.startsWith('/.well-known/')){
   if(r.method!=='GET')return failure('invalid_request',405);
   if(path==='/.well-known/oauth-authorization-server')return response({issuer:c.issuer,authorization_endpoint:c.issuer+'/authorize',token_endpoint:c.issuer+'/token',revocation_endpoint:c.issuer+'/revoke',response_types_supported:['code'],grant_types_supported:['authorization_code','refresh_token'],token_endpoint_auth_methods_supported:['none'],revocation_endpoint_auth_methods_supported:['none'],code_challenge_methods_supported:['S256'],scopes_supported:[OAUTH_SCOPE],authorization_response_iss_parameter_supported:true});
   return response({resource:c.resource,authorization_servers:[c.issuer],scopes_supported:[OAUTH_SCOPE],bearer_methods_supported:['header']});
  }
  const s=await this.read();
  if(path==='/authorize'&&r.method==='GET')return this.authorizeGet(r,s);
  if(path==='/authorize'&&r.method==='POST')return this.authorizePost(r,s);
  if((path==='/token'||path==='/revoke')&&r.method==='POST')return this.token(r,s,path==='/revoke');
  return failure('invalid_request',405);
 }
 private async form(r:Request){if(!(r.headers.get('content-type')||'').toLowerCase().startsWith('application/x-www-form-urlencoded'))return null;const text=await limitedBody(r);return new URLSearchParams(text);}
 private async authorizeGet(r:Request,s:Snapshot){
  const c=oauthConfig(this.env)!,p=new URL(r.url).searchParams;if(r.url.length>8192)return failure('invalid_request');
  // ChatGPT sends this optional UI hint. Bound/validate then ignore it; never change authorization bindings or reflect it into HTML.
  const locales=p.get('ui_locales');
  if(locales!==null&&(locales.length>128||locales.split(' ').length>8||!/^([A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*)(?: [A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*)*$/.test(locales)))return failure('invalid_request');
  if(!await this.limit(s,'authorize',20,5*minute))return response({error:'temporarily_unavailable'},429,{'retry-after':'300'});
  if(!fields(p,['response_type','client_id','redirect_uri','resource','code_challenge','code_challenge_method','state','scope','ui_locales'])||p.get('response_type')!=='code'||p.get('client_id')!==c.clientId||p.get('redirect_uri')!==CHATGPT_REDIRECT||p.get('resource')!==c.resource||p.get('code_challenge_method')!=='S256'||!/^[A-Za-z0-9_-]{43}$/.test(p.get('code_challenge')||'')||!(p.get('state')||'').length||(p.get('state')||'').length>512||(p.get('scope')!==null&&p.get('scope')!==OAUTH_SCOPE))return failure('invalid_request');
  if(Object.keys(s.intents).length>=16)return failure('temporarily_unavailable',503);
  const intent=random(),browser=random(),csrf=random();
  s.intents[await oauthHash(intent)]={clientId:c.clientId,redirect:CHATGPT_REDIRECT,resource:c.resource,challenge:p.get('code_challenge')!,state:p.get('state')!,scope:OAUTH_SCOPE,cookieHash:await oauthHash(browser),csrfHash:await oauthHash(csrf),expires:Date.now()+10*minute};await this.save(s);
  const nonce=random();
  const script=`document.querySelector('form').addEventListener('submit',async function(event){event.preventDefault();if(this.dataset.submitted)return;this.dataset.submitted='1';const notice=document.getElementById('notice');const button=event.submitter;if(!button)return;const body=new URLSearchParams(new FormData(this));body.set('decision',button.value);this.querySelectorAll('button').forEach(b=>b.disabled=true);this.querySelector('[name=owner_key]').value='';notice.textContent='認可を確認しています…';try{const result=await fetch('/authorize',{method:'POST',mode:'same-origin',credentials:'same-origin',redirect:'error',referrerPolicy:'strict-origin',headers:{'Content-Type':'application/x-www-form-urlencoded','X-Dot-Consent':body.get('csrf')},body});const data=await result.json();if(result.ok&&data.redirect_uri){const target=new URL(data.redirect_uri);if(target.origin+target.pathname!==${JSON.stringify(CHATGPT_REDIRECT)}||target.hash)throw new Error();location.assign(target.href);return;}notice.textContent='認可を完了できませんでした。ChatGPTから再接続してください。診断: '+(data.reason||data.error||'request_failed');}catch{notice.textContent='認可の送信を確認できませんでした。再送せず、ChatGPTから再接続してください。診断: browser_request_failed';}});`;
  const html='<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>AURQIS 通知接続の許可</title><h1>AURQIS 通知接続の許可</h1><p>ChatGPT に、この端末の新着通知メタデータの購読を許可します。</p><p>対象端末: <strong>'+escape(this.env.DOT_SOURCE_DEVICE_ID)+'</strong></p><p>クライアント: '+escape(c.clientId)+'</p><p>共有される情報は端末ID・依頼ID・通知日時・期限です。依頼本文はローカルに残ります。この許可はファイル編集やコマンド実行の権限を与えません。</p><p>接続先: '+escape(c.resource)+'</p><form method="post" action="/authorize"><input type="hidden" name="intent" value="'+intent+'"><input type="hidden" name="csrf" value="'+csrf+'"><label>本人確認用の接続キー（このページだけで入力）<input type="password" name="owner_key" autocomplete="current-password" maxlength="512" required></label><p>キーをチャット・URLに貼り付けないでください。保存・ログ出力しません。</p><button type="submit" name="decision" value="allow">通知の購読を許可する / Allow</button><button type="submit" name="decision" value="deny" formnovalidate>許可しない / Deny</button></form><p id="notice" role="status"></p><script nonce="'+nonce+'">'+script+'</script></html>';
  return new Response(html,{headers:{...safeHeaders,'content-type':'text/html; charset=utf-8','referrer-policy':'strict-origin','content-security-policy':safeHeaders['content-security-policy']+"; script-src 'nonce-"+nonce+"'; connect-src 'self'",'set-cookie':`${COOKIE}=${browser}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600`}});
 }
 private redirect(binding:Binding,params:Record<string,string>,viaFetch=false){const u=new URL(binding.redirect);for(const[k,v]of Object.entries({...params,state:binding.state,iss:oauthConfig(this.env)!.issuer}))u.searchParams.set(k,v);if(viaFetch)return response({redirect_uri:u.href},200,{'set-cookie':`${COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`});return new Response(null,{status:303,headers:{...safeHeaders,location:u.href,'set-cookie':`${COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`}});}
 private async authorizePost(r:Request,s:Snapshot){
  const c=oauthConfig(this.env)!;
  const origin=r.headers.get('origin');
  if(origin!==c.issuer)return consentFailure(origin===null?'origin_missing':origin==='null'?'origin_null':'origin_mismatch');
  if(r.headers.get('sec-fetch-site')==='cross-site')return consentFailure('cross_site_request');
  if(!await this.limit(s,'consent',10,5*minute))return response({error:'temporarily_unavailable'},429,{'retry-after':'300'});
  const p=await this.form(r);if(!p||!fields(p,['intent','csrf','owner_key','decision']))return consentFailure('invalid_form',400);
  const key=await oauthHash(p.get('intent')||''),intent=s.intents[key];
  if(!intent||intent.expires<=Date.now())return consentFailure('intent_unavailable');
  const browser=cookie(r);if(!browser)return consentFailure('cookie_missing');
  if(await oauthHash(browser)!==intent.cookieHash)return consentFailure('cookie_mismatch');
  if(await oauthHash(p.get('csrf')||'')!==intent.csrfHash)return consentFailure('csrf_mismatch');
  const fetchCsrf=r.headers.get('x-dot-consent');
  if(fetchCsrf!==null&&await oauthHash(fetchCsrf)!==intent.csrfHash)return consentFailure('fetch_csrf_mismatch');
  const viaFetch=fetchCsrf!==null;
  if(p.get('decision')!=='allow'&&p.get('decision')!=='deny')return consentFailure('decision_required',400);
  // Consume the consent intent even on a bad password. Do not allow repeated password trials on one form.
  delete s.intents[key];
  if(p.get('decision')==='deny'){await this.save(s);return this.redirect(intent,{error:'access_denied'},viaFetch);}
  const owner=p.get('owner_key')||'';
  if(owner.length>512||!await same(owner,this.env.DOT_MCP_TOKEN)){await this.save(s);return failure('access_denied',403);}
  if(Object.keys(s.codes).length>=16){await this.save(s);return failure('temporarily_unavailable',503);}
  const code=random();s.codes[await oauthHash(code)]={clientId:intent.clientId,redirect:intent.redirect,resource:intent.resource,challenge:intent.challenge,state:intent.state,scope:intent.scope,expires:Date.now()+2*minute};await this.save(s);
  return this.redirect(intent,{code},viaFetch);
 }
 private async refreshSignature(unsigned:string){
  const c=oauthConfig(this.env)!;
  const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(this.env.DOT_MCP_TOKEN),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  const input=JSON.stringify(['aurqis2-refresh-v1',c.issuer,c.clientId,c.resource,this.env.DOT_SOURCE_DEVICE_ID,unsigned]);
  const bytes=await crypto.subtle.sign('HMAC',key,new TextEncoder().encode(input));
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
 }
 private async parseRefresh(raw:string):Promise<{id:string;generation:number}|null>{
  const m=/^rt\.([A-Za-z0-9_-]{43})\.(0|[1-9][0-9]{0,9})\.([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/.exec(raw);
  if(!m)return null;const unsigned=raw.slice(0,raw.lastIndexOf('.'));
  if(!await same(m[4],await this.refreshSignature(unsigned)))return null;
  return {id:m[1],generation:Number(m[2])};
 }
 private async issue(s:Snapshot,b:Binding|Family,family?:Family){
  const access=random(),id=family?.id||random(),generation=family?family.generation+1:0;
  const unsigned=`rt.${id}.${generation}.${random()}`,refresh=unsigned+'.'+await this.refreshSignature(unsigned);
  const f:Family={id,clientId:b.clientId,resource:b.resource,scope:b.scope,accessHash:await oauthHash(access),accessExpires:Date.now()+10*minute,refreshHash:await oauthHash(refresh),generation,expires:family?.expires||Date.now()+30*24*60*minute,revoked:false};
  s.families[id]=f;await this.save(s);return response({access_token:access,token_type:'Bearer',expires_in:600,refresh_token:refresh,scope:OAUTH_SCOPE});
 }
 private async token(r:Request,s:Snapshot,revoke:boolean){
  if(!await this.limit(s,revoke?'revoke':'token',60,minute))return response({error:'temporarily_unavailable'},429,{'retry-after':'60'});
  if(r.headers.has('authorization'))return failure('invalid_client',401);
  const p=await this.form(r),c=oauthConfig(this.env)!;
  if(!p||!fields(p,revoke?['token','token_type_hint','client_id']:['grant_type','client_id','code','code_verifier','redirect_uri','resource','refresh_token','scope'])||p.get('client_id')!==c.clientId)return failure('invalid_client',401);
  if(revoke){
   const raw=p.get('token')||'';if(raw.length>512)return failure('invalid_request');const h=await oauthHash(raw);
   const parsed=await this.parseRefresh(raw);
   for(const f of Object.values(s.families))if(f.clientId===c.clientId&&(f.accessHash===h||(parsed?.id===f.id&&parsed.generation<=f.generation)))f.revoked=true;
   await this.save(s);return response({});
  }
  if(p.get('resource')!==c.resource)return failure('invalid_target');
  if(p.get('scope')!==null&&p.get('scope')!==OAUTH_SCOPE)return failure('invalid_scope');
  if(p.get('grant_type')==='authorization_code'){
   const raw=p.get('code')||'';if(!/^[A-Za-z0-9_-]{43}$/.test(raw))return failure('invalid_grant');
   const key=await oauthHash(raw),code=s.codes[key];if(!code)return failure('invalid_grant');
   delete s.codes[key]; // All known-code exchanges are one-shot, including wrong verifier/binding.
   const verifier=p.get('code_verifier')||'';
   if(code.expires<=Date.now()||code.clientId!==c.clientId||p.get('redirect_uri')!==code.redirect||code.resource!==c.resource||!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)||await challenge(verifier)!==code.challenge){await this.save(s);return failure('invalid_grant');}
   if(Object.values(s.families).filter(x=>!x.revoked).length>=4){await this.save(s);return failure('temporarily_unavailable',503);}
   // Remove revoked records before admitting a new family to keep the single-owner state bounded.
   for(const[k,v]of Object.entries(s.families))if(v.revoked)delete s.families[k];
   return this.issue(s,code);
  }
  if(p.get('grant_type')==='refresh_token'){
   const raw=p.get('refresh_token')||'',parsed=await this.parseRefresh(raw);if(!parsed)return failure('invalid_grant');
   const f=s.families[parsed.id];
   if(!f||f.revoked||f.expires<=Date.now())return failure('invalid_grant');
   // Only a server-authentic signed previous generation can trigger family revocation.
   // Unknown/random tokens cannot revoke a guessed family ID.
   if(parsed.generation<f.generation){f.revoked=true;await this.save(s);return failure('invalid_grant');}
   if(parsed.generation!==f.generation||await oauthHash(raw)!==f.refreshHash||f.clientId!==c.clientId||f.resource!==c.resource)return failure('invalid_grant');
   return this.issue(s,f,f);
  }
  return failure('unsupported_grant_type');
 }
}
