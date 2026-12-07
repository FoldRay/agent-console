export interface ServiceTarget { kind: 'workflow' | 'supervisor'; id: string; revision: number }
export interface ServiceAccountInput {
  name: string; expiresAt: string; targets: ServiceTarget[];
  approvalMode: 'manual' | 'auto_allowed_files'; allowCancel: boolean;
}
export interface ServiceAccount extends ServiceAccountInput {
  id: string; revision: number; enabled: boolean; createdAt: string;
}
export interface ServiceCaller { kind: 'service'; id: string; name: string; requestId: string }
