export interface Statement { bind(...values: unknown[]): Statement; first<T>(): Promise<T | null>; all<T>(): Promise<{ results: T[] }>; run(): Promise<{ meta: { changes: number } }>; }
export interface Env { DOT_DB: { prepare(sql: string): Statement }; DOT_HOST_TOKEN: string; DOT_MCP_TOKEN: string; DOT_CALLBACK_HOSTS: string; }
interface Context { waitUntil(p: Promise<unknown>): void }
type Row = { request_id: string; session_id: string; turn_id: string; body: string; status: string; claim_id: string | null; result: string | null; created_at: string; updated_at: string; sequence: number };
type Sub = { id: string; url: string; secret: string; expires_at: string };
const eventName = 'dot.request.created';
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
const now = () => new Date().toISOString();
const obj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
const idOk = (x: unknown): x is string => typeof x === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(x);
function canonical(x: unknown): string { if (Array.isArray(x)) return '[' + x.map(canonical).join(',') + ']'; if (obj(x)) return '{' + Object.keys(x).sort().map(k => JSON.stringify(k) + ':' + canonical(x[k])).join(',') + '}'; return JSON.stringify(x); }
async function hash(s: string) { return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map(x=>x.toString(16).padStart(2,'0')).join(''); }
async function authenticated(r: Request, secret: string) { return !!secret && (await hash(r.headers.get('authorization') || '')) === await hash('Bearer ' + secret); }
function view(row: Row) { const body = JSON.parse(row.body); return { ...body, status: row.status, result: row.result ? JSON.parse(row.result) : undefined, sequence: row.sequence, createdAt: row.created_at, updatedAt: row.updated_at }; }
async function get(env: Env, id: string) { return env.DOT_DB.prepare('SELECT * FROM dot_requests WHERE request_id = ?').bind(id).first<Row>(); }

async function expireApprovals(env: Env) {
 await env.DOT_DB.prepare("UPDATE dot_approvals SET status='resolved',decision='deny',resolved_by='timeout',updated_at=? WHERE status='pending' AND (expires_at <= ? OR request_id IN (SELECT request_id FROM dot_requests WHERE json_extract(body,'$.expiresAt') <= ?))").bind(now(),now(),now()).run();
 await env.DOT_DB.prepare("UPDATE dot_approvals SET status='resolved',decision='deny',resolved_by='session_end',updated_at=? WHERE status='pending' AND request_id IN (SELECT request_id FROM dot_cancellations)").bind(now()).run();
}
async function detailed(env: Env,row: Row) {
 await expireApprovals(env);
 const approvals=await env.DOT_DB.prepare("SELECT approval_id AS approvalId,kind,summary,detail,status,decision,resolved_by AS by,message,expires_at AS expiresAt,created_at AS createdAt,updated_at AS updatedAt FROM dot_approvals WHERE request_id=? ORDER BY created_at,approval_id").bind(row.request_id).all<Record<string,unknown>>();
 const stop=await env.DOT_DB.prepare("SELECT request_id FROM dot_cancellations WHERE request_id=?").bind(row.request_id).first();
 return {...view(row),approvals:approvals.results,stopRequested:!!stop};
}

function callbackAllowed(raw: string, env: Env) { try { const u = new URL(raw); const hosts = (env.DOT_CALLBACK_HOSTS || '').split(',').map(s=>s.trim().toLowerCase()).filter(Boolean); return u.protocol === 'https:' && !u.username && !u.password && (!u.port || u.port === '443') && hosts.includes(u.hostname.toLowerCase()) && !/^(localhost|127\.|10\.|192\.168\.|169\.254\.|\[)/.test(u.hostname) && !u.hostname.endsWith('.local'); } catch { return false; } }
async function signedPost(env: Env, sub: Sub, payload: unknown, eventId: string) {
  if (!callbackAllowed(sub.url, env)) throw new Error('callback_not_allowed');
  const raw = JSON.stringify(payload), timestamp = String(Math.floor(Date.now()/1000));
  const key = await crypto.subtle.importKey('raw', Uint8Array.from(atob(sub.secret.slice(6)), c=>c.charCodeAt(0)), {name:'HMAC',hash:'SHA-256'}, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${eventId}.${timestamp}.${raw}`)));
  return fetch(sub.url, {method:'POST',redirect:'manual',signal:AbortSignal.timeout(10000),headers:{'content-type':'application/json','webhook-id':eventId,'webhook-timestamp':timestamp,'webhook-signature':'v1,'+btoa(String.fromCharCode(...sig)),'x-mcp-subscription-id':sub.id},body:raw});
}
async function deliver(env: Env, row: Row, suffix='') {
  const subs = await env.DOT_DB.prepare('SELECT * FROM dot_subscriptions WHERE expires_at > ?').bind(now()).all<Sub>();
  for (const sub of subs.results) {
    const eventId = 'dot_' + row.request_id + '_' + sub.id + suffix;
    try { const res = await signedPost(env, sub, {eventId,name:eventName,timestamp:row.created_at,data:{requestId:row.request_id,sessionId:row.session_id,turnId:row.turn_id,sequence:row.sequence},cursor:null},eventId); await env.DOT_DB.prepare('UPDATE dot_subscriptions SET last_delivery = ? WHERE id = ?').bind(res.ok?'delivered':'http_'+res.status,sub.id).run(); }
    catch { await env.DOT_DB.prepare('UPDATE dot_subscriptions SET last_delivery = ? WHERE id = ?').bind('failed',sub.id).run(); }
  }
}
async function recover(env: Env) {
  if (!env.DOT_DB || !env.DOT_HOST_TOKEN || !env.DOT_MCP_TOKEN || env.DOT_HOST_TOKEN===env.DOT_MCP_TOKEN) return;
  await env.DOT_DB.prepare("UPDATE dot_requests SET status='cancelled',updated_at=? WHERE status='pending' AND json_extract(body, '$.expiresAt') <= ?").bind(now(),now()).run();
  await expireApprovals(env);
  const rows=await env.DOT_DB.prepare("SELECT * FROM dot_requests WHERE status='pending' ORDER BY sequence LIMIT 100").all<Row>();
  for(const row of rows.results) await deliver(env,row);
 const approvals=await env.DOT_DB.prepare("SELECT a.approval_id,a.request_id FROM dot_approvals a JOIN dot_requests r ON r.request_id=a.request_id WHERE a.status='resolved' AND a.resolved_by IN ('host','timeout') AND r.status='claimed' AND json_extract(r.body,'$.expiresAt')>? AND NOT EXISTS(SELECT 1 FROM dot_cancellations c WHERE c.request_id=r.request_id) ORDER BY a.updated_at LIMIT 100").bind(now()).all<{approval_id:string;request_id:string}>();
 for(const a of approvals.results){const row=await get(env,a.request_id);if(row)await deliver(env,row,'_approval_'+a.approval_id);}

}
const fields = { requestId:{type:'string'}, claimId:{type:'string'} };
export const tools = [
 {name:'dot_request_approval',description:'Request host approval for one exact operation. Record is not a substitute for platform permission. Wait for a resolved allow and reread stopRequested, expiry and current policy immediately before the operation. Never repeat a result-unknown operation.',inputSchema:{type:'object',properties:{...fields,approvalId:{type:'string'},kind:{type:'string',enum:['tool','other']},summary:{type:'string',maxLength:500},detail:{type:'string',maxLength:10000}},required:['requestId','claimId','approvalId','kind','summary'],additionalProperties:false}},
  {name:'dot_get_recent_requests',description:'Read pending requests after a sequence cursor. Wake payloads can be absent; always use this tool after waking. Paginate using cursor. Only a successful acquired:true claim permits processing. Never re-execute claimed/unknown requests.',inputSchema:{type:'object',properties:{sinceSequence:{type:'integer',minimum:0},limit:{type:'integer',minimum:1,maximum:100}},additionalProperties:false},annotations:{readOnlyHint:true}},
  {name:'dot_get_request',description:'Read authoritative request status and original context.',inputSchema:{type:'object',properties:{requestId:fields.requestId},required:['requestId'],additionalProperties:false},annotations:{readOnlyHint:true}},
  {name:'dot_claim_request',description:'Atomically claim pending request once. Only acquired:true authorizes work. Retrying the same claim never grants another execution.',inputSchema:{type:'object',properties:fields,required:['requestId','claimId'],additionalProperties:false}},
  {name:'dot_complete_request',description:'Record final answer for an already claimed request. Must use same claimId. Repeating identical result is idempotent; changing result conflicts. Does not directly publish externally.',inputSchema:{type:'object',properties:{...fields,text:{type:'string',maxLength:10000},status:{type:'string',enum:['completed','failed']}},required:['requestId','claimId','text'],additionalProperties:false}}
];
export const events = [{name:eventName,description:'A new AURQIS request for this dot. Fetch recent requests, claim once, then write the final answer. Delivery is a wake-up, not evidence of execution.',delivery:['webhook'],inputSchema:{type:'object',properties:{},additionalProperties:false},payloadSchema:{type:'object',properties:{requestId:{type:'string'},sessionId:{type:'string'},turnId:{type:'string'},sequence:{type:'integer'}},required:['requestId','sessionId','turnId','sequence'],additionalProperties:false}}];
async function call(env: Env, name: string, a: Record<string, unknown>) {
  if (name === 'dot_get_recent_requests') { const since = a.sinceSequence ?? 0, limit = a.limit ?? 50; if (!Number.isSafeInteger(since) || Number(since)<0 || !Number.isInteger(limit) || Number(limit)<1 || Number(limit)>100) throw new Error('invalid_pagination'); const rows = await env.DOT_DB.prepare('SELECT * FROM dot_requests WHERE sequence > ? ORDER BY sequence LIMIT ?').bind(since,Number(limit)+1).all<Row>(); const page = rows.results.slice(0,Number(limit)); return {requests:page.map(view),cursor:page.at(-1)?.sequence ?? since,hasMore:rows.results.length>Number(limit)}; }
  if (!idOk(a.requestId)) throw new Error('invalid_request_id');
  let row = await get(env,a.requestId); if (!row) throw new Error('not_found');
  if (name === 'dot_get_request') return detailed(env,row);
  if (!idOk(a.claimId)) throw new Error('invalid_claim_id');
  if (name === 'dot_claim_request') { const r=await env.DOT_DB.prepare("UPDATE dot_requests SET status = 'claimed', claim_id = ?, updated_at = ? WHERE request_id = ? AND status = 'pending' AND json_extract(body, '$.expiresAt') > ?").bind(a.claimId,now(),a.requestId,now()).run(); return {acquired:r.meta.changes===1,request:view((await get(env,a.requestId))!)}; }
  if (name === 'dot_request_approval') {
 if(!idOk(a.approvalId)||!['tool','other'].includes(String(a.kind))||typeof a.summary!=='string'||!a.summary.length||a.summary.length>500||(a.detail!==undefined&&(typeof a.detail!=='string'||a.detail.length>10000))) throw new Error('invalid_approval');
 const timestamp=now();
 const requestBody=JSON.parse(row.body), seconds=requestBody.context?.approvalTimeoutSec ?? 1800;
 if(!Number.isInteger(seconds)||seconds<1||seconds>1800)throw new Error('invalid_approval_timeout');
 const expiresAt=new Date(Math.min(Date.parse(requestBody.expiresAt),Date.parse(timestamp)+seconds*1000)).toISOString();
 await env.DOT_DB.prepare("INSERT INTO dot_approvals (approval_id,request_id,claim_id,kind,summary,detail,status,expires_at,created_at,updated_at) SELECT ?,?,?,?,?,?,'pending',?,?,? WHERE EXISTS(SELECT 1 FROM dot_requests WHERE request_id=? AND claim_id=? AND status='claimed' AND json_extract(body,'$.expiresAt')>?) AND NOT EXISTS(SELECT 1 FROM dot_cancellations WHERE request_id=?) ON CONFLICT(approval_id) DO NOTHING").bind(a.approvalId,a.requestId,a.claimId,a.kind,a.summary,a.detail??null,expiresAt,timestamp,timestamp,a.requestId,a.claimId,timestamp,a.requestId).run();
 const stored=await env.DOT_DB.prepare("SELECT * FROM dot_approvals WHERE approval_id=?").bind(a.approvalId).first<Record<string,unknown>>();
 if(!stored||stored.request_id!==a.requestId||stored.claim_id!==a.claimId||stored.kind!==a.kind||stored.summary!==a.summary||stored.detail!==(a.detail??null))throw new Error('approval_conflict_or_request_inactive');
 return detailed(env,row);
 }
 if (name === 'dot_complete_request') {
    await expireApprovals(env);
    const status=a.status ?? 'completed'; if (!['completed','failed'].includes(String(status)) || typeof a.text!=='string' || a.text.length>10000) throw new Error('invalid_result');
    const result=JSON.stringify({text:a.text});
    const r=await env.DOT_DB.prepare("UPDATE dot_requests SET status = ?, result = ?, updated_at = ? WHERE request_id = ? AND status = 'claimed' AND claim_id = ? AND NOT EXISTS(SELECT 1 FROM dot_approvals WHERE request_id=? AND status='pending')").bind(status,result,now(),a.requestId,a.claimId,a.requestId).run();
    row=(await get(env,a.requestId))!; if (!r.meta.changes && !(row.claim_id===a.claimId && row.status===status && row.result===result)) throw new Error('result_conflict_or_not_claimed'); return view(row);
  }
  throw new Error('unknown_tool');
}
async function rpc(request: Request, env: Env) {
  const raw=await request.text(); if(raw.length>262144) return json({error:'too_large'},413); const r=JSON.parse(raw) as Record<string,unknown>; if (!obj(r)||r.jsonrpc!=='2.0'||typeof r.method!=='string') return json({error:'invalid_rpc'},400);
  if (r.id===undefined) return new Response(null,{status:202});
  const ok=(result:unknown)=>json({jsonrpc:'2.0',id:r.id,result}); const err=(message:string)=>json({jsonrpc:'2.0',id:r.id,error:{code:-32602,message}});
  const p=obj(r.params)?r.params:{};
  if (r.method==='initialize') return ok({protocolVersion:'2026-07-28',capabilities:{tools:{},events:{}},serverInfo:{name:'aurqis2-dot-adapter',version:'0.1.0'}});
  if (r.method==='server/discover') return ok({resultType:'complete',supportedVersions:['2026-07-28'],capabilities:{tools:{},events:{}},serverInfo:{name:'aurqis2-dot-adapter',version:'0.1.0'}});
  if (r.method==='ping') return ok({});
  if (r.method==='tools/list') return ok({tools});
  if (r.method==='events/list') return ok({events});
  if (r.method==='tools/call') { try {const result=await call(env,String(p.name),obj(p.arguments)?p.arguments:{});return ok({content:[{type:'text',text:JSON.stringify(result)}],structuredContent:result,isError:false});} catch(e) {return ok({content:[{type:'text',text:e instanceof Error?e.message:'tool_error'}],isError:true});} }
  if (r.method==='events/subscribe'||r.method==='events/unsubscribe') {
    if(p.name!==eventName || (p.arguments!==undefined && (!obj(p.arguments)||Object.keys(p.arguments).length))) return err('invalid_event');
    const d=obj(p.delivery)?p.delivery:{}; if(d.mode!=='webhook'||typeof d.url!=='string'||!callbackAllowed(d.url,env)) return err('callback_not_allowed');
    const id='sub_'+(await hash(d.url+'|'+eventName)).slice(0,32);
    if(r.method==='events/unsubscribe') {await env.DOT_DB.prepare('DELETE FROM dot_subscriptions WHERE id = ?').bind(id).run();return ok({});}
    if(typeof d.secret!=='string'||!/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(d.secret)) return err('invalid_secret');
    const size=atob(d.secret.slice(6)).length; if(size<24||size>64) return err('invalid_secret');
    if(p.ttlMs!==undefined && (typeof p.ttlMs!=='number'||!Number.isFinite(p.ttlMs)||p.ttlMs<=0)) return err('invalid_ttl');
    const expires_at=new Date(Date.now()+Math.min(Number(p.ttlMs??259200000),2592000000)).toISOString();
    const sub={id,url:d.url,secret:d.secret,expires_at};const challenge=crypto.randomUUID();
    try { const res=await signedPost(env,sub,{type:'verification',challenge},'verify_'+crypto.randomUUID()); if(!res.ok || (await res.json() as {challenge?:string}).challenge!==challenge) return err('callback_verification_failed'); } catch { return err('callback_verification_failed'); }
    await env.DOT_DB.prepare('INSERT INTO dot_subscriptions (id,url,secret,expires_at) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET secret=excluded.secret, expires_at=excluded.expires_at').bind(id,d.url,d.secret,expires_at).run();
    return ok({id,refreshBefore:expires_at,cursor:null,truncated:false});
  }
  return err('method_not_found');
}
export default { async scheduled(_event: unknown, env: Env, ctx: Context) { ctx.waitUntil(recover(env)); }, async fetch(request: Request, env: Env, ctx: Context): Promise<Response> {
  const path=new URL(request.url).pathname;
  if(path==='/health') return new Response('ok');
  if (!env.DOT_DB || !env.DOT_HOST_TOKEN || !env.DOT_MCP_TOKEN || env.DOT_HOST_TOKEN===env.DOT_MCP_TOKEN) return json({error:'dot_not_configured'},503);
  try {
    if(path==='/mcp') {if(request.method!=='POST') return json({error:'method_not_allowed'},405); if(!await authenticated(request,env.DOT_MCP_TOKEN)) return json({error:'unauthorized'},401); if(Number(request.headers.get('content-length')||0)>262144) return json({error:'too_large'},413); return await rpc(request,env);}
    if(path==='/dot/status' && request.method==='GET') return await authenticated(request,env.DOT_HOST_TOKEN)?json({ok:true,service:'dot-adapter',capabilities:{canEdit:true,canPlan:false,canInterrupt:false,canResume:false,canStream:false}}):json({error:'unauthorized'},401);
    if(!path.startsWith('/dot/requests')) return json({error:'not_found'},404);
    if(!await authenticated(request,env.DOT_HOST_TOKEN)) return json({error:'unauthorized'},401);
    if(path==='/dot/requests' && request.method==='POST') {
      const raw=await request.text(); if(raw.length>100000) return json({error:'too_large'},413); const a=JSON.parse(raw);
      if(!obj(a)||!idOk(a.requestId)||!idOk(a.sessionId)||!idOk(a.turnId)||typeof a.text!=='string'||a.text.length>50000||typeof a.expiresAt!=='string'||!Number.isFinite(Date.parse(a.expiresAt))||Object.keys(a).some(k=>!['requestId','sessionId','turnId','text','context','expiresAt'].includes(k))) return json({error:'invalid_request'},400);
      a.expiresAt=new Date(a.expiresAt as string).toISOString(); const body=canonical(a), timestamp=now(); const inserted=await env.DOT_DB.prepare("INSERT INTO dot_requests (request_id,session_id,turn_id,body,status,created_at,updated_at) VALUES (?,?,?,?,CASE WHEN EXISTS(SELECT 1 FROM dot_cancellations WHERE request_id = ?) OR ? <= ? THEN 'cancelled' ELSE 'pending' END,?,?) ON CONFLICT(request_id) DO NOTHING").bind(a.requestId,a.sessionId,a.turnId,body,a.requestId,a.expiresAt,timestamp,timestamp,timestamp).run();
      const row=(await get(env,a.requestId))!; if(row.body!==body) return json({error:'idempotency_conflict'},409);
      if(inserted.meta.changes && row.status==='pending') ctx.waitUntil(deliver(env,row)); return json(view(row),inserted.meta.changes?201:200);
    }

    const approvalRoute=path.match(/^\/dot\/requests\/([^/]+)\/approvals\/([^/]+)\/respond$/);
    if(approvalRoute && request.method==='POST') {
      const id=decodeURIComponent(approvalRoute[1]), approvalId=decodeURIComponent(approvalRoute[2]);
      const raw=await request.text();if(raw.length>12000)return json({error:'too_large'},413);
      const a=JSON.parse(raw);if(!idOk(id)||!idOk(approvalId)||!obj(a)||!['allow','deny'].includes(String(a.decision))||(a.message!==undefined&&(typeof a.message!=='string'||a.message.length>10000))||Object.keys(a).some(k=>!['decision','message'].includes(k)))return json({error:'invalid_approval'},400);
      await expireApprovals(env);
      await env.DOT_DB.prepare("UPDATE dot_approvals SET status='resolved',decision=?,message=?,resolved_by='host',updated_at=? WHERE request_id=? AND approval_id=? AND status='pending' AND expires_at>? AND EXISTS(SELECT 1 FROM dot_requests WHERE request_id=? AND status='claimed' AND json_extract(body,'$.expiresAt')>?) AND NOT EXISTS(SELECT 1 FROM dot_cancellations WHERE request_id=?)").bind(a.decision,a.message??null,now(),id,approvalId,now(),id,now(),id).run();
      const stored=await env.DOT_DB.prepare("SELECT * FROM dot_approvals WHERE request_id=? AND approval_id=?").bind(id,approvalId).first<Record<string,unknown>>();
      if(!stored)return json({error:'not_found'},404);
      if(stored.decision!==a.decision||stored.message!==(a.message??null))return json({error:'approval_conflict_or_expired'},409);
      const row=await get(env,id);if(row && stored.resolved_by==='host')ctx.waitUntil(deliver(env,row,'_approval_'+approvalId));return row?json(await detailed(env,row)):json({error:'not_found'},404);
    }

    const match=path.match(/^\/dot\/requests\/([^/]+)(\/cancel)?$/); if(!match) return json({error:'not_found'},404); const id=decodeURIComponent(match[1]); if(!idOk(id)) return json({error:'invalid_request_id'},400);
    if(match[2] && request.method==='POST') {await env.DOT_DB.prepare('INSERT INTO dot_cancellations (request_id) VALUES (?) ON CONFLICT(request_id) DO NOTHING').bind(id).run();const res=await env.DOT_DB.prepare("UPDATE dot_requests SET status='cancelled',updated_at=? WHERE request_id=? AND status='pending'").bind(now(),id).run();await expireApprovals(env);const row=await get(env,id);return row?json({cancelled:res.meta.changes===1,request:view(row)},(res.meta.changes||row.status==='cancelled')?200:409):json({cancelled:true,requestId:id},200);}
    if(!match[2] && request.method==='GET') {const row=await get(env,id);return row?json(await detailed(env,row)):json({error:'not_found'},404);}
    return json({error:'method_not_allowed'},405);
  } catch {return json({error:'request_failed'},400);}
} };

