// Smart Upload Brain — picks the fastest safe Google Drive upload strategy
// based on file size and live browser network hints.

export const CHUNK_GRANULARITY = 256 * 1024;           // Google Drive strict 256 KiB rule
export const MIN_CHUNK_BYTES = 512 * 1024;             // 512 KiB minimum on weak mobile links
export const MAX_CHUNK_BYTES = 128 * 1024 * 1024;      // 128 MiB max on fast fiber
export const SMART_MULTIPART_THRESHOLD = 10 * 1024 * 1024; // < 10 MB skips resumable init overhead
export const PARALLEL_FILE_CONCURRENCY = 3;            // Google allows parallel files, not parallel chunks of 1 file

interface NetworkInfoLike {
  effectiveType?: string;
  downlink?: number; // Mbps estimate
  saveData?: boolean;
}

export function alignChunkTo256KB(bytes: number): number {
  const aligned = Math.floor(bytes / CHUNK_GRANULARITY) * CHUNK_GRANULARITY;
  return Math.max(MIN_CHUNK_BYTES, Math.min(MAX_CHUNK_BYTES, aligned));
}

export function shouldUseDirectMultipart(fileSize: number): boolean {
  return fileSize > 0 && fileSize < SMART_MULTIPART_THRESHOLD;
}

export function chooseInitialChunkBytes(fileSize?: number): number {
  const nav = typeof navigator !== 'undefined' ? (navigator as Navigator & { connection?: NetworkInfoLike }) : null;
  const conn = nav?.connection;

  let chosen = 16 * 1024 * 1024; // 16 MB balanced default (faster than 8 MB on modern broadband)

  if (conn?.saveData || conn?.effectiveType === '2g' || conn?.effectiveType === 'slow-2g') {
    chosen = 1 * 1024 * 1024;
  } else if (conn?.effectiveType === '3g') {
    chosen = 4 * 1024 * 1024;
  } else if (typeof conn?.downlink === 'number' && conn.downlink > 0) {
    // Target ~2.5s worth of throughput in bytes (downlink is Mbps -> bytes/sec = Mbps * 125_000)
    const targetBytes = conn.downlink * 125_000 * 2.5;
    if (conn.downlink >= 80) {
      chosen = Math.max(32 * 1024 * 1024, targetBytes);
    } else if (conn.downlink >= 25) {
      chosen = Math.max(16 * 1024 * 1024, targetBytes);
    } else {
      chosen = targetBytes;
    }
  }

  // Never allocate a chunk bigger than the file itself when rounded up
  if (fileSize && fileSize > 0 && fileSize < chosen) {
    return alignChunkTo256KB(Math.max(MIN_CHUNK_BYTES, fileSize));
  }

  return alignChunkTo256KB(chosen);
}
