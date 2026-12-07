import { readFileSync,writeFileSync } from 'node:fs';
const [kind,mode,path,...args]=process.argv.slice(2);
if(mode==='enable-hang'&&readFileSync(path,'utf8')==='hang'){writeFileSync(path+'.started','ready');setInterval(()=>{},1000);}else if(mode==='hang'){setInterval(()=>{},1000);}else{
 if(args.includes('--version')){
  if(mode==='invalid'){process.stderr.write('private-fixture-output');process.stdout.write('unexpected version');}
  else{const version=path==='none'?'1.2.3':readFileSync(path,'utf8').trim();console.log(kind==='codex'?`codex-cli ${version}`:`${version} (Claude Code)`);}
 }else{
  if(mode==='change')writeFileSync(path,'9.9.9');
  console.log(mode==='missing'?'unsupported':'--listen stdio:// --output-format stream-json --session-id --mcp-config --strict-mcp-config --permission-mode --settings --tools --disallowedTools --verbose');
 }
}
