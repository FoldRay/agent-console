import { SKILL_TOOL_DESCRIPTION, SKILL_TOOL_SCHEMA } from './skill-tool.ts';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const config = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const abort = new AbortController();
const denied = { behavior: 'deny', message: 'Fleet permission unavailable. Stop without retrying.' };
let open = true; let bytes = 0;
process.stdout.on('error', () => { open = false; abort.abort(); });
process.stdin.on('end', () => abort.abort());
process.stdin.on('data', chunk => {
  for (const byte of chunk) {
    if (byte === 10) bytes = 0;
    else if (++bytes > 1024 * 1024) { abort.abort(); process.stdin.destroy(); process.exitCode = 1; break; }
  }
});
const reader = createInterface({ input: process.stdin });
function reply(id, result, error) {
  if (open && process.stdout.writableLength < 1024 * 1024) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...(error ? { error } : { result }) }) + '\n');
  else { abort.abort(); process.stdin.destroy(); process.exitCode = 1; }
}
reader.on('line', async line => {
  let m;
  try { m = JSON.parse(line); } catch { reply(null, undefined, { code: -32700, message: 'Invalid JSON' }); return; }
  if (!m || m.id === undefined) return;
  if (m.method === 'initialize') reply(m.id, { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fleet-permission', version: '0.0.0' } });
  else if (m.method === 'ping') reply(m.id, {});
  else if (m.method === 'tools/list') reply(m.id, { tools: [{ name: 'approve', description: 'Fleet managed tool permission.', inputSchema: { type: 'object', properties: { tool_name: { type: 'string' }, input: { type: 'object' }, tool_use_id: { type: 'string' } }, required: ['tool_name', 'input', 'tool_use_id'] } }, ...(config.skills ? [{ name: 'read_skill', description: SKILL_TOOL_DESCRIPTION, inputSchema: SKILL_TOOL_SCHEMA }] : [])] });
  else if (m.method === 'tools/call' && m.params?.name === 'read_skill' && config.skills) {
    let text = 'Skill read rejected: use a bound UTF-8 file and valid page range.', isError = true;
    try {
      const response = await fetch(new URL('/read-skill', config.endpoint), { method: 'POST', headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json' }, body: JSON.stringify(m.params.arguments), signal: AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]) });
      if (response.ok) { text = (await response.json()).text; isError = false; }
    } catch { /* No filesystem fallback. */ }
    reply(m.id, { content: [{ type: 'text', text }], isError });
  }
  else if (m.method === 'tools/call' && m.params?.name === 'approve') {
    let decision = denied;
    try {
      const response = await fetch(config.endpoint, { method: 'POST', headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json' }, body: JSON.stringify(m.params.arguments), signal: AbortSignal.any([abort.signal, AbortSignal.timeout(config.timeoutMs)]) });
      if (response.ok) decision = await response.json();
    } catch { /* A broken permission channel can only deny. */ }
    reply(m.id, { content: [{ type: 'text', text: JSON.stringify(decision) }] });
  } else reply(m.id, undefined, { code: -32601, message: 'Unsupported MCP method' });
});
