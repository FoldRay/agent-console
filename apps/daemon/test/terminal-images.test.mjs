import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, statSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { terminalImageReceiver } from '../src/terminal-images.ts';
import { parseTerminalControl, TERMINAL_IMAGE_BYTES, TERMINAL_IMAGE_CHUNK } from '@agent-console/contracts';

test('image chunks stay with their attachment and are validated before inserting a file', t=>{
  const dir=mkdtempSync(join(tmpdir(),'fleet-paste-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const original=Buffer.alloc(TERMINAL_IMAGE_CHUNK+7,1);
  Buffer.from('89504e470d0a1a0a','hex').copy(original);
  const frame=(offset)=>parseTerminalControl({type:'image',size:original.length,offset,mime:'image/png',
    data:original.subarray(offset,offset+TERMINAL_IMAGE_CHUNK).toString('base64')});
  const receive=terminalImageReceiver(dir,'a'.repeat(64),'1'.repeat(32));
  const another=terminalImageReceiver(dir,'a'.repeat(64),'2'.repeat(32));
  const unexpected=()=>assert.fail('incomplete image was inserted');
  assert.equal(receive(frame(0),unexpected),undefined);
  assert.equal(another(frame(TERMINAL_IMAGE_CHUNK),unexpected),'invalid');
  assert.deepEqual(readdirSync(dir),[]);
  let file;
  assert.equal(receive(frame(TERMINAL_IMAGE_CHUNK),path=>{file=path;}),undefined);
  assert.deepEqual(readFileSync(file),original);
  if(process.platform!=='win32') assert.equal(statSync(file).mode & 0o777,0o600);
  assert.equal(receive(frame(TERMINAL_IMAGE_CHUNK),unexpected),'invalid');
  assert.equal(receive(parseTerminalControl({type:'image',size:3,offset:0,mime:'image/png',data:'YWJj'}),unexpected),'invalid');
  assert.throws(()=>parseTerminalControl({...frame(0),size:TERMINAL_IMAGE_BYTES+1}));
  assert.throws(()=>parseTerminalControl({...frame(0),mime:'application/octet-stream'}));
});
