import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtempSync,realpathSync,mkdirSync,writeFileSync,readFileSync,rmSync,renameSync,symlinkSync,existsSync,statSync,chmodSync,truncateSync} from 'node:fs';import {join,dirname} from 'node:path';import {tmpdir} from 'node:os';import {DatabaseSync} from 'node:sqlite';
import {DaemonStore,GitWorkspaceManager} from '../src/index.ts';
function fixture(t){const root=realpathSync(mkdtempSync(join(tmpdir(),'fleet plain '))),source=join(root,'source'),data=join(root,'data'),db=join(data,'daemon.sqlite');mkdirSync(source);mkdirSync(data);writeFileSync(join(source,'input.txt'),'original');mkdirSync(join(source,'empty'));let store=new DaemonStore(db),manager=new GitWorkspaceManager(data,store.workspaces);t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});return{root,source,data,db,get store(){return store;},get manager(){return manager;},reopen(){store.close();store=new DaemonStore(db);manager=new GitWorkspaceManager(data,store.workspaces);}};}
const register=f=>f.manager.register('plain',f.source,'directory');
test('explicit directory creates independent frozen inputs and task trees; replay retains modifications',async t=>{
 const f=fixture(t),grant=await register(f);assert.equal(grant.kind,'directory');assert.equal(grant.commonDirectory,null);
 const a=await f.manager.prepare('plain','one','HEAD');assert.equal(a.phase,'ready',a.diagnostic);assert.equal(a.baseCommit,null);assert.ok(a.snapshotId);assert.ok(existsSync(join(a.directory,'empty')));
 writeFileSync(join(a.directory,'input.txt'),'task changes');writeFileSync(join(f.source,'input.txt'),'new source');const b=await f.manager.prepare('plain','two','HEAD');
 assert.notEqual(a.directory,b.directory);assert.notEqual(a.snapshotId,b.snapshotId);assert.equal(readFileSync(join(b.directory,'input.txt'),'utf8'),'new source');assert.equal(readFileSync(join(dirname(a.directory),'input/input.txt'),'utf8'),'original');
 assert.notEqual(statSync(join(dirname(a.directory),'input/input.txt')).ino,statSync(join(a.directory,'input.txt')).ino);f.reopen();assert.deepEqual(await f.manager.prepare('plain','one','HEAD'),a);assert.equal(readFileSync(join(a.directory,'input.txt'),'utf8'),'task changes');assert.equal((await f.manager.verify('one')).phase,'ready');
});
test('mode never silently falls back, Git metadata and non-default refs are rejected',async t=>{
 const f=fixture(t);await assert.rejects(f.manager.register('plain',f.source),/git_operation_failed/);await register(f);await assert.rejects(f.manager.prepare('plain','one','main'),/directory_source_ref_unsupported/);
 const other=join(f.root,'git');mkdirSync(other);mkdirSync(join(other,'.git'));await assert.rejects(f.manager.register('other',other,'directory'),/directory_workspace_contains_git/);
 await assert.rejects(f.manager.register('nested',f.data,'directory'),/workspace_root_overlap/);
});
test('disable survives reopening, forbids preparation and admission but permits original archive',async t=>{
 const f=fixture(t);await register(f);const a=await f.manager.prepare('plain','one','HEAD');f.store.workspaces.disable('plain');f.reopen();assert.equal((await register(f)).enabled,false);await assert.rejects(f.manager.prepare('plain','two','HEAD'),/workspace_disabled/);await assert.rejects(f.manager.verify('one'),/workspace_disabled/);assert.deepEqual(await f.manager.verifyForArchive('one'),a);
});
test('source and task directory substitution are rejected without overwriting data',async t=>{
 const f=fixture(t);await register(f);const a=await f.manager.prepare('plain','one','HEAD');renameSync(f.source,f.source+'-old');mkdirSync(f.source);await assert.rejects(f.manager.prepare('plain','two','HEAD'),/repository_identity_changed/);rmSync(f.source,{recursive:true});renameSync(f.source+'-old',f.source);renameSync(a.directory,a.directory+'-old');mkdirSync(a.directory);writeFileSync(join(a.directory,'keep'),'unchanged');await assert.rejects(f.manager.verify('one'),/task_workspace_not_ready/);assert.equal(readFileSync(join(a.directory,'keep'),'utf8'),'unchanged');
});
test('no completion marker after interruption remains quarantined; valid marker resumes same snapshot',async t=>{
 const f=fixture(t);await register(f);const db=new DatabaseSync(f.db);t.after(()=>db.close());db.exec("CREATE TRIGGER fail_ready BEFORE UPDATE ON task_workspaces WHEN json_extract(NEW.record,'$.phase')='ready' BEGIN SELECT RAISE(ABORT,'fixture');END;");
 await assert.rejects(f.manager.prepare('plain','one','HEAD'));const a=f.store.workspaces.task('one');assert.equal(a.phase,'creating');assert.ok(existsSync(join(dirname(a.directory),'prepared.json')));db.exec('DROP TRIGGER fail_ready');f.reopen();writeFileSync(join(f.source,'input.txt'),'later');const ready=await f.manager.prepare('plain','one','HEAD');assert.equal(ready.phase,'ready');assert.equal(ready.snapshotId,a.snapshotId);assert.equal(readFileSync(join(ready.directory,'input.txt'),'utf8'),'original');
 db.exec("UPDATE task_workspaces SET record=json_set(record,'$.phase','creating') WHERE task_id='one'");rmSync(join(dirname(ready.directory),'prepared.json'));f.reopen();assert.equal((await f.manager.prepare('plain','one','HEAD')).phase,'needs_attention');assert.equal(readFileSync(join(ready.directory,'input.txt'),'utf8'),'original');
});
test('symlinks, invalid portable names and file limits fail before ready and retain source',async t=>{
 for(const kind of ['link','name','size']){
  const f=fixture(t);if(kind==='link')symlinkSync(join(f.source,'input.txt'),join(f.source,'alias'));else if(kind==='name')writeFileSync(join(f.source,'bad.'),'x');else {const path=join(f.source,'large');writeFileSync(path,'');truncateSync(path,16*1024*1024+1);}
  await register(f);const a=await f.manager.prepare('plain','one','HEAD');assert.equal(a.phase,'needs_attention');assert.match(a.diagnostic,/snapshot_(link_unsupported|path_unsupported|limit)/);assert.equal(readFileSync(join(f.source,'input.txt'),'utf8'),'original');
 }
});
test('source changes during asynchronous copy cannot become ready; owner executable bit retained',async t=>{
 const f=fixture(t);writeFileSync(join(f.source,'run.sh'),'echo hello');chmodSync(join(f.source,'run.sh'),0o700);await register(f);const pending=f.manager.prepare('plain','one','HEAD');setImmediate(()=>writeFileSync(join(f.source,'input.txt'),'changed during copy'));const a=await pending;assert.equal(a.phase,'needs_attention');assert.equal(a.diagnostic,'snapshot_source_changed');
 const b=await f.manager.prepare('plain','two','HEAD');assert.equal(b.phase,'ready');if(process.platform!=='win32')assert.equal(statSync(join(b.directory,'run.sh')).mode&0o100,0o100);
});
