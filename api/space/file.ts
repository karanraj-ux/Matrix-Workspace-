import crypto from 'node:crypto';
import {
  checkRateLimit,
  isValidDriveId,
  sanitizeFilename,
  verifyPasscode,
} from '../../lib/dropProtocol.js';
import {
  findOrReadSpaceState,
  isSpaceExpired,
  resolveSpaceAccessToken,
  unsealSpaceCapability,
} from '../../lib/spaceProtocol.js';

export default async function handler(req: any, res: any) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown')
      .split(',')[0]
      .trim();
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
    const token = typeof body.token === 'string' ? body.token : '';
    const fileId = typeof body.fileId === 'string' ? body.fileId.trim() : '';
    const passcode = typeof body.passcode === 'string' ? body.passcode : '';

    if (!isValidDriveId(fileId)) {
      return res.status(400).json({ error: 'Invalid file ID' });
    }

    const cap = unsealSpaceCapability(token);
    if (!cap) {
      return res.status(404).json({ error: 'Invalid shared space link.' });
    }
    if (isSpaceExpired(cap)) {
      return res.status(410).json({ error: 'This shared space link has expired.' });
    }

    const tokenKey = crypto.createHash('sha256').update(cap.id).digest('hex').slice(0, 12);
    // Higher limit accommodates chunked 3 MB Range fetches for large files
    if (!checkRateLimit(`space_dl:${ip}:${tokenKey}`, 180, 60_000)) {
      return res.status(429).json({ error: 'Too many downloads. Please retry shortly.' });
    }

    if (!verifyPasscode(passcode, cap.passcodeHash)) {
      return res.status(401).json({ error: 'Incorrect space passcode.' });
    }

    const accessToken = await resolveSpaceAccessToken(cap);
    const { state } = await findOrReadSpaceState(accessToken, cap.folderId, cap.label);
    if (state.revoked) {
      return res.status(410).json({ error: 'This shared space link has been revoked.' });
    }

    // Strict ownership verification: file must belong to this space's folder and not be trashed
    const metaRes = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,name,size,mimeType,parents,trashed`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (!metaRes.ok) {
      return res.status(404).json({ error: 'File not found in this shared space.' });
    }
    const meta = (await metaRes.json()) as {
      id?: string;
      name?: string;
      size?: string;
      parents?: string[];
      trashed?: boolean;
    };
    if (meta.trashed || !Array.isArray(meta.parents) || !meta.parents.includes(cap.folderId)) {
      return res.status(403).json({ error: 'Access denied for this file.' });
    }

    const expectedSize = Number(meta.size || 0);
    if (expectedSize <= 0) {
      return res.status(502).json({ error: 'File in Google Drive is empty (0 bytes).' });
    }

    // Bounded chunked Range download (max 3 MB per response to stay under serverless response caps)
    const MAX_CHUNK_BYTES = 3 * 1024 * 1024;
    const rawStart = body.rangeStart !== undefined ? Number(body.rangeStart) : NaN;
    const rawEnd = body.rangeEnd !== undefined ? Number(body.rangeEnd) : NaN;
    const useRange = Number.isFinite(rawStart) && rawStart >= 0;

    let rangeStart = 0;
    let rangeEnd = expectedSize - 1;
    if (useRange) {
      rangeStart = Math.floor(rawStart);
      if (rangeStart >= expectedSize) {
        return res.status(416).json({ error: 'Requested range past end of file.' });
      }
      const requestedEnd = Number.isFinite(rawEnd) && rawEnd >= rangeStart
        ? Math.floor(rawEnd)
        : rangeStart + MAX_CHUNK_BYTES - 1;
      rangeEnd = Math.min(expectedSize - 1, rangeStart + MAX_CHUNK_BYTES - 1, requestedEnd);
    }

    const safeName = sanitizeFilename(meta.name, 'shared_file.bin').replace(/["\\]/g, '_');
    const driveHeaders: Record<string, string> = {
      Authorization: `Bearer ${accessToken}`,
    };
    if (useRange) {
      driveHeaders.Range = `bytes=${rangeStart}-${rangeEnd}`;
    }

    const mediaRes = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`,
      { headers: driveHeaders }
    );
    if (!mediaRes.ok && mediaRes.status !== 206) {
      return res.status(mediaRes.status).json({ error: 'Could not download file from Google Drive.' });
    }

    const expectedChunkLen = useRange ? rangeEnd - rangeStart + 1 : expectedSize;
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
    res.setHeader('X-Total-Size', String(expectedSize));
    res.setHeader('X-Range-Start', String(rangeStart));
    res.setHeader('X-Range-End', String(rangeEnd));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Access-Control-Expose-Headers', 'X-Total-Size, X-Range-Start, X-Range-End');

    if (useRange) {
      res.status(206);
      res.setHeader('Content-Range', `bytes ${rangeStart}-${rangeEnd}/${expectedSize}`);
      res.setHeader('Content-Length', String(expectedChunkLen));
    } else {
      res.setHeader('Content-Length', String(expectedSize));
    }

    if (mediaRes.body && typeof mediaRes.body.getReader === 'function') {
      const reader = mediaRes.body.getReader();
      let sentBytes = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            sentBytes += value.byteLength;
            res.write(Buffer.from(value));
          }
        }
      } finally {
        reader.releaseLock();
      }
      if (sentBytes === 0 && !res.headersSent) {
        return res.status(502).json({ error: 'File downloaded empty (0 bytes) from Drive.' });
      }
      return res.end();
    }

    const bytes = Buffer.from(await mediaRes.arrayBuffer());
    if (bytes.length === 0) {
      return res.status(502).json({ error: 'File downloaded empty (0 bytes) from Drive.' });
    }
    return res.end(bytes);
  } catch (err: any) {
    if (res.headersSent) {
      return res.end();
    }
    return res.status(500).json({ error: err?.message || 'File download failed' });
  }
}
