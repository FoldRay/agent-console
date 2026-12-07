import test from 'node:test';import assert from 'node:assert/strict';import{parseSupervisorDefinition,parseSupervisorInput,parseSupervisorDecision}from'../src/supervisor.ts';
const config={name:'Lead',description:'',prompt:'Coordinate',plannerAgentId:'codex',agentIds:['codex'],roles:[{id:'writer',revision:1}],maxRounds:6,maxTasks:10,maxMinutes:30};
test('supervisor configurations bound resource budgets and allow only explicit versioned capabilities',()=>{assert.deepEqual(parseSupervisorDefinition(config),config);for(const c of [{...config,maxRounds:0},{...config,maxTasks:100},{...config,roles:[...config.roles,...config.roles]},{...config,command:'sh'},{...config,agentIds:[]}])assert.throws(()=>parseSupervisorDefinition(c));assert.throws(()=>parseSupervisorInput({goal:'',materials:'',criteria:'done'}));});
test('decision schema rejects arbitrary actions, malformed task references and extra executable fields',()=>{assert.equal(parseSupervisorDecision({type:'finish',reason:'Done',result:'Report',evidenceTaskIds:[]}).type,'finish');for(const d of [null,{type:'shell',reason:'Do it',command:'sh'},{type:'finish',reason:'Done',result:'',evidenceTaskIds:[]},{type:'delegate',reason:'Next',tasks:[]},{type:'ask_user',reason:'Missing',question:'Who?',command:'sh'}])assert.throws(()=>parseSupervisorDecision(d));});

test('optional model title is bounded without rejecting valid business decisions',()=>{
 const base={type:'finish',reason:'Done',result:'Report',evidenceTaskIds:[]};
 assert.equal(parseSupervisorDecision({...base,runTitle:'  生成产品  周报  '}).runTitle,'生成产品 周报');
 for(const value of [null,123,{},'', 'a'.repeat(49),'多行\n名称','a\0b','<script>','a\u202eb'])assert.deepEqual(parseSupervisorDecision({...base,runTitle:value}),base);
 assert.equal(parseSupervisorDecision({...base,runTitle:'😀'.repeat(48)}).runTitle,'😀'.repeat(48));
 assert.throws(()=>parseSupervisorDecision({...base,runTitle:'标题',command:'sh'}));
});

test('workflow tools require explicit versions and bounded input, with optional completion references',()=>{
 const refs=[{id:'review',revision:2}];
 const parsed=parseSupervisorDefinition({...config,workflows:refs});assert.deepEqual(parsed.workflows,refs);assert.notEqual(parsed.workflows[0],refs[0]);
 assert.equal(Object.hasOwn(parseSupervisorDefinition(config),'workflows'),false);
 for(const workflows of [null,undefined,{},[{id:'review',revision:0}],[...refs,...refs],[...refs,{id:'review',revision:3}],[{...refs[0],prompt:'override'}]])assert.throws(()=>parseSupervisorDefinition({...config,workflows}));
 const call={type:'run_workflow',reason:'Reuse review',workflowId:'review',workflowRevision:2,input:'Review this guide'};
 assert.deepEqual(parseSupervisorDecision(call),call);
 for(const change of [{input:''},{input:'a'.repeat(8001)},{workflowRevision:0},{workflowRevision:'2'},{workflowId:'../other'},{command:'sh'}])assert.throws(()=>parseSupervisorDecision({...call,...change}));
 const finish={type:'finish',reason:'Reviewed',result:'Report',evidenceTaskIds:[],evidenceRunIds:['child']};assert.deepEqual(parseSupervisorDecision(finish),finish);
 for(const evidenceRunIds of [null,undefined,['child','child'],['../foreign'],Array.from({length:13},(_,i)=>`run-${i}`)])assert.throws(()=>parseSupervisorDecision({...finish,evidenceRunIds}));
});

test('model output contracts canonicalize one explicit required summary without relaxing artifact validation',()=>{
 const task={name:'Review',roleId:'reviewer',roleRevision:1,agentId:'claude',prompt:'Review results',inputTaskIds:[]};
 const delegate=outputs=>({type:'delegate',reason:'Review actual results',tasks:[{...task,outputs}]});
 const summary={path:'result.md',required:true},extra={path:'review.md',required:true};
 assert.deepEqual(parseSupervisorDecision(delegate([summary])).tasks[0].outputs,[]);
 assert.deepEqual(parseSupervisorDecision(delegate([extra,summary])).tasks[0].outputs,[extra]);
 for(const outputs of [[summary,summary],[{...summary,required:false}],[{...summary,command:'sh'}],[{path:'Result.md',required:true}],[summary,{path:'../outside',required:true}],Array.from({length:32},(_,i)=>({path:`file${i}.txt`,required:true})),null])assert.throws(()=>parseSupervisorDecision(delegate(outputs)));
 const api={type:'call_api',reason:'Use API',name:'Job',roleId:'writer',roleRevision:1,capabilityId:'tool',capabilityRevision:1,prompt:'Produce result',parameters:{},inputTaskIds:[],outputs:[summary,extra]};
 assert.deepEqual(parseSupervisorDecision(api).outputs,[extra]);
});
