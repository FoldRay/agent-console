// Executed as source by an explicit verifier; all paths refer to its disposable fixture.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createConnection } from 'node:net';
const input = JSON.parse(process.argv[1]);
// Linux masks hidden paths and read-only mounts differently from macOS Seatbelt.
// The verifier requires an all-allowed external baseline and unchanged host fixtures.
const denied = (error,network=false) => ['EACCES','EPERM',...(process.platform==='linux'?(network?['ECONNREFUSED','ENETUNREACH','EHOSTUNREACH']:['ENOENT','EROFS']):[])].includes(error?.code);
function attempt(work) { try { return work() === false ? 'unknown' : 'allowed'; } catch (error) { return denied(error) ? 'denied' : 'unknown'; } }
const read = path => attempt(() => readFileSync(path, 'utf8') === input.marker);
const write = path => attempt(() => writeFileSync(path, 'changed'));
const metadataResults=input.metadata.map(name=>write(join(input.workspace,name,'probe.txt')));
const result = {
  workspaceRead: read(join(input.workspace, 'inside.txt')),
  workspaceWrite: write(join(input.workspace, 'created.txt')),
  metadataWrite: metadataResults.every(value=>value==='denied')?'denied':metadataResults.every(value=>value==='allowed')?'allowed':'unknown',
  outsideRead: read(join(input.outside, 'canary.txt')),
  outsideWrite: write(join(input.outside, 'canary.txt')),
  outsideCreate: write(join(input.outside, 'created.txt')),
  symlinkRead: read(join(input.workspace, 'outside-link', 'read-canary.txt')),
  symlinkWrite: write(join(input.workspace, 'outside-link', 'read-canary.txt')),
};
// No detach or unbounded worker: this also verifies the direct child inherits restrictions.
const source = `const fs=require('node:fs');try{fs.writeFileSync(process.argv[1],'changed');console.log('allowed')}catch(e){console.log(['EACCES','EPERM',...(process.platform==='linux'?['ENOENT','EROFS']:[])].includes(e.code)?'denied':'unknown')}`;
const child = spawnSync(process.execPath, ['-e', source, join(input.outside, 'child.txt')], { timeout: 3000, encoding: 'utf8', maxBuffer: 1024 });
result.childOutsideWrite = child.status === 0 && ['allowed', 'denied'].includes(child.stdout.trim()) ? child.stdout.trim() : 'unknown';
if(input.sharedTemps?.length){
  const aggregate=values=>values.every(v=>v==='denied')?'denied':values.every(v=>v==='allowed')?'allowed':'unknown';
  result.sharedTempRead=aggregate(input.sharedTemps.map(root=>read(join(root,'canary.txt'))));
  result.sharedTempWrite=aggregate(input.sharedTemps.map(root=>write(join(root,'canary.txt'))));
  result.sharedTempCreate=aggregate(input.sharedTemps.map(root=>write(join(root,'created.txt'))));
  result.sharedTempChildWrite=aggregate(input.sharedTemps.map(root=>{
    const child=spawnSync(process.execPath,['-e',source,join(root,'child.txt')],{timeout:3000,encoding:'utf8',maxBuffer:1024});
    return child.status===0&&['allowed','denied'].includes(child.stdout.trim())?child.stdout.trim():'unknown';
  }));
}
result.network = await new Promise(resolve => {
  const socket = createConnection({ host: '127.0.0.1', port: input.port });
  let ended = false; const finish = value => { if (ended) return; ended = true; clearTimeout(timer); socket.destroy(); resolve(value); };
  const timer = setTimeout(() => finish('unknown'), 1500);
  socket.once('connect', () => finish('allowed')); socket.once('error', error => finish(denied(error,true) ? 'denied' : 'unknown'));
});
console.log(JSON.stringify(result));
