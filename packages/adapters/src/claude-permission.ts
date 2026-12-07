import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {claudeDevelopmentSettings} from './claude-settings.ts';
import {effectiveToolProfile} from '@agent-console/contracts';
import type {ToolProfile} from '@agent-console/contracts';

export type PermissionDecision = { behavior: 'allow'; updatedInput: Record<string, unknown> } | { behavior: 'deny'; message: string };
export const denyPermission = (): PermissionDecision => ({ behavior: 'deny', message: 'Fleet permission denied or unavailable. Stop without retrying.' });

/** Per-host private loopback channel; only the managed MCP helper receives its credential. */
export async function createClaudePermissionChannel(directory: string, timeoutMs: number, handler: (request: unknown) => Promise<PermissionDecision>, readSkill?: (input: unknown) => string, toolProfile?:ToolProfile,developmentContext?:{cwd:string;runtimeReadPaths:readonly string[];scratchDirectory?:string}) {
  const development=effectiveToolProfile(toolProfile)==='workspace_development_v1';
  const token = randomBytes(32).toString('hex');
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || (req.url !== '/approve' && !(req.url === '/read-skill' && readSkill)) || req.headers.authorization !== `Bearer ${token}`) { res.writeHead(403).end(); return; }
    try {
      let body = ''; let bytes = 0;
      req.setEncoding('utf8');
      for await (const chunk of req) {
        bytes += Buffer.byteLength(chunk);
        if (bytes > 1024 * 1024) { res.writeHead(413).end(); return; }
        body += chunk;
      }
      const decision = req.url === '/read-skill' ? { text: readSkill!(JSON.parse(body)) } : await handler(JSON.parse(body));
      if (!res.destroyed) res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(decision));
    } catch { if (!res.destroyed) res.writeHead(400).end(); }
  });
  server.requestTimeout = timeoutMs + 5000;
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('permission_channel_unavailable');
  const connection = join(directory, 'claude-permission.json');
  const mcpConfig = join(directory, 'claude-mcp.json');
  const settings = join(directory, 'claude-settings.json');
  const files: string[] = [];
  const write = (path: string, value: unknown) => { writeFileSync(path, JSON.stringify(value), { mode: 0o600, flag: 'wx' }); files.push(path); };
  function close(): void {
    server.closeAllConnections(); server.close();
    for (const path of files.splice(0)) { try { unlinkSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; } }
  }
  let developmentSettings:ReturnType<typeof claudeDevelopmentSettings>|undefined;
  try {
    write(connection, { endpoint: `http://127.0.0.1:${address.port}/approve`, token, skills: !!readSkill, timeoutMs: timeoutMs + 5000 });
    write(mcpConfig, { mcpServers: { fleet_permission: { command: process.execPath, args: [fileURLToPath(new URL('./claude-permission-helper.mjs', import.meta.url)), connection] } } });
    if(development)developmentSettings=claudeDevelopmentSettings(developmentContext?.cwd??directory,developmentContext?.runtimeReadPaths??[],developmentContext?.scratchDirectory);
    write(settings, developmentSettings??{permissions:{ask:['Write']}});
  } catch (error) { close(); throw error; }
  return { mcpConfig, settings, close, developmentSettings };
}
