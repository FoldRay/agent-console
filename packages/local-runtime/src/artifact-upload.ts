import { ArtifactError, parseArtifactTransfer } from '@agent-console/contracts';
import type { ArtifactStaging } from './artifact-staging.ts';
/** The connector supplies its authenticated/configured origin. The command cannot choose an upload host. */
export async function uploadStagedArtifact(staging: ArtifactStaging, value: unknown, origin: string, authorize: () => void | Promise<void>) {
  const input = parseArtifactTransfer(value), base = new URL(origin);
  if (base.origin !== origin || base.username || base.password || (base.protocol !== 'https:' && !(base.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)))) throw new ArtifactError('artifact_origin_invalid');
  if (Date.parse(input.expiresAt) <= Date.now()) throw new ArtifactError('artifact_upload_expired');
  await authorize();
  const manifest = staging.get(input.taskId, input.attemptId);
  if (!manifest || manifest.collectionId !== input.collectionId) throw new ArtifactError('artifact_staging_conflict');
  const data = staging.read(manifest, input.candidateId);
  const response = await fetch(origin + input.uploadPath, { method: 'PUT', redirect: 'manual', credentials: 'omit', signal: AbortSignal.timeout(20000),
    headers: { authorization: 'Bearer ' + input.uploadToken, 'content-type': 'application/octet-stream' }, body: new Uint8Array(data) });
  try {
    if (!response.ok) throw new ArtifactError([401, 403].includes(response.status) ? 'artifact_upload_unauthorized' : 'artifact_upload_unconfirmed');
    if (response.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json') throw new ArtifactError('artifact_upload_unconfirmed');
    const reader = response.body?.getReader(); if (!reader) throw new ArtifactError('artifact_upload_unconfirmed');
    const chunks: Uint8Array[] = []; let size = 0;
    try { while (true) { const part = await reader.read(); if (part.done) break; size += part.value.byteLength; if (size > 4096) throw new ArtifactError('artifact_upload_unconfirmed'); chunks.push(part.value); } }
    finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!result || Object.keys(result).sort().join() !== 'candidateId,collectionId,state' || result.collectionId !== input.collectionId || result.candidateId !== input.candidateId || result.state !== 'available') throw new ArtifactError('artifact_upload_unconfirmed');
    await authorize(); return { collectionId: input.collectionId, candidateId: input.candidateId, state: 'available' as const };
  } finally { await response.body?.cancel().catch(() => {}); }
}
