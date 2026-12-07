import {realpathSync,statSync} from 'node:fs';
import {isAbsolute,posix,win32} from 'node:path';

export interface ObservationRoot { workspaceId: string; directory: string; identity: string }
export const directoryIdentity = (directory: string) => { const s = statSync(directory, { bigint: true }); if (!s.isDirectory()) throw new Error('observation_root_changed'); return `${s.dev}:${s.ino}`; };
export function withinObservationRoot(root: string, directory: string, windows = process.platform === 'win32') {
  const paths = windows ? win32 : posix, rel = paths.relative(root, directory);
  return rel === '' || (!paths.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${paths.sep}`));
}
export function checkObservationRoots(roots: readonly ObservationRoot[]) {
  if (!roots.length || roots.length > 64) throw new Error('observation_scope_invalid');
  for (const root of roots) if (!isAbsolute(root.directory) || realpathSync(root.directory) !== root.directory || directoryIdentity(root.directory) !== root.identity) throw new Error('observation_root_changed');
}
export const observationTitle=(value:unknown):string=>typeof value==='string'?Array.from(value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/gu,' ').trim()).slice(0,160).join(''):'';
