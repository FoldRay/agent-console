/** Explicit output contracts and immutable collection metadata; no filesystem or transport dependencies. */
export const ARTIFACT_LIMITS = Object.freeze({ files: 32, fileBytes: 8 * 1024 * 1024, totalBytes: 32 * 1024 * 1024 });
export interface ArtifactLimits {fileBytes:number;totalBytes:number}
export interface ArtifactOutput { path: string; required: boolean }
export interface ArtifactFile extends ArtifactOutput { candidateId: string; bytes: number; sha256: string }
export type ArtifactIssueCode = 'missing' | 'path_rejected' | 'file_limit' | 'collection_limit' | 'file_changed' | 'read_failed';
export interface ArtifactIssue extends ArtifactOutput { code: ArtifactIssueCode }
export interface ArtifactCollection {
  version: 1; collectionId: string; taskId: string; attemptId: string; createdAt: string;
  outputs: ArtifactOutput[]; files: ArtifactFile[]; issues: ArtifactIssue[];
}
export class ArtifactError extends Error {}
function fail(code = 'invalid_artifact_contract'): never { throw new ArtifactError(code); }
const keys = (value: unknown, expected: string[]): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join() !== expected.sort().join()) fail();
  return value as Record<string, unknown>;
};
export function artifactId(value: unknown): value is string { return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value); }
export function artifactPath(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.length > 240 || value !== value.normalize('NFC')) return false;
  return value.split('/').every(part => !!part && !part.startsWith('.') && !/[\\:<>"|?*\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(part) && !/[ .]$/.test(part) && !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part)
    && !/^(?:credentials|credentials\.json|auth\.json|id_(?:rsa|dsa|ecdsa|ed25519)|.*\.(?:pem|key|p12|pfx))$/i.test(part));
}
const ordered = <T extends { path: string }>(items: T[]) => items.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
/** Extra declarations cannot replace or downgrade the required summary. */
export function parseArtifactOutputs(value: unknown = []): ArtifactOutput[] {
  if (!Array.isArray(value) || value.length >= ARTIFACT_LIMITS.files) fail();
  const all: ArtifactOutput[] = [{ path: 'result.md', required: true }];
  for (const raw of value) { const v = keys(raw, ['path', 'required']); if (!artifactPath(v.path) || typeof v.required !== 'boolean') fail(); all.push({ path: v.path, required: v.required }); }
  const paths = new Set<string>();
  for (const { path } of all) { const normalized = path.toLowerCase(); if (paths.has(normalized)) fail(); paths.add(normalized); }
  for (const path of paths) for (let slash = path.indexOf('/'); slash >= 0; slash = path.indexOf('/', slash + 1)) if (paths.has(path.slice(0, slash))) fail();
  return ordered(all);
}
export function parseArtifactCollection(value: unknown, expected?: { taskId: string; attemptId: string; outputs: ArtifactOutput[] }, limits:ArtifactLimits=ARTIFACT_LIMITS): ArtifactCollection {
  const v = keys(value, ['version', 'collectionId', 'taskId', 'attemptId', 'createdAt', 'outputs', 'files', 'issues']);
  if (v.version !== 1 || typeof v.collectionId !== 'string' || !/^[a-f0-9]{64}$/.test(v.collectionId) || !artifactId(v.taskId) || !artifactId(v.attemptId) || typeof v.createdAt !== 'string' || !Number.isFinite(Date.parse(v.createdAt)) || new Date(v.createdAt).toISOString() !== v.createdAt || !Array.isArray(v.outputs) || !Array.isArray(v.files) || !Array.isArray(v.issues)) fail();
  const summary = v.outputs.filter(o => o?.path === 'result.md');
  if (summary.length !== 1 || summary[0].required !== true) fail();
  keys(summary[0], ['path', 'required']);
  const outputs = parseArtifactOutputs(v.outputs.filter(o => o?.path !== 'result.md'));
  if (expected && (v.taskId !== expected.taskId || v.attemptId !== expected.attemptId || JSON.stringify(outputs) !== JSON.stringify(ordered([...expected.outputs])))) fail('artifact_scope_mismatch');
  if (v.files.length + v.issues.length !== outputs.length) fail('artifact_collection_incomplete');
  const seen = new Set<string>(), candidates = new Set<string>(); let bytes = 0;
  const check = (o: Record<string, unknown>) => {
    if (typeof o.path !== 'string' || !outputs.some(p => p.path === o.path && p.required === o.required) || seen.has(o.path)) fail('artifact_collection_incomplete');
    seen.add(o.path);
  };
  const files = ordered(v.files.map(raw => {
    const f = keys(raw, ['path', 'required', 'candidateId', 'bytes', 'sha256']); check(f);
    if (typeof f.candidateId !== 'string' || !/^file-[0-9]{2}$/.test(f.candidateId) || candidates.has(f.candidateId) || typeof f.bytes !== 'number' || !Number.isSafeInteger(f.bytes) || f.bytes < 0 || f.bytes > limits.fileBytes || typeof f.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(f.sha256)) fail();
    candidates.add(f.candidateId); bytes += f.bytes; return f as unknown as ArtifactFile;
  }));
  if (bytes > limits.totalBytes) fail('artifact_collection_limit');
  const issues = ordered(v.issues.map(raw => {
    const issue = keys(raw, ['path', 'required', 'code']); check(issue);
    if (!['missing', 'path_rejected', 'file_limit', 'collection_limit', 'file_changed', 'read_failed'].includes(String(issue.code))) fail();
    return issue as unknown as ArtifactIssue;
  }));
  return { version: 1, collectionId: v.collectionId, taskId: v.taskId, attemptId: v.attemptId, createdAt: v.createdAt, outputs, files, issues };
}

export interface ArtifactTransfer {
  taskId: string; attemptId: string; collectionId: string; candidateId: string;
  uploadPath: string; uploadToken: string; expiresAt: string;
}
export function parseArtifactTransfer(value: unknown): ArtifactTransfer {
  const v = keys(value, ['taskId', 'attemptId', 'collectionId', 'candidateId', 'uploadPath', 'uploadToken', 'expiresAt']);
  if (!artifactId(v.taskId) || !artifactId(v.attemptId) || typeof v.collectionId !== 'string' || !/^[a-f0-9]{64}$/.test(v.collectionId) || typeof v.candidateId !== 'string' || !/^file-[0-9]{2}$/.test(v.candidateId)
    || typeof v.uploadPath !== 'string' || !/^\/artifact-uploads\/[a-z0-9][a-z0-9-]{0,63}\/[a-f0-9]{64}\/file-[0-9]{2}$/.test(v.uploadPath)
    || !v.uploadPath.endsWith('/' + v.collectionId + '/' + v.candidateId)
    || typeof v.uploadToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(v.uploadToken) || typeof v.expiresAt !== 'string' || !Number.isFinite(Date.parse(v.expiresAt)) || new Date(v.expiresAt).toISOString() !== v.expiresAt) fail('invalid_artifact_transfer');
  return v as unknown as ArtifactTransfer;
}
