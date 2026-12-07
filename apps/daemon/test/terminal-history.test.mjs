import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import { parseTerminalHistory } from '@agent-console/contracts';

test('historical prompts with no visible text do not hide earlier requests or invalidate the page', t => {
  if (process.platform === 'win32' || spawnSync('python3', ['--version']).status !== 0) {
    t.skip('requires Unix Python 3');
    return;
  }
  const directory = mkdtempSync(join(tmpdir(), 'fleet-history-excerpts-'));
  t.after(() => rmSync(directory, {recursive:true, force:true}));
  const target = 'a'.repeat(64);
  const helper = fileURLToPath(new URL('../src/terminal-pty.py', import.meta.url));
  const history = () => JSON.parse(execFileSync('python3', [
    '-I', helper, 'history', join(directory, 'tmux.conf'), 'history', target, '', '',
  ]));
  assert.deepEqual(history(), {items:[], next:null});

  const fixtures = [
    {prompt:'❯', reply:'⏺', prior:'检查登录', cached:null},
    {prompt:'›', reply:'•', prior:'更新索引', cached:''},
    {prompt:'❯', reply:'⏺', cached:''},
    {prompt:'›', reply:'•', cached:null},
    {prompt:'›', reply:'•', prior:'核对工作区', cached:'\ufeff'},
  ];
  const db = new DatabaseSync(join(directory, 'terminal-history.sqlite'));
  try {
    const archive = db.prepare('INSERT INTO history(target,id,number,startedAt,endedAt,text) VALUES(?,?,?,?,?,?)');
    const cache = db.prepare('INSERT INTO terminal_topics(target,id,summary) VALUES(?,?,?)');
    for (const [index, {prompt, reply, prior, cached}] of fixtures.entries()) {
      const number = index + 1, id = String(number).padStart(32, '0');
      const screen = (prior ? `${prompt} ${prior}\n${reply} 好\n` : '') + `${prompt} \u2066\u202e\x07\n${reply} 好`;
      archive.run(target, id, number, 1, 2, screen);
      cache.run(target, id, cached);
    }
  } finally {
    db.close();
  }
  const page = parseTerminalHistory(history(), false);
  assert.equal(page.items.length, fixtures.length);
  for (const row of page.items) assert.equal(row.summary, fixtures[row.number - 1].prior);
});

test('adopt existing tmux sessions, archive detached exits and page history by authorized target',async t=>{
  if(process.platform==='win32'||['tmux','python3'].some(bin=>spawnSync(bin,[bin==='tmux'?'-V':'--version']).status!==0)){
    t.skip('requires tmux and Python 3');return;
  }
  const dir=mkdtempSync(join(tmpdir(),'fleet-terminal-history-'));
  const config=join(dir,'tmux.conf'), socket='history';
  writeFileSync(config,'set -g status off\n');
  const env={...process.env,TMUX_TMPDIR:dir};
  const helper=fileURLToPath(new URL('../src/terminal-pty.py',import.meta.url));
  const tmux=(...args)=>execFileSync('tmux',['-L',socket,'-f',config,...args],{env,stdio:'pipe'});
  const read=(args,input)=>JSON.parse(execFileSync('python3',['-I',helper,socket,config,...args],{env,input}));
  const target='a'.repeat(64),other='b'.repeat(64);
  const catalog=()=>read(['catalog'],JSON.stringify([target]))[target];
  const page=(cursor='')=>read(['history',target,'',String(cursor)]);
  const detail=(scope,id)=>read(['history',scope,id,'']);
  const ids=Array.from({length:27},(_,i)=>(i+1).toString(16).padStart(32,'0'));
  try {
    for(const id of ids){
      const transcript=id===ids[1] ? '› 检查 API_KEY=fixture-value\n\n• 已收到\n\n› 尚未提交的草稿' :
        id===ids[2] ? '❯ 初始问题\n⏺ 收到\n❯ 最新问题\n\n⏺ 回复\n❯ /help' : '';
      tmux('new-session','-d','-s',target+'-'+id,'--','/bin/sh','-c',
        'printf "%s\\n" "$1"; read answer; echo "last visible line"; echo "API_KEY=synthetic-fixture-value"', 'fixture',transcript);
    }
    const listing=catalog().instances;
    assert.equal(listing.length,27);
    assert.equal(listing.find(i=>i.id===ids[1]).summary,'检查 API_KEY=[REDACTED]');
    assert.equal(listing.find(i=>i.id===ids[2]).summary,'最新问题');
    assert.deepEqual(listing.find(i=>i.id===ids[3]),{id:ids[3],number:4});
    const topics = new DatabaseSync(join(dir, 'terminal-history.sqlite'));
    try {
      topics.prepare('INSERT OR REPLACE INTO terminal_topics(target,id,summary) VALUES(?,?,?)').run(target, ids[3], '');
      assert.equal(catalog().instances.find(i=>i.id===ids[3]).summary, undefined);
      assert.equal(topics.prepare('SELECT summary FROM terminal_topics WHERE target=? AND id=?').get(target, ids[3]).summary, null);
    } finally {
      topics.close();
    }
    const images=join(dir,'terminal-images');
    const blocked=join(images,target+'-'+ids[1]);
    mkdirSync(images);
    writeFileSync(blocked,'fixture: attachment directory temporarily inaccessible');
    const session=id=>'='+target+'-'+id;
    // Simulate complete loss of a known pane. Its screen cannot be recovered.
    tmux('kill-session','-t',session(ids[0]));
    for(const id of ids.slice(1))tmux('send-keys','-t',session(id)+':','Enter');
    for(let i=0;i<50 && catalog().historyCount!==27;i++)await pause(100);
    assert.deepEqual(catalog(),{instances:[],historyCount:27});
    assert.equal(statSync(join(dir,'terminal-history.sqlite')).mode & 0o077,0);
    const first=page(),second=page(first.next);
    assert.equal(first.items.length,25);assert.equal(second.items.length,2);assert.equal(second.next,null);
    const all=[...first.items,...second.items];
    assert.deepEqual(new Set(all.map(row=>row.id)),new Set(ids));
    assert.equal(all.find(row=>row.id===ids[1]).summary,'检查 API_KEY=[REDACTED]');
    assert.equal(all.find(row=>row.id===ids[2]).summary,'最新问题');
    // Pre-topic archives contain only the existing final screen.
    execFileSync('python3',['-c','import sqlite3,sys; db=sqlite3.connect(sys.argv[1]); db.execute("DELETE FROM terminal_topics WHERE target=? AND id=?",sys.argv[2:]); db.commit()',
      join(dir,'terminal-history.sqlite'), target, ids[2]]);
    assert.equal([...page().items,...page(first.next).items].find(row=>row.id===ids[2]).summary,'最新问题');
    assert.ok(all.every((r,i)=>i===0 || all[i-1].endedAt>=r.endedAt));
    assert.equal(detail(target,ids[0]).text,null);
    const snapshot=detail(target,ids[1]).text;
    assert.match(snapshot,/last visible line/);assert.match(snapshot,/\[REDACTED\]/);
    assert.ok(existsSync(blocked));
    rmSync(blocked);mkdirSync(blocked);
    writeFileSync(join(blocked,'leftover.png'),'fixture');
    assert.equal(catalog().historyCount,27);
    assert.equal(existsSync(blocked),false);
    assert.ok(!snapshot.includes('synthetic-fixture-value'));
    assert.equal(detail(other,ids[1]),null);
    assert.deepEqual(read(['history',other,'','']),{items:[],next:null});
    assert.equal(catalog().historyCount,27);
    const fresh='f'.repeat(32);
    tmux('new-session','-d','-s',target+'-'+fresh,'--','/bin/cat');
    assert.deepEqual(catalog().instances,[{id:fresh,number:28}]);
    assert.equal(page().items.length,25);
  }finally{
    spawnSync('tmux',['-L',socket,'kill-server'],{env,stdio:'ignore'});
    rmSync(dir,{recursive:true,force:true});
  }
});

test('a warm tmux uses the current Codex home and releases a dead pane before catalog polling', {timeout:15000}, async t=>{
  if(process.platform==='win32'||['tmux','python3'].some(bin=>spawnSync(bin,[bin==='tmux'?'-V':'--version']).status!==0)){
    t.skip('requires tmux and Python 3');return;
  }
  const directory=mkdtempSync(join(tmpdir(),'fleet-pty-exit-'));
  const config=join(directory,'tmux.conf'), socket='lifecycle';
  const env={...process.env,TMUX_TMPDIR:directory};
  const helper=fileURLToPath(new URL('../src/terminal-pty.py',import.meta.url));
  const target='c'.repeat(64);
  writeFileSync(config,'set -gw remain-on-exit on\nset -g status off\n');
  const base=['-L',socket,'-f',config];
  const currentHome=join(directory,'current profile');
  const program="import os,sys; print('PROFILE OK' if os.environ.get('CODEX_HOME','unset')==sys.argv[1] else 'WRONG PROFILE',flush=True); input(); print('startup stopped',flush=True); sys.exit(1)";
  const children=[];
  try {
    execFileSync('tmux',[...base,'new-session','-d','-s','other','--','/bin/cat'],{env:{...env,CODEX_HOME:'old-profile'}});
    for(const [index,expected] of [currentHome,'unset'].entries()){
      const id=String(index+1).padStart(32,'0');
      const deviceEnv={...env,CODEX_HOME:currentHome};
      if(index===1)delete deviceEnv.CODEX_HOME;
      const child=spawn('python3',['-I',helper,socket,config,'create',target,id,directory,'python3','-c',program,expected],{
        env:deviceEnv,stdio:['pipe','pipe','pipe','pipe','pipe'],
      });
      children.push(child);
      let display='';
      child.stdout.on('data',chunk=>{display+=chunk;});
      const exit=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});
      for(let n=0;n<80 && !display.includes('PROFILE OK');n++)await pause(50);
      assert.ok(display.includes('PROFILE OK'), 'fixture PTY output: '+JSON.stringify(display.slice(-400))+' exit='+child.exitCode);
      child.stdin.write('\r');
      // No catalog collector is running: the connection must follow the pane's exit itself.
      for(let n=0;n<40 && child.exitCode===null;n++)await pause(50);
      assert.equal(child.exitCode,0,'the terminal link should report an ended process');
      await exit;
      const listing=JSON.parse(execFileSync('python3',['-I',helper,socket,config,'catalog'],{env,input:JSON.stringify([target])}));
      assert.deepEqual(listing[target],{instances:[],historyCount:index+1});
      const detail=JSON.parse(execFileSync('python3',['-I',helper,socket,config,'history',target,id,''],{env}));
      assert.match(detail.text,/startup stopped/);
      assert.equal(spawnSync('tmux',[...base,'has-session','-t','=other'],{env}).status,0);
    }
  } finally {
    for(const child of children)if(child.exitCode===null)child.kill();
    spawnSync('tmux',[...base,'kill-server'],{env,stdio:'ignore'});
    rmSync(directory,{recursive:true,force:true});
  }
});
