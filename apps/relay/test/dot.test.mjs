import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker from '../src/index.ts';
function fixture() {
 const db=new DatabaseSync(':memory:'); db.exec(readFileSync(new URL('../migrations/0001_dot.sql',import.meta.url),'utf8'));
 const wrap=(sql,values=[])=>({bind(...v){return wrap(sql,v)},async first(){return db.prepare(sql).get(...values)||null},async all(){return {results:db.prepare(sql).all(...values)}},async run(){return {meta:{changes:Number(db.prepare(sql).run(...values).changes)}}}});
 const env={DOT_DB:{prepare:wrap},DOT_HOST_TOKEN:'host-test',DOT_MCP_TOKEN:'dot-test',DOT_CALLBACK_HOSTS:'callbacks.example.org'};
 const waits=[]; const ctx={waitUntil(p){waits.push(p)}};
 const send=(path,body,token='host-test',method=body?'POST':'GET')=>worker.fetch(new Request('https://relay.example.org'+path,{method,headers:{authorization:'Bearer '+token},body:body?JSON.stringify(body):undefined}),env,ctx);
 const rpc=async(name,args)=>{const r=await send('/mcp',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}},'dot-test');return (await r.json()).result};
 return {env,send,rpc,waits,db};
}
const body={requestId:'req_1',sessionId:'s1',turnId:'t1',text:'hello',expiresAt:new Date(Date.now()+1800000).toISOString(),context:{role:'assistant'}};
test('auth scope isolation and fail closed configuration',async()=>{const f=fixture(); assert.equal((await f.send('/dot/requests',body,'dot-test')).status,401);assert.equal((await f.send('/mcp',{jsonrpc:'2.0',id:1,method:'tools/list'},'host-test')).status,401);assert.equal((await f.send('/dot/status')).status,200);f.env.DOT_MCP_TOKEN=f.env.DOT_HOST_TOKEN;assert.equal((await f.send('/dot/status')).status,503)});
test('idempotent insertion, conflict and cursor',async()=>{const f=fixture();assert.equal((await f.send('/dot/requests',body)).status,201);assert.equal((await f.send('/dot/requests',body)).status,200);assert.equal((await f.send('/dot/requests',{...body,text:'changed'})).status,409);const r=await f.rpc('dot_get_recent_requests',{});assert.equal(r.structuredContent.requests.length,1);assert.equal(r.structuredContent.cursor,1);assert.equal((await f.rpc('dot_get_recent_requests',{sinceSequence:1})).structuredContent.requests.length,0);await Promise.all(f.waits)});
test('claim once; retry does not reacquire; complete only matching claim',async()=>{const f=fixture();await f.send('/dot/requests',body);const a={requestId:'req_1',claimId:'c1'};assert.equal((await f.rpc('dot_claim_request',a)).structuredContent.acquired,true);assert.equal((await f.rpc('dot_claim_request',a)).structuredContent.acquired,false);assert.equal((await f.rpc('dot_claim_request',{...a,claimId:'c2'})).structuredContent.acquired,false);assert.equal((await f.rpc('dot_complete_request',{...a,claimId:'c2',text:'wrong'})).isError,true);assert.equal((await f.rpc('dot_complete_request',{...a,text:'done'})).structuredContent.result.text,'done');assert.equal((await f.rpc('dot_complete_request',{...a,text:'done'})).isError,false);assert.equal((await f.rpc('dot_complete_request',{...a,text:'different'})).isError,true);await Promise.all(f.waits)});
test('cancel pending only, cannot interrupt claimed work',async()=>{const f=fixture();await f.send('/dot/requests',body);assert.equal((await f.send('/dot/requests/req_1/cancel',{})).status,200);assert.equal((await f.rpc('dot_claim_request',{requestId:'req_1',claimId:'c'})).structuredContent.acquired,false);await f.send('/dot/requests',{...body,requestId:'req_2'});await f.rpc('dot_claim_request',{requestId:'req_2',claimId:'c'});assert.equal((await f.send('/dot/requests/req_2/cancel',{})).status,409);await Promise.all(f.waits)});
test('event discovery and unapproved callback blocked without network',async()=>{const f=fixture();let r=await f.send('/mcp',{jsonrpc:'2.0',id:1,method:'events/list'},'dot-test');assert.equal((await r.json()).result.events[0].name,'dot.request.created');r=await f.send('/mcp',{jsonrpc:'2.0',id:1,method:'events/subscribe',params:{name:'dot.request.created',delivery:{mode:'webhook',url:'https://evil.example.net',secret:'whsec_'+btoa('a'.repeat(32))}}},'dot-test');assert.equal((await r.json()).error.message,'callback_not_allowed')});
test('signed verification and delivery use stable event identity; unsubscribe removes',async()=>{const f=fixture();const original=globalThis.fetch;const seen=[];globalThis.fetch=async(url,opts)=>{const payload=JSON.parse(opts.body);seen.push({url,opts,payload});const key=await crypto.subtle.importKey('raw',new TextEncoder().encode('a'.repeat(32)),{name:'HMAC',hash:'SHA-256'},false,['sign']);const sig=new Uint8Array(await crypto.subtle.sign('HMAC',key,new TextEncoder().encode(opts.headers['webhook-id']+'.'+opts.headers['webhook-timestamp']+'.'+opts.body)));assert.equal(opts.headers['webhook-signature'],'v1,'+btoa(String.fromCharCode(...sig)));assert.equal(opts.redirect,'manual');return new Response(JSON.stringify({challenge:payload.challenge}),{status:200})};try{const params={name:'dot.request.created',arguments:{},delivery:{mode:'webhook',url:'https://callbacks.example.org/dot',secret:'whsec_'+btoa('a'.repeat(32))}};const sub=await f.send('/mcp',{jsonrpc:'2.0',id:1,method:'events/subscribe',params},'dot-test');assert.ok((await sub.json()).result.id);await f.send('/dot/requests',body);await Promise.all(f.waits);assert.equal(seen.length,2);assert.equal(seen[1].payload.name,'dot.request.created');assert.equal(seen[1].payload.data.requestId,body.requestId);await f.send('/dot/requests',body);await Promise.all(f.waits);assert.equal(seen.length,2);await f.send('/mcp',{jsonrpc:'2.0',id:1,method:'events/unsubscribe',params},'dot-test');await f.send('/dot/requests',{...body,requestId:'req_2'});await Promise.all(f.waits);assert.equal(seen.length,2)}finally{globalThis.fetch=original}});

test('cancel before create leaves tombstone; expiry rejects claim; result length bounded',async()=> {
 const f=fixture(); assert.equal((await f.send('/dot/requests/req_1/cancel',{})).status,200);
 assert.equal((await (await f.send('/dot/requests',body)).json()).status,'cancelled');
 assert.equal((await f.rpc('dot_claim_request',{requestId:'req_1',claimId:'c'})).structuredContent.acquired,false);
 const expired={...body,requestId:'old',expiresAt:new Date(Date.now()-1).toISOString()};
 assert.equal((await (await f.send('/dot/requests',expired)).json()).status,'cancelled');
 await f.send('/dot/requests',{...body,requestId:'fresh'}); await f.rpc('dot_claim_request',{requestId:'fresh',claimId:'c'});
 assert.equal((await f.rpc('dot_complete_request',{requestId:'fresh',claimId:'c',text:'x'.repeat(10001)})).isError,true);
 await Promise.all(f.waits);
});
test('scheduled recovery retries lost callback with same identity and stops after claim',async()=>{
 const f=fixture(), original=globalThis.fetch, seen=[]; let fail=true;
 globalThis.fetch=async(_url,opts)=>{const p=JSON.parse(opts.body);if(p.type==='verification')return new Response(JSON.stringify({challenge:p.challenge}));seen.push(p.eventId); if(fail)throw Error('offline');return new Response('{}')};
 try {
  const params={name:'dot.request.created',delivery:{mode:'webhook',url:'https://callbacks.example.org/dot',secret:'whsec_'+btoa('a'.repeat(32))}};
  await f.send('/mcp',{jsonrpc:'2.0',id:1,method:'events/subscribe',params},'dot-test');
  await f.send('/dot/requests',body);await Promise.all(f.waits);assert.equal(seen.length,1);fail=false;
  const pending=[];await worker.scheduled({},f.env,{waitUntil(p){pending.push(p)}});await Promise.all(pending);
  assert.equal(seen.length,2);assert.equal(seen[0],seen[1]);
  await f.rpc('dot_claim_request',{requestId:'req_1',claimId:'c'});await worker.scheduled({},f.env,{waitUntil(p){pending.push(p)}});await Promise.all(pending);assert.equal(seen.length,2);
 } finally{globalThis.fetch=original;}
});


test('pending request expiring before claim cannot acquire',async()=>{
 const f=fixture();await f.send('/dot/requests',body);await Promise.all(f.waits);
 f.db.prepare("UPDATE dot_requests SET body=json_set(body,'$.expiresAt',?) WHERE request_id=?").run(new Date(Date.now()-1000).toISOString(),body.requestId);
 assert.equal((await f.rpc('dot_claim_request',{requestId:body.requestId,claimId:'late'})).structuredContent.acquired,false);
 const ps=[];await worker.scheduled({},f.env,{waitUntil(p){ps.push(p)}});await Promise.all(ps);
 assert.equal((await f.rpc('dot_get_request',{requestId:body.requestId})).structuredContent.status,'cancelled');
});
test('approval bridge exact claim, immutable host decision and completion gate',async()=>{
 const f=fixture();await f.send('/dot/requests',body);await f.rpc('dot_claim_request',{requestId:body.requestId,claimId:'c'});
 const a={requestId:body.requestId,claimId:'wrong',approvalId:'a1',kind:'tool',summary:'Edit a.txt',detail:'exact patch'};
 assert.equal((await f.rpc('dot_request_approval',a)).isError,true);a.claimId='c';
 assert.equal((await f.rpc('dot_request_approval',a)).structuredContent.approvals[0].status,'pending');
 assert.equal((await f.rpc('dot_request_approval',{...a,summary:'different'})).isError,true);
 assert.equal((await f.rpc('dot_complete_request',{requestId:body.requestId,claimId:'c',text:'done'})).isError,true);
 const path='/dot/requests/req_1/approvals/a1/respond';
 assert.equal((await f.send(path,{decision:'allow'},'dot-test')).status,401);
 assert.equal((await f.send(path,{decision:'allow'})).status,200);
 assert.equal((await f.send(path,{decision:'allow'})).status,200);
 assert.equal((await f.send(path,{decision:'deny'})).status,409);
 assert.equal((await f.rpc('dot_get_request',{requestId:body.requestId})).structuredContent.approvals[0].decision,'allow');
 assert.equal((await f.rpc('dot_complete_request',{requestId:body.requestId,claimId:'c',text:'done'})).isError,false);
 await Promise.all(f.waits);
});
test('stop and expiry deny unresolved approvals; no new approval after stop',async()=>{
 for(const stop of [true,false]){
 const f=fixture();await f.send('/dot/requests',body);await f.rpc('dot_claim_request',{requestId:body.requestId,claimId:'c'});
 const a={requestId:body.requestId,claimId:'c',approvalId:'a1',kind:'tool',summary:'Run command'};
 await f.rpc('dot_request_approval',a);
 if(stop)await f.send('/dot/requests/req_1/cancel',{});
 else f.db.prepare("UPDATE dot_requests SET body=json_set(body,'$.expiresAt',?) WHERE request_id=?").run(new Date(Date.now()-1000).toISOString(),body.requestId);
 const r=(await f.rpc('dot_get_request',{requestId:body.requestId})).structuredContent;
 assert.equal(r.approvals[0].decision,'deny');assert.equal(r.approvals[0].by,stop?'session_end':'timeout');
 assert.equal((await f.send('/dot/requests/req_1/approvals/a1/respond',{decision:'allow'})).status,409);
 assert.equal((await f.rpc('dot_request_approval',{...a,approvalId:'a2'})).isError,true);
 await Promise.all(f.waits);
 }
});

test('approval resolution wake identity differs from creation and retries only same claim',async()=>{
 const f=fixture(),original=globalThis.fetch,seen=[];
 globalThis.fetch=async(_url,opts)=>{const p=JSON.parse(opts.body);if(p.type==='verification')return new Response(JSON.stringify({challenge:p.challenge}));seen.push(p.eventId);return new Response('{}')};
 try{
 const params={name:'dot.request.created',delivery:{mode:'webhook',url:'https://callbacks.example.org/dot',secret:'whsec_'+btoa('a'.repeat(32))}};
 await f.send('/mcp',{jsonrpc:'2.0',id:1,method:'events/subscribe',params},'dot-test');
 await f.send('/dot/requests',body);await Promise.all(f.waits);
 await f.rpc('dot_claim_request',{requestId:body.requestId,claimId:'c'});
 await f.rpc('dot_request_approval',{requestId:body.requestId,claimId:'c',approvalId:'a1',kind:'tool',summary:'edit'});
 await f.send('/dot/requests/req_1/approvals/a1/respond',{decision:'allow'});await Promise.all(f.waits);
 assert.equal(seen.length,2);assert.notEqual(seen[0],seen[1]);
 const ps=[];await worker.scheduled({},f.env,{waitUntil(p){ps.push(p)}});await Promise.all(ps);
 assert.equal(seen[2],seen[1]);
 await f.rpc('dot_complete_request',{requestId:body.requestId,claimId:'c',text:'done'});
 await worker.scheduled({},f.env,{waitUntil(p){ps.push(p)}});await Promise.all(ps);assert.equal(seen.length,3);
 }finally{globalThis.fetch=original}
});


test('per-approval timeout is bounded, immutable and enforced at response',async()=>{
 const f=fixture();await f.send('/dot/requests',{...body,context:{approvalTimeoutSec:30}});
 await f.rpc('dot_claim_request',{requestId:body.requestId,claimId:'c'});
 const a={requestId:body.requestId,claimId:'c',approvalId:'a1',kind:'tool',summary:'edit'};
 const first=(await f.rpc('dot_request_approval',a)).structuredContent.approvals[0];
 assert.equal(Date.parse(first.expiresAt)-Date.parse(first.createdAt),30000);
 assert.equal((await f.rpc('dot_request_approval',a)).structuredContent.approvals[0].expiresAt,first.expiresAt);
 f.db.prepare("UPDATE dot_approvals SET expires_at=? WHERE approval_id=?").run(new Date(Date.now()-1).toISOString(),'a1');
 assert.equal((await f.send('/dot/requests/req_1/approvals/a1/respond',{decision:'allow'})).status,409);
 const expired=(await f.rpc('dot_get_request',{requestId:body.requestId})).structuredContent.approvals[0];
 assert.equal(expired.decision,'deny');assert.equal(expired.by,'timeout');
 await Promise.all(f.waits);
});
test('approval default is 1800 seconds capped by request deadline; invalid override rejected',async()=>{
 for(const seconds of [undefined,60,0,1801]){
 const f=fixture();const expiresAt=new Date(Date.now()+10000).toISOString();
 await f.send('/dot/requests',{...body,expiresAt,context:seconds===undefined?{}:{approvalTimeoutSec:seconds}});
 await f.rpc('dot_claim_request',{requestId:body.requestId,claimId:'c'});
 const result=await f.rpc('dot_request_approval',{requestId:body.requestId,claimId:'c',approvalId:'a1',kind:'other',summary:'test'});
 if(seconds===0||seconds===1801) assert.equal(result.isError,true);else assert.equal(result.structuredContent.approvals[0].expiresAt,expiresAt);
 await Promise.all(f.waits);
 }
 const f=fixture();await f.send('/dot/requests',{...body,expiresAt:new Date(Date.now()+3600000).toISOString()});
 await f.rpc('dot_claim_request',{requestId:body.requestId,claimId:'c'});
 const a=(await f.rpc('dot_request_approval',{requestId:body.requestId,claimId:'c',approvalId:'a1',kind:'other',summary:'default'})).structuredContent.approvals[0];
 assert.equal(Date.parse(a.expiresAt)-Date.parse(a.createdAt),1800000);await Promise.all(f.waits);
});


test('individual approval timeout wakes same claim with stable ID and stops after completion',async()=>{
 const f=fixture(),original=globalThis.fetch,seen=[];
 globalThis.fetch=async(_url,opts)=>{const p=JSON.parse(opts.body);if(p.type==='verification')return new Response(JSON.stringify({challenge:p.challenge}));seen.push(p.eventId);return new Response('{}')};
 try{
 const params={name:'dot.request.created',delivery:{mode:'webhook',url:'https://callbacks.example.org/dot',secret:'whsec_'+btoa('a'.repeat(32))}};
 await f.send('/mcp',{jsonrpc:'2.0',id:1,method:'events/subscribe',params},'dot-test');
 await f.send('/dot/requests',body);await Promise.all(f.waits);
 await f.rpc('dot_claim_request',{requestId:body.requestId,claimId:'c'});
 await f.rpc('dot_request_approval',{requestId:body.requestId,claimId:'c',approvalId:'timeout-a1',kind:'tool',summary:'test command'});
 f.db.prepare("UPDATE dot_approvals SET expires_at=? WHERE approval_id=?").run(new Date(Date.now()-1).toISOString(),'timeout-a1');
 const ps=[];await worker.scheduled({},f.env,{waitUntil(p){ps.push(p)}});await Promise.all(ps);
 assert.equal(seen.length,2);assert.notEqual(seen[0],seen[1]);
 const row=(await f.rpc('dot_get_request',{requestId:body.requestId})).structuredContent;
 assert.equal(row.status,'claimed');assert.equal(row.approvals[0].decision,'deny');assert.equal(row.approvals[0].by,'timeout');
 await worker.scheduled({},f.env,{waitUntil(p){ps.push(p)}});await Promise.all(ps);assert.equal(seen[2],seen[1]);
 await f.rpc('dot_complete_request',{requestId:body.requestId,claimId:'c',text:'Command was not run; approval expired.'});
 await worker.scheduled({},f.env,{waitUntil(p){ps.push(p)}});await Promise.all(ps);assert.equal(seen.length,3);
 }finally{globalThis.fetch=original}
});
