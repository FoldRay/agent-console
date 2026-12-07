import type {DatabaseSync} from 'node:sqlite';
import type {ExecutionHistoryRelease,ExecutionHistoryStatus} from '@agent-console/contracts';
export interface NodeHistoryRelease {runId:string;taskId:string;attemptId:string;policyDays:number;receipt:ExecutionHistoryRelease;requestedAt:number;nextRetryAt:number;attempts:number;node:ExecutionHistoryStatus|null;error:string|null}
export class NodeHistoryStore {
 private db:DatabaseSync;
 constructor(db:DatabaseSync){this.db=db;db.exec('CREATE TABLE IF NOT EXISTS node_history_releases(task_id TEXT NOT NULL,attempt_id TEXT PRIMARY KEY,record TEXT NOT NULL)');}
 get(taskId:string,attemptId:string):NodeHistoryRelease|null{const row=this.db.prepare('SELECT record FROM node_history_releases WHERE task_id=? AND attempt_id=?').get(taskId,attemptId);return row?JSON.parse(String(row.record)):null;}
 save(r:NodeHistoryRelease){this.db.prepare('INSERT INTO node_history_releases VALUES(?,?,?) ON CONFLICT(attempt_id) DO UPDATE SET record=excluded.record').run(r.taskId,r.attemptId,JSON.stringify(r));}
 summary(taskId:string,attemptId:string):ExecutionHistoryStatus|null {const r=this.get(taskId,attemptId);return r?{scope:r.receipt.scope,state:r.node?.state??'pending',requestedAt:r.node?.requestedAt??r.requestedAt,releasedAt:r.node?.releasedAt??null,error:r.error??r.node?.error??null}:null;}
}
