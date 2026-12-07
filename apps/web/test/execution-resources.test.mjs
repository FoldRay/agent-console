import test from 'node:test';
import assert from 'node:assert/strict';
import {executionMode,executionAgents,executionLabel,selectedExecutionMode,taskExecutionMode} from '../src/execution-resources.ts';

test('execution modes preserve legacy semantics and do not label unknown values as supported',()=>{
 assert.equal(executionMode().label,'固定文件');
 assert.equal(executionMode('fixed_files_v1').label,'固定文件');
 assert.equal(executionMode('workspace_development_v1').label,'代码开发');
 for(const value of [null,'future',{}])assert.equal(executionMode(value).label,'未知模式');
});
test('selectors retain withdrawn profiles and distinguish unavailable resources from fixed-file demo nodes',()=>{
 const state={executionResources:[{id:'dev',published:true,toolProfile:'workspace_development_v1',deviceName:'设备',registrationId:'codex',workspaceId:'work',online:true,ready:true},{id:'old',published:false,toolProfile:'workspace_development_v1',deviceName:'旧设备',registrationId:'codex',workspaceId:'work'}],inventory:{agents:[{id:'demo'}]}};
 assert.equal(executionAgents(state).length,2);
 assert.match(executionLabel(state,'dev'),/代码开发.*可接单/);
 assert.match(executionLabel(state,'old'),/代码开发.*已撤回/);
 assert.match(executionLabel(state,'demo'),/固定文件/);
 assert.equal(selectedExecutionMode(state,'missing'),null);
 assert.equal(selectedExecutionMode(state,'old').label,'代码开发');
});
test('attempt display uses its command snapshot instead of newer task settings and never guesses pending authority',()=>{
 assert.equal(taskExecutionMode({command:{execution:{}},executionTarget:{toolProfile:'workspace_development_v1'}}).label,'固定文件');
 assert.equal(taskExecutionMode({command:{execution:{toolProfile:'workspace_development_v1'}},executionTarget:{}}).label,'代码开发');
 assert.equal(taskExecutionMode({command:null,executionTarget:{}}).label,'固定文件');
 assert.equal(taskExecutionMode({command:null}),null);
});

test('selected resource availability is independent of an online demo and keeps waiting distinct from missing authority', async()=>{
 const {executionAvailability}=await import('../src/execution-resources.ts');
 const resource={id:'dev',published:true,online:false,ready:false,occupied:false,lifecycle:null};
 const state={online:true,legacyOnline:true,executionResources:[resource],inventory:{workspace:{enabled:true},lifecycle:{phase:'running',active:false},agents:[{id:'demo',enabled:true}]}};
 assert.equal(executionAvailability(state,'dev').state,'waiting');
 assert.match(executionAvailability(state,'dev').description,/离线/);
 assert.equal(executionAvailability(state,'missing').state,'unavailable');
 assert.equal(executionAvailability(state,'demo').state,'ready');
 resource.online=true;resource.ready=true;
 assert.equal(executionAvailability(state,'dev').state,'ready');
 resource.occupied=true;assert.match(executionAvailability(state,'dev').description,/排队/);
 resource.published=false;assert.equal(executionAvailability(state,'dev').state,'unavailable');
 state.inventory.agents[0].enabled=false;assert.equal(executionAvailability(state,'demo').state,'unavailable');
 state.inventory.agents[0].enabled=true;state.inventory.workspace.enabled=false;assert.equal(executionAvailability(state,'demo').state,'unavailable');
 state.inventory.workspace.enabled=true;state.legacyOnline=false;assert.equal(executionAvailability(state,'demo').state,'waiting');
});

test('development counts exclude withdrawn and fixed-file resources and respect the selected whitelist', async()=>{
 const {executionSummary}=await import('../src/execution-resources.ts');
 const state={executionResources:[
 {id:'online-dev',published:true,online:true,toolProfile:'workspace_development_v1'},
 {id:'offline-dev',published:true,online:false,toolProfile:'workspace_development_v1'},
 {id:'withdrawn',published:false,online:true,toolProfile:'workspace_development_v1'},
 {id:'files',published:true,online:true,toolProfile:'fixed_files_v1'}]};
 assert.deepEqual(executionSummary(state),{published:3,online:2,development:2,developmentOnline:1});
 assert.deepEqual(executionSummary(state,['offline-dev','withdrawn','missing']),{published:1,online:0,development:1,developmentOnline:0});
 assert.equal(executionSummary(state,[]).published,0);
});
