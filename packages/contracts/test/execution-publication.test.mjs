import {test} from 'node:test';
import assert from 'node:assert/strict';
import {parseDaemonControlRequest} from '../src/daemon-control.ts';
import {parseTerminalHistory,parseTerminalTargets} from '../src/device-terminal.ts';
import {parseDemoCall} from '../src/demo.ts';
const base={protocolVersion:1,id:'request',daemonInstanceId:'daemon'};
test('execution authorization is explicit, bounded and cannot inject a platform identity',()=>{
 const payload={registrationId:'agent',agentRevision:1,expectedRevision:0,workspaceIds:['b','a','a']};
 assert.deepEqual(parseDaemonControlRequest({...base,operation:'execution.authorize',payload}).payload.workspaceIds,['a','b']);
 for(const changes of [{ownerSubject:'other'},{target:{}},{workspaceIds:[]},{workspaceIds:['../escape']},{workspaceIds:Array(65).fill('a')},{agentRevision:0},{expectedRevision:-1}])assert.throws(()=>parseDaemonControlRequest({...base,operation:'execution.authorize',payload:{...payload,...changes}}));
 for(const operation of ['execution.authorize','execution.revoke','execution.list'])assert.throws(()=>parseDemoCall({operation,payload}));
 assert.throws(()=>parseDaemonControlRequest({...base,operation:'execution.revoke',payload:{registrationId:'agent',expectedRevision:0}}));
 assert.throws(()=>parseDaemonControlRequest({...base,operation:'execution.list',payload:{owner:'other'}}));
});

test('interactive access requires explicit boolean consent in the local grant',()=>{
 const payload={registrationId:'claude',agentRevision:1,expectedRevision:0,workspaceIds:['project']};
 const authorize=change=>parseDaemonControlRequest({...base,operation:'execution.authorize',payload:{...payload,...change}}).payload;
 assert.equal(authorize({}).interactiveTerminal,undefined);
 assert.equal(authorize({interactiveTerminal:true}).interactiveTerminal,true);
 for(const value of [false,'true',1,null])assert.throws(()=>authorize({interactiveTerminal:value}));
});

test('terminal catalogs distinguish native agents and accept older devices without an agent kind',()=>{
 const legacy={id:'f'.repeat(64),workspaceId:'project',registrationId:'native-agent',instances:[]};
 assert.deepEqual(parseTerminalTargets([legacy]),[legacy]);
 for(const agentKind of ['codex','claude']){
   const entry={...legacy,agentKind};
   assert.deepEqual(parseTerminalTargets([entry]),[entry]);
 }
 assert.throws(()=>parseTerminalTargets([{...legacy,agentKind:'shell'}]),/invalid_terminal_catalog/);
 const stale={...legacy,unavailable:'entry_changed'};
 assert.deepEqual(parseTerminalTargets([stale]),[stale]);
 for(const change of [{unavailable:'unknown'},{historyCount:0},{instances:[{id:'b'.repeat(32),number:1}]}])
   assert.throws(()=>parseTerminalTargets([{...stale,...change}]),/invalid_terminal_catalog/);
});

test('terminal topics have the same optional single-line shape in the directory and history',()=>{
 const base={id:'a'.repeat(32),number:1};
 const live=item=>parseTerminalTargets([{id:'b'.repeat(64),workspaceId:'project',registrationId:'agent',instances:[item]}])[0].instances[0];
 const past=item=>parseTerminalHistory({items:[{...item,seq:1,startedAt:1,endedAt:2}],next:null},false).items[0];
 for(const parse of [live,past]){
   assert.equal(parse(base).title,undefined);
   const topic={...base,title:'🌿'.repeat(100),summary:'最近的一条请求'};
   assert.equal(parse(topic).title,topic.title);
   assert.equal(parse(topic).summary,topic.summary);
   for(const bad of [{title:'x\ny'},{summary:'x'.repeat(141)},{title:4},{summary:' '}])
     assert.throws(()=>parse({...base,...bad}),/invalid_terminal_topic/);
 }
});
