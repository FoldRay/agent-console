import {test} from 'node:test';
import assert from 'node:assert/strict';
import {parseExecutionClientFrame,parseExecutionServerFrame} from '../src/execution-link.ts';
const catalog={type:'catalog',epoch:'epoch',seq:1,agents:[{registrationId:'agent',agentRevision:1,grantRevision:1,kind:'codex',version:'1.0',workspaceIds:['work']}],lifecycle:{instanceId:'instance',phase:'running',active:0}};
test('execution link catalog is bounded and rejects duplicate identities, paths and malformed epochs',()=>{
 assert.deepEqual(parseExecutionClientFrame(catalog),catalog);
 for(const changed of [{agents:[...catalog.agents,...catalog.agents]},{agents:[{...catalog.agents[0],directory:'/private'}]},{agents:[{...catalog.agents[0],workspaceIds:['work','work']}]},{agents:[{...catalog.agents[0],version:'secret\n'}]},{lifecycle:{...catalog.lifecycle,active:-1}},{seq:0},{ownerSubject:'injected'},{epoch:'../bad'}])assert.throws(()=>parseExecutionClientFrame({...catalog,...changed}));
 assert.deepEqual(parseExecutionServerFrame({type:'ack',epoch:'epoch',seq:1}),{type:'ack',epoch:'epoch',seq:1});
 assert.throws(()=>parseExecutionServerFrame({type:'welcome',epoch:'epoch',owner:'fake'}));
 assert.throws(()=>parseExecutionClientFrame({type:'reply',epoch:'epoch',id:'request',ok:false,error:'private server response'}));
});
test('recovery capability is optional for old nodes and cannot claim arbitrary recovery versions',()=>{
 const capable={...catalog,capabilities:{sessionRecovery:1}};
 assert.deepEqual(parseExecutionClientFrame(capable),capable);
 assert.equal(parseExecutionClientFrame(catalog).capabilities,undefined);
 for(const capabilities of [{sessionRecovery:2},{sessionRecovery:true},{sessionRecovery:1,arbitrary:true},null,{}])assert.throws(()=>parseExecutionClientFrame({...catalog,capabilities}));
});
