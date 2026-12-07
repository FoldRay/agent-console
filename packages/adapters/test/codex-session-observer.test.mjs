import {parsePublishedSample} from '../../contracts/src/task-observation.ts';
import test from 'node:test';import assert from 'node:assert/strict';
import {createServer} from 'node:http';import {WebSocketServer} from 'ws';
import {mkdtempSync,mkdirSync,realpathSync,rmSync,writeFileSync,symlinkSync,renameSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {pinCodexObservationEndpoint,checkCodexObservationEndpoint,parseCodexObservation} from '../src/codex-session-observer.ts';
import {directoryIdentity,observeAgentSessions} from '../src/session-observer.ts';
const row=(cwd,patch={})=>({id:'thread-1',cwd,createdAt:1700000000,source:'cli',status:{type:'idle'},name:'private name',preview:'PRIVATE PROMPT',turns:[{private:'BODY'}],...patch});
function fixture(t){const directory=realpathSync(mkdtempSync(join(tmpdir(),'fo-'))),workspace=join(directory,'work'),other=join(directory,'work-other');mkdirSync(workspace);mkdirSync(other);t.after(()=>rmSync(directory,{recursive:true,force:true}));return {directory,workspace,other,roots:[{workspaceId:'work',directory:workspace,identity:directoryIdentity(workspace)}]};}
async function server(t,f,handler){const http=createServer(),wss=new WebSocketServer({server:http,perMessageDeflate:false});const path=join(f.directory,'app.sock'),calls=[];
 wss.on('connection',(ws,req)=>{assert.equal(req.headers['sec-websocket-extensions'],undefined);assert.equal(req.headers.origin,undefined);ws.on('error',()=>{});ws.on('message',b=>{const m=JSON.parse(String(b));calls.push(m);if(m.method==='initialize')ws.send(JSON.stringify({id:m.id,result:{}}));else if(m.method!=='initialized')handler(ws,m);});});
 await new Promise(r=>http.listen(path,r));t.after(async()=>{for(const ws of wss.clients)ws.terminate();await new Promise(r=>wss.close(r));await new Promise(r=>http.close(r));});
 return {path,calls,endpoint:pinCodexObservationEndpoint(path)};
}
const input=(f,endpoint,signal=new AbortController().signal)=>({kind:'codex',command:{file:'/must-never-execute',args:['--resume']},roots:f.roots,includeTitles:false,codexEndpoint:endpoint,signal});
test('Codex maps native status, keeps idle distinct from success and filters scope/title data',t=>{const f=fixture(t);symlinkSync(f.other,join(f.workspace,'escape'),'junction');
 for(const [status,expected] of [[{type:'idle'},'idle'],[{type:'active',activeFlags:[]},'running'],[{type:'active',activeFlags:['waitingOnApproval']},'awaiting_approval'],[{type:'active',activeFlags:['waitingOnUserInput']},'waiting_user'],[{type:'active',activeFlags:['new-flag']},'unknown'],[{type:'systemError'},'failed'],[{type:'notLoaded'},'unknown'],[{type:'future'},'unknown']]){
 const rows=parseCodexObservation([row(f.workspace,{status}),row(f.other,{id:'outside'}),row(join(f.workspace,'escape'),{id:'escaped'})],f.roots,false);assert.equal(rows.length,1);assert.equal(rows[0].state,expected);assert.equal(rows[0].lastActivityAt,null);assert.equal(rows[0].turnState,null);assert.equal(rows[0].name,'Codex 会话');assert.doesNotMatch(JSON.stringify(rows),/private name|PRIVATE|BODY|cwd|updatedAt/);}
 assert.equal(parseCodexObservation([row(f.workspace,{name:'a\u202e\n'+'x'.repeat(200)})],f.roots,true)[0].name.length,160);
 assert.throws(()=>parseCodexObservation([row(f.workspace),row(f.workspace)],f.roots,false),/duplicate/);
 assert.throws(()=>parseCodexObservation([row(f.workspace,{createdAt:'now'})],f.roots,false),/schema/);
});
test('Codex title generation does not create a second conversation; concurrent user threads keep their own identities',t=>{
 const f=fixture(t);
 const rows=[
   row(f.workspace,{id:'main',source:'vscode',threadSource:'user'}),
   row(f.workspace,{id:'title',source:'vscode',threadSource:'thread_title',ephemeral:true}),
   row(f.workspace,{id:'temporary-chat',source:'vscode',threadSource:'user',ephemeral:true,path:null}),
   row(f.workspace,{id:'older-client',source:'cli',path:null}),
 ];
 for(const shareTitles of [false,true]){
   const sessions=parseCodexObservation(rows,f.roots,shareTitles);
   assert.deepEqual(sessions.map(item=>item.nativeSessionId),['main','older-client','temporary-chat']);
   assert.deepEqual(parseCodexObservation([rows[1]],f.roots,shareTitles),[]);
 }
});
test('Unix observer uses only fixed read RPCs, consumes every page, and never launches registered command',{skip:process.platform==='win32'},async t=>{const f=fixture(t);const s=await server(t,f,(ws,m)=>{let result;
 if(m.method==='thread/loaded/list')result=m.params.cursor?{data:['thread-2'],nextCursor:null}:{data:['thread-1'],nextCursor:'next'};
 else{assert.equal(m.method,'thread/read');assert.equal(m.params.includeTurns,false);result={thread:row(f.workspace,{id:m.params.threadId})};}
 ws.send(JSON.stringify({id:m.id,result}));});
 const result=await observeAgentSessions(input(f,s.endpoint));assert.equal(result.health,'ok');assert.equal(result.sessions.length,2);assert.equal(parsePublishedSample({registrationId:'codex',grantRevision:1,sampleSeq:1,...result}).sessions.length,2);assert.deepEqual(s.calls.map(m=>m.method),['initialize','initialized','thread/loaded/list','thread/loaded/list','thread/read','thread/read']);assert.doesNotMatch(JSON.stringify(result),/PRIVATE|BODY|app.sock/);
});
for(const mode of ['request','cycle','duplicate','error','wrong-thread','oversize','cancel','invalid'])test(`Codex observation rejects ${mode} without publishing empty success`,{skip:process.platform==='win32'},async t=>{const f=fixture(t);const controller=new AbortController();const s=await server(t,f,(ws,m)=>{
 if(mode==='cancel'){controller.abort();return;}
 if(mode==='oversize'){ws.send('x'.repeat(1024*1024+1));return;}
 if(mode==='invalid'){ws.send('{');return;}
 if(mode==='request'){ws.send(JSON.stringify({id:99,method:'item/commandExecution/requestApproval',params:{private:'SECRET'}}));return;}
 if(mode==='error'){ws.send(JSON.stringify({id:m.id,error:{code:1,message:'PRIVATE SECRET'}}));return;}
 let result=mode==='cycle'?{data:[],nextCursor:'again'}:mode==='duplicate'?{data:['one','one'],nextCursor:null}:m.method==='thread/loaded/list'?{data:['one'],nextCursor:null}:{thread:row(f.workspace,{id:'wrong'})};ws.send(JSON.stringify({id:m.id,result}));});
 const result=await observeAgentSessions(input(f,s.endpoint,controller.signal));assert.equal(result.health,'error');assert.equal('sessions'in result,false);assert.doesNotMatch(JSON.stringify(result),/PRIVATE|SECRET|app.sock/);assert.ok(s.calls.every(m=>['initialize','initialized','thread/loaded/list','thread/read'].includes(m.method)));
});
test('Codex endpoint rejects files, aliases and replaced directories',{skip:process.platform==='win32'},async t=>{const f=fixture(t);const s=await server(t,f,()=>{});const regular=join(f.directory,'file');writeFileSync(regular,'x');assert.throws(()=>pinCodexObservationEndpoint(regular),/endpoint_invalid/);symlinkSync(s.path,join(f.directory,'alias'));assert.throws(()=>pinCodexObservationEndpoint(join(f.directory,'alias')),/endpoint_invalid/);
 const prior=s.endpoint.identity;s.endpoint.identity='replaced';assert.throws(()=>checkCodexObservationEndpoint(s.endpoint),/endpoint_changed/);s.endpoint.identity=prior;checkCodexObservationEndpoint(s.endpoint);
});
