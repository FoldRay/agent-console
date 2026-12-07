import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync,existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createConnection } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { HostJournal,createHostChannel,readHostDescriptor,connectHostControl } from '../src/index.ts';
const scope={hostInstanceId:'host',attemptId:'attempt',sessionBindingId:'session'};
function directory(t){const dir=mkdtempSync(join(tmpdir(),'fleet-control-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));return dir;}
test('a concurrent observer cannot mistake an initializing journal for a foreign binding',t=>{
 const path=join(directory(t),'journal.sqlite');const prepare=DatabaseSync.prototype.prepare;let observed;
 t.mock.method(DatabaseSync.prototype,'prepare',function(sql,...args){
  if(sql==='INSERT INTO binding VALUES(?)'){
   // Pause the writer at the publication boundary; observe through a separate connection.
   try{const reader=new HostJournal(path,scope,true);reader.close();observed='readable';}
   catch(error){observed=error.message;}
  }
  return prepare.call(this,sql,...args);
 });
 const writer=new HostJournal(path,scope);writer.close();
 assert.notEqual(observed,undefined);assert.notEqual(observed,'readable');assert.notEqual(observed,'scope_mismatch');
 const reader=new HostJournal(path,scope,true);assert.equal(reader.snapshot(false).generation,0);reader.close();
 assert.throws(()=>new HostJournal(path,{...scope,attemptId:'foreign'},true),/scope_mismatch/);
});
test('failed initial binding rolls back the entire journal publication',t=>{
 const path=join(directory(t),'journal.sqlite');const prepare=DatabaseSync.prototype.prepare;
 t.mock.method(DatabaseSync.prototype,'prepare',function(sql,...args){
  if(sql==='INSERT INTO binding VALUES(?)')throw new Error('fixture_binding_write_failed');
  return prepare.call(this,sql,...args);
 });
 assert.throws(()=>new HostJournal(path,scope),/fixture_binding_write_failed/);
 const db=new DatabaseSync(path,{readOnly:true});
 try{assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all(),[]);}finally{db.close();}
});
test('host acquisition and audit persist atomically; stale generation cannot acquire',t=>{
 const path=join(directory(t),'journal.sqlite');let journal=new HostJournal(path,scope);
 journal.append({type:'host.started'});assert.equal(journal.acquire(0).generation,1);assert.throws(()=>journal.acquire(0),/generation_conflict/);
 journal.close();journal=new HostJournal(path,scope,true);t.after(()=>journal.close());
 assert.equal(journal.snapshot(false).generation,1);assert.equal(journal.snapshot(false).observation,'execution_unknown');
 assert.deepEqual(journal.events(0,1).events.map(e=>e.seq),[1]);assert.deepEqual(journal.events(1,1).events.map(e=>e.seq),[2]);assert.throws(()=>journal.events(3,1),/invalid_cursor/);
 assert.throws(()=>new HostJournal(path,{...scope,attemptId:'wrong'},true),/scope_mismatch/);
});
test('failed takeover audit rolls back the generation',t=>{
 const path=join(directory(t),'journal.sqlite');const journal=new HostJournal(path,scope);t.after(()=>journal.close());
 const db=new DatabaseSync(path);db.exec("CREATE TRIGGER fail_audit BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'fixture'); END;");db.close();
 assert.throws(()=>journal.acquire(0));assert.equal(journal.generation(),0);assert.equal(journal.lastSeq(),0);
});
test('event replay detects missing rows and bounds bytes as well as page count',t=>{
 const path=join(directory(t),'journal.sqlite');const journal=new HostJournal(path,scope);t.after(()=>journal.close());
 for(let i=0;i<3;i++)journal.append({type:'message',text:'x'.repeat(600000)});
 assert.equal(journal.events(0,64).events.length,1);
 const db=new DatabaseSync(path);db.exec('DELETE FROM events WHERE seq=2');db.close();
 assert.throws(()=>journal.events(1,64),/observation_gap/);
});
test('channel authenticates scope and credential, rejects malformed frames and cleans endpoint',async t=>{
 const dir=directory(t);let calls=0;
 const channel=await createHostChannel(dir,scope,()=>{calls++;return {ok:true};},()=>{});t.after(()=>channel.close());
 const d=readHostDescriptor(dir,scope);
 await assert.rejects(connectHostControl({...d,token:'0'.repeat(64)},scope),/unauthorized/);
 await assert.rejects(connectHostControl(d,{...scope,attemptId:'other'}),/scope_mismatch/);assert.equal(calls,0);
 const client=await connectHostControl(d,scope);assert.deepEqual(await client.request({operation:'inspect',payload:{}}),{ok:true});client.close();
 const raw=createConnection(d.endpoint);await new Promise(resolve=>raw.on('connect',resolve));raw.on('error',()=>{});
 const closed=new Promise(resolve=>raw.on('close',resolve));raw.write('x'.repeat(17000));await closed;
 await channel.close();assert.ok(!existsSync(join(dir,'host-control.json')));if(process.platform!=='win32')assert.ok(!existsSync(d.endpoint));
});

test('allocated frontier survives a lost tail and later append never reuses its sequence',t=>{
 const path=join(directory(t),'journal.sqlite'),journal=new HostJournal(path,scope);t.after(()=>journal.close());
 journal.append({type:'host.started'});journal.append({type:'agent.message',text:'tail'});
 const db=new DatabaseSync(path);db.exec('DELETE FROM events WHERE seq=2');db.close();
 assert.equal(journal.sequenceBoundary(),'allocated');assert.equal(journal.lastSeq(),2);
 assert.throws(()=>journal.events(1,64),/observation_gap/);
 assert.equal(journal.append({type:'agent.message',text:'later'}).seq,3);
 const reader=new HostJournal(path,scope,true);try{assert.equal(reader.lastSeq(),3);assert.throws(()=>reader.events(1,64),/observation_gap/);}finally{reader.close();}
});
test('frontier and event commit together including takeover rollback',t=>{
 const path=join(directory(t),'journal.sqlite'),journal=new HostJournal(path,scope);t.after(()=>journal.close());
 const db=new DatabaseSync(path);db.exec("CREATE TRIGGER deny_frontier BEFORE UPDATE ON event_frontier BEGIN SELECT RAISE(ABORT,'fixture_frontier_failure');END");
 assert.throws(()=>journal.append({type:'host.started'}),/fixture_frontier_failure/);assert.equal(journal.lastSeq(),0);assert.equal(db.prepare('SELECT count(*) n FROM events').get().n,0);
 assert.throws(()=>journal.acquire(0),/fixture_frontier_failure/);assert.equal(journal.generation(),0);assert.equal(journal.lastSeq(),0);
 db.exec('DROP TRIGGER deny_frontier');assert.equal(journal.append({type:'host.started'}).seq,1);db.close();
});
test('legacy read-only journal remains explicitly legacy and is not rewritten as proof of completeness',t=>{
 const path=join(directory(t),'journal.sqlite'),journal=new HostJournal(path,scope);journal.append({type:'host.started'});journal.close();
 const db=new DatabaseSync(path);db.exec('DROP TABLE event_frontier;PRAGMA user_version=0');db.close();
 const legacy=new HostJournal(path,scope,true);try{assert.equal(legacy.sequenceBoundary(),'legacy_max');assert.equal(legacy.events(0,64).events.length,1);}finally{legacy.close();}
 const check=new DatabaseSync(path,{readOnly:true});assert.equal(check.prepare("SELECT name FROM sqlite_master WHERE name='event_frontier'").get(),undefined);check.close();
});

test('new journal missing its frontier cannot silently fall back to legacy MAX',t=>{
 const path=join(directory(t),'journal.sqlite'),journal=new HostJournal(path,scope);journal.close();
 const db=new DatabaseSync(path);db.exec('DROP TABLE event_frontier');db.close();
 assert.throws(()=>new HostJournal(path,scope,true),/observation_gap/);
});

test('normal exit needs a persistent seal; reopening retains stable frozen boundaries',t=>{
 const path=join(directory(t),'journal.sqlite'),journal=new HostJournal(path,scope);
 journal.append({type:'host.started'});const exit=journal.append({type:'native.exited',code:0});
 assert.equal(journal.snapshot(false).observation,'execution_unknown');assert.equal(journal.snapshot(false).sealSupported,true);
 const seal=journal.seal(exit.seq);assert.deepEqual(journal.seal(exit.seq),seal);assert.equal(seal.finalSeq,exit.seq);
 assert.throws(()=>journal.append({type:'agent.message'}),/journal_sealed/);
 assert.throws(()=>journal.acquire(0),/journal_sealed/);assert.equal(journal.generation(),0);
 assert.throws(()=>journal.requestCancellation('late'),/journal_sealed/);
 assert.throws(()=>journal.seal(1),/seal_conflict/);journal.close();
 const reader=new HostJournal(path,scope,true);try{assert.deepEqual(reader.readSeal(),seal);assert.equal(reader.snapshot(false).observation,'exit_recorded');}finally{reader.close();}
});
test('missing intervals or wrong exit references cannot acquire a seal',t=>{
 const path=join(directory(t),'journal.sqlite'),journal=new HostJournal(path,scope);t.after(()=>journal.close());
 journal.append({type:'host.started'});journal.append({type:'agent.message'});const exit=journal.append({type:'native.exited',code:0});
 assert.throws(()=>journal.seal(2),/observation_gap/);
 const db=new DatabaseSync(path);db.exec('DELETE FROM events WHERE seq=2');db.close();
 assert.throws(()=>journal.seal(exit.seq),/observation_gap/);assert.equal(journal.readSeal(),null);
});
test('failed seal write rolls back and may retry without changing the boundary',t=>{
 const path=join(directory(t),'journal.sqlite'),journal=new HostJournal(path,scope);t.after(()=>journal.close());
 journal.append({type:'host.started'});const exit=journal.append({type:'native.exited',code:0});
 const db=new DatabaseSync(path);db.exec("CREATE TRIGGER deny_seal BEFORE INSERT ON stream_seal BEGIN SELECT RAISE(ABORT,'fixture_seal_failure');END");
 assert.throws(()=>journal.seal(exit.seq),/fixture_seal_failure/);assert.equal(journal.readSeal(),null);assert.equal(journal.lastSeq(),exit.seq);
 db.exec('DROP TRIGGER deny_seal');db.close();assert.equal(journal.seal(exit.seq).finalSeq,exit.seq);
});
test('v1 journal remains readable without being treated as sealed',t=>{
 const path=join(directory(t),'journal.sqlite'),journal=new HostJournal(path,scope);journal.append({type:'native.exited',code:0});journal.close();
 const db=new DatabaseSync(path);db.exec('DROP TABLE stream_seal;PRAGMA user_version=1');db.close();
 const reader=new HostJournal(path,scope,true);try{assert.equal(reader.snapshot(false).sealSupported,false);assert.equal(reader.readSeal(),null);assert.equal(reader.sequenceBoundary(),'allocated');assert.equal(reader.snapshot(false).observation,'exit_recorded');}finally{reader.close();}
});
test('sealed journal cannot hide a lost exit record or changed frontier',t=>{
 const path=join(directory(t),'journal.sqlite'),journal=new HostJournal(path,scope);t.after(()=>journal.close());
 journal.append({type:'host.started'});const exit=journal.append({type:'native.exited',code:0});journal.seal(exit.seq);
 const db=new DatabaseSync(path);db.exec('UPDATE event_frontier SET allocated_seq=3');assert.throws(()=>journal.readSeal(),/seal_conflict/);
 db.exec('UPDATE event_frontier SET allocated_seq=2;DELETE FROM events WHERE seq=2');db.close();assert.throws(()=>journal.snapshot(false),/observation_gap/);
});
