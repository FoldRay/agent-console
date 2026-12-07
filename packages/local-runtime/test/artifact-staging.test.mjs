import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,realpathSync,mkdirSync,writeFileSync,readFileSync,rmSync,symlinkSync,linkSync,truncateSync,renameSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {ArtifactStaging} from '../src/artifact-staging.ts';
import {ARTIFACT_LIMITS} from '@agent-console/contracts';
function fixture(t){const root=realpathSync(mkdtempSync(join(tmpdir(),'fleet artifacts '))),workspace=join(root,'work'),storage=join(root,'staging');mkdirSync(workspace);t.after(()=>rmSync(root,{recursive:true,force:true}));const stage=new ArtifactStaging(storage),input={taskId:'task',attemptId:'attempt',workspace,exit:{attemptId:'attempt',observation:'exit_recorded'}};return{root,workspace,storage,stage,input};}
const write=(f,path,data)=>{mkdirSync(join(f.workspace,path,'..'),{recursive:true});writeFileSync(join(f.workspace,path),data);};
test('collection requires confirmed exit for the same Attempt and never scans undeclared files',t=>{
 const f=fixture(t);write(f,'result.md','summary');write(f,'undeclared.txt','PRIVATE');
 for(const exit of [{attemptId:'attempt',observation:'execution_unknown'},{attemptId:'other',observation:'exit_recorded'}])assert.throws(()=>f.stage.collect({...f.input,exit}),/not_stopped/);
 const c=f.stage.collect(f.input);assert.equal(c.files.length,1);assert.equal(c.files[0].path,'result.md');assert.equal(f.stage.read(c,c.files[0].candidateId).toString(),'summary');assert.doesNotMatch(JSON.stringify(c),/PRIVATE|undeclared|fleet artifacts/);
});
test('multiple files preserve bytes including binary and sealed collections survive source deletion/reopen',t=>{
 const f=fixture(t);write(f,'result.md','摘要');write(f,'src/main.ts','export const x=1;');write(f,'image.bin',Buffer.from([0,255,13,10]));
 const input={...f.input,outputs:[{path:'src/main.ts',required:true},{path:'image.bin',required:false},{path:'optional.txt',required:false}]};
 const c=f.stage.collect(input);assert.equal(c.files.length,3);assert.deepEqual(c.issues,[{path:'optional.txt',required:false,code:'missing'}]);
 for(const file of c.files){const data=f.stage.read(c,file.candidateId);assert.equal(data.length,file.bytes);assert.equal(createHash('sha256').update(data).digest('hex'),file.sha256);}
 rmSync(f.workspace,{recursive:true});const reopened=new ArtifactStaging(f.storage);assert.deepEqual(reopened.collect(input),c);
 assert.throws(()=>reopened.collect({...input,outputs:[]}),/collection_conflict/);
});
test('missing required outputs are sealed as issues, not silently downgraded or recaptured',t=>{
 const f=fixture(t),input={...f.input,outputs:[{path:'code.ts',required:true}]};
 const c=f.stage.collect(input);assert.equal(c.files.length,0);assert.equal(c.issues.length,2);assert.ok(c.issues.every(i=>i.required&&i.code==='missing'));
 write(f,'result.md','late result');write(f,'code.ts','late code');assert.deepEqual(f.stage.collect(input),c);
});
test('collector rejects symlinks, symlink parents, directories and hardlinks without reading external content',t=>{
 const f=fixture(t);write(f,'result.md','summary');const outside=join(f.root,'outside');mkdirSync(outside);writeFileSync(join(outside,'secret'),'PRIVATE');
 symlinkSync(join(outside,'secret'),join(f.workspace,'link.txt'));symlinkSync(outside,join(f.workspace,'linked'));linkSync(join(outside,'secret'),join(f.workspace,'hard.txt'));mkdirSync(join(f.workspace,'directory'));
 const c=f.stage.collect({...f.input,outputs:['link.txt','linked/secret','hard.txt','directory'].map(path=>({path,required:true}))});
 assert.equal(c.files.length,1);assert.equal(c.issues.length,4);assert.ok(c.issues.every(i=>i.code==='path_rejected'));assert.doesNotMatch(JSON.stringify(c),/PRIVATE/);
});
test('per-file and collection budgets produce precise issues without unbounded reads',t=>{
 const f=fixture(t);write(f,'result.md','summary');write(f,'huge.bin','');truncateSync(join(f.workspace,'huge.bin'),ARTIFACT_LIMITS.fileBytes+1);
 for(let i=0;i<5;i++){write(f,`big${i}.bin`,'');truncateSync(join(f.workspace,`big${i}.bin`),ARTIFACT_LIMITS.fileBytes);}
 const outputs=['huge.bin',...Array.from({length:5},(_,i)=>`big${i}.bin`)].map(path=>({path,required:false}));const c=f.stage.collect({...f.input,outputs});
 assert.equal(c.issues.find(i=>i.path==='huge.bin').code,'file_limit');assert.equal(c.issues.find(i=>i.path==='big4.bin').code,'collection_limit');assert.ok(c.files.some(file=>file.path==='result.md'));assert.ok(c.files.reduce((n,f)=>n+f.bytes,0)<=ARTIFACT_LIMITS.totalBytes);
});
test('corrupt sealed bytes or manifest cannot be repaired from later worktree contents',t=>{
 const f=fixture(t);write(f,'result.md','original');const c=f.stage.collect(f.input);writeFileSync(join(f.storage,c.collectionId,c.files[0].candidateId),'tampered');write(f,'result.md','new');
 assert.throws(()=>f.stage.read(c,c.files[0].candidateId),/staging_corrupt/);assert.throws(()=>f.stage.collect(f.input),/staging_corrupt/);
 writeFileSync(join(f.storage,c.collectionId,'manifest.json'),'{}');assert.throws(()=>f.stage.get('task','attempt'),/staging_corrupt/);
});
test('parallel tasks with same output names retain distinct sealed collections and lock excludes collectors',t=>{
 const f=fixture(t);write(f,'result.md','first');const a=f.stage.collect(f.input);write(f,'result.md','second');const b=f.stage.collect({...f.input,taskId:'second-task'});assert.notEqual(a.collectionId,b.collectionId);assert.equal(f.stage.read(a,a.files[0].candidateId).toString(),'first');assert.equal(f.stage.read(b,b.files[0].candidateId).toString(),'second');
 const db=new DatabaseSync(join(f.storage,'collection-lock.sqlite'));db.exec('BEGIN EXCLUSIVE');try{assert.throws(()=>f.stage.collect(f.input),/collection_busy/);}finally{db.exec('ROLLBACK');db.close();}
 assert.deepEqual(f.stage.collect(f.input),a);
});


test('a file changed or replaced during the read is not sealed as a valid output',async t=>{
 const {default:fs}=await import('node:fs'),{syncBuiltinESMExports}=await import('node:module');
 for(const change of ['grow','replace']){
  const f=fixture(t);write(f,'result.md','original');const original=fs.readSync;let injected=false;
  fs.readSync=function(...args){const count=original(...args);if(!injected&&count){injected=true;if(change==='grow')fs.appendFileSync(join(f.workspace,'result.md'),'new');else{fs.renameSync(join(f.workspace,'result.md'),join(f.workspace,'old'));write(f,'result.md','replaced');}}return count;};syncBuiltinESMExports();
  let c;try{c=f.stage.collect(f.input);}finally{fs.readSync=original;syncBuiltinESMExports();}
  assert.equal(c.files.length,0);assert.deepEqual(c.issues,[{path:'result.md',required:true,code:'file_changed'}]);
 }
});

test('independent confirmed stop permits partial capture, while unconfirmed or foreign stop is rejected',t=>{
 const f=fixture(t);write(f,'result.md','partial result');
 for(const observation of ['registered','needs_attention','stop_requested'])assert.throws(()=>f.stage.collect({...f.input,exit:{attemptId:'attempt',observation}}),/artifact_execution_not_stopped/);
 assert.throws(()=>f.stage.collect({...f.input,exit:{attemptId:'foreign',observation:'stop_confirmed'}}),/artifact_execution_not_stopped/);
 const c=f.stage.collect({...f.input,exit:{attemptId:'attempt',observation:'stop_confirmed'}});assert.equal(f.stage.read(c,c.files[0].candidateId).toString(),'partial result');
});

test('release persists exact archive receipt and never recaptures expired staged bytes',t=>{
 const f=fixture(t);write(f,'result.md','original');const c=f.stage.collect(f.input),file=c.files[0];
 assert.throws(()=>f.stage.release({...c,files:[{...file,sha256:'0'.repeat(64)}]},()=>{}),/staging_conflict/);
 assert.throws(()=>f.stage.release(c,()=>{throw Error('grant_revoked');}),/grant_revoked/);assert.equal(f.stage.read(c,file.candidateId).toString(),'original');
 assert.deepEqual(f.stage.release(c,()=>{}),{collectionId:c.collectionId,state:'released'});
 const reopened=new ArtifactStaging(f.storage);assert.deepEqual(reopened.get(c.taskId,c.attemptId),c);
 assert.throws(()=>reopened.read(c,file.candidateId),/staging_expired/);write(f,'result.md','later');assert.throws(()=>reopened.collect(f.input),/staging_expired/);
 assert.deepEqual(reopened.release(c,()=>{}),{collectionId:c.collectionId,state:'released'});assert.equal(readFileSync(join(f.workspace,'result.md'),'utf8'),'later');
});
test('interrupted release commits tombstone first and retries without deleting unrelated files',t=>{
 const f=fixture(t);write(f,'result.md','first');write(f,'extra.txt','second');const c=f.stage.collect({...f.input,outputs:[{path:'extra.txt',required:false}]});
 const unrelated=join(f.storage,c.collectionId,'unrelated');writeFileSync(unrelated,'leave');let guards=0;
 assert.throws(()=>f.stage.release(c,()=>{if(++guards===5)throw Error('interrupted');}),/interrupted/);
 const db=new DatabaseSync(join(f.storage,'collection-lock.sqlite'));assert.equal(db.prepare('SELECT state FROM released_collections').get().state,'pending');db.close();
 const reopened=new ArtifactStaging(f.storage);assert.throws(()=>reopened.read(c,c.files[0].candidateId),/staging_expired/);reopened.release(c,()=>{});
 assert.equal(readFileSync(unrelated,'utf8'),'leave');assert.equal(readFileSync(join(f.workspace,'extra.txt'),'utf8'),'second');
});
test('release refuses symlink collection directories and never follows file links',t=>{
 const f=fixture(t);write(f,'result.md','source');const c=f.stage.collect(f.input),folder=join(f.storage,c.collectionId),saved=join(f.storage,'saved');
 renameSync(folder,saved);symlinkSync(saved,folder,process.platform==='win32'?'junction':'dir');
 assert.throws(()=>f.stage.release(c,()=>{}),/staging_corrupt/);assert.equal(readFileSync(join(saved,c.files[0].candidateId),'utf8'),'source');
 rmSync(folder);renameSync(saved,folder);rmSync(join(folder,c.files[0].candidateId));symlinkSync(join(f.workspace,'result.md'),join(folder,c.files[0].candidateId));f.stage.release(c,()=>{});assert.equal(readFileSync(join(f.workspace,'result.md'),'utf8'),'source');
});
