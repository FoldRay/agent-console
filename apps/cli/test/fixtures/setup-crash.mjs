import {readFileSync} from 'node:fs';
import {setupNode,parseSetupPlan} from '../../src/setup.ts';
import {ServiceState} from '../../../../packages/local-runtime/src/service-state.ts';
const [directory,path,phase]=process.argv.slice(2),state=new ServiceState(directory);
await setupNode(directory,parseSetupPlan(JSON.parse(readFileSync(path,'utf8'))),{timeoutMs:100},{request:async()=>{throw Error('unexpected_request');},manager:{
 async install(){throw Error('unexpected_install');},async wait(){throw Error('unexpected_wait');},
 async intent(desired,revision){if(phase==='after')state.desire(desired,revision);process.stdout.write('crash-window\n');await new Promise(()=>setInterval(()=>{},1000));}
}});
