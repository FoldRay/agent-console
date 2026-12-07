import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,mkdirSync,realpathSync,writeFileSync,symlinkSync,unlinkSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {readObservationConversation} from '../src/observation-conversation.ts';

function setup(t,providerId) {
  const profile=realpathSync(mkdtempSync(join(tmpdir(),'fleet-conversation-')));
  const root=join(profile,'work'),id=randomUUID(),startedAt='2026-12-01T10:00:00.000Z';
  mkdirSync(root);
  t.after(()=>rmSync(profile,{recursive:true,force:true}));
  const dir=providerId==='claude'?join(profile,'projects',root.replace(/[^a-z0-9]/gi,'-')):join(profile,'sessions','2026','12','01');
  mkdirSync(dir,{recursive:true});
  const path=join(dir,providerId==='claude'?id+'.jsonl':'rollout-2026-12-01T10-00-00-'+id+'.jsonl');
  const read=()=>readObservationConversation(profile,root,{providerId,nativeSessionId:id,startedAt});
  return {profile,root,id,path,read,write:rows=>writeFileSync(path,rows.map(row=>JSON.stringify(row)).join('\n')+'\n')};
}
test('Codex reads the latest completed user input and the scoped native title, including closed threads',async t=>{
  const f=setup(t,'codex'),db=new DatabaseSync(join(f.profile,'state_5.sqlite'));
  db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, title TEXT, cwd TEXT, rollout_path TEXT)');
  db.prepare('INSERT INTO threads VALUES (?,?,?,?)').run(f.id,'订单核对',f.root,f.path);db.close();
  const meta={type:'session_meta',payload:{id:f.id,cwd:f.root}};
  const request=text=>({type:'event_msg',payload:{type:'item_completed',thread_id:f.id,item:{type:'UserMessage',content:[{type:'text',text}]}}});
  f.write([meta,{type:'event_msg',payload:{type:'user_message',message:'上一次请求'}},request('核对退款 token 值 API_KEY=private123'),
    {type:'response_item',payload:{role:'user',content:'环境说明'}},{type:'event_msg',payload:{type:'agent_message',message:'工具输出'}}]);
  assert.deepEqual(await f.read(),{title:'订单核对',latestRequest:'核对退款 token 值 API_KEY=[已隐藏]',requestStatus:'available'});
  f.write([meta,request('确认第二批退款')]);assert.equal((await f.read()).latestRequest,'确认第二批退款');
  f.write([meta,request('旧请求'),{type:'turn_context',payload:{cwd:f.profile}},request('其他目录')]);assert.equal((await f.read()).latestRequest,null);
  f.write([meta]);assert.equal((await f.read()).requestStatus,'empty');
  f.write([{...meta,payload:{id:randomUUID(),cwd:f.root}},request('其他会话')]);assert.equal((await f.read()).requestStatus,'unavailable');assert.equal((await f.read()).title,null);
});
test('Claude distinguishes attachment-only and empty chats, ignores generated input and rejects foreign workspaces',async t=>{
  const f=setup(t,'claude');
  const user=(content,props={})=>({sessionId:f.id,cwd:f.root,type:'user',message:{role:'user',content},...props});
  const title={sessionId:f.id,type:'custom-title',customTitle:'排查退款'};
  f.write([user('第一条'),title,user('请查重复退款'),user('<local-command-stdout>native text'),user('系统文本',{isMeta:true}),user([{type:'tool_result',content:'some tool text'}]),
    user('后台代理',{isSidechain:true}),user('另一会话',{sessionId:randomUUID()})]);
  assert.deepEqual(await f.read(),{title:'排查退款',latestRequest:'请查重复退款',requestStatus:'available'});
  f.write([user('旧请求'),user([{type:'image',source:{data:'image bytes'}}])]);assert.equal((await f.read()).requestStatus,'no_text');
  f.write([user('A'.repeat(160))]);assert.equal((await f.read()).latestRequest.length,140);
  f.write([user('第一条'),user('其他项目',{cwd:f.profile})]);assert.deepEqual(await f.read(),{title:null,latestRequest:null,requestStatus:'unavailable'});
  unlinkSync(f.path);assert.equal((await f.read()).requestStatus,'unavailable');
  const other=join(f.profile,'other.jsonl');writeFileSync(other,JSON.stringify(user('禁读内容')));symlinkSync(other,f.path);
  assert.equal((await f.read()).requestStatus,'unavailable');
});
test('bounded scans never present an older excerpt as the latest one when the native record has a gap',async t=>{
  const f=setup(t,'codex');
  const meta={type:'session_meta',payload:{id:f.id,cwd:f.root}};
  const filler={type:'response_item',payload:{role:'assistant',text:'x'.repeat(8192)}};
  f.write([meta,{type:'event_msg',payload:{type:'user_message',message:'early input'}},...Array(300).fill(filler)]);
  assert.equal((await f.read()).requestStatus,'unavailable');
});
