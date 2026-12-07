import { constants, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import type { SkillFile } from '@agent-console/contracts';
export function skillPath(path: unknown): path is string {
  return typeof path === 'string' && path.length <= 240 && path.split('/').every(part => !!part && !part.startsWith('.') && !/[\\:<>"|?*\x00-\x1f\x7f]/.test(part) && !/[ .]$/.test(part) && !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part));
}
export function validateSkillFiles(files: unknown): SkillFile[] {
  if (!Array.isArray(files) || !files.length || files.length > 64) throw new Error('skill_file_limit');
  let size = 0; const paths = new Set<string>();
  const parsed = files.map(f => {
    if (!f || Object.keys(f).sort().join() !== 'content,path' || !skillPath(f.path) || typeof f.content !== 'string' || f.content.length > 700000 || !/^[A-Za-z0-9+/]*={0,2}$/.test(f.content)) throw new Error('invalid_skill_file');
    const path = f.path.normalize('NFC').toLowerCase(); if (paths.has(path)) throw new Error('invalid_skill_file'); paths.add(path);
    const data = Buffer.from(f.content, 'base64'); if (data.toString('base64') !== f.content) throw new Error('invalid_skill_file');
    size += data.length; if (size > 512 * 1024) throw new Error('skill_file_limit');
    return { path: f.path as string, content: f.content as string };
  }).sort((a,b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  for (const path of paths) for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i+1)) if (paths.has(path.slice(0,i))) throw new Error('invalid_skill_file');
  return parsed;
}
export type SkillManifest = { path: string; bytes: number; sha256: string }[];
export function skillManifest(files: SkillFile[]): SkillManifest { return validateSkillFiles(files).map(f => { const b = Buffer.from(f.content,'base64'); return { path:f.path, bytes:b.length, sha256:createHash('sha256').update(b).digest('hex') }; }); }
// Check every existing component, including parents. No links in a skill storage/source path.
export function skillDirectory(path: string, create = false): string {
  const absolute = resolve(path), root = parse(absolute).root; let current = root;
  for (const part of absolute.slice(root.length).split(/[\\/]/).filter(Boolean)) {
    current = join(current,part);
    if (create && !existsSync(current)) mkdirSync(current);
    const stat = lstatSync(current); if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('invalid_skill_directory');
  }
  return absolute;
}
function readRegular(root: string, path: string, limit: number): Buffer {
  skillDirectory(dirname(join(root,path)));
  const full = join(root,path), before = lstatSync(full);
  if (!before.isFile() || before.isSymbolicLink() || before.size > limit) throw new Error('invalid_skill_file');
  const fd = openSync(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try { const stat = fstatSync(fd); if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino || stat.size > limit) throw new Error('invalid_skill_file'); const data = readFileSync(fd); if (data.length > limit) throw new Error('skill_file_limit'); return data; } finally { closeSync(fd); }
}
export function readSkillDirectory(directory: string, stored = false): SkillFile[] {
  const root = skillDirectory(directory); const files: SkillFile[] = []; let size = 0;
  function walk(relative: string, depth: number) {
    if (depth > 16) throw new Error('skill_file_limit');
    for (const name of readdirSync(join(root,relative))) {
      if (stored && !relative && name === '.fleet-manifest.json') continue;
      if (!stored && ['.git','.github','.gitignore','.gitattributes'].includes(name)) continue;
      const path = relative ? `${relative}/${name}` : name;
      if (!skillPath(path)) throw new Error('invalid_skill_file');
      const stat = lstatSync(join(root,path)); if (stat.isSymbolicLink()) throw new Error('invalid_skill_file');
      if (stat.isDirectory()) walk(path,depth+1);
      else { if (files.length >= 64) throw new Error('skill_file_limit'); const data = readRegular(root,path,512*1024-size); size += data.length; files.push({path,content:data.toString('base64')}); }
    }
  }
  walk('',0); const parsed = validateSkillFiles(files);
  if (stored) { const expected = JSON.parse(readRegular(root,'.fleet-manifest.json',32000).toString()); if (JSON.stringify(expected) !== JSON.stringify(skillManifest(parsed))) throw new Error('skill_bundle_corrupt'); }
  return parsed;
}
export function skillVersionDirectory(root: string, id: string, revision: number): string {
  if (!/^[\w.-]{1,128}$/.test(id) || !Number.isSafeInteger(revision) || revision < 1) throw new Error('invalid_skill_reference');
  // Prefix prevents dot paths and Windows device names, even for legacy IDs.
  return join(root,`skill-${id.replace(/\./g,'%2E')}`,`v${revision}`);
}
export function publishSkillDirectory(directory: string, input: SkillFile[]): SkillManifest {
  const files = validateSkillFiles(input), manifest = skillManifest(files); skillDirectory(dirname(directory),true);
  if (existsSync(directory)) { if (JSON.stringify(skillManifest(readSkillDirectory(directory,true))) !== JSON.stringify(manifest)) throw new Error('skill_bundle_conflict'); return manifest; }
  const temp = mkdtempSync(join(dirname(directory),'.staging-'));
  try {
    for (const file of files) { mkdirSync(dirname(join(temp,file.path)),{recursive:true}); writeFileSync(join(temp,file.path),Buffer.from(file.content,'base64'),{flag:'wx'}); }
    writeFileSync(join(temp,'.fleet-manifest.json'),JSON.stringify(manifest),{flag:'wx'});
    renameSync(temp,directory); return manifest;
  } finally { rmSync(temp,{recursive:true,force:true}); }
}
export interface LocalSkillSource { sourceId: string; workspaceId: string; folder: string; enabled: boolean; updatedAt: string }
export class LocalSkillSources {
  readonly directory: string;
  constructor(directory: string) { this.directory = directory; }
  private records(): (LocalSkillSource & { directory: string })[] { const path = join(this.directory,'skill-sources.json'); return existsSync(path) ? JSON.parse(readFileSync(path,'utf8')) : []; }
  private save(records: ReturnType<LocalSkillSources['records']>) { const path = join(this.directory,'skill-sources.json'), temp = path+'.tmp'; writeFileSync(temp,JSON.stringify(records)); renameSync(temp,path); }
  list(workspaceId: string): LocalSkillSource[] { return this.records().filter(s=>s.workspaceId===workspaceId&&s.enabled).map(({directory,...s})=>s); }
  register(sourceId: string, workspaceId: string, directory: string) {
    if (!isAbsolute(directory)) throw new Error('invalid_skill_directory'); if (lstatSync(directory).isSymbolicLink()) throw new Error('invalid_skill_directory'); const canonical = skillDirectory(realpathSync(directory));
    const files = readSkillDirectory(canonical); if (!files.some(f=>f.path==='SKILL.md')) throw new Error('skill_manifest_missing');
    const records = this.records(), old = records.find(s=>s.sourceId===sourceId);
    if (old && old.workspaceId !== workspaceId) throw new Error('skill_source_conflict');
    const record = {sourceId,workspaceId,directory:canonical,folder:basename(canonical),enabled:true,updatedAt:new Date().toISOString()};
    this.save([...records.filter(s=>s.sourceId!==sourceId),record]); const {directory:_,...result}=record; return result;
  }
  disable(sourceId: string) { const records=this.records(), record=records.find(s=>s.sourceId===sourceId); if (!record) throw new Error('skill_source_not_found'); record.enabled=false; record.updatedAt=new Date().toISOString(); this.save(records); return {sourceId,enabled:false}; }
  read(workspaceId: string, sourceId: string) { const record=this.records().find(s=>s.sourceId===sourceId&&s.workspaceId===workspaceId&&s.enabled); if(!record) throw new Error('skill_source_not_found'); const {directory,...source}=record; return {source,files:readSkillDirectory(directory)}; }
}
