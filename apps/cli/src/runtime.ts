import {existsSync,readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
const manifest=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8')) as {version:string;fleetDistribution?:string};
export const clientVersion={version:manifest.version,distribution:manifest.fleetDistribution??'workspace_development'};
export function defaultNodeDirectory(): string {
  return fileURLToPath(new URL('../../../.agent-console/node/', import.meta.url));
}
function resolveDaemonEntry():string {
  for(const candidate of ['../../daemon/src/index.ts','../../daemon/src/index.js','../../daemon/dist/index.js']){
    const path=fileURLToPath(new URL(candidate,import.meta.url));
    if(existsSync(path))return path;
  }
  return fileURLToPath(new URL('../../daemon/src/index.ts',import.meta.url));
}
/** Query only. Installation and user-service registration remain explicit operations. */
export function clientRuntime(){return {...clientVersion,node:process.execPath,daemonEntry:resolveDaemonEntry(),nodeMajor:Number(process.versions.node.split('.')[0]),platform:process.platform,arch:process.arch};}
