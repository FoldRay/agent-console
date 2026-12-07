const kind=process.argv[2];
if(process.argv.includes('--version'))console.log(kind==='codex'?'codex-cli 0.153.4':'2.1.258 (Claude Code)');
else if(process.argv.includes('--help'))console.log('--listen stdio:// --output-format stream-json --session-id --mcp-config --strict-mcp-config --permission-mode --settings --tools --disallowedTools --verbose');
else{
 process.argv=[process.execPath,process.argv[1],...(kind==='codex'?['slow']:process.argv.slice(3))];
 await import(kind==='codex'?'./codex-server.mjs':'./claude-server.mjs');
}
