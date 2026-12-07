// Deterministic inspection failure after a temporary native peer exits on its own.
import {readFileSync} from 'node:fs';
import {runExecutionHost} from '../../src/execution-host.ts';
const kill=process.kill;
process.kill=function(pid,signal){if(pid<0)throw Object.assign(new Error('fixture inspection denied'),{code:'EPERM'});return kill.call(process,pid,signal);};
try{await runExecutionHost(JSON.parse(readFileSync(process.argv[2],'utf8')));}
catch{process.exitCode=1;}
