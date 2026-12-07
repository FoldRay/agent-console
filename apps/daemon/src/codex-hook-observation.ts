import {realpathSync} from 'node:fs';
import {withinObservationRoot} from '@agent-console/adapters';
import {ObservationError} from '@agent-console/local-runtime';
import type {ObservationStore,ObservationGrant} from '@agent-console/local-runtime';
import type {CodexObservationHook,ObservedSession} from '@agent-console/contracts';
interface HookSession {session:ObservedSession;turnId:string|null;closedTurns:string[];at:number;ended:boolean}
/** Event evidence only. A successful daemon poll is not a native heartbeat. */
export class CodexHookObservation {
  private store:ObservationStore;
  constructor(store:ObservationStore){this.store=store;}
  accept(grant:ObservationGrant,event:CodexObservationHook,now=Date.now()) {
    let cwd:string;try{cwd=realpathSync(event.cwd);}catch{throw new ObservationError('observation_workspace_denied');}
    const root=[...grant.roots].sort((a,b)=>b.directory.length-a.directory.length).find(r=>withinObservationRoot(r.directory,cwd));
    if(!root)throw new ObservationError('observation_workspace_denied');
    const db=this.store.db,row=db.prepare('SELECT record FROM observation_hook_sessions WHERE registration_id=? AND session_id=?').get(grant.registrationId,event.sessionId);
    const prior:HookSession|undefined=row?JSON.parse(String(row.record)):undefined;
    if(prior&&prior.session.workspaceId!==root.workspaceId)throw new ObservationError('observation_workspace_denied');
    if(!prior&&Number(db.prepare('SELECT count(*) AS n FROM observation_hook_sessions WHERE registration_id=?').get(grant.registrationId)!.n)>=1000)throw new ObservationError('observation_limit');
    const current:HookSession=prior??{session:{sourceSessionId:'interactive:'+event.sessionId,nativeSessionId:event.sessionId,workspaceId:root.workspaceId,name:'Codex 事件观察',kind:'interactive',state:'unknown',processState:null,turnState:null,startedAt:new Date(now).toISOString(),lastActivityAt:null},turnId:null,closedTurns:[],at:now,ended:false};
    // Late callbacks cannot reopen a closed turn. Resume is explicit native evidence.
    if(current.ended&&event.event!=='SessionStart')return;
    if(event.turnId&&current.closedTurns.includes(event.turnId))return;
    if(event.event==='SessionStart') {
      current.ended=false;current.session.state=event.source==='compact'?'working':'idle';
      if(event.source!=='compact')current.turnId=null;
    } else if(event.event==='SessionEnd') {current.ended=true;current.session.state='stopped';}
    else if(event.event==='UserPromptSubmit') {
      if(current.turnId&&current.turnId!==event.turnId)current.closedTurns.push(current.turnId);
      current.turnId=event.turnId;current.session.state=event.turnId?'working':'unknown';
    } else if(!event.turnId||current.turnId!==event.turnId) {current.session.state='unknown';}
    else if(event.event==='Stop'||event.event==='Interrupt') {
      current.closedTurns.push(event.turnId);current.session.state=event.event==='Stop'?'idle':'stopped';
    } else current.session.state=event.event==='PermissionRequest'?'awaiting_approval':'working';
    current.at=now;current.closedTurns=current.closedTurns.slice(-64);current.session.processState=null;current.session.turnState=null;
    db.prepare('INSERT INTO observation_hook_sessions VALUES(?,?,?) ON CONFLICT(registration_id,session_id) DO UPDATE SET record=excluded.record').run(grant.registrationId,event.sessionId,JSON.stringify(current));
  }
  sessions(grant:ObservationGrant,now=Date.now()):ObservedSession[] {
    return this.store.db.prepare('SELECT record FROM observation_hook_sessions WHERE registration_id=? ORDER BY session_id').all(grant.registrationId).map(row=>{
      const current=JSON.parse(String(row.record)) as HookSession;
      // Even idle cannot assert liveness after a silent crash. Explicit SessionEnd remains stopped.
      return {...current.session,...(!current.ended&&(now<current.at||now-current.at>20000)?{state:'unknown' as const}: {})};
    });
  }
}
