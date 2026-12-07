import { existsSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { ServiceManager } from '../../src/service-manager.ts';
const [dir, entry, mode] = process.argv.slice(2);
function effect(name) {
  const marker = join(dir, name);
  if (!existsSync(marker)) { writeFileSync(marker, 'done'); appendFileSync(join(dir, 'effects'), name + '\n'); }
}
const manager = new ServiceManager(dir, () => ({
  async status() { return { registered: true, process: 'inactive' }; },
  async recoveryStatus() { return { registered: true, process: 'inactive' }; },
  async start() { throw Error('must not start'); },
  async remove() { effect('remove_primary'); }, async removeRecovery() { effect('remove_recovery'); },
  async installRecovery() {
    effect('install_recovery');
    if (mode === 'crash' || mode === 'migration-crash') { console.log(JSON.stringify({ type: 'new_recovery_registered' })); await new Promise(() => { setInterval(() => {}, 1000); }); }
  },
  async install() { effect('install_primary'); },
}));
console.log(JSON.stringify(await manager.upgrade(process.execPath, entry, 1000, mode.startsWith('migration-'))));
