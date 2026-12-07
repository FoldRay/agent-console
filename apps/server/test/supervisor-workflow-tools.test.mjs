import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DemoStore} from '../src/demo-store.ts';
import {SupervisorRunner} from '../src/supervisor-runner.ts';
const definition={name:'Supervisor',description:'',prompt:'Plan and use workflows',plannerAgentId:'demo-codex',agentIds:['demo-codex'],roles:[{id:'writer',revision:1}],workflows:[{id:'flow',revision:1}],maxRounds:6,maxTasks:5,maxMinutes:30};
function fixture(t,overrides={}){
 const dir=mkdtempSync(join(tmpdir(),'fleet-workflow-tools-')),path=join(dir,'store.sqlite');let store=new DemoStore(path);
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 store.catalog.save('workflows',{id:'flow',expectedRevision:0,definition:{name:'Review flow',nodes:[{id:'draft',name:'Draft',roleId:'writer',roleRevision:1,agentId:'demo-codex',prompt:'Original goal',x:0,y:0},{id:'review',name:'Review',roleId:'writer',roleRevision:1,agentId:'demo-codex',prompt:'Review result',x:300,y:0}],edges:[{from:'draft',to:'review'}]}});
 store.catalog.save('supervisors',{id:'super',expectedRevision:0,definition:{...definition,...overrides}});
 let run=store.createSupervisor('root','super',1,{goal:'Produce a reviewed guide',materials:'',criteria:'Reviewed output'},'auto_allowed_files'),runner=new SupervisorRunner(store);
 return {path,get store(){return store;},get run(){return run;},get runner(){return runner;},reopen(){const id=run.id;store.close();store=new DemoStore(path);run=store.get(id);runner=new SupervisorRunner(store);}};
}
const call={type:'run_workflow',reason:'Use the review process',workflowId:'flow',workflowRevision:1,input:'Write a guide for new users'};
function complete(task,text){task.state='succeeded';task.artifact={name:'result.md',text,bytes:Buffer.byteLength(text)};}
function propose(f,value=call){f.runner.settle(f.run);const round=f.run.supervisor.rounds.at(-1);complete(f.run.tasks.find(t=>t.id===round.taskId),JSON.stringify(value));f.runner.settle(f.run);return round;}
test('workflow call freezes configuration, creates an independent child and resumes with attributed results',t=>{
 const f=fixture(t);const latest=f.store.catalog.latest('workflows','flow');f.store.catalog.save('workflows',{id:'flow',expectedRevision:1,definition:{...latest.definition,name:'New name',nodes:latest.definition.nodes.map(n=>({...n,prompt:'NEW INSTRUCTIONS'}))}});
 propose(f);const child=f.store.get(f.run.supervisor.childRuns[0].runId);
 assert.equal(child.kind,'workflow');assert.equal(child.workflow.name,'Review flow');assert.equal(child.approvalMode,'auto_allowed_files');assert.equal(child.parent.runId,f.run.id);
 assert.equal(child.tasks.length,2);assert.match(child.tasks[0].node.prompt,/Original goal/);assert.match(child.tasks[0].node.prompt,/new users/);assert.doesNotMatch(child.tasks[0].node.prompt,/NEW INSTRUCTIONS/);
 assert.equal(f.run.tasks.length,1);f.runner.settle(f.run);assert.equal(f.run.supervisor.rounds.length,1);
 for(const task of child.tasks)complete(task,'Verified workflow output');child.state='succeeded';f.store.save(child);
 f.runner.settle(f.run);const context=f.run.supervisor.rounds.at(-1).context;assert.equal(context.workflowResults[0].runId,child.id);assert.equal(context.workflowResults[0].results[0].text,'Verified workflow output');assert.equal(context.budget.remainingTasks,3);
 propose(f,{type:'finish',reason:'Reviewed',result:'Final guide',evidenceTaskIds:[],evidenceRunIds:[child.id]});assert.equal(f.run.state,'succeeded');assert.deepEqual(f.run.supervisor.final.evidenceRunIds,[child.id]);
});
test('persisted workflow action is not repeated after restart or repeated settlement',t=>{
 const f=fixture(t);propose(f);const id=f.run.supervisor.childRuns[0].runId;f.reopen();f.runner.settle(f.run);f.runner.settle(f.run);
 assert.equal(f.store.runs.size,2);assert.equal(f.run.supervisor.childRuns.length,1);assert.equal(f.run.supervisor.childRuns[0].runId,id);
});
test('child creation and parent action commit atomically and retry after a database failure',t=>{
 const f=fixture(t);f.runner.settle(f.run);complete(f.run.tasks[0],JSON.stringify(call));f.store.save(f.run);
 f.store.db.exec("CREATE TRIGGER fail_workflow_parent BEFORE UPDATE ON demo_runs WHEN json_extract(NEW.record,'$.supervisor.childRuns[0].runId') IS NOT NULL BEGIN SELECT RAISE(ABORT,'fixture'); END;");
 assert.throws(()=>f.runner.settle(f.run),/fixture/);assert.equal(f.store.runs.size,1);assert.equal(f.run.supervisor.rounds[0].applied,false);assert.equal(f.store.db.prepare('SELECT count(*) n FROM demo_runs').get().n,1);
 f.store.db.exec('DROP TRIGGER fail_workflow_parent');f.runner.settle(f.run);assert.equal(f.store.runs.size,2);assert.equal(f.run.supervisor.childRuns.length,1);
});
test('workflow nodes share the parent task budget and cannot partially dispatch',t=>{
 const f=fixture(t,{maxTasks:1});propose(f);assert.equal(f.run.state,'needs_attention');assert.equal(f.run.supervisor.error,'task_budget_exhausted');assert.equal(f.store.runs.size,1);
});
test('workflow versions and execution resources must be explicitly allowed',t=>{
 const f=fixture(t);assert.throws(()=>f.store.catalog.save('supervisors',{id:'bad',expectedRevision:0,definition:{...definition,agentIds:['other']}}),/workflow_capability_forbidden/);
 propose(f,{...call,workflowRevision:2});assert.equal(f.store.runs.size,1);assert.equal(f.run.supervisor.rounds[0].validationError,'workflow_capability_forbidden');
});
test('parent cancellation waits for an unknown child execution and propagates across restart',t=>{
 const f=fixture(t);propose(f);const child=f.store.get(f.run.supervisor.childRuns[0].runId);child.state='running';child.tasks[0].state='unknown';f.store.save(child);
 f.run.cancelRequested=true;f.runner.settle(f.run);assert.equal(f.run.state,'cancelling');assert.equal(child.cancelRequested,true);
 f.reopen();f.runner.settle(f.run);assert.equal(f.run.state,'cancelling');const restored=f.store.get(child.id);restored.state='cancelled';for(const task of restored.tasks)task.state='cancelled';f.store.save(restored);f.runner.settle(f.run);assert.equal(f.run.state,'cancelled');
});
test('failed child runs cannot be used as completion evidence',t=>{
 const f=fixture(t);propose(f);const child=f.store.get(f.run.supervisor.childRuns[0].runId);child.state='failed';for(const task of child.tasks)task.state='failed';f.store.save(child);f.runner.settle(f.run);
 propose(f,{type:'finish',reason:'Done',result:'Output',evidenceTaskIds:[],evidenceRunIds:[child.id]});assert.equal(f.run.supervisor.final,null);assert.equal(f.run.supervisor.rounds[1].validationError,'finish_evidence_required');
});

function finishChild(f,state='succeeded'){
 const child=f.store.get(f.run.supervisor.childRuns.at(-1).runId);child.state=state;
 for(const task of child.tasks){complete(task,'Workflow result');task.state=state;}
 f.store.save(child);return child;
}
test('successful runs from another parent cannot be used as completion evidence',t=>{
 const f=fixture(t);const foreign=f.store.create('foreign',{name:'Foreign',nodes:[{name:'Other task',agentId:'demo-codex',description:'',prompt:'Other goal'}]});foreign.state='succeeded';complete(foreign.tasks[0],'Foreign report');f.store.save(foreign);
 propose(f,{type:'finish',reason:'Done',result:'Output',evidenceTaskIds:[],evidenceRunIds:[foreign.id]});assert.equal(f.run.supervisor.final,null);assert.equal(f.run.supervisor.rounds[0].validationError,'finish_evidence_required');
});
test('successful workflow and identical input cannot be dispatched a second time',t=>{
 const f=fixture(t);propose(f);finishChild(f);propose(f);assert.equal(f.run.supervisor.rounds[1].validationError,'duplicate_workflow_call');assert.equal(f.run.supervisor.childRuns.length,1);
});
test('workflow nodes also reduce the budget for later individual delegations',t=>{
 const f=fixture(t,{maxTasks:2});propose(f);finishChild(f);
 propose(f,{type:'delegate',reason:'More work',tasks:[{name:'Extra',roleId:'writer',roleRevision:1,agentId:'demo-codex',prompt:'Extra work',inputTaskIds:[]}]});
 assert.equal(f.run.state,'needs_attention');assert.equal(f.run.supervisor.error,'task_budget_exhausted');assert.equal(f.run.tasks.filter(task=>task.purpose==='delegation').length,0);
});
test('oversized compiled workflow input is rejected as a bounded invalid decision',t=>{
 const f=fixture(t);f.run.supervisor.workflows[0].workflow.nodes[0].prompt='x'.repeat(32900);f.store.save(f.run);
 propose(f,{...call,input:'y'.repeat(8000)});assert.equal(f.run.supervisor.rounds[0].validationError,'workflow_input_limit');assert.equal(f.store.runs.size,1);
});
test('pause stops parent derivation while deadline still cancels an active child',t=>{
 const f=fixture(t);propose(f);const child=f.store.get(f.run.supervisor.childRuns[0].runId);
 f.runner.control(f.run,{action:'pause'});assert.equal(f.run.state,'paused');assert.equal(child.cancelRequested,false);assert.equal(f.run.supervisor.rounds.length,1);
 f.run.supervisor.deadline=new Date(Date.now()-1).toISOString();f.runner.settle(f.run);assert.equal(f.run.state,'cancelling');assert.equal(child.cancelRequested,true);
 finishChild(f,'cancelled');f.runner.settle(f.run);assert.equal(f.run.state,'failed');assert.equal(f.run.supervisor.stopReason,'time_budget_exhausted');
});
test('workflow approval timeout blocks parent decisions until explicit input, including after restart',t=>{
 const f=fixture(t);propose(f);const child=finishChild(f,'failed');child.tasks[0].error='approval_expired';f.store.save(child);
 f.runner.settle(f.run);assert.equal(f.run.state,'needs_attention');assert.equal(f.run.supervisor.error,'approval_expired');assert.equal(f.run.supervisor.rounds.length,1);
 f.runner.control(f.run,{action:'pause'});f.runner.control(f.run,{action:'resume'});assert.equal(f.run.state,'needs_attention');assert.equal(f.run.supervisor.rounds.length,1);
 f.reopen();f.runner.control(f.run,{action:'message',messageId:'ack-timeout',text:'The earlier approval expired; summarize the available results.'});
 assert.equal(f.run.state,'deciding');assert.equal(f.run.supervisor.rounds.length,2);assert.equal(f.store.get(child.id).tasks[0].approvalTimeoutAcknowledged,true);
 f.reopen();f.runner.settle(f.run);assert.equal(f.run.state,'deciding');assert.equal(f.run.supervisor.rounds.length,2);
});
