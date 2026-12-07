import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { TERMINAL_IMAGE_CHUNK } from '@agent-console/contracts';
import type { TerminalImageChunk, TerminalImageError, TerminalImageType } from '@agent-console/contracts';

function imageExtension(header: Buffer, mime: TerminalImageType) {
  switch (mime) {
    case 'image/png': return header.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a','hex')) ? 'png' : null;
    case 'image/jpeg': return header.subarray(0, 3).equals(Buffer.from('ffd8ff','hex')) ? 'jpg' : null;
    case 'image/gif': return ['GIF87a','GIF89a'].includes(header.toString('ascii',0,6)) ? 'gif' : null;
    case 'image/webp': return header.toString('ascii',0,4)==='RIFF' && header.toString('ascii',8,12)==='WEBP' ? 'webp' : null;
  }
}

// A receiver belongs to one attached channel. Partial images never reach disk or a new attachment.
export function terminalImageReceiver(dataDirectory: string, target: string, instance: string) {
  const folder = resolve(dataDirectory, 'terminal-images', target + '-' + instance);
  let current: { mime: TerminalImageType; bytes: Buffer; next: number } | undefined;
  return (chunk: TerminalImageChunk, paste: (path: string) => void): TerminalImageError | undefined => {
    if (chunk.offset === 0) current = { mime: chunk.mime, bytes: Buffer.alloc(chunk.size), next: 0 };
    const image = current;
    const bytes = Buffer.from(chunk.data,'base64');
    if (!image || image.mime !== chunk.mime || image.bytes.length !== chunk.size || image.next !== chunk.offset ||
        bytes.length !== Math.min(TERMINAL_IMAGE_CHUNK, chunk.size - chunk.offset)) {
      current = undefined;
      return 'invalid';
    }
    bytes.copy(image.bytes, chunk.offset);
    image.next += bytes.length;
    if (image.next < chunk.size) return;
    current = undefined;
    const extension = imageExtension(image.bytes, chunk.mime);
    if (!extension) return 'invalid';
    try {
      if (/[\x00-\x1f\x7f]/u.test(folder)) return 'write';
      mkdirSync(folder, { recursive:true, mode:0o700 });
      const files = readdirSync(folder);
      if (files.length >= 128 || files.reduce((n, f) => n + statSync(join(folder,f)).size, chunk.size) > 64 * 1024 * 1024) return 'limit';
      const path = join(folder, randomUUID() + '.' + extension);
      const fd = openSync(path, 'wx', 0o600);
      try {
        try { writeFileSync(fd, image.bytes); } finally { closeSync(fd); }
        paste(path);
      } catch (error) {
        unlinkSync(path);
        throw error;
      }
    } catch { return 'write'; }
  };
}
