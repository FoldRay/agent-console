/** Static entry checks only. These do not establish a complete protocol/OS capability contract. */
export function describeAgentProbe(kind: 'codex' | 'claude') {
  return kind === 'codex' ? {
    adapterVersion: 'codex-file-write-v1', versionPattern: /^codex-cli (\d+\.\d+\.\d+(?:[-+][\w.-]+)?)$/m,
    helpArgs: ['app-server', '--help'], requiredHelp: ['--listen', 'stdio://'],
  } : {
    adapterVersion: 'claude-write-mcp-v1', versionPattern: /^(\d+\.\d+\.\d+(?:[-+][\w.-]+)?) \(Claude Code\)$/m,
    helpArgs: ['--help'], requiredHelp: ['--output-format', 'stream-json', '--session-id', '--mcp-config', '--strict-mcp-config', '--permission-mode', '--settings', '--tools', '--disallowedTools', '--verbose'],
  };
}
