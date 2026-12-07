import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DEVICE_PAIRING_TTL_MS, DEVICE_CREDENTIAL_TTL_MS, DEVICE_ROTATION_RETRY_MS, parsePairingStart, pairingCode, deviceId, deviceSecret, deviceDigest } from '@agent-console/contracts';
import type { DevicePlatform, DeviceSummary } from '@agent-console/contracts';

export class DeviceRegistryError extends Error {
  readonly status: number;
  constructor(status: number, code: string) { super(code); this.status = status; }
}
export interface DeviceOwner { teamId: string; subject: string; displayName: string }
type DeviceRow = { id: string; team: string; owner: string; name: string; platform: DevicePlatform; created: number; expires: number; generation: number; credential: string; revoked: number | null; previous: string | null; rotation: string | null; retry_until: number | null };
type PairRow = { id: string; code: string; proof: string; credential: string; name: string; platform: DevicePlatform; expires: number; owner: string | null; owner_name: string | null; team: string | null; device: string | null };
const digest = (v: string) => createHash('sha256').update(v).digest('hex');
const iso = (v: number) => new Date(v).toISOString();
function summary(row: DeviceRow): DeviceSummary { return { id: row.id, teamId: row.team, ownerSubject: row.owner, name: row.name, platform: row.platform, createdAt: iso(row.created), expiresAt: iso(row.expires), generation: row.generation }; }
const fail = (status: number, code: string): never => { throw new DeviceRegistryError(status, code); };

/** Device bindings, scoped grants and revocation are checked in one transaction. */
export class DeviceRegistry {
  readonly #db: DatabaseSync;
  readonly #now: () => number;
  readonly #requireOwner: (teamId: string, subject: string) => void;
  constructor(db: DatabaseSync, requireOwner: (teamId: string, subject: string) => void, now = Date.now) {
    this.#db = db; this.#requireOwner = requireOwner; this.#now = now;
    db.exec(`CREATE TABLE IF NOT EXISTS device_pairings (
      id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, proof TEXT NOT NULL UNIQUE, credential TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL, platform TEXT NOT NULL, expires INTEGER NOT NULL,
      owner TEXT, owner_name TEXT, team TEXT, device TEXT);
      CREATE INDEX IF NOT EXISTS device_pairing_expiry ON device_pairings(expires);
      CREATE TABLE IF NOT EXISTS owned_devices (
      id TEXT PRIMARY KEY, team TEXT NOT NULL, owner TEXT NOT NULL, name TEXT NOT NULL, platform TEXT NOT NULL,
      created INTEGER NOT NULL, expires INTEGER NOT NULL, generation INTEGER NOT NULL,
      credential TEXT NOT NULL UNIQUE, revoked INTEGER, previous TEXT, rotation TEXT, retry_until INTEGER);
      CREATE INDEX IF NOT EXISTS owned_devices_owner ON owned_devices(team,owner);
      CREATE UNIQUE INDEX IF NOT EXISTS owned_devices_previous ON owned_devices(previous) WHERE previous IS NOT NULL;`);
  }
  #transaction<T>(fn: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.#db.exec('COMMIT'); return result; }
    catch (error) { this.#db.exec('ROLLBACK'); throw error; }
  }
  #pair(id: string): PairRow {
    if (!deviceId(id)) return fail(404,'pairing_not_found');
    const row = this.#db.prepare('SELECT * FROM device_pairings WHERE id=? AND expires>?').get(id,this.#now()) as PairRow | undefined;
    return row ?? fail(404,'pairing_not_found');
  }
  #proof(id: string, proof: string): PairRow {
    if (!deviceSecret(proof)) return fail(401,'pairing_proof_rejected');
    const row = this.#pair(id);
    if (row.proof !== digest(proof)) return fail(401,'pairing_proof_rejected');
    return row;
  }
  #device(id: string): DeviceRow {
    const row = this.#db.prepare('SELECT * FROM owned_devices WHERE id=?').get(id) as DeviceRow | undefined;
    return row ?? fail(404,'device_not_found');
  }
  #eligible(row: DeviceRow) {
    if (row.revoked !== null || row.expires <= this.#now()) fail(401,'device_credential_rejected');
    this.#requireOwner(row.team,row.owner);
  }
  start(input: unknown) {
    let value;
    try { value = parsePairingStart(input); } catch { return fail(400,'invalid_pairing'); }
    return this.#transaction(() => {
      const now = this.#now();
      this.#db.prepare('DELETE FROM device_pairings WHERE expires<=?').run(now);
      const existing = this.#db.prepare('SELECT * FROM device_pairings WHERE proof=?').get(value.proofHash) as PairRow | undefined;
      if (existing) {
        if (existing.credential !== value.credentialHash || existing.name !== value.name || existing.platform !== value.platform) return fail(409,'pairing_conflict');
        return { id: existing.id, code: existing.code, expiresAt: iso(existing.expires), intervalMs: 5000 };
      }
      if (Number(this.#db.prepare('SELECT count(*) AS n FROM device_pairings').get()!.n) >= 1000) {
        const unapproved = this.#db.prepare('SELECT id FROM device_pairings WHERE owner IS NULL AND device IS NULL ORDER BY expires ASC, rowid ASC LIMIT 1').get() as { id: string } | undefined;
        if (!unapproved) return fail(429,'pairing_limit');
        this.#db.prepare('DELETE FROM device_pairings WHERE id=?').run(unapproved.id);
      }
      if (this.#db.prepare('SELECT id FROM owned_devices WHERE credential=? OR previous=?').get(value.credentialHash,value.credentialHash) || this.#db.prepare('SELECT id FROM device_pairings WHERE credential=?').get(value.credentialHash)) return fail(409,'pairing_conflict');
      const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
      let code: string;
      do { code = [...randomBytes(10)].map(n => alphabet[n % alphabet.length]).join(''); } while (this.#db.prepare('SELECT id FROM device_pairings WHERE code=?').get(code));
      const id = randomUUID(), expires = now + DEVICE_PAIRING_TTL_MS;
      this.#db.prepare('INSERT INTO device_pairings(id,code,proof,credential,name,platform,expires) VALUES(?,?,?,?,?,?,?)').run(id,code,value.proofHash,value.credentialHash,value.name,value.platform,expires);
      return { id, code, expiresAt: iso(expires), intervalMs: 5000 };
    });
  }
  preview(code: string) {
    if (!pairingCode(code)) return fail(404,'pairing_not_found');
    const row = this.#db.prepare('SELECT * FROM device_pairings WHERE code=? AND expires>? AND owner IS NULL').get(code,this.#now()) as PairRow | undefined;
    if (!row) return fail(404,'pairing_not_found');
    return { id: row.id, code: row.code, name: row.name, platform: row.platform, expiresAt: iso(row.expires) };
  }
  approve(id: string, code: string, owner: DeviceOwner) {
    return this.#transaction(() => {
      const row = this.#pair(id);
      if (!pairingCode(code) || row.code !== code) return fail(404,'pairing_not_found');
      this.#requireOwner(owner.teamId,owner.subject);
      if (row.owner !== null && (row.owner !== owner.subject || row.team !== owner.teamId)) return fail(409,'pairing_already_claimed');
      this.#db.prepare('UPDATE device_pairings SET team=?,owner=?,owner_name=? WHERE id=?').run(owner.teamId,owner.subject,owner.displayName,id);
      return { ok: true };
    });
  }
  poll(id: string, proof: string) {
    const row = this.#proof(id,proof);
    if (row.owner === null || row.team === null) return { state: 'pending' as const };
    this.#requireOwner(row.team,row.owner);
    if (row.device !== null) this.#eligible(this.#device(row.device));
    return { state: row.device ? 'active' as const : 'approved' as const, teamId: row.team, ownerSubject: row.owner, ownerName: row.owner_name, deviceId: row.device };
  }
  activate(id: string, proof: string, expected: { teamId: string; ownerSubject: string }): DeviceSummary {
    return this.#transaction(() => {
      const row = this.#proof(id,proof);
      if (!row.owner || !row.team) return fail(409,'pairing_pending');
      if (row.team !== expected.teamId || row.owner !== expected.ownerSubject) return fail(409,'pairing_owner_mismatch');
      this.#requireOwner(row.team,row.owner);
      if (row.device) { const device = this.#device(row.device); this.#eligible(device); return summary(device); }
      const now = this.#now();
      if (Number(this.#db.prepare('SELECT count(*) AS n FROM owned_devices WHERE team=? AND owner=? AND revoked IS NULL AND expires>?').get(row.team,row.owner,now)!.n) >= 32) return fail(409,'device_limit');
      const device = randomUUID();
      this.#db.prepare('INSERT INTO owned_devices(id,team,owner,name,platform,created,expires,generation,credential) VALUES(?,?,?,?,?,?,?,1,?)').run(device,row.team,row.owner,row.name,row.platform,now,now+DEVICE_CREDENTIAL_TTL_MS,row.credential);
      this.#db.prepare('UPDATE device_pairings SET device=? WHERE id=?').run(device,id);
      return summary(this.#device(device));
    });
  }
  authenticate(secret: string): DeviceSummary {
    if (!deviceSecret(secret)) return fail(401,'device_credential_rejected');
    const row = this.#db.prepare('SELECT * FROM owned_devices WHERE credential=?').get(digest(secret)) as DeviceRow | undefined;
    if (!row) return fail(401,'device_credential_rejected');
    this.#eligible(row); return summary(row);
  }
  rotate(secret: string, input: { rotationId: string; nextCredentialHash: string; generation: number }): DeviceSummary {
    if (!deviceSecret(secret) || !deviceId(input.rotationId) || !deviceDigest(input.nextCredentialHash) || !Number.isSafeInteger(input.generation) || input.generation < 1) return fail(400,'invalid_device_rotation');
    return this.#transaction(() => {
      const hash = digest(secret), row = this.#db.prepare('SELECT * FROM owned_devices WHERE credential=? OR previous=?').get(hash,hash) as DeviceRow | undefined;
      if (!row) return fail(401,'device_credential_rejected');
      this.#eligible(row);
      if (row.previous === hash) {
        if (row.rotation !== input.rotationId || row.credential !== input.nextCredentialHash || row.generation !== input.generation + 1 || (row.retry_until ?? 0) <= this.#now()) return fail(401,'device_credential_rejected');
        return summary(row);
      }
      if (row.generation !== input.generation || row.rotation === input.rotationId || row.credential === input.nextCredentialHash || row.previous === input.nextCredentialHash) return fail(409,'device_rotation_conflict');
      if (this.#db.prepare('SELECT id FROM owned_devices WHERE credential=? OR previous=?').get(input.nextCredentialHash,input.nextCredentialHash) || this.#db.prepare('SELECT id FROM device_pairings WHERE credential=? AND expires>?').get(input.nextCredentialHash,this.#now())) return fail(409,'device_rotation_conflict');
      const now = this.#now();
      this.#db.prepare('UPDATE owned_devices SET previous=credential,credential=?,rotation=?,retry_until=?,expires=?,generation=generation+1 WHERE id=?').run(input.nextCredentialHash,input.rotationId,now+DEVICE_ROTATION_RETRY_MS,now+DEVICE_CREDENTIAL_TTL_MS,row.id);
      return summary(this.#device(row.id));
    });
  }
  list(owner: { teamId: string; subject: string }): DeviceSummary[] {
    this.#requireOwner(owner.teamId,owner.subject);
    return (this.#db.prepare('SELECT * FROM owned_devices WHERE team=? AND owner=? AND revoked IS NULL ORDER BY (expires>?) DESC,created DESC,id LIMIT 100').all(owner.teamId,owner.subject,this.#now()) as DeviceRow[]).map(summary);
  }
  /** Select a bound execution device within the persisted scheduler scope. */
  executionDevice(id: string, teamId: string): DeviceSummary {
    const row = this.#device(id);
    if (row.team !== teamId) return fail(404,'device_not_found');
    this.#eligible(row);
    return summary(row);
  }
  owned(id:string,owner:{teamId:string;subject:string}):DeviceSummary {
    this.#requireOwner(owner.teamId,owner.subject);
    const row=this.#db.prepare('SELECT * FROM owned_devices WHERE id=? AND team=? AND owner=? AND revoked IS NULL').get(id,owner.teamId,owner.subject) as DeviceRow|undefined;
    if(!row)return fail(404,'device_not_found');return summary(row);
  }
  revoke(id: string, owner: { teamId: string; subject: string }) {
    return this.#transaction(() => {
      this.#requireOwner(owner.teamId,owner.subject);
      const row = this.#db.prepare('SELECT id FROM owned_devices WHERE id=? AND team=? AND owner=?').get(id,owner.teamId,owner.subject);
      if (!row) return fail(404,'device_not_found');
      this.#db.prepare('UPDATE owned_devices SET revoked=COALESCE(revoked,?) WHERE id=?').run(this.#now(),id);
      return { ok: true };
    });
  }
}
