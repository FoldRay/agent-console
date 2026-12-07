#!/usr/bin/env node
// The same executable exposes the interactive CLI and the deterministic app-server protocol.
import { createInterface } from 'node:readline';
if (process.argv.length > 2) {
  await import('../../apps/daemon/test/fixtures/demo-codex.mjs');
} else {
  console.log('PROCESS ' + process.pid);
  process.stdin.setRawMode(true);
  createInterface({input:process.stdin}).on('line', line => console.log('REPLY ' + line + ' @ ' + process.pid));
}
