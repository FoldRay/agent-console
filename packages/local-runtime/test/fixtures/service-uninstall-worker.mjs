import {existsSync,writeFileSync,appendFileSync} from 'node:fs';
import {join} from 'node:path';
import {ServiceManager} from '../../src/service-manager.ts';
const [dir,mode]=process.argv.slice(2);
const manager=new ServiceManager(dir,()=>({
 async install(){throw new Error('no install');},async installRecovery(){throw new Error('no install');},async start(){throw new Error('no start');},async status(){return {registered:true,process:'inactive'};},async recoveryStatus(){return {registered:true,process:'inactive'};},
 async remove(){if(!existsSync(join(dir,'primary-removed'))){writeFileSync(join(dir,'primary-removed'),'');appendFileSync(join(dir,'effects'),'primary\n');}if(mode==='crash'){process.stdout.write('{"type":"primary_removed"}\n');await new Promise(()=>setInterval(()=>{},1000));}},
 async removeRecovery(){if(!existsSync(join(dir,'recovery-removed'))){writeFileSync(join(dir,'recovery-removed'),'');appendFileSync(join(dir,'effects'),'recovery\n');}}
}));
process.stdout.write(JSON.stringify(await manager.uninstall(1000))+'\n');
