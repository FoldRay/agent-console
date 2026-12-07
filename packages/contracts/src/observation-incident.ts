/** A detected collection fault, not a completeness or seal assertion. */
export interface ObservationIncident {
  id:string;attemptId:string;revision:number;state:'open'|'resolved';reason:string;
  firstDetectedAt:string;lastDetectedAt:string;resolvedAt:string|null;
  failedReads:number;afterSeq:number;lastContiguousSeq:number;verifyThroughSeq:number|null;
}
