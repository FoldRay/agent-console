import { execFileSync, fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { acquireDaemonLock, connectDaemonControl, readDaemonDescriptor } from '../packages/local-runtime/src/index.ts';
import { startConsoleServer } from '../apps/server/src/server.ts';
import { consoleScope } from '../packages/contracts/src/device-pairing.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const {values} = parseArgs({options: {
  port:{type:'string', default:'4370'}, 'data-dir':{type:'string'}, help:{type:'boolean'},
}});
if (values.help) {
  console.log('pnpm start [--port 4370] [--data-dir <directory>]');
  process.exit(0);
}
const port = Number(values.port);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw Error('invalid_port');
const directory = resolve(values['data-dir'] ?? join(root, '.agent-console'));
const nodeDirectory = join(directory, 'node');
const {teamId,ownerSubject} = consoleScope;
const children = new Set();
const retries = new Set();
let server, unlock, stopping = false;

function secretFile(name, encoding) {
  const file = join(directory, name);
  if (!existsSync(file)) writeFileSync(file, randomBytes(32).toString(encoding), {mode:0o600, flag:'wx'});
  return file;
}

// Each replacement opens the same database. The worker still has to acquire its lease.
function supervise(name, entry, config, readyType) {
  const configFile = join(directory, name + '.json');
  writeFileSync(configFile, JSON.stringify(config), {mode:0o600});
  const ready = Promise.withResolvers();
  let started = false, failures = 0;
  function launch() {
    if (stopping) return;
    const child = fork(join(root, entry), [configFile], {
      cwd:root, stdio:['ignore', 'pipe', 'inherit', 'ipc'], windowsHide:true,
    });
    children.add(child);
    const lines = createInterface({input:child.stdout});
    const timeout = setTimeout(() => child.kill('SIGTERM'), 25000);
    const since = Date.now();
    lines.on('line', line => {
      let event;
      try { event = JSON.parse(line); } catch { return; }
      if (event.type === readyType) {
        clearTimeout(timeout);
        started = true;
        ready.resolve();
      }
    });
    child.once('error', error => { if (!started) ready.reject(error); });
    child.once('close', () => {
      children.delete(child);
      lines.close();
      clearTimeout(timeout);
      if (!started) { ready.reject(Error(name + '_startup_failed')); return; }
      if (stopping) return;
      failures = Date.now() - since > 60000 ? 0 : failures + 1;
      const backoff = Math.min(15000, 500 * 2 ** Math.min(failures, 5));
      console.error(name + ' 已退出，将在 ' + backoff + ' ms 后重新连接。');
      const timer = setTimeout(() => { retries.delete(timer); launch(); }, backoff);
      retries.add(timer);
    });
  }
  launch();
  return ready.promise;
}

async function pairLocalNode() {
  const node = await connectDaemonControl(readDaemonDescriptor(nodeDirectory), 15000);
  const request = (operation, payload = {}) => node.request({operation, payload});
  try {
    let status = await request('platform.status');
    if (status.origin && status.origin !== server.origin) throw Error('node_bound_to_another_origin');
    if (status.device) {
      if (status.device.teamId !== teamId || status.device.ownerSubject !== ownerSubject) throw Error('node_bound_to_another_owner');
      return;
    }
    if (status.pairing && Date.parse(status.pairing.expiresAt) <= Date.now()) await request('platform.forget');
    if (!status.pairing || Date.parse(status.pairing.expiresAt) <= Date.now()) {
      status = await request('platform.pair', {origin:server.origin, name:hostname(), allowLoopback:true});
    }
    const {id, code} = status.pairing;
    server.devicePairing.approve({teamId, subject:ownerSubject, displayName:'Agent Console'}, {id, code});
    const deadline = Date.now() + 20000;
    do {
      status = await request('platform.status');
      if (status.device?.teamId === teamId && status.device.ownerSubject === ownerSubject) return;
      await delay(150);
    } while (!stopping && Date.now() < deadline);
    if (!stopping) throw Error('local_pairing_timeout');
  } finally { node.close(); }
}

async function stop(code) {
  if (stopping) return;
  stopping = true;
  for (const timer of retries) clearTimeout(timer);
  const pending = [...children].map(child => new Promise(done => {
    child.once('close', done);
    child.kill('SIGTERM');
  }));
  const deadline = setTimeout(() => { for (const child of children) child.kill('SIGKILL'); }, 20000);
  try {
    await Promise.all(pending);
    await server?.close();
  } finally {
    clearTimeout(deadline);
    unlock?.();
    process.exitCode = code;
  }
}

try {
  mkdirSync(directory, {recursive:true, mode:0o700});
  unlock = acquireDaemonLock(directory);
  execFileSync(process.execPath, [join(root,'apps/web/node_modules/vite/bin/vite.js'), 'build'], {
    cwd:join(root,'apps/web'), stdio:'inherit', windowsHide:true,
  });
  const platform = join(directory, 'platform');
  const workerKey = secretFile('worker.key', 'base64url');
  server = await startConsoleServer({
    port, directory:platform, webDirectory:join(root,'apps/web/dist'), worker:{credentialFile:workerKey},
  });
  process.once('SIGINT', () => void stop(0));
  process.once('SIGTERM', () => void stop(0));
  await Promise.all([
    supervise('daemon','apps/daemon/src/index.ts',{dataDirectory:nodeDirectory,hosts:[],pollIntervalMs:250},'daemon.started'),
    supervise('worker','apps/worker/src/process.ts',{
      teamId, directory:server.directory, gatewayUrl:server.workerGatewayUrl, gatewayCredentialFile:workerKey,
    }, 'worker.ready'),
  ]);
  if (!stopping) {
    await pairLocalNode();
    console.log('Agent Console  ' + server.origin);
    process.send?.({type:'console.ready', origin:server.origin});
  }
} catch (error) {
  if (!stopping) console.error('启动失败：' + (error.code === 'EADDRINUSE' ? '端口已占用' : error.message));
  await stop(1);
}
