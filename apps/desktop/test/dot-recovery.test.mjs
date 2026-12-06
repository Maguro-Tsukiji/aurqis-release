import {test} from 'node:test';
import assert from 'node:assert/strict';
import {restoreDotMessages,dotReplayIsIdle,markDotCompletion} from '../src/dot-recovery.ts';
const e=(type,seq,extra={})=>({type,seq,sessionId:'s',turnId:'t',...extra});
const make=r=>({id:'restored-'+r.turnId,chatId:'c',kind:'agent',sessionId:'s',...r});
const restore=(m,events)=>restoreDotMessages(m,events,'c','s',make);
test('completed replay renders once across repeated fetches and paired terminal events',()=>{
 const events=[e('message.completed',3,{text:'hello'}),e('turn.completed',4,{finalText:'hello'})];
 const once=restore([],events);assert.equal(once.messages.length,1);assert.equal(once.terminal,true);
 assert.deepEqual(restore(once.messages,events).messages,once.messages);
});
test('legacy displayed text and streaming reply are reconciled rather than duplicated',()=>{
 const old={id:'old',chatId:'c',kind:'agent',sessionId:'s',text:'hello'};
 assert.equal(restore([old],[e('message.completed',3,{text:'hello'})]).messages.length,1);
 const partial={...old,text:'hel',streaming:true,turnId:'t'};const r=restore([partial],[e('message.completed',3,{text:'hello'})]);
 assert.equal(r.messages.length,1);assert.equal(r.messages[0].id,'old');assert.equal(r.messages[0].text,'hello');assert.equal(r.messages[0].streaming,false);
});
test('distinct turns with identical text remain distinct when IDs are available',()=>{
 const r=restore([],[e('message.completed',3,{text:'same'}),e('message.completed',6,{text:'same',turnId:'t2'})]);assert.equal(r.messages.length,2);
});
test('foreign, malformed and approval events cannot produce messages or actions',()=>{
 const r=restore([],[null,e('message.completed',1,{text:'foreign',sessionId:'other'}),e('message.completed',0,{text:'bad'}),e('approval.requested',2),e('tool.activity',3),e('message.delta',4,{text:'partial'})]);assert.deepEqual(r,{messages:[],terminal:false});
});
test('latest turn start keeps busy; missing terminal does not fabricate completion',()=>{
 assert.equal(restore([],[e('turn.completed',2),e('turn.started',3,{turnId:'new'})]).terminal,false);
 assert.equal(restore([],[e('message.completed',1,{text:'text'})]).terminal,false);
});

test('busy clear requires explicit current idle metadata, not old terminal history',()=>{
 for(const v of [null,{}, {events:[e('turn.completed',1)]},{activeTurnId:'pending',closed:false},{activeTurnId:null},{activeTurnId:undefined,closed:false}])assert.equal(dotReplayIsIdle(v),false);
 assert.equal(dotReplayIsIdle({activeTurnId:null,closed:false}),true);
 assert.equal(dotReplayIsIdle({activeTurnId:null,closed:true}),true);
});

test('historical completion cannot overwrite current unidentified streaming message',()=>{
 const current={id:'current',chatId:'c',kind:'agent',sessionId:'s',text:'new partial',streaming:true};
 const r=restore([current],[e('message.completed',3,{text:'old answer'})]);assert.equal(r.messages.length,2);assert.deepEqual(r.messages[0],current);
});

test('recovery/live completion race is marked synchronously before render; replay never forwards',()=>{
 for (const order of [['replay','live'],['live','replay']]) {
  const seen=new Set();let forwards=0;
  for(const kind of order){const fresh=markDotCompletion(seen,'s','t');if(kind==='live'&&fresh)forwards++;}
  assert.equal(forwards,order[0]==='live'?1:0);assert.equal(markDotCompletion(seen,'s','t'),false);
  assert.equal(markDotCompletion(seen,'s','new-turn'),true);
 }
});
