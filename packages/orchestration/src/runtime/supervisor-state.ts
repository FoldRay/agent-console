import type { SkillSnapshot, SupervisorDefinition, SupervisorInput, SupervisorDecision } from '@agent-console/contracts';
import type { RoleDefinition } from '@agent-console/workflow';
import type { Version } from './demo-catalog.ts';
import type {DemoWorkflow} from '@agent-console/workflow';
export interface DecisionRound {
  id: string; index: number; taskId: string; at: string; context: Record<string, unknown>;
  decision: SupervisorDecision | null; validationError: string | null; applied: boolean; actionTaskIds: string[];
  actionRunIds?:string[];
}
export interface SupervisorState {
  apiCapabilities?: import('@agent-console/contracts').ApiCapabilitySnapshot[];
  workflows?: {id:string;revision:number;workflow:DemoWorkflow}[];
  childRuns?: {runId:string;roundId:string;workflowId:string;workflowRevision:number;nodeCount:number;input:string}[];
  config: Version<SupervisorDefinition>; roles: (Version<RoleDefinition> & { skills?: SkillSnapshot[] })[]; input: SupervisorInput;
  paused: boolean; error: string | null; stopReason: string | null; invalidDecisions: number; deadline: string;
  rounds: DecisionRound[]; messages: { id: string; at: string; text: string; questionId?: string }[];
  question: { id: string; text: string; roundId: string } | null;
  final: { text: string; reason: string; evidenceTaskIds: string[];evidenceRunIds?:string[] } | null;
}
