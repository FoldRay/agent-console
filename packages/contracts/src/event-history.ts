/** Retention is independent of collection completeness and business outcome. */
export interface EventHistorySummary {
  availability:'retained'|'partially_expired'|'expired';
  receivedCount:number;
  availableCount:number;
  expiredCount:number;
  expiresAt:number|null;
}
