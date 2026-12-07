import type { ApprovalScope, ApprovalRequest, ApprovalResponse, SessionResume, ToolProfile } from '@agent-console/contracts';
export interface JsonTransport {
  messages: AsyncIterable<unknown>;
  send(message: unknown): void;
}
export type BridgeEvent =
  | { type: 'skill.read'; path: string; offset: number; characters: number }
  | { type: 'session.bound'; nativeSessionId: string }
  | { type: 'agent.message'; text: string }
  | { type: 'tool.started'; toolId: string; tool: 'command'; command: string; cwd: string }
  | { type: 'tool.started'; toolId: string; tool: 'read'|'write'|'edit'; path: string }
  | { type: 'tool.finished'; toolId: string; status: string; exitCode?: number|null; output?: string; outputTruncated?: boolean }
  | { type: 'approval.requested'; request: ApprovalRequest; paths: readonly string[] }
  | { type: 'approval.evidence'; scope: ApprovalScope; evidence: 'native_accepted' }
  | { type: 'approval.closed'; scope: ApprovalScope }
  | { type: 'execution.ended'; status: 'completed' | 'interrupted' | 'failed'; failure?: 'provider_unavailable' }
  | { type: 'observation.notice'; method: string };
export interface LocalBridge {
  start(prompt: string): Promise<void>;
  respond(response: ApprovalResponse): Promise<'unknown'>;
  interrupt(): Promise<'unknown'>;
  readonly done: Promise<void>;
  /** Output iterator reached EOF and every received message was processed successfully. */
  readonly drained: Promise<void>;
}
export interface BridgeOptions {
  toolProfile?: ToolProfile;
  allowCommand?: (command: string, cwd: string) => boolean;
  allowReadPath?: (path: string) => boolean;
  resume?: SessionResume;
  scope: Omit<ApprovalScope, 'interactionId'>;
  cwd: string;
  approvalWaitMs: number;
  now: () => number;
  newId: () => string;
  allowPath: (path: string) => boolean;
  readSkill?: (input: unknown) => string;
  emit: (event: BridgeEvent) => void;
}
