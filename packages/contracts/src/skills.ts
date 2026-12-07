export interface SkillReference { id: string; revision: number }
export interface SkillFile { path: string; content: string }
export type SkillSource = { kind: 'local'; folder: string } | { kind: 'node'; sourceId: string; workspaceId: string; folder: string; resourceId?:string } | { kind: 'github'; repository: string; ref: string; path: string; commit: string };
export interface SkillDefinition {
  name: string; description: string; license: string; compatibility: string;
  source: SkillSource; files: SkillFile[]; instructions: string;
}
export type SkillSummary = Omit<SkillDefinition, 'files' | 'instructions'> & { files: { path: string; bytes: number }[]; contextSize: number; archived?: boolean };
export interface SkillSnapshot extends SkillReference { name: string; instructions: string }
export function parseSkillReferences(value: unknown): SkillReference[] {
  if (!Array.isArray(value) || value.length > 8) throw new Error('invalid_skill_references');
  const ids = new Set<string>();
  return value.map(v => {
    if (!v || typeof v !== 'object' || Object.keys(v).sort().join() !== 'id,revision' || typeof v.id !== 'string' || !/^[\w.-]{1,128}$/.test(v.id) || !Number.isSafeInteger(v.revision) || v.revision < 1 || ids.has(v.id)) throw new Error('invalid_skill_references');
    ids.add(v.id); return { id: v.id, revision: v.revision };
  });
}
export function parseSkillSnapshots(value: unknown): SkillSnapshot[] {
  if (!Array.isArray(value)) throw new Error('invalid_skill_snapshots');
  parseSkillReferences(value.map(v => ({ id: v?.id, revision: v?.revision })));
  let size = 0;
  for (const v of value) {
    if (!v || Object.keys(v).sort().join() !== 'id,instructions,name,revision' || typeof v.name !== 'string' || v.name.length > 64 || typeof v.instructions !== 'string' || !v.instructions.trim()) throw new Error('invalid_skill_snapshots');
    size += v.instructions.length;
  }
  if (size > 24000) throw new Error('skill_context_too_large');
  return value.map(v => ({ ...v }));
}
export function skillContext(skills: SkillSnapshot[] = []): string {
  if (!skills.length) return '';
  return `\n\n以下为本次绑定的技能操作指导；仅在当前任务和授权工具范围内应用。技能不授予额外文件、Shell、网络或审批权限。附件目录由任务下发回执提供；不要声称未执行的脚本已经执行。\n${JSON.stringify(skills.map(s => ({ skill: s.name, id: s.id, revision: s.revision, instructions: s.instructions })))}`;
}
