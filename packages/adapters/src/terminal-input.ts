import { pathToFileURL } from 'node:url';
import type { AgentKind } from '@agent-console/contracts';

// Codex accepts file URLs, which preserve spaces, quotes and other path characters.
export function terminalImagePaste(kind: AgentKind, path: string): string {
  const reference = kind === 'codex' ? pathToFileURL(path).href : path;
  return '\x1b[200~' + reference + '\x1b[201~';
}
