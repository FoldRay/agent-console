import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { agentFileIdentity, DaemonStore } from '@agent-console/local-runtime';
import { startTerminalLink } from '../src/terminal-link.ts';

test('bad collector samples preserve the terminal catalog and retry from the last successful read',
  {skip:process.platform === 'win32', timeout:20000}, async t => {
    const directory = mkdtempSync(join(tmpdir(), 'fleet-collector-'));
    const samples = join(directory, 'samples');
    writeFileSync(samples, '');
    writeFileSync(join(directory, 'python3'), `#!/usr/bin/env node
      const fs = require('node:fs');
      const samples = ${JSON.stringify(samples)};
      const count = fs.readFileSync(samples, 'utf8').split('\\n').length;
      fs.appendFileSync(samples, process.argv.at(-1) + '\\n');
      const [id] = JSON.parse(fs.readFileSync(0, 'utf8'));
      if (count === 2) process.stdout.write('{');
      else if (count === 3) console.log(JSON.stringify({[id]:{instances:null, historyCount:0}}));
      else if (count === 4) console.log(JSON.stringify({[id]:{instances:[]}}));
      else console.log(JSON.stringify({[id]:{
        instances:[{id:'1'.repeat(32), number:1}], historyCount:count === 1 ? 0 : 1,
      }}));
    `, {mode:0o700});
    t.after(() => rmSync(directory, {recursive:true, force:true}));

    const server = new WebSocketServer({host:'127.0.0.1', port:0});
    await once(server, 'listening');
    t.after(() => new Promise(resolve => {
      for (const socket of server.clients) socket.terminate();
      server.close(resolve);
    }));
    const calls = [];
    let connections = 0;
    const recovered = new Promise(resolve => server.on('connection', socket => {
      connections++;
      socket.on('message', data => {
        const {targets} = JSON.parse(data.toString());
        calls.push(targets);
        if (calls.length === 1) utimesSync(file, 1000000000, 1000000000);
        if (targets[0]?.historyCount === 1) resolve();
      });
    }));
    const credential = {origin:'http://127.0.0.1:' + server.address().port, secret:'fixture',
      device:{id:'device', teamId:'team', ownerSubject:'owner', generation:1, expiresAt:new Date(Date.now()+60000).toISOString()}};
    const store = new DaemonStore(join(directory,'daemon.sqlite'));
    t.after(() => store.close());
    const file = join(realpathSync(directory),'cli');
    writeFileSync(file,'fixture',{mode:0o700});
    store.workspaces.register({workspaceId:'project',repository:directory,commonDirectory:directory,identity:'fixture',enabled:true});
    store.agents.register({registrationId:'claude',agentKind:'claude',nativeCommand:{file,args:[]},workspaceIds:['project']},
      {status:'entry_checked',compatibility:'unverified',version:'fixture',adapterVersion:'fixture',
        resolvedFile:file,fingerprint:agentFileIdentity(file),diagnostic:null,checkedAt:new Date().toISOString()});
    const publication = {terminalGrants:() => [{registrationId:'claude', personal:true, revision:1, workspaceIds:['project']}]};
    const originalPath = process.env.PATH;
    process.env.PATH = directory + ':' + originalPath;
    t.after(() => {process.env.PATH = originalPath;});
    const link = startTerminalLink(directory, {credential:() => credential}, publication, store);
    t.after(() => link.close());

    await recovered;
    assert.equal(connections, 1);
    assert.deepEqual(calls.map(([target]) => target.historyCount), [0, 1]);
    assert.deepEqual(calls[1][0].instances, calls[0][0].instances);
    assert.equal(calls[1][0].id,calls[0][0].id);
    assert.equal(store.agents.get('claude').revision,1);
    const [first, truncated, malformed, incomplete, retried] = readFileSync(samples, 'utf8').trim().split('\n').map(Number);
    assert.equal(first, 0);
    assert.ok(truncated > 0);
    assert.equal(malformed, truncated);
    assert.equal(incomplete, truncated);
    assert.equal(retried, truncated);
  });
