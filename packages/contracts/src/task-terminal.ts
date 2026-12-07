// Read-only workbench projection of one scheduled Agent execution.
export interface TaskTerminalLine {
  seq: number;
  kind: 'agent' | 'tool' | 'output' | 'status' | 'warning';
  text: string;
}
export interface TaskTerminalInfo {
  name: string;
  agent: string;
  workspace: string | null;
  attemptId: string | null;
  state: string;
  waitingFor: 'device' | 'worker' | null;
  incomplete: boolean;
}
export interface TaskTerminalFrame {
  info: TaskTerminalInfo;
  reset: boolean;
  firstSeq: number;
  lines: TaskTerminalLine[];
}
