import type {ExecutionHistoryStatus} from '@agent-console/contracts';
import type {ArtifactFile,ArtifactIssue,RegisteredStartInput,ToolProfile} from '@agent-console/contracts';
import type {
  RoleDefinition,
  WorkflowDefinition,
  DemoWorkflow,
  DemoNode,
} from "@agent-console/workflow";
import type { SupervisorDefinition } from "@agent-console/contracts";
export type { RoleDefinition, WorkflowDefinition, SupervisorDefinition };
export interface Version<T> {
  id: string;
  revision: number;
  definition: T;
  updatedAt?: string;
}
export interface Draft<T> extends Version<T> {
  dirty?: boolean;
}
export interface Catalog {
  capabilities?:Version<import('@agent-console/contracts').ApiCapabilityDefinition>[];
  apiEndpoints?:{id:string;revision:number}[];
  skills: Version<import("@agent-console/contracts").SkillSummary>[];
  roles: Version<RoleDefinition>[];
  workflows: Version<WorkflowDefinition>[];
  supervisors: Version<SupervisorDefinition>[];
}
export interface Agent {
  id: string;
  kind: string;
  enabled: boolean;
  revision: number;
  version: string;
  status: string;
}
export interface RunSummary {
  observationSummary?:{affectedAttempts:number;openIncidents:number};
  caller?:import('@agent-console/contracts').ServiceCaller;
  configName?: string;
  goalPreview?: string;
  titleSource?: 'model' | 'goal';
  id: string;
  name: string;
  kind: "workflow" | "supervisor";
  state: string;
  createdAt: string;
  pendingApprovals: number;
  taskCount: number;
  completed: number;
  active: number;
  workflowId: string | null;
  supervisorId: string | null;
  revision: number | null;
}
export interface ExecutionResource {
  toolProfile?: ToolProfile;
  id: string; deviceId: string; deviceName: string; platform: string; registrationId: string; workspaceId: string;
  agentRevision: number; grantRevision: number; kind: string; version: string | null; published: boolean; online: boolean; ready: boolean; occupied: boolean;
  lifecycle: { phase: string; active: number } | null;
}
export interface PlatformState {
  worker?: {available:boolean;pending:number;epoch:number|null;observedAt:number|null};
  executionResources?: ExecutionResource[];
  legacyOnline?: boolean;
  online: boolean;
  inventory: null | {
    name: string;
    simulated: boolean;
    workspace: { workspaceId: string; repository: string; enabled: boolean; kind?: "git" | "directory" };
    lifecycle: { active: boolean; phase: string };
    agents: Agent[];
  };
  runs: RunSummary[];
}
export interface Approval {
  request: import('@agent-console/contracts').ApprovalRequest;
  paths: string[];
  status: string;
}
export interface Task {
  nodeHistory?:ExecutionHistoryStatus|null;
  eventHistory?:import('@agent-console/contracts').EventHistorySummary|null;
  expiredRanges?:Array<[number,number]>;
  executionEvidence?:import('@agent-console/contracts').ExecutionEvidenceSummary|null;
  sourceGapSummary?:import('@agent-console/contracts').SourceGapSummary|null;
  observationGaps?:import('@agent-console/contracts').ObservationGapSummary[];
  observationRecheck?:import('@agent-console/contracts').ObservationRecheck|null;
  evidenceReview?:import('@agent-console/contracts').FailedEvidenceReview|null;
  evidenceClosure?:import('@agent-console/contracts').EvidenceClosure|null;
  observationIncident?:import('@agent-console/contracts').ObservationIncident|null;
  observationSource?:import('@agent-console/contracts').ObservationSourceSnapshot|null;
  observationReceipt?:import('@agent-console/contracts').ObservationReceipt|null;
  observationSeal?:import('@agent-console/contracts').ObservationSealReceipt|null;
  apiExecution?:{requestId:string;attemptId:string;jobId:string|null;state:string;cancelRequested:boolean;submitted:boolean;observedAt:string|null;error:string|null;progress:{completed:number;total:number}|null;message:string|null;events:{sequence:number;at:number;action:string;state:string}[]}|null;
  recoveryAction?:{available:boolean;reason:string|null};
  recovery?:{attempts:number;manualAttempts?:number;mode?:'automatic'|'manual';reason:string;nextRetryAt:string;deadline:string};
  manualApprovalRequired?:boolean;
  recoveryRejection?:{reason:string;currentCommandId:string;confirmedAt:string};
  artifacts?: {collectionId:string;nodeCleanup?:{state:'pending'|'released';error:string|null;releasedAt:number|null}|null;expiration?:{expiresAt:number;cleanupState:'pending'|'deleted';error:string|null}|null;files:(ArtifactFile & {state:'available'|'uploading';accessState?:'available'|'uploading'|'expired'|'missing'})[];issues:ArtifactIssue[];complete:boolean;requiredComplete:boolean} | null;
  executionTarget?: {toolProfile?:ToolProfile;deviceId:string;registrationId:string;workspaceId:string;grantRevision:number};
  skillDeliveries?: {id:string;revision:number;directory:string;deliveredAt:string}[];
  id: string;
  node: DemoNode;
  purpose?: string;
  state: string;
  cursor: number;
  input: string | null;
  error: string | null;
  sessionId: string | null;
  workspace: { directory?: string; kind?: "git" | "directory"; snapshotId?: string; baseCommit?: string | null } | null;
  command: RegisteredStartInput | null;
  artifact: { name: string; text: string; bytes: number; truncated?: boolean } | null;
  approvals: Record<string, Approval>;
  decisions: Record<string, { decision: string }>;
  approvalSources?: Record<string, string>;
  events?: {
    seq: number;
    type: string;
    text?: string;
    [key: string]: unknown;
  }[];
  roundId?: string;
  actionId?: string;
  inputTaskIds?: string[];
}
export interface Round {
  id: string;
  index: number;
  taskId: string;
  at: string;
  context: unknown;
  decision: { type: string; reason: string } | null;
  validationError: string | null;
  actionTaskIds: string[];
  actionRunIds?:string[];
}
export interface Run {
  observationSummary?:{affectedAttempts:number;openIncidents:number};
  caller?:import('@agent-console/contracts').ServiceCaller;
  parent?:{runId:string;roundId:string};
  workflowRuns?:{id:string;name:string;state:string;workflowRevision:number;taskCount:number;completed:number}[];
  name?: string;
  configName?: string;
  id: string;
  kind: "workflow" | "supervisor";
  state: string;
  createdAt: string;
  approvalMode: "manual" | "auto_allowed_files";
  cancelRequested: boolean;
  tasks: Task[];
  audit: { at: string; action: string }[];
  workflow?: DemoWorkflow;
  supervisor?: {
    config: Version<SupervisorDefinition>;
    input: { goal: string; materials: string; criteria: string };
    roles: unknown[];
    paused: boolean;
    error: string | null;
    stopReason: string | null;
    rounds: Round[];
    messages: { id: string; at: string; text: string }[];
    question: { id: string; text: string } | null;
    final: { text: string; reason: string; evidenceTaskIds: string[]; evidenceRunIds?:string[] } | null;
  };
}
export interface PageProps {
  state: PlatformState;
  catalog: Catalog;
  refreshCatalog: () => void;
  openRun: (id: string) => void;
  approvalMode: "manual" | "auto_allowed_files";
  setApprovalMode: (value: "manual" | "auto_allowed_files") => void;
}
