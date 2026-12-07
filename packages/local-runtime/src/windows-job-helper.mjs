// Trusted launch gate. No native process exists until the owning host assigns this helper to a Job.
import {spawn} from 'node:child_process';
let started=false;
const timer=setTimeout(()=>process.exit(70),10000);
process.on('disconnect',()=>process.exit(70));
process.on('message',input=>{
  if(started||!input||input.type!=='start'||typeof input.file!=='string'||!Array.isArray(input.args)||input.args.some(v=>typeof v!=='string')||typeof input.cwd!=='string'||!input.env||typeof input.env!=='object'||Object.values(input.env).some(v=>typeof v!=='string')){process.exit(70);return;}
  started=true;clearTimeout(timer);
  let failed=false;
  const env={...input.env};delete env.NODE_CHANNEL_FD;delete env.NODE_CHANNEL_SERIALIZATION_MODE;
  const child=spawn(input.file,input.args,{cwd:input.cwd,env,shell:false,windowsHide:true,stdio:['pipe','pipe','pipe']});
  child.on('error',()=>{failed=true;});child.stdin.on('error',()=>{});
  process.stdin.pipe(child.stdin);child.stdout.pipe(process.stdout,{end:false});child.stderr.pipe(process.stderr,{end:false});
  child.once('close',(code,signal)=>{
    process.stdin.unpipe(child.stdin);process.stdin.pause();
    // Preserve all native output before reporting the authoritative child close.
    process.stdout.write('',()=>process.stderr.write('',()=>{
      process.send?.({type:'native.exit',code,signal,spawnFailed:failed},()=>{process.disconnect();process.exit(0);});
    }));
  });
});
