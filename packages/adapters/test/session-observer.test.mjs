import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, readFileSync, symlinkSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseClaudeObservation, observeAgentSessions, directoryIdentity, withinObservationRoot } from '../src/session-observer.ts';
function fixture(t) {
  const directory=realpathSync(mkdtempSync(join(tmpdir(),'fleet-observer-'))),root=join(directory,'work'),other=join(directory,'work-other');mkdirSync(root);mkdirSync(other);
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  return {directory,root,other,roots:[{workspaceId:'work',directory:root,identity:directoryIdentity(root)}]};
}
const row=(cwd,fields={})=>({cwd,kind:'interactive',sessionId:'session-1',startedAt:1700000000000,status:'idle',name:'private native prompt',transcript:'secret body',...fields});
test('Claude observer distinguishes live process activity, turn outcomes and unknown states', t=>{
 const f=fixture(t);
 const cases=[ [{status:'busy'},'running'],[{status:'waiting',waitingFor:'permission prompt'},'awaiting_approval'],[{status:'waiting',waitingFor:'sandbox request'},'awaiting_approval'],[{status:'waiting',waitingFor:'input needed'},'waiting_user'],[{status:'idle'},'idle'],[{status:'idle',state:'working'},'working'],[{status:'idle',state:'done'},'completed'],[{status:'idle',state:'failed'},'failed'],[{status:'idle',state:'stopped'},'stopped'],[{status:'new-version-state'},'unknown'],[{status:'busy',state:'new-state'},'unknown'] ];
 for(const [fields,expected]of cases){const result=parseClaudeObservation(JSON.stringify([row(f.root,fields)]),f.roots,false);assert.equal(result[0].state,expected);assert.equal(result[0].lastActivityAt,null);assert.equal(result[0].name,'Claude Code 会话');assert.doesNotMatch(JSON.stringify(result),/private native prompt|secret body|"cwd"|"pid"/);}
 const background=parseClaudeObservation(JSON.stringify([row(f.root,{kind:'background',id:'job-1',sessionId:undefined,state:'done',status:undefined})]),f.roots,false);
 assert.equal(background[0].sourceSessionId,'background:job-1');assert.equal(background[0].nativeSessionId,null);
 assert.equal(parseClaudeObservation(JSON.stringify([row(f.root,{name:'a\u202eb\n'+'x'.repeat(200)})]),f.roots,true)[0].name.length,160);
});
test('workspace filtering handles prefix collisions, symlink escape, deleted paths and pinned roots', t=>{
 const f=fixture(t);symlinkSync(f.other,join(f.root,'escape'),'junction');
 const child=join(f.root,'nested');mkdirSync(child);
 const result=parseClaudeObservation(JSON.stringify([row(child),row(f.other,{sessionId:'outside'}),row(join(f.root,'escape'),{sessionId:'symlink'}),row(join(f.root,'gone'),{sessionId:'gone'})]),f.roots,false);
 assert.equal(result.length,1);assert.equal(result[0].workspaceId,'work');assert.doesNotMatch(JSON.stringify(result),new RegExp(f.directory.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')));
 renameSync(f.root,join(f.directory,'old'));mkdirSync(f.root);
 assert.throws(()=>parseClaudeObservation('[]',f.roots,false),/observation_root_changed/);
 assert.equal(withinObservationRoot('C:\\Work','c:\\work\\child',true),true);
 assert.equal(withinObservationRoot('C:\\Work','C:\\Work-other',true),false);
 assert.equal(withinObservationRoot('C:\\Work','D:\\Work',true),false);
 assert.equal(withinObservationRoot('/work','/Work/child',false),false);
});
test('partial or malformed native output never becomes a successful empty snapshot', t=>{
 const f=fixture(t);
 for(const value of [{sessions:[]},[row(f.root,{sessionId:undefined})],[row(f.root),row(f.root)],[row(f.root,{startedAt:'yesterday'})]])assert.throws(()=>parseClaudeObservation(JSON.stringify(value),f.roots,false),/observation_/);
 assert.throws(()=>parseClaudeObservation('[',f.roots,false),/schema_unsupported/);
 assert.throws(()=>parseClaudeObservation(' '.repeat(1024*1024+1),f.roots,false),/output_limit/);
 assert.throws(()=>parseClaudeObservation(JSON.stringify(Array.from({length:1001},(_,i)=>row(f.root,{sessionId:'s'+i}))),f.roots,false),/output_limit/);
 assert.deepEqual(parseClaudeObservation('[]',f.roots,false),[]);
});
test('native observation uses only fixed readonly arguments and cancels without leaking stderr', async t=>{
 const f=fixture(t),script=join(f.directory,'observer.mjs'),argsFile=join(f.directory,'args.json');
 writeFileSync(script,`import{writeFileSync}from'node:fs';writeFileSync(${JSON.stringify(argsFile)},JSON.stringify(process.argv.slice(2)));process.stdout.write(${JSON.stringify(JSON.stringify([row(f.root)]))});`);
 const input={kind:'claude',command:{file:process.execPath,args:[script]},roots:f.roots,includeTitles:false,signal:new AbortController().signal};
 assert.equal((await observeAgentSessions(input)).health,'ok');assert.deepEqual(JSON.parse(readFileSync(argsFile)),['agents','--json','--all']);
 assert.equal((await observeAgentSessions({...input,kind:'codex',command:{file:'/must-not-execute',args:[]}})).health,'unsupported');
 assert.equal((await observeAgentSessions({...input,command:{file:process.execPath,args:[script,'--resume']}})).health,'unsupported');
 writeFileSync(script,"process.stderr.write('PRIVATE TOKEN');process.exit(2)");const failure=await observeAgentSessions(input);assert.equal(failure.health,'error');assert.doesNotMatch(JSON.stringify(failure),/PRIVATE|TOKEN|observer.mjs/);assert.equal('sessions'in failure,false);
 writeFileSync(script,"process.stdout.write('x'.repeat(2*1024*1024))");assert.equal((await observeAgentSessions(input)).diagnostic,'observation_output_limit');
 writeFileSync(script,'setInterval(()=>{},1000)');const controller=new AbortController(),pending=observeAgentSessions({...input,signal:controller.signal});setTimeout(()=>controller.abort(),50);assert.equal((await pending).diagnostic,'observation_cancelled');
});
