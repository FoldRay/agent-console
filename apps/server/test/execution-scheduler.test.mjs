import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DemoStore} from '../src/demo-store.ts';
import {DemoEngine} from '../src/demo-engine.ts';
import {ExecutionRouter} from '../src/execution-router.ts';
import {managedTaskPage} from '../src/task-monitor.ts';
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'fleet-multi-device-')),path=join(dir,'platform.sqlite');let store=new DemoStore(path);t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 const resources=['one','two'].map(deviceId=>({id:`fleet-device-${deviceId}`,deviceId,teamId:'team',registrationId:'codex',workspaceId:'work',agentRevision:1,grantRevision:1,published:true}));
 const offline=new Set(),calls=[],started=new Map();let failPrepare=false,barrier;
 const gateway={online:(_team,id)=>!offline.has(id),status:(_team,id)=>({online:!offline.has(id),lifecycle:{phase:'running',active:0},capabilities:{sessionRecovery:1,toolProfiles:1}}),async call(team,deviceId,{selection,call}){
   const run=[...store.runs.values()].find(r=>r.tasks.some(t=>t.id===selection.taskId));const stored=JSON.parse(store.db.prepare('SELECT record FROM demo_runs WHERE id=?').get(run.id).record).tasks.find(t=>t.id===selection.taskId);
   assert.equal(stored.executionTarget.deviceId,deviceId);assert.equal(team,'team');assert.equal(selection.registrationId,'codex');assert.equal(selection.workspaceId,'work');
   calls.push({deviceId,taskId:selection.taskId,...call});
   if(call.operation==='workspace.prepare'){if(failPrepare)throw Error('execution_disconnected');await barrier?.(deviceId);return{directory:`/tmp/${selection.taskId}`,workspaceId:'work'};}
   if(call.operation==='status')return started.get(call.payload.commandId)??null;
   if(call.operation==='submit-agent'){assert.equal(call.payload.registrationId,'codex');started.set(call.payload.command.commandId,{status:'accepted'});return{status:'accepted'};}
   if(call.operation==='task.inspect')return{host:{status:'running'}};
   if(call.operation==='task.events')return{taskId:selection.taskId,scope:stored.command.command.scope,events:[],lastSeq:0,nextSeq:0};
   throw Error(call.operation);
 }};
 const directory={get:(team,id)=>team==='team'?resources.find(r=>r.id===id)??null:null,list:()=>resources};
 const router=new ExecutionRouter('team',directory,gateway),legacy={online:()=>false};let engine=new DemoEngine(store,legacy,router);
 const run=(id,device='one')=>store.create(id,{name:id,nodes:[{name:id,prompt:'Write result',description:'',agentId:`fleet-device-${device}`} ]});
 return{get store(){return store;},get engine(){return engine;},run,calls,resources,offline,set failPrepare(v){failPrepare=v;},set barrier(v){barrier=v;},restart(){store.close();store=new DemoStore(path);engine=new DemoEngine(store,legacy,router);}};
}
test('devices start concurrently with fixed durable targets; each device keeps one slot across Runs',async t=>{
 const f=fixture(t),a=f.run('a'),queued=f.run('queued'),b=f.run('b','two');
 let arrived=0,release;const both=new Promise(r=>release=r);f.barrier=async()=>{if(++arrived===2)release();await both;};
 await f.engine.tick();assert.equal(arrived,2);assert.equal(a.tasks[0].state,'running');assert.equal(b.tasks[0].state,'running');assert.equal(queued.tasks[0].command,null);
 assert.equal(f.calls.filter(c=>c.operation==='submit-agent').length,2);
 await f.engine.tick();assert.equal(f.calls.filter(c=>c.operation==='submit-agent').length,2);assert.equal(queued.tasks[0].command,null);
 f.offline.add('one');await f.engine.tick();const page=managedTaskPage(f.store.runs.values(),task=>!f.offline.has(task.executionTarget?.deviceId),new URLSearchParams());
 assert.equal(page.items.find(row=>row.runId===a.id).observation,'offline');assert.equal(page.items.find(row=>row.runId===b.id).observation,'current');
});
test('lost prepare reply freezes target and revision before restart; offline targets never migrate',async t=>{
 const f=fixture(t),r=f.run('recover');f.failPrepare=true;await f.engine.tick();const frozen={...r.tasks[0].executionTarget};assert.equal(r.tasks[0].command,null);assert.equal(frozen.deviceId,'one');
 f.offline.add('one');f.restart();await f.engine.tick();assert.equal(f.calls.length,1);assert.deepEqual(f.store.get(r.id).tasks[0].executionTarget,frozen);
 f.offline.delete('one');f.failPrepare=false;await f.engine.tick();assert.deepEqual(f.store.get(r.id).tasks[0].executionTarget,frozen);assert.equal(f.calls.filter(c=>c.operation==='submit-agent').length,1);
});
test('catalog withdrawal does not prevent bound tasks from reconciling and unknown resources never use legacy RPC',async t=>{
 const f=fixture(t),r=f.run('bound'),missing=f.run('missing','missing');await f.engine.tick();f.resources[0].published=false;f.restart();await f.engine.tick();
 assert.ok(f.calls.some(c=>c.operation==='task.inspect'));assert.equal(f.calls.filter(c=>c.operation==='submit-agent').length,1);assert.equal(f.store.get(missing.id).tasks[0].command,null);assert.equal(f.store.get(r.id).tasks[0].state,'running');
});
test('scheduler fixes the authorized tool profile in target and command across catalog changes and restart',async t=>{
 const f=fixture(t);f.resources[0].toolProfile='fixed_files_v1';const run=f.run('profiled');await f.engine.tick();
 const task=run.tasks[0];assert.equal(task.executionTarget.toolProfile,'fixed_files_v1');assert.equal(task.command.execution.toolProfile,'fixed_files_v1');
 f.resources[0].toolProfile='workspace_development_v1';f.resources[0].grantRevision=2;f.restart();
 await f.engine.tick();const restored=f.store.get(run.id).tasks[0];
 assert.equal(restored.executionTarget.toolProfile,'fixed_files_v1');assert.equal(restored.command.execution.toolProfile,'fixed_files_v1');
 assert.equal(f.calls.filter(c=>c.operation==='submit-agent').length,1);
});

for(const profile of ['fixed_files_v1','workspace_development_v1'])test(`${profile}: dispatched instructions reflect the authorized profile, not just output files`,async t=>{
 const f=fixture(t);f.resources[0].toolProfile=profile;const run=f.run('profile-instructions');await f.engine.tick();
 const prompt=run.tasks[0].command.execution.prompt;
 if(profile==='workspace_development_v1'){assert.match(prompt,/可以使用当前沙箱允许的命令/);assert.match(prompt,/成果清单定义归档文件/);assert.doesNotMatch(prompt,/不要调用 Shell|仅写入此文件|仅可写清单/);}
 else{assert.match(prompt,/不要调用 Shell/);assert.match(prompt,/仅写入此文件/);}
 assert.match(prompt,/绑定的技能目录只可读取/);
});

test('a withdrawn resource leaves the device slot available to an independent workflow node',async t=>{
 const f=fixture(t);
 f.resources[1].deviceId='one';
 const nodes=f.resources.map((resource,i)=>({id:'n'+i,name:resource.id,description:'',prompt:'Write',agentId:resource.id}));
 const run=f.store.create('parallel',{name:'Parallel',nodes,edges:[]});
 f.resources[0].published=false;await f.engine.tick();
 assert.equal(run.tasks[0].command,null);assert.equal(run.tasks[0].waitReason,'resource');assert.equal(run.tasks[0].error,'execution_resource_unavailable');
 assert.equal(run.tasks[1].state,'running');
 assert.equal(run.tasks[1].executionTarget.id,f.resources[1].id);
 f.resources[0].published=true;await f.engine.tick();
 assert.equal(run.tasks[0].command,null);assert.equal(f.calls.filter(c=>c.operation==='submit-agent').length,1);
});

test('a grant replaced after an unconfirmed prepare does not reserve the slot after restart',async t=>{
 const f=fixture(t);
 f.resources[1].deviceId='one';
 const nodes=f.resources.map((resource,i)=>({id:'n'+i,name:resource.id,description:'',prompt:'Write',agentId:resource.id}));
 const run=f.store.create('rotate',{name:'Parallel',nodes,edges:[]});
 f.failPrepare=true;await f.engine.tick();
 assert.equal(run.tasks[0].executionTarget.grantRevision,1);
 assert.equal(run.tasks[0].command,null);
 f.resources[0].grantRevision=2;f.failPrepare=false;f.restart();await f.engine.tick();
 const [original,sibling]=f.store.get(run.id).tasks;
 assert.equal(original.executionTarget.grantRevision,1);assert.equal(original.command,null);
 assert.equal(original.waitReason,'resource');assert.equal(original.error,'execution_authorization_changed');
 assert.equal(sibling.state,'running');
 assert.equal(f.calls.filter(c=>c.taskId===original.id).length,1);
 assert.deepEqual(f.calls.filter(c=>c.operation==='submit-agent').map(c=>c.taskId),[sibling.id]);
});
