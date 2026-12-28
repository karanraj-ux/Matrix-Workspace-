import crypto from 'node:crypto';
import {
  checkRateLimit,
  isAllowedCallerOrigin,
  isValidDriveId,
  sanitizeFilename,
  verifyPasscode,
} from '../../lib/dropProtocol.js';
import {
  classifySpaceText,
  compareHlcTs,
  findOrReadSpaceState,
  getSpaceStateModifiedTime,
  isSpaceExpired,
  resolveSpaceAccessToken,
  unsealSpaceCapability,
  writeSpaceState,
  type HlcTs,
  type SpaceClipEntry,
  type SpaceFileEntry,
} from '../../lib/spaceProtocol.js';

const MAX_SPACE_HISTORY = 40;
const MAX_SPACE_ITEMS = 60;
const MAX_SPACE_FILES = 50;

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
    const action = typeof body.action === 'string' ? body.action : 'read';
    const passcode = typeof body.passcode === 'string' ? body.passcode : '';
    const actorLabel = sanitizeFilename(body.actorLabel || 'Guest', 'Guest').slice(0, 40);

    const cap = unsealSpaceCapability(token);
    if (!cap) {
      return res.status(404).json({ error: 'This shared space link is invalid or expired.' });
    }
    if (isSpaceExpired(cap)) {
      return res.status(410).json({ error: 'This shared space link has expired.' });
    }

    const tokenKey = crypto.createHash('sha256').update(cap.id).digest('hex').slice(0, 12);
    if (!checkRateLimit(`space:${ip}:${tokenKey}`, 60, 60_000)) {
      res.setHeader('Retry-After', '30');
      return res.status(429).json({ error: 'Too many requests. Please wait a moment.' });
    }

    const role: 'edit' | 'view' = cap.role === 'view' ? 'view' : 'edit';

    // Public-safe metadata probe before passcode entry
    if (action === 'meta') {
      return res.status(200).json({
        id: cap.id,
        label: cap.label,
        role,
        requiresPasscode: Boolean(cap.passcodeHash),
        expiresAt: cap.expiresAt ?? null,
        maxBytes: cap.maxBytes,
        isOfflineCapable: cap.credType === 'refresh',
      });
    }

    // Owner revocation check (requires valid owner Google access token with access to cap.folderId)
    if (action === 'revoke') {
      const ownerAccessToken = typeof body.accessToken === 'string' ? body.accessToken : '';
      if (!ownerAccessToken || ownerAccessToken.length < 20) {
        return res.status(401).json({ error: 'Owner sign-in is required to revoke this space.' });
      }
      const verifyRes = await fetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(cap.folderId)}?fields=id,capabilities(canEdit)`,
        { headers: { Authorization: `Bearer ${ownerAccessToken}` } }
      );
      if (!verifyRes.ok) {
        return res.status(403).json({ error: 'Only the space owner can revoke this link.' });
      }
      const found = await findOrReadSpaceState(ownerAccessToken, cap.folderId, cap.label);
      found.state.revoked = true;
      await writeSpaceState(ownerAccessToken, cap.folderId, found.fileId, found.state);
      return res.status(200).json({ revoked: true });
    }

    // Verify passcode for every read/write/upload action
    if (!verifyPasscode(passcode, cap.passcodeHash)) {
      if (!checkRateLimit(`space_pw:${ip}:${tokenKey}`, 10, 60_000)) {
        return res.status(429).json({ error: 'Too many passcode attempts. Wait a minute and retry.' });
      }
      return res.status(401).json({ error: 'Incorrect space passcode.' });
    }

    const isMutating = action === 'write' || action === 'upload_session' || action === 'register_file';
    if (isMutating && role === 'view') {
      return res.status(403).json({ error: 'This shared space link is view-only.' });
    }

    const accessToken = await resolveSpaceAccessToken(cap);

    // Lightweight metadata-only smart poll before downloading the full JSON document
    if (action === 'read') {
      const sinceRaw = Number(body.sinceUpdatedAt || 0);
      if (Number.isFinite(sinceRaw) && sinceRaw > 0) {
        const probe = await getSpaceStateModifiedTime(accessToken, cap.folderId);
        if (probe.modifiedMs > 0 && probe.modifiedMs <= sinceRaw) {
          return res.status(200).json({
            unchanged: true,
            id: cap.id,
            role,
            updatedAt: sinceRaw,
          });
        }
      }
    }

    const { fileId, state } = await findOrReadSpaceState(accessToken, cap.folderId, cap.label);
    if (state.revoked) {
      return res.status(410).json({ error: 'This shared space link has been revoked by its owner.' });
    }

    if (action === 'read') {
      return res.status(200).json({
        id: cap.id,
        label: state.label || cap.label,
        role,
        liveText: state.liveText || '',
        liveHlc: state.liveHlc,
        liveUpdatedBy: state.liveUpdatedBy || '',
        items: Object.values(state.items || {})
          .filter(i => i && !i.deleted)
          .sort((a, b) => compareHlcTs(b.hlc, a.hlc)),
        history: Object.values(state.history || {})
          .filter(h => h && !h.deleted)
          .sort((a, b) => compareHlcTs(b.hlc, a.hlc)),
        files: Object.values(state.files || {})
          .filter(f => f && !f.deleted)
          .sort((a, b) => compareHlcTs(b.hlc, a.hlc)),
        maxBytes: cap.maxBytes,
        updatedAt: Date.now(),
      });
    }

    if (action === 'write') {
      const now = Date.now();
      const nextWall = Math.max(now, (state.liveHlc?.wall || 0));
      const nextLogical =
        nextWall === (state.liveHlc?.wall || 0) ? (state.liveHlc?.logical || 0) + 1 : 0;
      const serverHlc: HlcTs = {
        wall: nextWall,
        logical: nextLogical,
        deviceId: 'space_' + crypto.randomBytes(3).toString('hex'),
      };

      if (typeof body.liveText === 'string') {
        const clippedText = body.liveText.slice(0, 200_000);
        state.liveText = clippedText;
        state.liveHlc = serverHlc;
        state.liveUpdatedBy = actorLabel;

        if (body.recordHistory && clippedText.trim()) {
          const id = 'sh_' + now.toString(36) + '_' + crypto.randomBytes(3).toString('hex');
          state.history[id] = {
            id,
            content: clippedText,
            kind: classifySpaceText(clippedText),
            pinned: false,
            deleted: false,
            deviceId: serverHlc.deviceId,
            deviceLabel: actorLabel,
            hlc: serverHlc,
            createdAt: now,
          };
          const sortedHist = Object.values(state.history)
            .filter(h => h && !h.deleted)
            .sort((a, b) => compareHlcTs(b.hlc, a.hlc))
            .slice(0, MAX_SPACE_HISTORY);
          state.history = Object.fromEntries(sortedHist.map(h => [h.id, h]));
        }
      }

      if (typeof body.pinText === 'string' && body.pinText.trim()) {
        const pinContent = body.pinText.slice(0, 100_000);
        const id = 'si_' + now.toString(36) + '_' + crypto.randomBytes(3).toString('hex');
        const entry: SpaceClipEntry = {
          id,
          content: pinContent,
          kind: classifySpaceText(pinContent),
          pinned: true,
          deleted: false,
          deviceId: serverHlc.deviceId,
          deviceLabel: actorLabel,
          hlc: serverHlc,
          createdAt: now,
        };
        state.items[id] = entry;
        const sortedItems = Object.values(state.items)
          .filter(i => i && !i.deleted)
          .sort((a, b) => compareHlcTs(b.hlc, a.hlc))
          .slice(0, MAX_SPACE_ITEMS);
        state.items = Object.fromEntries(sortedItems.map(i => [i.id, i]));
      }

      if (typeof body.deleteItemId === 'string' && state.items[body.deleteItemId]) {
        state.items[body.deleteItemId] = {
          ...state.items[body.deleteItemId],
          deleted: true,
          content: '',
          hlc: serverHlc,
        };
      }

      if (typeof body.deleteFileId === 'string' && state.files[body.deleteFileId]) {
        const target = state.files[body.deleteFileId];
        if (target.driveFileId && isValidDriveId(target.driveFileId)) {
          await fetch(
            `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(target.driveFileId)}`,
            {
              method: 'PATCH',
              headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({ trashed: true }),
            }
          ).catch(() => {});
        }
        state.files[body.deleteFileId] = {
          ...target,
          deleted: true,
          size: 0,
          hlc: serverHlc,
        };
      }

      await writeSpaceState(accessToken, cap.folderId, fileId, state);
      return res.status(200).json({
        ok: true,
        id: cap.id,
        label: state.label || cap.label,
        liveText: state.liveText || '',
        liveHlc: state.liveHlc,
        liveUpdatedBy: state.liveUpdatedBy || '',
        items: Object.values(state.items || {})
          .filter(i => i && !i.deleted)
          .sort((a, b) => compareHlcTs(b.hlc, a.hlc)),
        history: Object.values(state.history || {})
          .filter(h => h && !h.deleted)
          .sort((a, b) => compareHlcTs(b.hlc, a.hlc)),
        files: Object.values(state.files || {})
          .filter(f => f && !f.deleted)
          .sort((a, b) => compareHlcTs(b.hlc, a.hlc)),
        maxBytes: cap.maxBytes,
        updatedAt: Date.now(),
      });
    }

    if (action === 'upload_session') {
      const fileName = sanitizeFilename(body.fileName, 'shared_file.bin');
      const fileSize = Number(body.fileSize || 0);
      const mimeType =
        typeof body.mimeType === 'string' && body.mimeType.length < 120
          ? body.mimeType
          : 'application/octet-stream';
      if (!Number.isFinite(fileSize) || fileSize <= 0 || fileSize > cap.maxBytes) {
        return res.status(400).json({ error: 'Invalid or oversized file.' });
      }
      const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
      const hostHeader =
        typeof req.headers['x-forwarded-host'] === 'string'
          ? req.headers['x-forwarded-host'].split(',')[0].trim()
          : typeof req.headers.host === 'string'
          ? req.headers.host
          : undefined;
      const safeOrigin = isAllowedCallerOrigin(originHeader, hostHeader);
      const initHeaders: Record<string, string> = {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': mimeType,
        'X-Upload-Content-Length': String(Math.floor(fileSize)),
      };
      if (safeOrigin) initHeaders.Origin = safeOrigin;

      const initRes = await fetch(
        'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,size',
        {
          method: 'POST',
          headers: initHeaders,
          body: JSON.stringify({
            name: fileName,
            parents: [cap.folderId],
            mimeType,
            appProperties: { ds_source: 'shared_space_file', ds_space_id: cap.id },
          }),
        }
      );
      if (!initRes.ok) {
        return res.status(502).json({ error: `Could not start file upload (${initRes.status})` });
      }
      const sessionUri = initRes.headers.get('location') || initRes.headers.get('Location');
      if (!sessionUri) {
        return res.status(502).json({ error: 'Drive did not return upload session URI' });
      }
      return res.status(200).json({ sessionUri });
    }

    if (action === 'register_file') {
      const driveFileId = typeof body.driveFileId === 'string' ? body.driveFileId.trim() : '';
      if (!isValidDriveId(driveFileId)) {
        return res.status(400).json({ error: 'Invalid file ID' });
      }
      // Verify file genuinely lives inside this space's folder and is non-empty
      const metaRes = await fetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveFileId)}?fields=id,name,size,mimeType,parents,trashed`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );
      if (!metaRes.ok) {
        return res.status(404).json({ error: 'Uploaded file could not be verified in Google Drive.' });
      }
      const fMeta = (await metaRes.json()) as {
        id?: string;
        name?: string;
        size?: string;
        mimeType?: string;
        parents?: string[];
        trashed?: boolean;
      };
      if (fMeta.trashed || !Array.isArray(fMeta.parents) || !fMeta.parents.includes(cap.folderId)) {
        return res.status(403).json({ error: 'File does not belong to this shared space.' });
      }
      const verifiedSize = Number(fMeta.size || 0);
      if (!Number.isFinite(verifiedSize) || verifiedSize <= 0) {
        return res.status(400).json({ error: 'Uploaded file is empty (0 bytes).' });
      }

      const now = Date.now();
      const serverHlc: HlcTs = {
        wall: Math.max(now, state.liveHlc?.wall || 0),
        logical: (state.liveHlc?.logical || 0) + 1,
        deviceId: 'space_' + crypto.randomBytes(3).toString('hex'),
      };
      const entryId = 'sf_' + now.toString(36) + '_' + crypto.randomBytes(3).toString('hex');
      const record: SpaceFileEntry = {
        id: entryId,
        driveFileId,
        name: sanitizeFilename(fMeta.name || body.name, 'shared_file.bin'),
        size: verifiedSize,
        mimeType: fMeta.mimeType || 'application/octet-stream',
        uploadedBy: actorLabel,
        createdAt: now,
        deleted: false,
        hlc: serverHlc,
      };
      state.files[entryId] = record;
      const keptFiles = Object.values(state.files)
        .filter(f => f && !f.deleted)
        .sort((a, b) => compareHlcTs(b.hlc, a.hlc))
        .slice(0, MAX_SPACE_FILES);
      state.files = Object.fromEntries(keptFiles.map(f => [f.id, f]));
      await writeSpaceState(accessToken, cap.folderId, fileId, state);
      return res.status(200).json({ ok: true, file: record });
    }

    return res.status(400).json({ error: 'Unknown space action' });
  } catch (err: any) {
    const msg = String(err?.message || 'Shared space sync failed');
    if (msg.includes('expired') || msg.includes('revoked')) {
      return res.status(401).json({ error: 'Space owner session expired. Ask the owner for a fresh link.' });
    }
    return res.status(500).json({ error: msg });
  }
}
