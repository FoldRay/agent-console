import { beginDomainTransaction } from './transaction.ts';
import { randomBytes, createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { constants, closeSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, realpathSync, renameSync, rmSync, writeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ARTIFACT_LIMITS, ArtifactError, artifactId, parseArtifactCollection } from '@agent-console/contracts';
import type { ArtifactCollection, ArtifactOutput, ArtifactLimits } from '@agent-console/contracts';
export interface ArtifactOwner { runId: string; taskId: string; attemptId: string; deviceId: string | null }
interface StoredCollection extends ArtifactOwner { manifest: ArtifactCollection; deadline: number; limits?:ArtifactLimits }
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
/** Private filesystem backend. HTTP permits are scoped to one immutable file, never exposed in Run JSON. */
export class ArtifactArchive {
  readonly db: DatabaseSync; readonly directory: string;
  private active = new Set<string>();
  constructor(db: DatabaseSync, directory: string) {
    this.db = db; this.directory = resolve(directory); mkdirSync(this.directory, { recursive: true, mode: 0o700 }); this.directorySafe(this.directory);
    db.exec(`CREATE TABLE IF NOT EXISTS artifact_collections(collection_id TEXT PRIMARY KEY,task_id TEXT NOT NULL,attempt_id TEXT NOT NULL,record TEXT NOT NULL,UNIQUE(task_id,attempt_id));
      CREATE TABLE IF NOT EXISTS artifact_files(collection_id TEXT NOT NULL,candidate_id TEXT NOT NULL,available INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(collection_id,candidate_id));
      CREATE TABLE IF NOT EXISTS artifact_permits(token_hash TEXT PRIMARY KEY,collection_id TEXT NOT NULL,candidate_id TEXT NOT NULL,expires_at INTEGER NOT NULL);`);
    db.exec(`CREATE TABLE IF NOT EXISTS artifact_node_releases(collection_id TEXT PRIMARY KEY,policy_days INTEGER NOT NULL,state TEXT NOT NULL,requested_at INTEGER NOT NULL,attempts INTEGER NOT NULL,next_retry_at INTEGER NOT NULL,last_error TEXT,released_at INTEGER);`);
    db.exec(`CREATE TABLE IF NOT EXISTS artifact_expirations(collection_id TEXT PRIMARY KEY,expires_at INTEGER NOT NULL,requested_at INTEGER NOT NULL,policy_days INTEGER NOT NULL,state TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,next_retry_at INTEGER NOT NULL,last_error TEXT,deleted_at INTEGER);`);
  }
  private directorySafe(path: string) {
    if (!lstatSync(path).isDirectory() || lstatSync(path).isSymbolicLink() || realpathSync(path) !== path || realpathSync(this.directory) !== this.directory) throw new ArtifactError('artifact_storage_invalid');
  }
  private transaction<T>(work: () => T): T { const transaction=beginDomainTransaction(this.db); try { const value = work(); transaction.commit(); return value; } catch (e) { transaction.rollback(); throw e; } }
  get(id: string): StoredCollection {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new ArtifactError('invalid_artifact_collection_id');
    const row = this.db.prepare('SELECT record FROM artifact_collections WHERE collection_id=?').get(id);
    if (!row) throw new ArtifactError('artifact_collection_not_found'); return JSON.parse(String(row.record));
  }
  register(owner: ArtifactOwner, value: unknown, outputs: ArtifactOutput[], now = Date.now(), limits:ArtifactLimits=ARTIFACT_LIMITS) {
    if (!artifactId(owner.runId) || !artifactId(owner.taskId) || !artifactId(owner.attemptId) || owner.deviceId !== null && !artifactId(owner.deviceId)) throw new ArtifactError('artifact_scope_mismatch');
    const manifest = parseArtifactCollection(value, { taskId: owner.taskId, attemptId: owner.attemptId, outputs },limits);
    this.transaction(() => {
      const row = this.db.prepare('SELECT record FROM artifact_collections WHERE collection_id=? OR (task_id=? AND attempt_id=?)').get(manifest.collectionId, owner.taskId, owner.attemptId);
      if (row) {
        const prior: StoredCollection = JSON.parse(String(row.record));
        if ((prior.limits??ARTIFACT_LIMITS).fileBytes!==limits.fileBytes || (prior.limits??ARTIFACT_LIMITS).totalBytes!==limits.totalBytes || JSON.stringify(prior.manifest) !== JSON.stringify(manifest) || Object.entries(owner).some(([key, val]) => prior[key as keyof ArtifactOwner] !== val)) throw new ArtifactError('artifact_collection_conflict');
        return;
      }
      const record: StoredCollection = { ...owner, manifest, deadline: now + 15 * 60_000, limits };
      this.db.prepare('INSERT INTO artifact_collections VALUES(?,?,?,?)').run(manifest.collectionId, owner.taskId, owner.attemptId, JSON.stringify(record));
      for (const file of manifest.files) this.db.prepare('INSERT INTO artifact_files(collection_id,candidate_id) VALUES(?,?)').run(manifest.collectionId, file.candidateId);
    });
    return this.view(manifest.collectionId);
  }
  view(id: string) {
    const { manifest, deadline } = this.get(id);
    const expiration=this.expiration(id);
    const release=this.db.prepare('SELECT state,last_error,released_at FROM artifact_node_releases WHERE collection_id=?').get(id);
    const nodeCleanup=release?{state:release.state as 'pending'|'released',error:release.last_error===null?null:String(release.last_error),releasedAt:release.released_at===null?null:Number(release.released_at)}:null;
    const available = new Set(this.db.prepare('SELECT candidate_id FROM artifact_files WHERE collection_id=? AND available=1').all(id).map(row => String(row.candidate_id)));
    const files = manifest.files.map(file => ({ ...file, state: available.has(file.candidateId) ? 'available' as const : 'uploading' as const,
      accessState:expiration?'expired' as const:!available.has(file.candidateId)?'uploading' as const:this.objectPresent(id,file.candidateId,file.bytes)?'available' as const:'missing' as const }));
    return { collectionId: id, taskId: manifest.taskId, attemptId: manifest.attemptId, createdAt: manifest.createdAt, deadline: new Date(deadline).toISOString(),
      expiration, nodeCleanup, files, issues: manifest.issues, complete: files.every(file => file.state === 'available'), requiredComplete: !manifest.issues.some(issue => issue.required) && files.filter(f => f.required).every(f => f.state === 'available') };
  }
  expiration(id:string):{expiresAt:number;requestedAt:number;policyDays:number;cleanupState:'pending'|'deleted';attempts:number;error:string|null;deletedAt:number|null}|null {
    const row=this.db.prepare('SELECT * FROM artifact_expirations WHERE collection_id=?').get(id);
    return row?{expiresAt:Number(row.expires_at),requestedAt:Number(row.requested_at),policyDays:Number(row.policy_days),cleanupState:row.state as 'pending'|'deleted',attempts:Number(row.attempts),error:row.last_error===null?null:String(row.last_error),deletedAt:row.deleted_at===null?null:Number(row.deleted_at)}:null;
  }
  private assertReadable(id:string){if(this.expiration(id))throw new ArtifactError('artifact_history_expired');}
  private objectPresent(id:string,candidateId:string,bytes:number):boolean {
    try{this.directorySafe(join(this.directory,id));const stat=lstatSync(join(this.directory,id,candidateId));return stat.isFile()&&!stat.isSymbolicLink()&&stat.nlink===1&&stat.size===bytes;}catch{return false;}
  }
  /** Called only after the worker has checked the owning execution and policy in the same transaction. */
  expire(id:string,expiresAt:number,policyDays:number,now=Date.now()):void {
    if(!this.db.isTransaction)throw new ArtifactError('artifact_expiration_transaction_required');
    const stored=this.get(id);
    if(!Number.isSafeInteger(now)||!Number.isSafeInteger(expiresAt)||expiresAt<0||expiresAt>now||!Number.isSafeInteger(policyDays)||policyDays<1||policyDays>36500||stored.deadline>now||this.active.size>0)throw new ArtifactError('artifact_expiration_unavailable');
    this.db.prepare("INSERT OR IGNORE INTO artifact_expirations(collection_id,expires_at,requested_at,policy_days,state,next_retry_at) VALUES(?,?,?,?,'pending',?)").run(id,expiresAt,now,policyDays,now);
    this.db.prepare('DELETE FROM artifact_permits WHERE collection_id=?').run(id);
  }
  /** The durable intent precedes filesystem effects; failure leaves a retryable record. */
  cleanupExpired(assertLease:()=>void,now=Date.now()):string|null {
    if(this.db.isTransaction)throw new ArtifactError('artifact_cleanup_transaction_open');
    // Hold the database writer lock through deletion, so a paused old worker cannot
    // race a replacement lease. The expiry intent was committed before this transaction.
    return this.transaction(()=>{
      const row=this.db.prepare("SELECT collection_id FROM artifact_expirations WHERE state='pending' AND next_retry_at<=? ORDER BY next_retry_at,collection_id LIMIT 1").get(now);
      if(!row)return null;
      const id=String(row.collection_id);this.get(id);assertLease();
      this.db.prepare('UPDATE artifact_expirations SET attempts=attempts+1,next_retry_at=? WHERE collection_id=?').run(now+60000,id);
      try{
        assertLease();this.directorySafe(this.directory);
        const folder=join(this.directory,id);
        try{this.directorySafe(folder);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
        // rm never follows nested symlinks; the collection directory itself must be a real private directory.
        rmSync(folder,{recursive:true,force:true});
        assertLease();this.db.prepare("UPDATE artifact_expirations SET state='deleted',last_error=NULL,deleted_at=? WHERE collection_id=?").run(now,id);
      }catch(error){
        if(error instanceof Error&&error.message==='worker_lease_lost')throw error;
        assertLease();this.db.prepare('UPDATE artifact_expirations SET last_error=? WHERE collection_id=?').run('artifact_cleanup_failed',id);
      }
      return id;
    });
  }
  permit(id: string, candidateId: string, now = Date.now()) {
    const stored = this.get(id);
    this.assertReadable(id);
    if (stored.deadline <= now) throw new ArtifactError('artifact_deadline_expired');
    if (!stored.manifest.files.some(file => file.candidateId === candidateId)) throw new ArtifactError('artifact_candidate_not_found');
    const token = randomBytes(32).toString('base64url'), expiresAt = Math.min(stored.deadline, now + 60_000);
    this.transaction(() => {
      this.db.prepare('DELETE FROM artifact_permits WHERE expires_at<=?').run(now);
      this.db.prepare('INSERT INTO artifact_permits VALUES(?,?,?,?)').run(hash(token), id, candidateId, expiresAt);
    });
    return { token, expiresAt: new Date(expiresAt).toISOString() };
  }
  private permission(id: string, candidateId: string, token: string, now: number) {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw new ArtifactError('artifact_upload_unauthorized');
    const row = this.db.prepare('SELECT * FROM artifact_permits WHERE token_hash=?').get(hash(token));
    if (!row || row.collection_id !== id || row.candidate_id !== candidateId || Number(row.expires_at) <= now) throw new ArtifactError('artifact_upload_unauthorized');
    const stored = this.get(id); this.assertReadable(id); if (stored.deadline <= now) throw new ArtifactError('artifact_deadline_expired'); return stored;
  }
  private fileData(id: string, candidateId: string) {
    const stored = this.get(id), file = stored.manifest.files.find(f => f.candidateId === candidateId);
    if (!file) throw new ArtifactError('artifact_candidate_not_found');
    const folder = join(this.directory, id); this.directorySafe(folder);
    const path = join(folder, candidateId), before = lstatSync(path, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size !== BigInt(file.bytes)) throw new ArtifactError('artifact_storage_corrupt');
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const stat = fstatSync(fd, { bigint: true });
      if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino || stat.size !== before.size || stat.nlink !== 1n) throw new ArtifactError('artifact_storage_corrupt');
      const data = Buffer.alloc(file.bytes); let offset = 0;
      while (offset < data.length) { const count = readSync(fd, data, offset, data.length - offset, offset); if (!count) throw new ArtifactError('artifact_storage_corrupt'); offset += count; }
      if (hash(data) !== file.sha256) throw new ArtifactError('artifact_storage_corrupt');
      this.directorySafe(folder); return data;
    } finally { closeSync(fd); }
  }
  read(id: string, candidateId: string) {
    this.assertReadable(id);
    if (!this.db.prepare('SELECT 1 FROM artifact_files WHERE collection_id=? AND candidate_id=? AND available=1').get(id, candidateId)) throw new ArtifactError('artifact_not_available');
    const file=this.get(id).manifest.files.find(f=>f.candidateId===candidateId)!;
    if(!this.objectPresent(id,candidateId,file.bytes))throw new ArtifactError('artifact_object_missing');
    return this.fileData(id, candidateId);
  }
  async upload(id: string, candidateId: string, token: string, body: AsyncIterable<Uint8Array>, authorize: (owner: ArtifactOwner) => Promise<void>, now: () => number = Date.now) {
    const stored = this.permission(id, candidateId, token, now()); await authorize(stored);
    this.permission(id,candidateId,token,now());
    const file = stored.manifest.files.find(f => f.candidateId === candidateId)!;
    if (this.active.has(id + ':' + candidateId)) throw new ArtifactError('artifact_upload_busy');
    this.active.add(id + ':' + candidateId); let temp: string | undefined, fd: number | undefined;
    try {
      this.directorySafe(this.directory);
      const folder = join(this.directory, id); mkdirSync(folder, { recursive: true, mode: 0o700 }); this.directorySafe(folder);
      temp = mkdtempSync(join(folder, '.upload-')); fd = openSync(join(temp, 'body'), 'wx', 0o600);
      const digest = createHash('sha256'); let bytes = 0;
      for await (const chunk of body) {
        bytes += chunk.byteLength;
        if (bytes > file.bytes || bytes > (stored.limits??ARTIFACT_LIMITS).fileBytes) throw new ArtifactError('artifact_upload_limit');
        digest.update(chunk); let n = 0; while (n < chunk.byteLength) n += writeSync(fd, chunk, n, chunk.byteLength - n);
      }
      if (bytes !== file.bytes || digest.digest('hex') !== file.sha256) throw new ArtifactError('artifact_content_mismatch');
      fsyncSync(fd); closeSync(fd); fd = undefined;
      await authorize(stored); this.permission(id, candidateId, token, now()); this.directorySafe(folder);
      const destination = join(folder, candidateId);
      // A crash after rename and before SQLite commit is recovered by validating the existing object.
      if (existsSync(destination)) this.fileData(id, candidateId);
      else renameSync(join(temp, 'body'), destination);
      this.db.prepare('UPDATE artifact_files SET available=1 WHERE collection_id=? AND candidate_id=?').run(id, candidateId);
      return { collectionId: id, candidateId, state: 'available' as const };
    } finally { if (fd !== undefined) closeSync(fd); if (temp) rmSync(temp, { recursive: true, force: true }); this.active.delete(id + ':' + candidateId); }
  }
}
