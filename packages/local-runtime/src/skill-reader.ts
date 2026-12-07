import { parseSkillReferences } from '@agent-console/contracts';
import type { SkillReference } from '@agent-console/contracts';
import { basename, dirname, join } from 'node:path';
import { readSkillDirectory, skillPath, skillVersionDirectory } from './skill-files.ts';

/** Snapshot only verified task bundles. The agent never supplies a filesystem path to read. */
export function createSkillReader(workspace: string, references: SkillReference[], onRead: (event: { path: string; offset: number; characters: number }) => void) {
  const refs = parseSkillReferences(references);
  if (!refs.length) return undefined;
  const root = join(workspace, '.fleet-skills'), contents = new Map<string, Buffer>();
  let bytes = 0;
  for (const ref of refs) {
    const directory = skillVersionDirectory(root, ref.id, ref.revision);
    for (const file of readSkillDirectory(directory, true)) {
      const data = Buffer.from(file.content, 'base64'); bytes += data.length;
      if (bytes > 4 * 1024 * 1024) throw new Error('skill_file_limit');
      contents.set(`${basename(dirname(directory))}/${basename(directory)}/${file.path}`, data);
    }
  }
  if (!contents.size) return undefined;
  return (input: unknown): string => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('invalid_skill_read');
    const value = input as Record<string, unknown>;
    if (Object.keys(value).some(k => !['path', 'offset', 'limit'].includes(k))) throw new Error('invalid_skill_read');
    const { path, offset = 0, limit = 16000 } = value;
    if (!skillPath(path) || !Number.isSafeInteger(offset) || (offset as number) < 0 || !Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > 16000) throw new Error('invalid_skill_read');
    const data = contents.get(path);
    if (!data) throw new Error('skill_file_not_bound');
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(data); } catch { throw new Error('skill_file_not_text'); }
    if (text.includes('\0')) throw new Error('skill_file_not_text');
    // Code-point offsets avoid cutting a UTF-16 surrogate pair in two.
    const characters = Array.from(text), start = offset as number;
    if (start > characters.length) throw new Error('invalid_skill_read');
    const content = characters.slice(start, start + (limit as number)).join('');
    const count = Math.min(limit as number, characters.length - start);
    onRead({ path, offset: start, characters: count });
    return JSON.stringify({ path, offset: start, content, nextOffset: start + count < characters.length ? start + count : null });
  };
}
