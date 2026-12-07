import { DatabaseSync } from 'node:sqlite';
import { parsePublishedSample } from '@agent-console/contracts';
import type { ObservationEnable, ObservationResult, ObservedSession, ObservationProvider, PublishedObservationSample } from '@agent-console/contracts';
export class ObservationError extends Error {}
export interface PinnedObservationRoot { workspaceId: string; directory: string; identity: string }
export interface ObservationTarget { origin:string; deviceId:string; teamId:string; ownerSubject:string }
export interface ObservationPublication extends ObservationTarget { providerId:ObservationProvider; enabled:boolean }
export interface ObservationGrant {
  registrationId: string; agentRevision: number; workspaceIds: string[]; includeTitles: boolean;
  revision: number; enabled: boolean; diagnostic: string | null; roots: PinnedObservationRoot[];
  publication?:ObservationPublication;
  codexHooks?:boolean;
  codexEndpoint?:{path:string;directory:string;identity:string};
}
export const publicObservationGrant = ({roots: _roots,codexEndpoint:_endpoint,...grant}: ObservationGrant) => grant;

/** Private local cache. No platform credential, transcript or raw native output is stored. */
export class ObservationStore {
  readonly db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path, {timeout:5000});
    try { this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS observation_hook_sessions(registration_id TEXT NOT NULL,session_id TEXT NOT NULL,record TEXT NOT NULL,PRIMARY KEY(registration_id,session_id));
      CREATE TABLE IF NOT EXISTS observation_grants(id TEXT PRIMARY KEY,record TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS observation_snapshots(id TEXT PRIMARY KEY,revision INTEGER NOT NULL,health TEXT NOT NULL,diagnostic TEXT,captured_at TEXT NOT NULL,last_success_at TEXT,sessions TEXT NOT NULL,sample_seq INTEGER NOT NULL DEFAULT 0);`);
      if(!this.db.prepare('PRAGMA table_info(observation_snapshots)').all().some(row=>row.name==='sample_seq'))this.db.exec('ALTER TABLE observation_snapshots ADD COLUMN sample_seq INTEGER NOT NULL DEFAULT 0');
    }
    catch(error) { this.db.close(); throw error; }
  }
  get(id: string): ObservationGrant | null {
    const row=this.db.prepare('SELECT record FROM observation_grants WHERE id=?').get(id);
    return row ? JSON.parse(String(row.record)) : null;
  }
  all(): ObservationGrant[] { return this.db.prepare('SELECT record FROM observation_grants ORDER BY id').all().map(row=>JSON.parse(String(row.record))); }
  enable(input: ObservationEnable, roots: PinnedObservationRoot[],codexEndpoint?:ObservationGrant['codexEndpoint']): ObservationGrant {
    const old=this.get(input.registrationId);
    if ((old?.revision??0)!==input.expectedRevision) throw new ObservationError('observation_revision_conflict');
    if (!old && Number(this.db.prepare('SELECT count(*) AS n FROM observation_grants').get()!.n)>=64) throw new ObservationError('observation_limit');
    const grant: ObservationGrant={registrationId:input.registrationId,agentRevision:input.agentRevision,workspaceIds:input.workspaceIds,includeTitles:input.includeTitles,roots,revision:(old?.revision??0)+1,enabled:true,diagnostic:null,...(input.codexHooks?{codexHooks:true}:{}),...(codexEndpoint?{codexEndpoint}:{}),...(old?.publication?{publication:{...old.publication,enabled:false}}:{})};
    this.replace(grant);return grant;
  }
  disable(id: string, diagnostic='observation_disabled'): ObservationGrant {
    const old=this.get(id);if(!old)throw new ObservationError('observation_not_enabled');
    if(!old.enabled)return old;
    const grant={...old,enabled:false,revision:old.revision+1,diagnostic};this.replace(grant);return grant;
  }
  publish(id:string,expectedRevision:number,target:ObservationTarget,providerId:ObservationProvider):ObservationGrant {
    const old=this.get(id);if(!old?.enabled)throw new ObservationError('observation_not_enabled');
    if(old.revision!==expectedRevision)throw new ObservationError('observation_revision_conflict');
    const grant={...old,revision:old.revision+1,publication:{...target,providerId,enabled:true}};
    this.replace(grant);return grant;
  }
  unpublish(id:string,expectedRevision:number):ObservationGrant {
    const old=this.get(id);if(!old)throw new ObservationError('observation_not_enabled');
    if(old.revision!==expectedRevision)throw new ObservationError('observation_revision_conflict');
    if(!old.publication?.enabled)return old;
    const grant={...old,revision:old.revision+1,publication:{...old.publication,enabled:false}};
    this.replace(grant);return grant;
  }
  private replace(grant: ObservationGrant) {
    this.db.exec('BEGIN IMMEDIATE');
    try {this.db.prepare('INSERT INTO observation_grants VALUES(?,?) ON CONFLICT(id) DO UPDATE SET record=excluded.record').run(grant.registrationId,JSON.stringify(grant));
      this.db.prepare('DELETE FROM observation_snapshots WHERE id=?').run(grant.registrationId);this.db.prepare('DELETE FROM observation_hook_sessions WHERE registration_id=?').run(grant.registrationId);this.db.exec('COMMIT');
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  commit(id: string, revision: number, result: ObservationResult): boolean {
    const grant=this.get(id);if(!grant?.enabled||grant.revision!==revision)return false;
    const prior=this.db.prepare('SELECT * FROM observation_snapshots WHERE id=?').get(id);
    const sessions=result.health==='ok'?JSON.stringify(result.sessions):String(prior?.sessions??'[]');
    const lastSuccessAt=result.health==='ok'?result.capturedAt:prior?.last_success_at??null;
    this.db.prepare(`INSERT INTO observation_snapshots(id,revision,health,diagnostic,captured_at,last_success_at,sessions,sample_seq) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,health=excluded.health,diagnostic=excluded.diagnostic,captured_at=excluded.captured_at,last_success_at=excluded.last_success_at,sessions=excluded.sessions,sample_seq=excluded.sample_seq`)
      .run(id,revision,result.health,result.diagnostic,result.capturedAt,lastSuccessAt,sessions,Number(prior?.sample_seq??0)+1);
    return true;
  }
  publicationSample(grant:ObservationGrant):PublishedObservationSample|null {
    if(!grant.enabled||!grant.publication?.enabled)return null;
    const row=this.db.prepare('SELECT * FROM observation_snapshots WHERE id=? AND revision=?').get(grant.registrationId,grant.revision);
    if(!row||Number(row.sample_seq)<1)return null;
    const base={registrationId:grant.registrationId,grantRevision:grant.revision,sampleSeq:Number(row.sample_seq),capturedAt:String(row.captured_at),health:row.health,diagnostic:row.diagnostic};
    return parsePublishedSample({...base,...(row.health==='ok'?{sessions:(JSON.parse(String(row.sessions)) as ObservedSession[]).map(session=>({...session,name:grant.includeTitles?session.name:null}))}:{})});
  }
  inspect(id: string, after: string | null, limit: number) {
    const grant=this.get(id);if(!grant)throw new ObservationError('observation_not_enabled');
    const row=this.db.prepare('SELECT * FROM observation_snapshots WHERE id=?').get(id);
    const sessions: ObservedSession[]=row&&grant.enabled&&row.revision===grant.revision?JSON.parse(String(row.sessions)):[];
    const start=after===null?0:sessions.findIndex(s=>s.sourceSessionId===after)+1;
    if(after!==null&&start===0)throw new ObservationError('observation_cursor_changed');
    const items=sessions.slice(start,start+limit);
    const lastSuccessAt=row?.last_success_at?String(row.last_success_at):null;
    const age=lastSuccessAt?Date.now()-Date.parse(lastSuccessAt):NaN;
    return {grant:publicObservationGrant(grant),health:!grant.enabled?'disabled':row?String(row.health):'pending',diagnostic:grant.diagnostic??row?.diagnostic??null,
      capturedAt:row?String(row.captured_at):null,lastSuccessAt,stale:!Number.isFinite(age)||age<0||age>20000,
      sessions:items,total:sessions.length,nextAfterSessionId:start+limit<sessions.length?items.at(-1)!.sourceSessionId:null};
  }
  close(){this.db.close();}
}
