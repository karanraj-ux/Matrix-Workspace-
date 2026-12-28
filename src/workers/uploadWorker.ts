/// <reference lib="webworker" />

// ---------------------------------------------------------------------------
// Compact pure-JS SHA-256 helper (works synchronously in Web Worker without
// blocking main UI thread, used for fast partial fingerprint + PoW solver)
// ---------------------------------------------------------------------------

async function sha256Hex(data: ArrayBuffer | Uint8Array): Promise<string> {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

async function computeFastFingerprint(file: File): Promise<string> {
  const sampleSize = 64 * 1024; // 64 KB head + mid + tail
  const parts: Uint8Array[] = [];
  const meta = new TextEncoder().encode(`${file.size}:${file.lastModified}:${file.type}:`);
  parts.push(meta);

  if (file.size <= sampleSize * 3) {
    parts.push(new Uint8Array(await file.arrayBuffer()));
  } else {
    const head = new Uint8Array(await file.slice(0, sampleSize).arrayBuffer());
    const midStart = Math.floor(file.size / 2 - sampleSize / 2);
    const mid = new Uint8Array(await file.slice(midStart, midStart + sampleSize).arrayBuffer());
    const tail = new Uint8Array(await file.slice(file.size - sampleSize).arrayBuffer());
    parts.push(head, mid, tail);
  }

  const totalLen = parts.reduce((acc, p) => acc + p.byteLength, 0);
  const combined = new Uint8Array(totalLen);
  let offset = 0;
  for (const p of parts) {
    combined.set(p, offset);
    offset += p.byteLength;
  }
  return sha256Hex(combined);
}

async function readMagicHeaderHex(file: File): Promise<string> {
  const slice = file.slice(0, 16);
  const buf = new Uint8Array(await slice.arrayBuffer());
  return Array.from(buf, b => b.toString(16).padStart(2, '0')).join('');
}

function hasLeadingZeroBits(bytes: Uint8Array, bits: number): boolean {
  const fullBytes = Math.floor(bits / 8);
  const remBits = bits % 8;
  for (let i = 0; i < fullBytes; i++) {
    if (bytes[i] !== 0) return false;
  }
  if (remBits > 0) {
    const mask = 0xff << (8 - remBits);
    if ((bytes[fullBytes] & mask) !== 0) return false;
  }
  return true;
}

async function solvePow(nonce: string, ts: number, difficulty: number): Promise<string> {
  const enc = new TextEncoder();
  const prefix = `${nonce}:${ts}:`;
  for (let i = 0; i < 2_000_000; i++) {
    const candidate = i.toString(36);
    const digest = new Uint8Array(
      await crypto.subtle.digest('SHA-256', enc.encode(prefix + candidate))
    );
    if (hasLeadingZeroBits(digest, difficulty)) {
      return candidate;
    }
  }
  throw new Error('Could not solve admission challenge');
}

// Google Drive requires resumable chunks to be exact multiples of 256 KB
const GRANULARITY = 256 * 1024;
const MIN_CHUNK = 512 * 1024;          // 512 KB on weak mobile connections
const INITIAL_CHUNK = 8 * 1024 * 1024; // 8 MB balanced starting point
const MAX_CHUNK = 128 * 1024 * 1024;   // 128 MB on fast fiber (zero artificial throttle)

function alignTo256KB(bytes: number): number {
  const aligned = Math.floor(bytes / GRANULARITY) * GRANULARITY;
  return Math.max(MIN_CHUNK, Math.min(MAX_CHUNK, aligned));
}

function parseRangeEnd(rangeHeader: string | null): number | null {
  if (!rangeHeader) return null;
  const match = /bytes=0-(\d+)/i.exec(rangeHeader);
  if (!match) return null;
  return parseInt(match[1], 10);
}

interface WorkerCommand {
  type: 'prepare' | 'fingerprint' | 'pow' | 'upload' | 'pause';
  file?: File;
  challenge?: { nonce: string; ts: number; difficulty: number };
  sessionUri?: string;
  startOffset?: number;
  initialChunkBytes?: number;
}

let isPaused = false;
let currentAbort: AbortController | null = null;

async function probeServerOffset(sessionUri: string, totalSize: number): Promise<number | null> {
  try {
    const res = await fetch(sessionUri, {
      method: 'PUT',
      headers: {
        'Content-Range': `bytes */${totalSize}`,
      },
    });
    if (res.status === 200 || res.status === 201) {
      return totalSize;
    }
    if (res.status === 308) {
      const end = parseRangeEnd(res.headers.get('Range') || res.headers.get('range'));
      return end !== null ? end + 1 : 0;
    }
    return null;
  } catch {
    return null;
  }
}

let currentXhr: XMLHttpRequest | null = null;
const MAX_SINGLE_STREAM_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB continuous stream without stop-and-go pauses

function streamPutWithXhr(
  sessionUri: string,
  file: File,
  offset: number,
  totalSize: number,
  onProgress: (loadedBytes: number, speedBps: number, etaSeconds: number | null) => void
): Promise<{ ok: boolean; status: number; fileId?: string; uploadedSize?: number; aborted?: boolean }> {
  return new Promise(resolve => {
    const xhr = new XMLHttpRequest();
    currentXhr = xhr;
    const slice = offset === 0 ? file : file.slice(offset, totalSize);
    const startMs = performance.now();
    let smoothedSpeed = 0;
    let lastLoaded = 0;
    let lastEmitMs = 0;

    xhr.open('PUT', sessionUri, true);
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
    if (offset > 0) {
      xhr.setRequestHeader('Content-Range', `bytes ${offset}-${totalSize - 1}/${totalSize}`);
    }

    xhr.upload.onprogress = ev => {
      if (!ev.lengthComputable && ev.loaded <= 0) return;
      const now = performance.now();
      const loaded = Math.min(totalSize - offset, ev.loaded);
      const absolute = offset + loaded;
      const elapsedSec = Math.max(0.05, (now - startMs) / 1000);
      const avgSpeed = loaded / elapsedSec;
      const instDelta = loaded - lastLoaded;
      if (instDelta > 0 && now - lastEmitMs > 120) {
        const dt = Math.max(0.05, (now - (lastEmitMs || startMs)) / 1000);
        const instSpeed = instDelta / dt;
        smoothedSpeed =
          smoothedSpeed === 0 ? Math.max(avgSpeed, instSpeed * 0.5) : smoothedSpeed * 0.65 + instSpeed * 0.35;
        lastLoaded = loaded;
        lastEmitMs = now;
        const remaining = Math.max(0, totalSize - absolute);
        const eta = smoothedSpeed > 0 ? remaining / smoothedSpeed : null;
        onProgress(absolute, smoothedSpeed, eta);
      } else if (now - lastEmitMs > 150) {
        lastEmitMs = now;
        const remaining = Math.max(0, totalSize - absolute);
        const eta = avgSpeed > 0 ? remaining / avgSpeed : null;
        onProgress(absolute, smoothedSpeed || avgSpeed, eta);
      }
    };

    xhr.onload = () => {
      currentXhr = null;
      let fileId: string | undefined;
      let uploadedSize: number | undefined;
      if (xhr.status === 200 || xhr.status === 201) {
        try {
          const json = JSON.parse(xhr.responseText);
          fileId = json?.id;
          if (json?.size !== undefined && Number.isFinite(Number(json.size))) {
            uploadedSize = Number(json.size);
          }
        } catch {
          // ignore
        }
        resolve({ ok: true, status: xhr.status, fileId, uploadedSize });
      } else {
        resolve({ ok: false, status: xhr.status });
      }
    };

    xhr.onerror = () => {
      currentXhr = null;
      resolve({ ok: false, status: 0 });
    };

    xhr.onabort = () => {
      currentXhr = null;
      resolve({ ok: false, status: 0, aborted: true });
    };

    xhr.send(slice);
  });
}

self.onmessage = async (event: MessageEvent<WorkerCommand>) => {
  const msg = event.data;

  if (msg.type === 'pause') {
    isPaused = true;
    currentAbort?.abort();
    currentXhr?.abort();
    return;
  }

  if (msg.type === 'fingerprint' && msg.file) {
    try {
      self.postMessage({ type: 'stage', stage: 'verifying' });
      const headerHex = await readMagicHeaderHex(msg.file);
      const fingerprint = await computeFastFingerprint(msg.file);
      self.postMessage({
        type: 'fingerprinted',
        headerHex,
        fingerprint,
      });
    } catch (err) {
      self.postMessage({
        type: 'error',
        error: err instanceof Error ? err.message : 'File check failed',
      });
    }
    return;
  }

  if (msg.type === 'pow' && msg.challenge) {
    try {
      self.postMessage({ type: 'stage', stage: 'hashing' });
      const solution = await solvePow(
        msg.challenge.nonce,
        msg.challenge.ts,
        msg.challenge.difficulty
      );
      self.postMessage({
        type: 'pow_solved',
        powSolution: solution,
      });
    } catch (err) {
      self.postMessage({
        type: 'error',
        error: err instanceof Error ? err.message : 'Challenge failed',
      });
    }
    return;
  }

  if (msg.type === 'prepare' && msg.file && msg.challenge) {
    try {
      self.postMessage({ type: 'stage', stage: 'verifying' });
      const headerHex = await readMagicHeaderHex(msg.file);
      const fingerprint = await computeFastFingerprint(msg.file);
      self.postMessage({ type: 'stage', stage: 'hashing' });
      const solution = await solvePow(
        msg.challenge.nonce,
        msg.challenge.ts,
        msg.challenge.difficulty
      );
      self.postMessage({
        type: 'prepared',
        headerHex,
        fingerprint,
        powSolution: solution,
      });
    } catch (err) {
      self.postMessage({
        type: 'error',
        error: err instanceof Error ? err.message : 'Preparation failed',
      });
    }
    return;
  }

  if (msg.type === 'upload' && msg.file && msg.sessionUri) {
    isPaused = false;
    const file = msg.file;
    const sessionUri = msg.sessionUri;
    const totalSize = file.size;
    let offset = Math.max(0, msg.startOffset || 0);
    let chunkSize = msg.initialChunkBytes ? alignTo256KB(msg.initialChunkBytes) : INITIAL_CHUNK;
    let retries = 0;

    // Reconcile server offset if resuming an existing session
    if (offset > 0) {
      const serverOffset = await probeServerOffset(sessionUri, totalSize);
      if (serverOffset === totalSize) {
        self.postMessage({
          type: 'completed',
          uploadedBytes: totalSize,
          fileId: undefined,
        });
        return;
      }
      if (serverOffset !== null) {
        offset = serverOffset;
      }
    }

    const startedAt = performance.now();
    let smoothedSpeed = 0;

    // Zero-Pause Continuous Stream path (eliminates stop-and-go chunk latency stalls)
    if (totalSize - offset <= MAX_SINGLE_STREAM_BYTES) {
      const streamRes = await streamPutWithXhr(
        sessionUri,
        file,
        offset,
        totalSize,
        (absoluteBytes, spd, eta) => {
          smoothedSpeed = spd;
          self.postMessage({
            type: 'progress',
            uploadedBytes: absoluteBytes,
            speedBps: spd,
            chunkBytes: totalSize,
            etaSeconds: eta,
          });
        }
      );

      if (streamRes.ok) {
        const totalElapsed = Math.max(0.05, (performance.now() - startedAt) / 1000);
        const avgFinalSpeed = (totalSize - offset) / totalElapsed;
        self.postMessage({
          type: 'completed',
          uploadedBytes: totalSize,
          speedBps: avgFinalSpeed,
          chunkBytes: totalSize,
          fileId: streamRes.fileId,
          uploadedSize: streamRes.uploadedSize,
        });
        return;
      }

      if (streamRes.status === 404 || streamRes.status === 410) {
        self.postMessage({
          type: 'session_expired',
          error: 'Upload session expired. Starting a fresh session.',
        });
        return;
      }

      // On pause or transient drop, query Google Drive's exact byte offset and resume seamlessly
      const serverOffset = await probeServerOffset(sessionUri, totalSize);
      if (serverOffset === totalSize) {
        const totalElapsed = Math.max(0.05, (performance.now() - startedAt) / 1000);
        self.postMessage({
          type: 'completed',
          uploadedBytes: totalSize,
          speedBps: (totalSize - offset) / totalElapsed,
          chunkBytes: totalSize,
        });
        return;
      }
      if (serverOffset !== null) {
        offset = serverOffset;
      }
      if (isPaused || streamRes.aborted) {
        self.postMessage({ type: 'paused', uploadedBytes: offset, chunkBytes: chunkSize });
        return;
      }
      // Otherwise fall straight through into resilient adaptive chunking loop below
    }

    while (offset < totalSize) {
      if (isPaused) {
        self.postMessage({ type: 'paused', uploadedBytes: offset, chunkBytes: chunkSize });
        return;
      }

      const end = Math.min(totalSize, offset + chunkSize);
      const slice = file.slice(offset, end);
      const chunkLen = end - offset;
      const chunkStart = performance.now();
      currentAbort = new AbortController();

      try {
        const res = await fetch(sessionUri, {
          method: 'PUT',
          headers: {
            'Content-Range': `bytes ${offset}-${end - 1}/${totalSize}`,
            'Content-Type': file.type || 'application/octet-stream',
          },
          body: slice,
          signal: currentAbort.signal,
        });

        const elapsedSec = Math.max(0.05, (performance.now() - chunkStart) / 1000);
        const instantSpeed = chunkLen / elapsedSec;
        smoothedSpeed = smoothedSpeed === 0 ? instantSpeed : smoothedSpeed * 0.65 + instantSpeed * 0.35;

        if (res.status === 200 || res.status === 201) {
          let fileId: string | undefined;
          let uploadedSize: number | undefined;
          try {
            const json = await res.json();
            fileId = json?.id;
            if (json?.size !== undefined && Number.isFinite(Number(json.size))) {
              uploadedSize = Number(json.size);
            }
          } catch {
            // ignore
          }
          self.postMessage({
            type: 'completed',
            uploadedBytes: totalSize,
            speedBps: smoothedSpeed,
            chunkBytes: chunkSize,
            fileId,
            uploadedSize,
          });
          return;
        }

        if (res.status === 308) {
          retries = 0;
          const rangeEnd = parseRangeEnd(res.headers.get('Range') || res.headers.get('range'));
          offset = rangeEnd !== null ? rangeEnd + 1 : end;

          // Throughput-targeting auto-scaler: aim for ~2.5s per HTTP request
          // (fast fiber jumps quickly to 32-128 MB, weak mobile settles to 512 KB-4 MB)
          const idealChunk = alignTo256KB(smoothedSpeed * 2.5);
          if (idealChunk > chunkSize) {
            // Ramp up aggressively up to 2x per clean chunk
            chunkSize = alignTo256KB(Math.min(idealChunk, chunkSize * 2));
          } else if (elapsedSec > 6 && idealChunk < chunkSize) {
            // Trim gracefully on slower links to avoid expensive retries
            chunkSize = alignTo256KB(Math.max(MIN_CHUNK, idealChunk));
          }

          const remaining = Math.max(0, totalSize - offset);
          const etaSeconds = smoothedSpeed > 0 ? remaining / smoothedSpeed : null;
          self.postMessage({
            type: 'progress',
            uploadedBytes: offset,
            speedBps: smoothedSpeed,
            chunkBytes: chunkSize,
            etaSeconds,
          });
          continue;
        }

        // Session expired / invalid
        if (res.status === 404 || res.status === 410) {
          self.postMessage({
            type: 'session_expired',
            error: 'Upload session expired. Starting a fresh session.',
          });
          return;
        }

        // Transient server/rate limit errors — multiplicative backoff
        if (res.status === 429 || res.status >= 500) {
          throw new Error(`Temporary Google Drive status (${res.status})`);
        }

        const errText = await res.text().catch(() => '');
        self.postMessage({
          type: 'error',
          error: `Upload rejected (${res.status}): ${errText.slice(0, 140)}`,
        });
        return;
      } catch (err) {
        if (isPaused) {
          self.postMessage({ type: 'paused', uploadedBytes: offset, chunkBytes: chunkSize });
          return;
        }
        retries += 1;
        if (retries > 6) {
          self.postMessage({
            type: 'error',
            error: err instanceof Error ? err.message : 'Network interrupted after retries',
            uploadedBytes: offset,
          });
          return;
        }

        // AIMD multiplicative decrease on failure + exponential jitter backoff
        chunkSize = alignTo256KB(chunkSize / 2);
        const backoffMs = Math.min(12_000, 500 * Math.pow(2, retries - 1) + Math.random() * 400);
        await new Promise(r => setTimeout(r, backoffMs));

        // Reconcile authoritative byte offset from Google Drive
        const serverOffset = await probeServerOffset(sessionUri, totalSize);
        if (serverOffset === totalSize) {
          const totalElapsed = Math.max(0.1, (performance.now() - startedAt) / 1000);
          self.postMessage({
            type: 'completed',
            uploadedBytes: totalSize,
            speedBps: totalSize / totalElapsed,
            chunkBytes: chunkSize,
          });
          return;
        }
        if (serverOffset !== null) {
          offset = serverOffset;
        }

        self.postMessage({
          type: 'progress',
          uploadedBytes: offset,
          speedBps: smoothedSpeed,
          chunkBytes: chunkSize,
          etaSeconds: null,
        });
      }
    }
  }
};
