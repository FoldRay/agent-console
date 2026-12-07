import { existsSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { ServiceState } from '../../src/service-state.ts';
import { reconcileService } from '../../src/service-recovery.ts';
const [directory, mode, timestamp] = process.argv.slice(2);
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const hold = () => new Promise(() => setInterval(() => {}, 1000));
if (mode === 'commit') {
  const state = new ServiceState(directory); const record = state.desire('running');
  send({type:'committed',requestId:record.requestId}); await hold();
} else {
  const operation = await reconcileService(directory, {
    now: () => Number(timestamp),
    observe: async () => existsSync(join(directory,'live.json')) ? JSON.parse(readFileSync(join(directory,'live.json'),'utf8')) : null,
    backend: () => ({
      async installRecovery() {}, async install() {}, async recoveryStatus() {return {registered:true,process:'running'};},
      async status() {return {registered:true,process:existsSync(join(directory,'native-running'))?'running':'inactive'};},
      async start() {
        if (mode === 'claim') {send({type:'claimed'}); await hold();}
        appendFileSync(join(directory,'wakes'),'wake\n'); writeFileSync(join(directory,'native-running'),'');
        if (mode === 'delivered') {send({type:'delivered'}); await hold();}
      },
    }),
  });
  send({type:'done',operation});
}
