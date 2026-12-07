/** Platform conclusions from committed windows and independently received source facts. */
export interface ObservationGap {
  gapId: string;
  taskId: string;
  attemptId: string;
  kind: 'sequence' | 'native_stream';
  revision: number;
  state: 'open' | 'repairing' | 'unrecoverable' | 'resolved';
  detectedAt: string;
  updatedAt: string;
  ranges: [number, number][] | null;
  reason: 'records_missing' | 'repair_budget_exhausted' | 'recheck_incomplete' | 'native_impact_unknown' | 'records_restored';
  evidence: { scannedThroughSeq: number; sourceRevision: number | null; lossId: string | null; recheckId: string | null };
}
export interface ObservationGapSummary {
  gapId: string;
  kind: ObservationGap['kind'];
  state: ObservationGap['state'];
  revision: number;
  missingCount: number | null;
  rangeCount: number;
  updatedAt: string;
}
export interface ObservationGapHistory {
  items: ObservationGap[];
  nextAfterRevision: number | null;
}
