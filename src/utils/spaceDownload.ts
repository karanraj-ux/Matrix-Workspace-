import { apiUrl } from '../services/apiBase';

const CHUNK_SIZE = 3 * 1024 * 1024; // 3 MB — safely under serverless response limits

export interface RelayDownloadOptions {
  token: string;
  passcode: string;
  fileId: string;
  fileName: string;
  expectedSize: number;
  mimeType?: string;
  onProgress?: (percent: number) => void;
}

/**
 * Downloads a shared-space file through `/api/space/file` in bounded 3 MB Range chunks.
 * Works cleanly past Vercel's ~4.5 MB serverless response limit while keeping the owner's
 * Google Drive token strictly on the server.
 */
export async function downloadSpaceFileViaRelay(opts: RelayDownloadOptions): Promise<Blob> {
  const { token, passcode, fileId, expectedSize, mimeType, onProgress } = opts;
  const endpoint = apiUrl('/api/space/file');

  // Single-request path for small files <= 3 MB
  if (expectedSize > 0 && expectedSize <= CHUNK_SIZE) {
    onProgress?.(15);
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      body: JSON.stringify({ token, passcode, fileId, rangeStart: 0, rangeEnd: expectedSize - 1 }),
    });
    if (!res.ok && res.status !== 206) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.error || `Download failed (${res.status}).`);
    }
    const blob = await res.blob();
    if (blob.size === 0) {
      throw new Error('Download returned 0 bytes — please retry.');
    }
    if (blob.size < expectedSize) {
      throw new Error('Download was incomplete — please retry.');
    }
    onProgress?.(100);
    return mimeType ? new Blob([blob], { type: mimeType }) : blob;
  }

  // Multi-chunk Range assembly for large files (> 3 MB) or unknown size
  const chunks: Blob[] = [];
  let offset = 0;
  let totalSize = expectedSize > 0 ? expectedSize : 0;
  let safetyCounter = 0;

  while (safetyCounter < 2000) {
    safetyCounter += 1;
    const requestedEnd = totalSize > 0 ? Math.min(totalSize - 1, offset + CHUNK_SIZE - 1) : offset + CHUNK_SIZE - 1;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      body: JSON.stringify({
        token,
        passcode,
        fileId,
        rangeStart: offset,
        rangeEnd: requestedEnd,
      }),
    });

    if (!res.ok && res.status !== 206) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.error || `Chunk download failed (${res.status}).`);
    }

    const headerTotal = Number(res.headers.get('X-Total-Size') || 0);
    if (headerTotal > 0) totalSize = headerTotal;

    const part = await res.blob();
    if (part.size === 0) {
      if (offset === 0) throw new Error('Download returned 0 bytes — please retry.');
      break;
    }

    chunks.push(part);
    offset += part.size;

    if (totalSize > 0) {
      onProgress?.(Math.min(100, Math.round((offset / totalSize) * 100)));
      if (offset >= totalSize) break;
    } else if (part.size < CHUNK_SIZE) {
      break;
    }
  }

  const assembled = new Blob(chunks, { type: mimeType || 'application/octet-stream' });
  if (assembled.size === 0) {
    throw new Error('Download returned 0 bytes — please retry.');
  }
  if (totalSize > 0 && assembled.size < totalSize) {
    throw new Error('Download was incomplete — please retry.');
  }
  onProgress?.(100);
  return assembled;
}

export function triggerBlobSave(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
