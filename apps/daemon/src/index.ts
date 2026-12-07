import { ServiceState } from '@agent-console/local-runtime';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseLocalDaemonConfig, runLocalDaemon } from './local-daemon.ts';
export { parseLocalDaemonConfig, runLocalDaemon } from './local-daemon.ts';

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  if (process.send) process.once('disconnect', stop);
  process.stdout.on('error', () => {});
  const mode = process.argv[2];
  try {
    if (mode === '--service-info') {
      const { serviceCompatibility } = await import('@agent-console/local-runtime/service-compatibility');
      console.log(JSON.stringify({ ...serviceCompatibility, nodeMajor:Number(process.versions.node.split('.')[0]) }));
    } else if (mode === '--service-reconcile') {
      const { reconcileService } = await import('@agent-console/local-runtime/service-recovery');
      if (!process.argv[3]) throw Error('missing_data_directory');
      await reconcileService(resolve(process.argv[3]));
    } else if (mode === '--foreground' && (process.argv[3] === '--help' || process.argv.length > 4)) {
      console.log('pnpm device [node-data-directory]');
      process.exitCode = process.argv.length > 4 ? 2 : 0;
    } else {
      let config;
      if (mode === '--service' || mode === '--foreground') {
        const defaultDirectory = fileURLToPath(new URL('../../../.agent-console/node',import.meta.url));
        if (mode === '--service' && !process.argv[3]) throw Error('missing_data_directory');
        config = parseLocalDaemonConfig({dataDirectory:resolve(process.argv[3] ?? defaultDirectory), hosts:[], pollIntervalMs:250});
        if (mode === '--service') {
          const state = new ServiceState(config.dataDirectory);
          try { state.require(); } finally { state.close(); }
        }
      } else {
        if (!mode) throw Error('daemon_config_required');
        config = parseLocalDaemonConfig(JSON.parse(readFileSync(mode,'utf8')));
      }
      await runLocalDaemon(config, controller.signal, () => {
        console.log(JSON.stringify({type:'daemon.started', pid:process.pid, coverage:'local_supervision_only'}));
      });
    }
  } catch (error) {
    const detail = error instanceof Error && /^[a-z_]{1,80}$/.test(error.message) ? error.message : 'daemon_start_failed';
    console.error('Agent Console node: ' + detail);
    process.exitCode = 1;
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    process.removeListener('disconnect', stop);
    if (process.connected) process.disconnect();
  }
}
