// Stable wire and storage scope for this single-user console.
export const consoleScope = {teamId:'local', ownerSubject:'owner'} as const;
/** Pairing grants device identity only; execution and workspace observation remain separate. */
export type DevicePlatform = 'darwin' | 'win32' | 'linux';
export interface PairingStart { name: string; platform: DevicePlatform; proofHash: string; credentialHash: string }
export interface DeviceSummary { id: string; teamId: string; ownerSubject: string; name: string; platform: DevicePlatform; createdAt: string; expiresAt: string; generation: number }
export const DEVICE_PAIRING_TTL_MS = 10 * 60_000;
export const DEVICE_CREDENTIAL_TTL_MS = 24 * 60 * 60_000;
export const DEVICE_ROTATION_RETRY_MS = 2 * 60_000;
export const deviceDigest = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
export const deviceSecret = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{43}$/.test(v);
export const pairingCode = (v: unknown): v is string => typeof v === 'string' && /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{10}$/.test(v);
export const deviceId = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v);
export function parsePairingStart(value: unknown): PairingStart {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_pairing');
  const v = value as Record<string, unknown>;
  if (Object.keys(v).sort().join() !== 'credentialHash,name,platform,proofHash' || typeof v.name !== 'string' || !v.name.trim() || v.name !== v.name.trim() || v.name.length > 80 || /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(v.name) || !['darwin','win32','linux'].includes(String(v.platform)) || !deviceDigest(v.proofHash) || !deviceDigest(v.credentialHash) || v.proofHash === v.credentialHash) throw new Error('invalid_pairing');
  return { name: v.name, platform: v.platform as DevicePlatform, proofHash: v.proofHash, credentialHash: v.credentialHash };
}
