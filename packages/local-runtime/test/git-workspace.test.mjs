import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,existsSync,realpathSync,renameSync,symlinkSync } from 'node:fs';
import { join,dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { DaemonStore,GitWorkspaceManager,relativeWorkspaceFile } from '../src/index.ts';
const git=(cwd,...args)=>execFileSync('git',['-C',cwd,...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
function fixture(t){
 const dir=realpathSync(mkdtempSync(join(tmpdir(),'fleet-workspaces-')));const repository=join(dir,'source with spaces');mkdirSync(repository);git(repository,'init','-q');git(repository,'config','user.email','fixture@example.invalid');git(repository,'config','user.name','Fixture');
 writeFileSync(join(repository,'base.txt'),'committed\n');git(repository,'add','base.txt');git(repository,'commit','-qm','initial');
 const data=join(dir,'data');mkdirSync(data);const database=join(data,'daemon.sqlite');let store=new DaemonStore(database);let manager=new GitWorkspaceManager(data,store.workspaces);
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 return {dir,repository,data,database,get store(){return store;},get manager(){return manager;},reopen(){store.close();store=new DaemonStore(database);manager=new GitWorkspaceManager(data,store.workspaces);},git:(...args)=>git(repository,...args)};
}
async function register(f){return f.manager.register('source',f.repository);}
function plan(f,taskId='task'){return f.store.workspaces.plan({taskId,workspaceId:'source',sourceRef:'HEAD',baseCommit:f.git('rev-parse','HEAD'),directory:join(f.manager.root,randomUUID(),'tree'),phase:'planned',diagnostic:null,gitDirectory:null});}
test('worktree tasks isolate committed files and preserve dirty changes on duplicate preparation',async t=>{
 const f=fixture(t);await register(f);writeFileSync(join(f.repository,'base.txt'),'source dirty\n');writeFileSync(join(f.repository,'untracked.txt'),'private');
 const a=await f.manager.prepare('source','a','HEAD');const b=await f.manager.prepare('source','b','HEAD');assert.equal(a.phase,'ready');assert.equal(b.phase,'ready');assert.notEqual(a.directory,b.directory);
 assert.equal(readFileSync(join(a.directory,'base.txt'),'utf8'),'committed\n');assert.ok(!existsSync(join(a.directory,'untracked.txt')));
 writeFileSync(join(a.directory,'base.txt'),'agent edits\n');assert.equal((await f.manager.prepare('source','a','HEAD')).directory,a.directory);await f.manager.verify('a');
 assert.equal(readFileSync(join(a.directory,'base.txt'),'utf8'),'agent edits\n');assert.equal(readFileSync(join(f.repository,'base.txt'),'utf8'),'source dirty\n');assert.equal(readFileSync(join(b.directory,'base.txt'),'utf8'),'committed\n');
 await assert.rejects(f.manager.prepare('source','a',a.baseCommit),/task_workspace_conflict/);
});
test('planned workspace restart pins the original commit after the source branch moves',async t=>{
 const f=fixture(t);await register(f);const p=plan(f);writeFileSync(join(f.repository,'base.txt'),'new commit\n');f.git('add','base.txt');f.git('commit','-qm','next');f.reopen();
 const task=await f.manager.prepare('source','task','HEAD');assert.equal(task.baseCommit,p.baseCommit);assert.equal(git(task.directory,'rev-parse','HEAD'),p.baseCommit);assert.equal(readFileSync(join(task.directory,'base.txt'),'utf8'),'committed\n');
});
test('creating workspace without completion proof stays isolated without deleting a partial directory',async t=>{
 const f=fixture(t);await register(f);const p=plan(f);f.store.workspaces.transition('task','creating');mkdirSync(p.directory,{recursive:true});writeFileSync(join(p.directory,'keep.txt'),'uncertain');f.reopen();
 const result=await f.manager.prepare('source','task','HEAD');assert.equal(result.phase,'needs_attention');assert.equal(readFileSync(join(p.directory,'keep.txt'),'utf8'),'uncertain');assert.ok(!existsSync(join(p.directory,'.git')));
});
test('Git completion before the ready transaction is recovered without another checkout',async t=>{
 const f=fixture(t);await register(f);const db=new DatabaseSync(f.database);db.exec("CREATE TRIGGER fail_ready BEFORE UPDATE ON task_workspaces WHEN json_extract(NEW.record,'$.phase')='ready' BEGIN SELECT RAISE(ABORT,'fixture'); END;");
 await assert.rejects(f.manager.prepare('source','task','HEAD'));const p=f.store.workspaces.task('task');assert.equal(p.phase,'creating');assert.ok(existsSync(join(dirname(p.directory),'prepared.json')));db.exec('DROP TRIGGER fail_ready');db.close();f.reopen();
 const ready=await f.manager.prepare('source','task','HEAD');assert.equal(ready.phase,'ready');assert.equal(ready.directory,p.directory);assert.equal(f.git('worktree','list','--porcelain').split('worktree ').length-1,2);
});
test('workspace disable persists and duplicate registration cannot reactivate it',async t=>{
 const f=fixture(t);await register(f);await f.manager.prepare('source','task','HEAD');f.store.workspaces.disable('source');f.reopen();assert.equal((await register(f)).enabled,false);
 await assert.rejects(f.manager.prepare('source','another','HEAD'),/workspace_disabled/);await assert.rejects(f.manager.verify('task'),/workspace_disabled/);
 await assert.rejects(f.manager.prepare('unknown','task-new','HEAD'),/workspace_not_registered/);
});
test('workspace registration requires the exact repository root and checkout hooks are disabled',async t=>{
 const f=fixture(t);const sub=join(f.repository,'sub');mkdirSync(sub);await assert.rejects(f.manager.register('wrong',sub),/repository_root_required/);
 const nested=join(f.repository,'fleet-data');mkdirSync(nested);const overlapping=new GitWorkspaceManager(nested,f.store.workspaces);await assert.rejects(overlapping.register('nested',f.repository),/workspace_root_overlap/);
 const hook=join(f.repository,'.git','hooks','post-checkout');writeFileSync(hook,'#!/bin/sh\necho hook > "'+join(f.dir,'hook-ran')+'"\n',{mode:0o700});await register(f);const task=await f.manager.prepare('source','task','HEAD');assert.equal(task.phase,'ready');assert.ok(!existsSync(join(f.dir,'hook-ran')));
});
test('missing, linked and regular replacement worktrees are rejected without rebuilding task files',async t=>{
 const f=fixture(t);await register(f);const a=await f.manager.prepare('source','a','HEAD');const b=await f.manager.prepare('source','b','HEAD');
 const old=a.directory+'-saved';renameSync(a.directory,old);symlinkSync(b.directory,a.directory,process.platform==='win32'?'junction':'dir');await assert.rejects(f.manager.verify('a'),/task_workspace_not_ready/);assert.equal(f.store.workspaces.task('a').phase,'needs_attention');assert.ok(existsSync(old));
 const oldB=b.directory+'-saved';renameSync(b.directory,oldB);mkdirSync(b.directory);writeFileSync(join(b.directory,'.git'),readFileSync(join(oldB,'.git')));
 await assert.rejects(f.manager.verify('b'),/task_workspace_not_ready/);assert.ok(existsSync(oldB));
 const c=await f.manager.prepare('source','c','HEAD');rmSync(c.directory,{recursive:true,force:true});await assert.rejects(f.manager.verify('c'),/task_workspace_not_ready/);assert.ok(!existsSync(c.directory));
});
test('source repository identity changes invalidate an existing grant',async t=>{
 const f=fixture(t);await register(f);const task=await f.manager.prepare('source','task','HEAD');renameSync(join(f.repository,'.git'),join(f.repository,'.git-old'));f.git('init','-q');
 await assert.rejects(f.manager.verify('task'),/task_workspace_not_ready/);assert.ok(existsSync(task.directory));assert.equal(f.store.workspaces.task('task').phase,'needs_attention');
});
test('relative workspace file policy rejects traversal, metadata and Windows special paths',()=>{
 assert.equal(relativeWorkspaceFile('src/output.txt'),'src/output.txt');
 for(const p of ['/tmp/file','../file','a/../b','a//b','C:/file','a\\b','.git/config','A/.GIT/index','a/NUL.txt','a/file.','a/file ','a:stream'])assert.throws(()=>relativeWorkspaceFile(p),/invalid_workspace_file/);
});
test('daemon schema v2 migrates workspace tables while preserving start receipts',async t=>{
 const f=fixture(t);const scope={hostInstanceId:'host',attemptId:'attempt',sessionBindingId:'session'};
 const command={protocolVersion:1,commandId:'start',scope,issuedAt:new Date(Date.now()-1000).toISOString(),expiresAt:new Date(Date.now()+60000).toISOString()};
 f.store.acceptStart(command,{scope,stateDirectory:join(f.dir,'host')},Date.now());
 const db=new DatabaseSync(f.database);db.exec('DROP TABLE workspace_starts; DROP TABLE task_workspaces; DROP TABLE workspace_grants; DROP TABLE workspace_audit; PRAGMA user_version=2;');db.close();f.reopen();
 assert.equal(f.store.startReceipt('start').status,'accepted');await register(f);assert.equal(f.store.workspaces.grant('source').enabled,true);
});
