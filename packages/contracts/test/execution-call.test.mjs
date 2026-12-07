import {test} from 'node:test';
import assert from 'node:assert/strict';
import {parseExecutionRequest,parseExecutionTaskRequest} from '../src/execution-call.ts';
const selection={taskId:'task',registrationId:'agent',workspaceId:'work',grantRevision:1};
test('paired protocol accepts scoped recovery and Attempt history without exposing management operations',()=>{
 const scope={hostInstanceId:'host',attemptId:'next',sessionBindingId:'binding'},payload={taskId:'task',registrationId:'agent',expectedRevision:1,command:{protocolVersion:1,commandId:'command',scope,issuedAt:new Date().toISOString(),expiresAt:new Date(Date.now()+10000).toISOString()},execution:{prompt:'Continue',allowedFiles:['result.md'],executionTimeoutMs:10000,approvalWaitMs:1000},recovery:{priorCommandId:'prior-command',priorAttemptId:'prior',nativeSessionId:'native-session'}};
 assert.deepEqual(parseExecutionTaskRequest({selection,call:{operation:'submit-agent',payload}}).call.payload.recovery,payload.recovery);
 assert.equal(parseExecutionTaskRequest({selection,call:{operation:'task.attempts',payload:{taskId:'task',afterAttemptId:null,limit:32}}}).call.operation,'task.attempts');
 for(const call of [{operation:'submit-agent',payload,owner:'fake'},{operation:'submit-agent',payload:{...payload,taskId:'other'}},{operation:'task.attempts',payload:{taskId:'other',afterAttemptId:null,limit:32}},{operation:'task.attempts',payload:{taskId:'task',afterAttemptId:null,limit:65}}])assert.throws(()=>parseExecutionTaskRequest({selection,call}));
});
test('remote execution requests bind an explicit Task and reject management, injected identities and cross-scope payloads',()=>{
 const request={selection,call:{operation:'workspace.prepare',payload:{workspaceId:'work',taskId:'task',sourceRef:'HEAD'}}};
 assert.deepEqual(parseExecutionTaskRequest(request),request);
 for(const bad of [{...request,ownerSubject:'fake'},{...request,selection:{...selection,ownerSubject:'fake'}},{...request,selection:{...selection,grantRevision:0}},{...request,call:{...request.call,payload:{...request.call.payload,taskId:'other'}}},{...request,call:{...request.call,payload:{...request.call.payload,workspaceId:'other'}}}])assert.throws(()=>parseExecutionTaskRequest(bad));
 for(const operation of ['inventory','daemon.lifecycle','execution.list','platform.forget'])assert.throws(()=>parseExecutionTaskRequest({selection,call:{operation,payload:{}}}));
});
test('skill source calls are read-only workspace-scoped requests without task or owner injection',()=>{
 const request={kind:'skills',selection:{registrationId:'agent',workspaceId:'work',grantRevision:1},call:{operation:'skills.read',payload:{workspaceId:'work',sourceId:'guide'}}};
 assert.deepEqual(parseExecutionRequest(request),request);
 for(const bad of [{...request,ownerSubject:'other'},{...request,selection:{...request.selection,taskId:'fake'}},{...request,selection:{...request.selection,grantRevision:0}},{...request,call:{operation:'skills.read',payload:{workspaceId:'other',sourceId:'guide'}}},{...request,call:{operation:'skills.stage',payload:{taskId:'task',skillId:'guide',revision:1,files:[]}}},{...request,call:{operation:'skills.register',payload:{workspaceId:'work',sourceId:'guide',directory:'/private'}}}])assert.throws(()=>parseExecutionRequest(bad));
 assert.throws(()=>parseExecutionTaskRequest({selection,call:request.call}));
});
