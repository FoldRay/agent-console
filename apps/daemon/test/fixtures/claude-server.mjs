import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
const mode = process.argv[2];
const arg = name => process.argv[process.argv.indexOf(name) + 1];
const session = arg('--session-id');
for await (const _ of process.stdin) { /* Read the prompt and its EOF. */ }
const send = m => process.stdout.write(JSON.stringify({ session_id: session, ...m }) + '\n');
send({ type: 'system', subtype: 'init' });
if (mode === 'wrong-session') { send({ type: 'result', session_id: 'wrong', is_error: false }); process.exit(0); }
if (mode === 'missing-result') process.exit(0);
const cfg = JSON.parse(readFileSync(arg('--mcp-config'), 'utf8')).mcpServers.fleet_permission;
const helper = spawn(cfg.command, cfg.args, { stdio: ['pipe', 'pipe', 'pipe'] });
helper.stderr.resume();
process.on('SIGTERM', () => { helper.stdin.end(); helper.on('close', () => process.exit(0)); });
let seq = 0; const waiting = new Map();
createInterface({ input: helper.stdout }).on('line', line => { const m = JSON.parse(line); waiting.get(m.id)?.(m.result); waiting.delete(m.id); });
const call = (method, params) => new Promise(resolve => { const id = ++seq; waiting.set(id, resolve); helper.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
await call('initialize', {}); await call('tools/list', {});
const path = join(process.cwd(), mode === 'outside' ? 'unauthorized.txt' : 'out.txt');
let output='fixture\n';
if(mode==='read-skill'){
 send({type:'assistant',message:{content:[{type:'tool_use',id:'read1',name:'mcp__fleet_permission__read_skill',input:{path:'skill-test/v1/SKILL.md'}}]}});
 const result=await call('tools/call',{name:'read_skill',arguments:{path:'skill-test/v1/SKILL.md'}});
 if(result.isError)throw new Error('read failed');
 output=JSON.parse(result.content[0].text).content;
 send({type:'user',message:{content:[{type:'tool_result',tool_use_id:'read1',is_error:false}]}});
}
const input = { file_path: path, content: output };
send({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool-1', name: 'Write', input }] } });
const permission = { name: 'approve', arguments: { tool_name: mode === 'unsupported' ? 'Bash' : 'Write', input, tool_use_id: 'tool-1' } };
const r = await call('tools/call', permission);
const decision = JSON.parse(r.content[0].text);
if (decision.behavior === 'allow') writeFileSync(decision.updatedInput.file_path, decision.updatedInput.content);
send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', is_error: decision.behavior !== 'allow', content: 'fixture' }] } });
send({ type: 'result', subtype: 'success', is_error: false });
helper.stdin.end();
await new Promise(resolve => helper.on('close', resolve));

if(mode==='tail-invalid-json')process.stdout.write('PRIVATE_TAIL_DATA\n');
