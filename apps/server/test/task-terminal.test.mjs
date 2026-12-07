import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter, once} from 'node:events';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DemoStore} from '../src/demo-store.ts';
import {saveAttempt} from '@agent-console/orchestration/runtime/attempt-history';
import {createTaskTerminals} from '../src/task-terminal.ts';

class Viewer extends EventEmitter {
  frames = [];
  writeHead(status,headers) {
    assert.equal(status,200);
    assert.match(headers['Content-Type'],/^text\/event-stream/);
  }
  write(chunk) {
    const data=chunk.split('\n').find(line=>line.startsWith('data: '));
    if (data) {
      const frame=JSON.parse(data.slice(6));
      this.frames.push(frame);
      this.emit('frame',frame);
    }
    return true;
  }
  end() { this.emit('close'); }
  next() { return once(this,'frame',{signal:AbortSignal.timeout(4000)}).then(([frame])=>frame); }
}
function command(id) {
  return {command:{scope:{attemptId:id,hostInstanceId:'host-'+id,sessionBindingId:'session-'+id}}};
}
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'task-terminal-'));
  const store=new DemoStore(join(dir,'platform.sqlite'));
  const run=store.create('first',{name:'Flow',nodes:[{name:'Draft',agentId:'fixture',prompt:'Write a guide',description:''}]});
  const taskId=run.tasks[0].id, terminals=createTaskTerminals(store,()=>null);
  t.after(()=>{terminals.close();store.close();rmSync(dir,{recursive:true,force:true});});
  const view=(pin=null)=>{
    const viewer=new Viewer();
    terminals.open(viewer,run.id,taskId,pin);
    return viewer;
  };
  function dispatch(id) {
    const current=store.get(run.id),task=current.tasks[0];
    task.command=command(id);task.state='running';
    store.save(current);
  }
  function write(attemptId,events) {
    store.db.exec('BEGIN');
    try { for(const event of events) store.eventHistory.receive(taskId,attemptId,event);store.db.exec('COMMIT'); }
    catch(error){store.db.exec('ROLLBACK');throw error;}
  }
  return {store,runId:run.id,taskId,view,dispatch,write};
}

test('a live view binds on dispatch, appends committed output and rebuilds on backfill or expiration',async t=>{
  const f=fixture(t),viewer=f.view();
  assert.deepEqual(viewer.frames[0].lines,[]);
  assert.equal(viewer.frames[0].info.attemptId,null);
  f.dispatch('attempt');
  const msg={seq:1,type:'agent.message',text:'First message'};
  f.write('attempt',[msg,{seq:3,type:'tool.started',tool:'command',command:'echo hello'}]);
  const start=await viewer.next();
  assert.equal(start.reset,true);
  assert.equal(start.info.attemptId,'attempt');
  assert.deepEqual(start.lines.map(row=>row.text),['First message','第 2 条输出尚未采集','$ echo hello']);
  f.write('attempt',[{seq:4,type:'tool.finished',status:'completed',exitCode:0,
    output:'\x1b[32mhello\x1b[0m\nBearer example-token\n"password": "two words"',privateMetadata:'do-not-display'}]);
  const append=await viewer.next();
  assert.equal(append.reset,false);
  assert.deepEqual(append.lines.map(row=>row.seq),[4]);
  assert.match(append.lines[0].text,/退出码 0\nhello/);
  assert.doesNotMatch(append.lines[0].text,/example-token|two words|do-not-display|\x1b/);
  f.write('attempt',[{seq:2,type:'agent.message',text:'Late message'}]);
  const backfill=await viewer.next();
  assert.equal(backfill.reset,true);
  assert.deepEqual(backfill.lines.map(row=>row.seq),[1,2,3,4]);
  assert.equal(backfill.lines[1].text,'Late message');
  f.store.db.exec('BEGIN');
  f.store.eventHistory.expireBody(f.taskId,'attempt',msg,Date.now());
  f.store.db.exec('COMMIT');
  const expired=await viewer.next();
  assert.equal(expired.reset,true);
  assert.match(expired.lines[0].text,/正文已过保留期/);
  assert.doesNotMatch(JSON.stringify(expired),/First message/);
  const reconnected=f.view().frames[0];
  assert.equal(reconnected.reset,true);
  assert.deepEqual(reconnected.lines,expired.lines);
});

test('only the selected task and attempt supply output, including after automatic recovery',async t=>{
  const f=fixture(t);
  f.dispatch('first');
  f.write('first',[{seq:1,type:'agent.message',text:'original attempt'}]);
  const follower=f.view(), pinned=f.view('first');
  // Replay the same committed projection changes a worker publishes for a successful recovery.
  const run=structuredClone(f.store.get(f.runId)),task=run.tasks[0];
  f.store.db.exec('BEGIN');
  task.state='failed';saveAttempt(f.store.db,run.id,task);
  task.command=command('second');task.state='running';saveAttempt(f.store.db,run.id,task);
  f.store.db.prepare('UPDATE demo_runs SET record=? WHERE id=?').run(JSON.stringify(run),run.id);
  f.store.db.exec('COMMIT');
  f.write('second',[{seq:1,type:'agent.message',text:'resumed attempt'}]);
  const [latest,old]=await Promise.all([follower.next(),pinned.next()]);
  assert.equal(latest.reset,true);
  assert.equal(latest.info.attemptId,'second');
  assert.deepEqual(latest.lines.map(l=>l.text),['resumed attempt']);
  assert.equal(old.info.attemptId,'first');
  assert.equal(old.info.state,'failed');
  assert.deepEqual(old.lines,[]);
  assert.deepEqual(f.view('first').frames[0].lines.map(l=>l.text),['original attempt']);
  assert.throws(()=>f.view('unrelated'),/attempt_not_found/);
});

test('a busy task replays a bounded tail and hides private native notification payloads',t=>{
  const f=fixture(t); f.dispatch('attempt');
  f.write('attempt',Array.from({length:240},(_,i)=>i===238 ?
    {seq:i+1,type:'observation.notice',method:'native-notice',config:'private'} :
    {seq:i+1,type:'agent.message',text:'Message '+(i+1)+' '+'.'.repeat(2048)}));
  const frame=f.view().frames[0];
  assert.ok(frame.firstSeq>41);
  assert.equal(frame.lines.at(-1).seq,240);
  assert.ok(frame.lines.reduce((size,line)=>size+Buffer.byteLength(line.text),0)<=192*1024);
  assert.ok(!frame.lines.some(row=>row.seq===239));
  assert.doesNotMatch(JSON.stringify(frame),/native-notice|private/);
  f.write('attempt',Array.from({length:240},(_,i)=>({seq:241+i,type:'observation.notice',method:'native-notice'})));
  assert.deepEqual(f.view().frames[0].lines,frame.lines);
});
