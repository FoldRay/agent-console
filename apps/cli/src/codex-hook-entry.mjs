#!/usr/bin/env node
import {forwardCodexHook} from './codex-hook.ts';
await forwardCodexHook(process.argv.slice(2));
process.stdout.write('{}\n',()=>process.exit(0));
