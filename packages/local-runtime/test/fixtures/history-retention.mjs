import {mkdtempSync,mkdirSync,realpathSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';import {tmpdir} from 'node:os';import {randomUUID} from 'node:crypto';import {execFileSync} from 'node:child_process';
import {DaemonStore,HostJournal,ApprovalStore} from '../../src/index.ts';
export function historyFixture(t,count=5,approvalMode='none',runtime={DaemonStore,HostJournal,ApprovalStore},suffix=''){
 const taskId='task'+suffix,attemptId='attempt'+suffix,hostId='host'+suffix;
 const {DaemonStore:Store,HostJournal:Journal,ApprovalStore:Approvals}=runtime;
 const root=realpathSync(mkdtempSync(join(tmpdir(),'fleet history '))),container=join(root,'task-workspaces',randomUUID()),work=join(container,'tree'),source=join(container,'execution'),path=join(root,'daemon.sqlite');mkdirSync(work,{recursive:true});mkdirSync(source);writeFileSync(join(work,'result.md'),'keep workspace');
 let store=new Store(path);t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
 store.workspaces.register({workspaceId:'workspace',repository:root,commonDirectory:join(root,'.git'),identity:'fixture',enabled:true});store.workspaces.plan({taskId:taskId,workspaceId:'workspace',sourceRef:'HEAD',baseCommit:'a'.repeat(40),directory:work,phase:'planned',diagnostic:null,gitDirectory:null});store.workspaces.transition(taskId,'creating');store.workspaces.transition(taskId,'ready',null,join(root,'git'));
 const snapshot=store.agents.register({registrationId:'agent',agentKind:'codex',nativeCommand:{file:process.execPath,args:[]},workspaceIds:['workspace']},{status:'entry_checked',compatibility:'unverified',version:'fixture',adapterVersion:'fixture',resolvedFile:process.execPath,fingerprint:'fingerprint',diagnostic:null,checkedAt:new Date().toISOString()});
 const scope={hostInstanceId:hostId,attemptId:attemptId,sessionBindingId:'binding'},input={taskId:taskId,registrationId:'agent',expectedRevision:1,command:{protocolVersion:1,commandId:'command',scope,issuedAt:new Date().toISOString(),expiresAt:new Date(Date.now()+300000).toISOString()},execution:{prompt:'work',allowedFiles:['result.md'],executionTimeoutMs:10000,approvalWaitMs:2000}};
 store.acceptStart(input.command,{scope,stateDirectory:source},Date.now(),taskId,{registrationId:'agent',revision:1,snapshot,request:input});store.claimStart(Date.now());
 const pid=Number(execFileSync(process.execPath,['-e','console.log(process.pid)'],{encoding:'utf8'})),journal=new Journal(join(source,'events.sqlite'),scope),approvals=new Approvals(join(source,'approvals.sqlite'),scope);
 if(approvalMode!=='none'){const approvalScope={...scope,interactionId:'permission'};approvals.register({protocolVersion:1,scope:approvalScope,interactionKind:'file_write',revision:1,expiresAt:new Date(Date.now()+300000).toISOString()},Date.now());if(approvalMode==='closed')approvals.closeInteraction(approvalScope,Date.now());}
 journal.append({type:'host.started',...scope,pid,controlEvidenceProtocol:1});journal.append({type:'session.bound',nativeSessionId:'original'});
 for(let n=0;n<count;n++)journal.append({type:'agent.message',text:'private message '+n});journal.append({type:'execution.ended',status:'completed'});const exit=journal.append({type:'native.exited',code:0,turnEndObserved:true}),seal=journal.seal(exit.seq),manifest=journal.sealEvidence(approvals.sealEvidence());
 const events=[];for(let after=0;after<seal.finalSeq;){const page=journal.eventWindow(after,64);events.push(...page.events);store.ingestWindow(hostId,page);after=page.nextSeq;}
 store.acceptSeal(hostId,seal);store.setStatus(hostId,'exit_recorded');store.reconcileStarts(Date.now());store.executionEvidence.observe(hostId,manifest,seal);
 const controls=[];for(let after=0;after<manifest.finalSeq;){const page=journal.evidencePage(after,64);controls.push(...page.records);store.executionEvidence.receive(hostId,'control',page);after=page.nextSeq;}
 const approval=approvals.evidencePage();store.executionEvidence.receive(hostId,'approval',approval,manifest.approvals);journal.close();approvals.close();
 const eventReceipt=store.observationReceipt(hostId),evidenceReceipt={protocolVersion:1,scope,evidenceId:manifest.evidenceId,controlThroughSeq:manifest.finalSeq,approvalThroughSeq:manifest.approvals.finalSeq},gapReceipt={protocolVersion:1,scope,receivedThroughSeq:store.sourceGaps.last(hostId)};
 store.acknowledgeTaskWindow(taskId,attemptId,eventReceipt);store.executionEvidence.acknowledge(hostId,evidenceReceipt);store.sourceGaps.acknowledge(hostId,gapReceipt);
 const receipt={protocolVersion:1,scope,sealId:seal.sealId,evidenceId:manifest.evidenceId,finalSeq:seal.finalSeq,approvalThroughSeq:manifest.approvals.finalSeq,gapThroughSeq:gapReceipt.receivedThroughSeq};
 return {root,work,source,path,scope,input,receipt,seal,manifest,events,controls,approval,eventReceipt,evidenceReceipt,gapReceipt,now:Date.now()+86400000,get store(){return store;},reopen(){store.close();store=new Store(path);}};
}
