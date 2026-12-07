import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { DaemonStore } from '@agent-console/local-runtime';
import { parseResolvedLocalStart } from '../../src/local-start.ts';
import { launchDetachedSnapshot } from '../../src/host-controller.ts';
const config=JSON.parse(readFileSync(process.argv[2],'utf8'));const start=parseResolvedLocalStart(config.start);const store=new DaemonStore(config.database);
store.acceptStart(start.command,start.launch,Date.now());
if(config.mode!=='accepted'){
 const claim=store.claimStart(Date.now());if(!claim)throw new Error('missing_claim');
 if(config.mode==='spawned'){
  await launchDetachedSnapshot(claim.plan);
  const deadline=Date.now()+5000;
  while(!existsSync(join(claim.plan.stateDirectory,'host-control.json'))){if(Date.now()>deadline)throw new Error('host_not_ready');await new Promise(r=>setTimeout(r,20));}
 }
}
process.kill(process.pid,'SIGKILL');
