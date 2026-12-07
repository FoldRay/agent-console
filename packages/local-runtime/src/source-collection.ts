/** Versioned repair policy, frozen for the lifetime of one detected gap episode. */
export interface SourceRepair {
  policyVersion: 1;
  phase: 'waiting' | 'reading' | 'resolved' | 'exhausted';
  startedAt: number; deadline: number; attempts: number; nextRetryAt: number;
  afterSeq: number; targetSeq: number; lastError: string | null;
}
export interface SourceCollection {
  scannedThroughSeq: number;
  repair: SourceRepair | null;
}
export const repairDelays = [1000, 5000, 15000, 30000, 60000, 120000] as const;
export function reconcileSourceRepair(state: SourceCollection, throughSeq: number, now: number): void {
  if (throughSeq >= state.scannedThroughSeq) {
    if (state.repair) state.repair.phase = 'resolved';
    return;
  }
  if (!state.repair || state.repair.phase === 'resolved') {
    state.repair = {policyVersion: 1, phase: 'waiting', startedAt: now, deadline: now + 600000,
      attempts: 0, nextRetryAt: now + repairDelays[0], afterSeq: throughSeq,
      targetSeq: state.scannedThroughSeq, lastError: null};
  }
  if (now >= state.repair.deadline) state.repair.phase = 'exhausted';
}
export function finishSourceRepair(repair: SourceRepair, now: number, error: string | null = null): void {
  repair.lastError = error;
  repair.phase = repair.attempts >= repairDelays.length || now >= repair.deadline ? 'exhausted' : 'waiting';
  repair.nextRetryAt = now + repairDelays[Math.min(repair.attempts, repairDelays.length - 1)]!;
}
