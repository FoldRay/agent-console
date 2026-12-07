import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { constants, closeSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, realpathSync, renameSync, rmSync, writeSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { join, resolve } from 'node:path';
import { ARTIFACT_LIMITS, ArtifactError, artifactId, parseArtifactCollection, parseArtifactOutputs } from '@agent-console/contracts';
import type { ArtifactCollection, ArtifactFile, ArtifactIssueCode, ArtifactOutput } from '@agent-console/contracts';

class SourceFailure extends Error {
  readonly code: ArtifactIssueCode;
  constructor(code: ArtifactIssueCode) { super(code); this.code = code; }
}
function source<T>(work: () => T): T {
  try { return work(); } catch (error) {
    if (error instanceof SourceFailure) throw error;
    throw new SourceFailure((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'read_failed');
  }
}
function sameIdentity(a: BigIntStats, b: BigIntStats) { return a.dev === b.dev && a.ino === b.ino; }
function sameFile(a: BigIntStats, b: BigIntStats) { return sameIdentity(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && b.nlink === 1n; }
/** Verify each source component, including root, before opening and after reading. */
function sourceParents(root: string, path: string) {
  const paths = [root]; let current = root;
  for (const part of path.split('/').slice(0, -1)) { current = join(current, part); paths.push(current); }
  return source(() => paths.map(path => {
    const stat = lstatSync(path, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(path) !== path) throw new SourceFailure('path_rejected');
    return { path, stat };
  }));
}
function checkParents(parents: ReturnType<typeof sourceParents>) {
  source(() => { for (const before of parents) {
    const stat = lstatSync(before.path, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink() || !sameIdentity(before.stat, stat) || realpathSync(before.path) !== before.path) throw new SourceFailure('file_changed');
  } });
}
function copySource(root: string, output: ArtifactOutput, destination: string, remaining: number) {
  const parents = sourceParents(root, output.path), path = join(root, output.path);
  const before = source(() => lstatSync(path, { bigint: true }));
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n) throw new SourceFailure('path_rejected');
  if (before.size > BigInt(ARTIFACT_LIMITS.fileBytes)) throw new SourceFailure('file_limit');
  if (before.size > BigInt(remaining)) throw new SourceFailure('collection_limit');
  const input = source(() => openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)));
  let out: number | undefined;
  try {
    const opened = source(() => fstatSync(input, { bigint: true }));
    if (!opened.isFile() || !sameFile(before, opened)) throw new SourceFailure('file_changed');
    checkParents(parents);
    // Storage failures must abort collection, not become a permanent missing-output issue.
    out = openSync(destination, 'wx', 0o600);
    const hash = createHash('sha256'), chunk = Buffer.alloc(64 * 1024); let bytes = 0;
    while (bytes < Number(before.size)) {
      const count = source(() => readSync(input, chunk, 0, Math.min(chunk.length, Number(before.size) - bytes), bytes));
      if (!count) throw new SourceFailure('file_changed');
      hash.update(chunk.subarray(0, count));
      let written = 0; while (written < count) written += writeSync(out, chunk, written, count - written);
      bytes += count;
    }
    if (source(() => readSync(input, chunk, 0, 1, bytes)) !== 0) throw new SourceFailure('file_changed');
    const after = source(() => fstatSync(input, { bigint: true })), named = source(() => lstatSync(path, { bigint: true }));
    if (!sameFile(before, after) || !sameFile(before, named) || named.isSymbolicLink()) throw new SourceFailure('file_changed');
    checkParents(parents); fsyncSync(out);
    return { bytes, sha256: hash.digest('hex') };
  } finally { if (out !== undefined) closeSync(out); closeSync(input); }
}
function storageDirectory(root: string) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const canonical = realpathSync(root);
  if (canonical !== resolve(root) || lstatSync(root).isSymbolicLink()) throw new ArtifactError('artifact_storage_invalid');
  return canonical;
}
function collectionId(taskId: string, attemptId: string) { return createHash('sha256').update(JSON.stringify([taskId, attemptId])).digest('hex'); }
function boundedRead(path: string, limit: number): Buffer {
  const before = lstatSync(path, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > BigInt(limit)) throw new ArtifactError('artifact_staging_corrupt');
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!sameFile(before, fstatSync(fd, { bigint: true }))) throw new ArtifactError('artifact_staging_corrupt');
    const data = Buffer.alloc(Number(before.size)); let offset = 0;
    while (offset < data.length) { const count = readSync(fd, data, offset, data.length - offset, offset); if (!count) throw new ArtifactError('artifact_staging_corrupt'); offset += count; }
    if (!sameFile(before, fstatSync(fd, { bigint: true }))) throw new ArtifactError('artifact_staging_corrupt');
    return data;
  } finally { closeSync(fd); }
}
export class ArtifactStaging {
  readonly directory: string;
  constructor(directory: string) {
    this.directory = storageDirectory(resolve(directory));
    const db=this.retentionDb();db.close();
  }
  private retentionDb() {
    const db=new DatabaseSync(join(this.directory,'collection-lock.sqlite'),{timeout:0});
    db.exec("CREATE TABLE IF NOT EXISTS released_collections(collection_id TEXT PRIMARY KEY,manifest TEXT NOT NULL,state TEXT NOT NULL,requested_at INTEGER NOT NULL,released_at INTEGER)");
    return db;
  }
  private assertRetained(id:string,transaction?:DatabaseSync) {
    const db=transaction??this.retentionDb();try{if(db.prepare('SELECT 1 FROM released_collections WHERE collection_id=?').get(id))throw new ArtifactError('artifact_staging_expired');}finally{if(!transaction)db.close();}
  }
  /** The authenticated platform acknowledges the complete immutable collection before release. */
  release(value:ArtifactCollection,authorize:()=>void,now=Date.now()) {
    const manifest=parseArtifactCollection(value),id=manifest.collectionId;
    authorize();
    const current=this.get(manifest.taskId,manifest.attemptId);
    if(!current||JSON.stringify(current)!==JSON.stringify(manifest))throw new ArtifactError('artifact_staging_conflict');
    const db=this.retentionDb();
    try {
      db.exec('BEGIN EXCLUSIVE');authorize();
      if(JSON.stringify(this.get(manifest.taskId,manifest.attemptId))!==JSON.stringify(manifest))throw new ArtifactError('artifact_staging_conflict');
      const prior=db.prepare('SELECT manifest FROM released_collections WHERE collection_id=?').get(id);
      if(prior&&prior.manifest!==JSON.stringify(manifest))throw new ArtifactError('artifact_staging_conflict');
      db.prepare("INSERT OR IGNORE INTO released_collections VALUES(?,?,'pending',?,NULL)").run(id,JSON.stringify(manifest),now);
      db.exec('COMMIT');
      // Commit the tombstone first. A crash during deletion leaves a retryable receipt.
      db.exec('BEGIN EXCLUSIVE');authorize();
      const path=this.path(id);this.checkDirectory(path);
      for(const file of manifest.files){
        authorize();this.checkDirectory(path);
        // Delete only validated file names; never recurse into user-controlled directories.
        rmSync(join(path,file.candidateId),{force:true});
      }
      authorize();db.prepare("UPDATE released_collections SET state='released',released_at=COALESCE(released_at,?) WHERE collection_id=?").run(now,id);db.exec('COMMIT');
      return {collectionId:id,state:'released' as const};
    } finally {if(db.isTransaction)db.exec('ROLLBACK');db.close();}
  }
  private path(id: string) { if (!/^[a-f0-9]{64}$/.test(id)) throw new ArtifactError('invalid_artifact_collection_id'); return join(this.directory, id); }
  private checkDirectory(path: string) {
    if (realpathSync(this.directory) !== this.directory || lstatSync(this.directory).isSymbolicLink() || realpathSync(path) !== path || !lstatSync(path).isDirectory() || lstatSync(path).isSymbolicLink()) throw new ArtifactError('artifact_staging_corrupt');
  }
  get(taskId: string, attemptId: string): ArtifactCollection | null {
    if (!artifactId(taskId) || !artifactId(attemptId)) throw new ArtifactError('invalid_artifact_scope');
    const id = collectionId(taskId, attemptId), path = this.path(id);
    if (!existsSync(path)) return null;
    try {
      this.checkDirectory(path);
      const manifest = parseArtifactCollection(JSON.parse(boundedRead(join(path, 'manifest.json'), 65536).toString('utf8')));
      if (manifest.collectionId !== id || manifest.taskId !== taskId || manifest.attemptId !== attemptId) throw Error();
      return manifest;
    } catch { throw new ArtifactError('artifact_staging_corrupt'); }
  }
  read(manifest: ArtifactCollection, candidateId: string,transaction?:DatabaseSync): Buffer {
    this.assertRetained(manifest.collectionId,transaction);
    const current = this.get(manifest.taskId, manifest.attemptId);
    if (!current || JSON.stringify(current) !== JSON.stringify(manifest)) throw new ArtifactError('artifact_staging_conflict');
    const file = current.files.find(f => f.candidateId === candidateId);
    if (!file) throw new ArtifactError('artifact_candidate_not_found');
    try {
      const directory = this.path(current.collectionId); this.checkDirectory(directory);
      const data = boundedRead(join(directory, file.candidateId), ARTIFACT_LIMITS.fileBytes);
      this.checkDirectory(directory);
      if (data.length !== file.bytes || createHash('sha256').update(data).digest('hex') !== file.sha256) throw Error();
      return data;
    } catch { throw new ArtifactError('artifact_staging_corrupt'); }
  }
  collect(input: { taskId: string; attemptId: string; workspace: string; outputs?: ArtifactOutput[]; exit: { attemptId: string; observation: string } }): ArtifactCollection {
    if (!artifactId(input.taskId) || !artifactId(input.attemptId)) throw new ArtifactError('invalid_artifact_scope');
    if (input.exit.attemptId !== input.attemptId || !['exit_recorded','stop_confirmed'].includes(input.exit.observation)) throw new ArtifactError('artifact_execution_not_stopped');
    const outputs = parseArtifactOutputs(input.outputs), id = collectionId(input.taskId, input.attemptId);
    const lock = new DatabaseSync(join(this.directory, 'collection-lock.sqlite'), { timeout: 0 });
    try { lock.exec('BEGIN EXCLUSIVE'); } catch { lock.close(); throw new ArtifactError('artifact_collection_busy'); }
    let temp: string | undefined;
    try {
      if(lock.prepare('SELECT 1 FROM released_collections WHERE collection_id=?').get(id))throw new ArtifactError('artifact_staging_expired');
      const prior = this.get(input.taskId, input.attemptId);
      if (prior) {
        if (JSON.stringify(prior.outputs) !== JSON.stringify(outputs)) throw new ArtifactError('artifact_collection_conflict');
        // Reuse sealed bytes even when source files have subsequently changed or disappeared.
        for (const file of prior.files) this.read(prior, file.candidateId,lock);
        return prior;
      }
      const root = resolve(input.workspace);
      const rootInfo = sourceParents(root, 'result.md')[0]!;
      temp = mkdtempSync(join(this.directory, '.collect-'));
      const manifest: ArtifactCollection = { version: 1, collectionId: id, taskId: input.taskId, attemptId: input.attemptId, createdAt: new Date().toISOString(), outputs, files: [], issues: [] };
      let bytes = 0;
      // Optional large files must not consume the capacity needed by required outputs.
      const collectionOrder = [...outputs.entries()].sort((a, b) => Number(b[1].required) - Number(a[1].required));
      for (const [index, output] of collectionOrder) {
        const candidateId = 'file-' + String(index).padStart(2, '0'), path = join(temp, candidateId);
        try {
          checkParents([rootInfo]);
          const file: ArtifactFile = { ...output, candidateId, ...copySource(root, output, path, ARTIFACT_LIMITS.totalBytes - bytes) };
          bytes += file.bytes; manifest.files.push(file);
        } catch (error) {
          if (!(error instanceof SourceFailure)) throw error;
          rmSync(path, { force: true }); manifest.issues.push({ ...output, code: error.code });
        }
      }
      checkParents([rootInfo]);
      const parsed = parseArtifactCollection(manifest), text = Buffer.from(JSON.stringify(parsed));
      const fd = openSync(join(temp, 'manifest.json'), 'wx', 0o600);
      try { let n = 0; while (n < text.length) n += writeSync(fd, text, n, text.length - n); fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(temp, this.path(id)); temp = undefined;
      return parsed;
    } finally { if (temp) rmSync(temp, { recursive: true, force: true }); try { lock.exec('ROLLBACK'); } finally { lock.close(); } }
  }
}

/** Create only the parent directories named by a validated output contract inside a verified worktree. */
export function prepareArtifactDirectories(workspace: string, extras: ArtifactOutput[]) {
  const root = resolve(workspace), outputs = parseArtifactOutputs(extras); sourceParents(root, 'result.md');
  for (const output of outputs) {
    let current = root;
    for (const part of output.path.split('/').slice(0, -1)) {
      current = join(current, part);
      try { mkdirSync(current, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      const stat = lstatSync(current);
      if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(current) !== current) throw new ArtifactError('artifact_output_directory_invalid');
    }
  }
}
