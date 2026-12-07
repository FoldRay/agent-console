// Deterministic peer; never sends model requests or runs commands.
import {createInterface} from 'node:readline';
import assert from 'node:assert/strict';
const mode=process.argv[2],args=process.argv.slice(3),settings=JSON.parse(args[args.indexOf('--settings')+1]);
assert.ok(args.includes('--disable-slash-commands'));assert.equal(args[args.indexOf('--tools')+1],'');
assert.ok(args.includes('--strict-mcp-config'));assert.equal(args[args.indexOf('--input-format')+1],'stream-json');
const send=response=>process.stdout.write(JSON.stringify({type:'control_response',response})+'\n');
let initialized=false;
createInterface({input:process.stdin}).on('line',line=>{
 const frame=JSON.parse(line);assert.equal(frame.type,'control_request');
 if(frame.request.subtype==='initialize'){
   assert.equal(initialized,false);initialized=true;
   if(mode==='hang')return;
   if(mode==='early-model'){process.stdout.write('{"type":"assistant","PRIVATE":"secret"}\n');return;}
   send({subtype:'success',request_id:frame.request_id,response:{account:{PRIVATE:'secret'}}});
 }else{
   assert.ok(initialized);assert.equal(frame.request.subtype,'get_settings');
   if(mode==='error'){send({subtype:'error',request_id:frame.request_id,error:'PRIVATE credentials'});return;}
   if(mode==='conflict')settings.sandbox.excludedCommands=['PRIVATE_COMMAND'];
   if(mode==='early-exit'){process.exit(0);return;}
   if(mode==='nonzero')process.exitCode=1;
   send({subtype:'success',request_id:mode==='wrong-id'?'other':frame.request_id,response:{effective:{...settings,env:{PRIVATE:'secret'}},sources:{PRIVATE:'secret'}}});
 }
});

if(mode==='linger')setInterval(()=>{},1000);
