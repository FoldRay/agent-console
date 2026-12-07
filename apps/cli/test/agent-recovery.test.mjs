import {test} from 'node:test';
import assert from 'node:assert/strict';
import {recoverAgent} from '../src/agent-recovery.ts';
import {CliFailure} from '../src/errors.ts';
const supported=process.platform==='darwin'&&process.arch==='arm64'||process.platform==='linux'&&process.arch==='x64';
function fixture(){
 const target={origin:'https://fleet.example.com',deviceId:'device',teamId:'team',ownerSubject:'owner'};
 let agent={registrationId:'agent',agentKind:'codex',workspaceIds:['work'],enabled:true,revision:1,nativeCommand:{file:'/private/agent',args:['SECRET']},probe:{status:'entry_checked',version:process.platform==='linux'?'0.157.2':'0.160.0',adapterVersion:'codex-file-write-v1'},runtimeReadRoots:[]};
 let grant={registrationId:'agent',agentRevision:1,revision:1,enabled:true,diagnostic:null,workspaceIds:['work'],toolProfile:'workspace_development_v1',target};
 let obs={registrationId:'agent',agentRevision:1,revision:1,enabled:true,diagnostic:null,workspaceIds:['work'],includeTitles:false,codexHooks:true,publication:{...target,enabled:true}};
 let runtime={revision:1,status:'empty',roots:[]},changed=false,active=0,fail=null,ack=true,onCall;const calls=[];
 const proof=()=>agent.sandboxCheck={scope:agent.agentKind==='codex'?'codex_command_sandbox_v3':'claude_bash_sandbox_v1',status:'passed',registrationRevision:agent.revision,nativeVersion:agent.probe.version,adapterVersion:agent.probe.adapterVersion,platform:process.platform,arch:process.arch,nodeVersion:process.version};
 const request=async command=>{calls.push(command);onCall?.(command);if(command.operation===fail)throw Error('control_unavailable');const p=command.payload;
 switch(command.operation){
 case 'agent.get':return structuredClone(agent);
 case 'agent.runtime.inspect':return {...runtime,revision:agent.revision};
 case 'terminal.list':throw new CliFailure('personal_terminal_unsupported',4);
 case 'execution.list':if(grant.enabled&&grant.agentRevision!==agent.revision)grant={...grant,enabled:false,revision:grant.revision+1,diagnostic:'execution_authorization_changed'};return [structuredClone(grant)];
 case 'observation.list':if(obs.enabled&&obs.agentRevision!==agent.revision)obs={...obs,enabled:false,revision:obs.revision+1,diagnostic:'observation_authorization_changed'};return [structuredClone(obs)];
 case 'platform.status':return {state:'paired',origin:target.origin,device:{id:target.deviceId,teamId:target.teamId,ownerSubject:target.ownerSubject},execution:{catalogAcknowledged:ack,acknowledgedAgents:[{registrationId:'agent',agentRevision:agent.revision,grantRevision:grant.revision}]}};
 case 'daemon.lifecycle':return {phase:'running',active};
 case 'agent.refresh':assert.equal(p.expectedRevision,agent.revision);if(changed){agent.revision++;delete agent.sandboxCheck;changed=false;}return structuredClone(agent);
 case 'agent.runtime.configure':assert.deepEqual(p.readPaths,runtime.roots.map(r=>r.path));agent.revision++;delete agent.sandboxCheck;runtime={...runtime,status:'current'};return {...runtime,revision:agent.revision};
 case 'agent.environment':return {status:'ready'};
 case 'agent.verify-sandbox':proof();return structuredClone(agent);
 case 'execution.authorize':assert.deepEqual(p.expectedTarget,target);assert.equal(p.expectedRevision,grant.revision);grant={...grant,enabled:true,diagnostic:null,revision:grant.revision+1,agentRevision:p.agentRevision};return grant;
 case 'observation.enable':assert.equal(p.expectedRevision,obs.revision);obs={...obs,enabled:true,diagnostic:null,revision:obs.revision+1,agentRevision:p.agentRevision,publication:{...obs.publication,enabled:false}};return obs;
 default:throw Error('unexpected_'+command.operation);
 }};
 return {calls,proof,agent,get grant(){return grant;},get obs(){return obs;},set onCall(v){onCall=v;},run:(options={})=>recoverAgent('/tmp/fleet-recovery','agent',options,{request}),set changed(v){changed=v;},set active(v){active=v;},set fail(v){fail=v;},set runtime(v){runtime=v;},set ack(v){ack=v;}};
}
test('recovery plan does not probe, verify, authorize or expose native arguments',async()=>{const f=fixture();const result=await f.run();assert.equal(result.state,'plan');assert.ok(f.calls.every(c=>['agent.get','agent.runtime.inspect','execution.list','terminal.list','observation.list','platform.status'].includes(c.operation)));assert.doesNotMatch(JSON.stringify(result),/SECRET|private\/agent/);});

test('personal terminal recovery refuses old services, withdrawal, changed scope and other owners',async()=>{
 const options={apply:true,terminal:true};
 await assert.rejects(fixture().run(options),/personal_terminal_unsupported/);
 for (const mode of ['team','withdrawn','other-owner','concurrent-revoke','concurrent-scope','new-revision']) {
   const target={origin:'https://fleet.example.org',deviceId:'dev',teamId:'team',ownerSubject:'me'};
   let agent={revision:1,enabled:true,probe:{status:'entry_checked'}};
   const g={registrationId:'id',agentRevision:1,revision:1,workspaceIds:['work'],target,enabled:true,diagnostic:null};
   if(mode==='withdrawn')Object.assign(g,{enabled:false,diagnostic:'execution_revoked'});
   if(mode==='other-owner')g.target={...target,ownerSubject:'another'};
   const calls=[];
   const request=async({operation})=>{
     calls.push(operation);
     switch(operation){
       case 'agent.get': return agent;
       case 'agent.runtime.inspect': return {roots:[]};
       case 'platform.status': return {state:'paired',origin:target.origin,device:{...target,id:target.deviceId}};
       case 'daemon.lifecycle': return {phase:'running',active:0};
       case 'execution.list': return mode==='team'?[g]:[];
       case 'observation.list': return [];
       case 'terminal.list': return {grants:[structuredClone(g)]};
       case 'agent.refresh':
         Object.assign(g,{revision:2,enabled:false,diagnostic:'execution_authorization_changed'});
         if(mode==='concurrent-revoke')g.diagnostic='execution_revoked';
         if(mode==='concurrent-scope')g.workspaceIds.push('extra');
         if(mode==='new-revision')g.revision++;
         return {...agent,revision:2};
       default: throw Error('unexpected_'+operation);
     }
   };
   await assert.rejects(recoverAgent('/tmp','id',options,{request}),/agent_recovery_(terminal_not_restorable|target_changed|authorization_changed)/);
   assert.ok(!calls.includes('terminal.authorize'));
   if(['team','withdrawn','other-owner'].includes(mode))assert.ok(!calls.includes('agent.refresh'));
 }
});
test('recovery preserves the owner’s interactive terminal choice and rejects concurrent changes',{skip:!supported},async()=>{
 for(const interactive of [true,false]){
  const f=fixture();f.changed=true;
  if(interactive)f.grant.interactiveTerminal=true;
  assert.equal((await f.run()).execution.interactiveTerminal,interactive);
  await f.run({apply:true,execution:true});
  assert.equal(f.calls.find(c=>c.operation==='execution.authorize').payload.interactiveTerminal,interactive?true:undefined);
 }
 const f=fixture();f.changed=true;f.grant.interactiveTerminal=true;
 f.onCall=c=>{if(c.operation==='agent.verify-sandbox')delete f.grant.interactiveTerminal;};
 await assert.rejects(f.run({apply:true,execution:true}),/agent_recovery_authorization_changed/);
 assert.ok(!f.calls.some(c=>c.operation==='execution.authorize'));
});
test('updated registration is verified before restoring exact existing scopes and generating hooks',{skip:!supported},async()=>{const f=fixture();f.changed=true;const result=await f.run({apply:true,execution:true,observation:true});assert.equal(result.state,'awaiting_hook_trust');const steps=f.calls.map(c=>c.operation);assert.ok(steps.indexOf('agent.verify-sandbox')<steps.indexOf('execution.authorize'));assert.equal(f.calls.find(c=>c.operation==='execution.authorize').payload.toolProfile,'workspace_development_v1');assert.deepEqual(f.calls.find(c=>c.operation==='observation.enable').payload.workspaceIds,['work']);assert.equal(f.calls.find(c=>c.operation==='observation.enable').payload.includeTitles,false);assert.ok(result.hooks);assert.doesNotMatch(JSON.stringify(result),/SECRET/);});
test('unchanged recovery reuses proof and current grants; missing ACK is not ready',{skip:!supported},async()=>{const f=fixture();f.proof();f.ack=false;assert.equal((await f.run({apply:true,execution:true})).state,'awaiting_publication');await f.run({apply:true,execution:true});assert.equal(f.calls.filter(c=>['agent.verify-sandbox','execution.authorize'].includes(c.operation)).length,0);});
test('manual revocation, disabled registration, active work and foreign target are rejected before refresh',async()=>{for(const mode of ['revoked','disabled','busy','foreign']){const f=fixture();if(mode==='revoked'){f.grant.enabled=false;f.grant.diagnostic='execution_revoked';}if(mode==='disabled')f.agent.enabled=false;if(mode==='busy')f.active=1;if(mode==='foreign')f.grant.target={...f.grant.target,teamId:'other'};await assert.rejects(f.run({apply:true,execution:true}),/agent_recovery_/);assert.equal(f.calls.some(c=>c.operation==='agent.refresh'),false);}});
test('dependency refresh requires explicit consent and retains only configured paths',{skip:!supported},async()=>{const f=fixture();f.runtime={status:'changed',roots:[{path:'/tmp/dependency',status:'changed',kind:'file'}]};await assert.rejects(f.run({apply:true}),/runtime_consent_required/);assert.equal(f.calls.some(c=>c.operation==='agent.runtime.configure'),false);await f.run({apply:true,refreshRuntime:true});assert.deepEqual(f.calls.find(c=>c.operation==='agent.runtime.configure').payload.readPaths,['/tmp/dependency']);});
test('Claude model use requires explicit consent and applies model only to diagnostic',{skip:!supported},async()=>{const f=fixture();f.agent.agentKind='claude';f.agent.probe.version='2.1.999';f.agent.probe.adapterVersion='claude-write-mcp-v1';await assert.rejects(f.run({apply:true}),/model_consent_required/);await f.run({apply:true,allowModel:true,model:'haiku'});assert.equal(f.calls.find(c=>c.operation==='agent.verify-sandbox').payload.model,'haiku');assert.deepEqual(f.agent.nativeCommand.args,['SECRET']);});
test('uncertain sandbox response stops without granting or retrying',{skip:!supported},async()=>{const f=fixture();f.fail='agent.verify-sandbox';await assert.rejects(f.run({apply:true,execution:true}),e=>e.details.stage==='sandbox'&&e.message==='control_unavailable');assert.equal(f.calls.filter(c=>c.operation==='agent.verify-sandbox').length,1);assert.equal(f.calls.some(c=>c.operation==='execution.authorize'),false);});
test('socket observation recovery does not guess a hidden endpoint',async()=>{const f=fixture();f.obs.codexHooks=false;await assert.rejects(f.run({apply:true,observation:true}),/socket_requires_configuration/);});

test('revocation during sandbox check cannot be undone by recovery',{skip:!supported},async()=>{const f=fixture();f.onCall=c=>{if(c.operation==='agent.verify-sandbox'){f.grant.enabled=false;f.grant.revision++;f.grant.diagnostic='execution_revoked';}};await assert.rejects(f.run({apply:true,execution:true}),/authorization_changed/);assert.equal(f.calls.some(c=>c.operation==='execution.authorize'),false);});

test('restored observation stays local after an Agent update',{skip:!supported},async()=>{const f=fixture();f.changed=true;await f.run({apply:true,observation:true});assert.equal(f.calls.some(c=>c.operation==='observation.publish'),false);assert.equal(f.obs.publication.enabled,false);});
