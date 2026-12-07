// Shared pure transition rules; persistence and native delivery remain local.
export {ApprovalConflictError,createApproval,respondToApproval,expireApproval,closeApproval,recordApprovalDelivery} from '@agent-console/contracts';
export type {ApprovalStatus,ApprovalState,ApprovalEffect,ApprovalTransition} from '@agent-console/contracts';
