// Offline full-path test: stdio adapter -> actual relay Worker -> MCP claim/complete -> stdio.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import worker from '../../apps/relay/src/index.ts';

test('stdio + real relay + MCP round trip, duplicate and restart replay', {timeout:20000}, async()=>{
 const dir=mkdtempSync(join(tmpdir(),'aurqis2-dot-test-'));
 const db=new DatabaseSync(':memory:');
 db.exec(readFileSync(new URL('../../apps/relay/migrations/0001_dot.sql',import.meta.url),'utf8'));
 const wrap=(sql,values=[])=>({bind(...v){return wrap(sql,v)},async first(){return db.prepare(sql).get(...values)||null},async all(){return {results:db.prepare(sql).all(...values)}},async run(){return {meta:{changes:Number(db.prepare(sql).run(...values).changes)}}}});
 const env={DOT_DB:{prepare:wrap},DOT_HOST_TOKEN:'host-test',DOT_MCP_TOKEN:'dot-test'};
 const waits=[];
 const server=createServer(async(req,res)=>{
  try {
   const chunks=[];for await(const chunk of req)chunks.push(chunk);
   const body=Buffer.concat(chunks);
   const reply=await worker.fetch(new Request('http://127.0.0.1'+req.url,{method:req.method,headers:req.headers,body:body.length?body:undefined}),env,{waitUntil(p){waits.push(p)}});
   res.writeHead(reply.status,Object.fromEntries(reply.headers));res.end(Buffer.from(await reply.arrayBuffer()));
  }catch{res.writeHead(500);res.end('{}')}
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const base='http://127.0.0.1:'+server.address().port;
 let child;const received=[];
 function launch(){
  child=spawn('python',[fileURLToPath(new URL('./main.py',import.meta.url))],{windowsHide:true,env:{...process.env,AURQIS2_DOT_RELAY_URL:base,AURQIS2_DOT_HOST_TOKEN:'host-test',AURQIS2_DOT_STATE_DIR:dir},stdio:['pipe','pipe','pipe']});
  let buf=''; child.stdout.setEncoding('utf8');child.stdout.on('data',s=>{buf+=s;let n;while((n=buf.indexOf('\n'))>=0){received.push(JSON.parse(buf.slice(0,n)));buf=buf.slice(n+1)}});
 }
 const delay=ms=>new Promise(r=>setTimeout(r,ms));
 async function until(check){const end=Date.now()+7000;while(Date.now()<end){const v=check();if(v)return v;await delay(20)}throw Error('timeout')}
 let id=0;
 async function rpc(method,params={}){const n=++id;child.stdin.write(JSON.stringify({jsonrpc:'2.0',protocolVersion:'1',id:n,method,params})+'\n');return until(()=>received.find(x=>x.id===n))}
 async function mcp(name,args){const r=await fetch(base+'/mcp',{method:'POST',headers:{authorization:'Bearer dot-test'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})});return (await r.json()).result}
 async function stop(){const p=new Promise(r=>child.once('exit',r));child.stdin.end();await p;child=undefined}
 try{
  launch();assert.equal((await rpc('describe')).result.route,'mcp');
  assert.equal((await rpc('session.create',{sessionId:'s1',operationId:'c1',cwd:dir,role:'edit',permissionPolicy:{mode:'edit',exec:'on-request',approval:'on-request'}})).result.ok,true);
  const input={sessionId:'s1',operationId:'send1',text:'こんにちは'};
  assert.equal((await rpc('session.send',input)).result.ok,true);
  let requests=[];for(let i=0;i<100;i++){requests=(await mcp('dot_get_recent_requests',{})).structuredContent.requests;if(requests.length)break;await delay(20)}
  assert.equal(requests.length,1);const rid=requests[0].requestId;
  assert.equal((await mcp('dot_claim_request',{requestId:rid,claimId:'claim1'})).structuredContent.acquired,true);
  assert.equal((await mcp('dot_claim_request',{requestId:rid,claimId:'claim1'})).structuredContent.acquired,false);
  assert.equal((await mcp('dot_request_approval',{requestId:rid,claimId:'claim1',approvalId:'test-command-1',kind:'tool',summary:'python test.py; cwd='+dir})).isError,false);
  const approvalEvent=await until(()=>received.find(x=>x.params?.type==='approval.requested'));
  assert.equal(approvalEvent.params.approvalId,'test-command-1');
  assert.equal((await mcp('dot_complete_request',{requestId:rid,claimId:'claim1',text:'premature'})).isError,true);
  const answer={operationId:'approval-answer-1',approvalId:'test-command-1',decision:'allow'};
  assert.equal((await rpc('approval.respond',answer)).result.ok,true);
  assert.equal((await rpc('approval.respond',answer)).result.ok,true);
  const resolved=await until(()=>received.find(x=>x.params?.type==='approval.resolved'));
  assert.equal(resolved.params.decision,'allow');
  assert.equal((await mcp('dot_complete_request',{requestId:rid,claimId:'claim1',text:'確認しました'})).isError,false);
  const terminal=await until(()=>received.find(x=>x.params?.type==='turn.completed'));
  assert.equal(terminal.params.finalText,'確認しました');
  assert.equal((await rpc('session.send',input)).result.ok,true);
  assert.equal((await mcp('dot_get_recent_requests',{})).structuredContent.requests.length,1);
  await stop();launch();
  const replay=await rpc('session.replay',{sessionId:'s1',fromSeq:1});
  assert.deepEqual(replay.result.events.map(x=>x.type),['approval.requested','approval.resolved','message.completed','turn.completed']);
  assert.equal((await rpc('session.send',input)).result.ok,true);
  assert.equal((await mcp('dot_get_recent_requests',{})).structuredContent.requests.length,1);
  await stop();await Promise.all(waits);
 }finally{
  if(child)child.kill();await new Promise(r=>server.close(r));db.close();
  // Only remove the directory created by mkdtemp above, never user/session state.
  if(resolve(dir).startsWith(resolve(tmpdir())+requireSeparator()) && dir.includes('aurqis2-dot-test-'))rmSync(dir,{recursive:true,force:true});
 }
});
function requireSeparator(){return process.platform==='win32'?'\\':'/'}
