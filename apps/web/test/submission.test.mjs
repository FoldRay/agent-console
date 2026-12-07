import test from 'node:test';
import assert from 'node:assert/strict';
import {storageKey, persistEdit, readEdit, temporaryEditsPresent} from '../src/draft-storage.ts';
import { launchOnce } from '../src/lib.ts';
function setup(t) {
  const entries = new Map(), requests = [];
  const original=Object.getOwnPropertyDescriptor(globalThis,'sessionStorage');
  t.after(()=>{if(original)Object.defineProperty(globalThis,'sessionStorage',original);else delete globalThis.sessionStorage;});
  Object.defineProperty(globalThis, 'sessionStorage', {configurable:true,value: {getItem:key=>entries.get(key)??null,setItem:(key,value)=>entries.set(key,value),removeItem:key=>entries.delete(key)}});
  let fail = true;
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    requests.push(JSON.parse(options.body));
    if (fail) { fail=false; throw new Error('connection_lost'); }
    return Response.json({id:'accepted-run'});
  });
  return {entries,requests};
}
test('a lost submission response preserves its request ID for retry, then clears it on acceptance', async t=>{
  const {entries,requests}=setup(t), payload={workflowId:'flow',revision:2,approvalMode:'manual'};
  await assert.rejects(launchOnce('pending','/api/runs',payload),/connection_lost/);
  assert.ok(entries.has(storageKey('pending')));
  assert.deepEqual(await launchOnce('pending','/api/runs',payload),{id:'accepted-run'});
  assert.equal(requests[0].requestId,requests[1].requestId);
  assert.equal(entries.has(storageKey('pending')),false);
});
test('a new input receives an independent request ID after a previous uncertain submission', async t=>{
  const {requests}=setup(t);
  await assert.rejects(launchOnce('pending','/api/runs',{workflowId:'one',revision:1}));
  await launchOnce('pending','/api/runs',{workflowId:'two',revision:1});
  assert.notEqual(requests[0].requestId,requests[1].requestId);
});
test('legacy workflow pending submissions survive the UI migration', async t=>{
  const {entries,requests}=setup(t), payload={workflowId:'flow',revision:1,approvalMode:'manual'};
  assert.equal(storageKey('pending'),'fleet:owner:local:pending');
  entries.set(storageKey('pending'),JSON.stringify({requestId:'legacy-request',...payload}));
  await assert.rejects(launchOnce('pending','/api/runs',payload));
  assert.equal(requests[0].requestId,'legacy-request');
});

import { migrateLegacyWorkflow } from '../src/workflow-draft.ts';
test('definitive domain rejection clears stored requestId so subsequent retry uses a new requestId', async t => {
  const entries = new Map(), requests = [];
  const original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  t.after(() => { if (original) Object.defineProperty(globalThis, 'sessionStorage', original); else delete globalThis.sessionStorage; });
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: { getItem: key => entries.get(key) ?? null, setItem: (key, value) => entries.set(key, value), removeItem: key => entries.delete(key) } });
  let first = true;
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    requests.push(JSON.parse(options.body));
    if (first) {
      first = false;
      return Response.json({ error: 'skill_archived' }, { status: 409 });
    }
    return Response.json({ id: 'accepted-run' });
  });
  const payload = { workflowId: 'flow', revision: 2, approvalMode: 'manual' };
  await assert.rejects(launchOnce('pending', '/api/runs', payload), /skill_archived/);
  assert.equal(entries.has(storageKey('pending')), false);
  assert.deepEqual(await launchOnce('pending', '/api/runs', payload), { id: 'accepted-run' });
  assert.notEqual(requests[0].requestId, requests[1].requestId);
});
test('legacy sequential drafts preserve instructions and become an explicit ordered graph',()=>{
 const legacy={name:'Original',nodes:[{name:'Plan',agentId:'a',description:'Context',prompt:'First'},{name:'Write',agentId:'b',description:'',prompt:'Second'}]};
 const graph=migrateLegacyWorkflow(legacy,2);
 assert.equal(graph.name,'Original');assert.equal(graph.nodes[0].prompt,'Context\n\nFirst');
 assert.deepEqual(graph.edges,[{from:graph.nodes[0].id,to:graph.nodes[1].id}]);
 assert.equal(graph.nodes[1].agentId,'b');assert.equal(graph.nodes[0].roleRevision,2);
 assert.equal(migrateLegacyWorkflow({nodes:'broken'},1),null);
 const dagLegacy={
   name:'DAG',
   nodes:[
     {id:'n1',name:'Plan',agentId:'a',description:'D'.repeat(1000),prompt:'P'.repeat(16000),role:{id:'planner',revision:3,name:'规划'},skills:[{id:'s1',revision:2,name:'S1',instructions:'Use S1'}],outputs:[{path:'docs/plan.md',required:true}]},
     {id:'n2',name:'Review',agentId:'b',description:'',prompt:'Check'}
   ],
   edges:[{from:'n1',to:'n2'}]
 };
 const dagGraph=migrateLegacyWorkflow(dagLegacy,1);
 assert.equal(dagGraph.nodes[0].roleId,'planner');
 assert.equal(dagGraph.nodes[0].roleRevision,3);
 assert.deepEqual(dagGraph.nodes[0].skills,[{id:'s1',revision:2}]);
 assert.deepEqual(dagGraph.nodes[0].outputs,[{path:'docs/plan.md',required:true}]);
 assert.equal(dagGraph.nodes[0].prompt.length,16000);
 assert.deepEqual(dagGraph.edges,[{from:dagGraph.nodes[0].id,to:dagGraph.nodes[1].id}]);
});

test('storage quota preserves edits in the current session and prevents an untracked submission', async t=>{
  const {requests} = setup(t);
  const blocked = t.mock.method(sessionStorage,'setItem',()=>{throw new DOMException('full','QuotaExceededError');});
  persistEdit('draft','draft text');
  assert.equal(readEdit('draft'),'draft text');
  assert.equal(temporaryEditsPresent(),true);
  await assert.rejects(launchOnce('pending','/api/runs',{workflowId:'one'}),/request_storage_unavailable/);
  assert.equal(requests.length,0);
  blocked.mock.restore();
  persistEdit('draft','saved');
  assert.equal(temporaryEditsPresent(),false);
  assert.equal(readEdit('draft'),'saved');
});
