import crypto from 'node:crypto';
import {
  hashPasscode,
  isOfflineOAuthConfigured,
  isPersistentKeyConfigured,
  isValidDriveId,
  sanitizeFilename,
} from '../../lib/dropProtocol.js';
import {
  createEmptySpaceState,
  sealSpaceCapability,
  writeSpaceState,
} from '../../lib/spaceProtocol.js';

export default async function handler(req: any, res: any) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
    const {
      accessToken,
      refreshToken,
      label,
      folderId: requestedFolderId,
      passcode,
      expiresAt,
      ownerEmail,
      maxBytes,
      role: requestedRole,
    } = body;

    if (typeof accessToken !== 'string' || accessToken.length < 20) {
      return res.status(400).json({ error: 'Missing valid Google access token' });
    }

    const cleanLabel = sanitizeFilename(label || 'Team Space', 'Team Space').slice(0, 80);
    const trimmedPasscode = typeof passcode === 'string' ? passcode.trim() : '';
    if (trimmedPasscode && trimmedPasscode.length < 4) {
      return res.status(400).json({ error: 'Passcode must be at least 4 characters.' });
    }
    const passcodeHash = trimmedPasscode ? hashPasscode(trimmedPasscode.slice(0, 64)) : undefined;

    let safeExpiresAt: number | null = null;
    if (expiresAt !== undefined && expiresAt !== null && expiresAt !== '') {
      const parsedExp = Number(expiresAt);
      if (!Number.isFinite(parsedExp) || parsedExp <= Date.now() + 60_000) {
        return res.status(400).json({ error: 'Expiry time must be in the future.' });
      }
      safeExpiresAt = Math.floor(parsedExp);
    }

    let folderId = '';
    if (requestedFolderId && isValidDriveId(requestedFolderId)) {
      const verifyRes = await fetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(requestedFolderId)}?fields=id,mimeType,trashed`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );
      if (!verifyRes.ok) {
        return res.status(403).json({ error: 'Could not access that Google Drive folder' });
      }
      const meta = (await verifyRes.json()) as { id?: string; mimeType?: string; trashed?: boolean };
      if (meta.trashed || meta.mimeType !== 'application/vnd.google-apps.folder' || !meta.id) {
        return res.status(400).json({ error: 'Selected item is not an active Drive folder' });
      }
      folderId = meta.id;
    } else {
      const createRes = await fetch('https://www.googleapis.com/drive/v3/files?fields=id,name', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: `DriveShield Space - ${cleanLabel}`.slice(0, 90),
          mimeType: 'application/vnd.google-apps.folder',
          appProperties: { ds_source: 'shared_space_folder' },
        }),
      });
      if (!createRes.ok) {
        return res.status(502).json({ error: `Could not create Drive folder (${createRes.status})` });
      }
      const created = (await createRes.json()) as { id?: string };
      if (!created.id) return res.status(502).json({ error: 'Drive did not return folder ID' });
      folderId = created.id;
    }

    // Seed initial room state file in the dedicated Drive folder (never touches appDataFolder)
    await writeSpaceState(accessToken, folderId, null, createEmptySpaceState(cleanLabel));

    const useOffline =
      typeof refreshToken === 'string' && refreshToken.length > 20 && isOfflineOAuthConfigured();
    const parsedMax = Number(maxBytes);
    const safeMaxBytes =
      Number.isFinite(parsedMax) && parsedMax > 0
        ? Math.min(5 * 1024 * 1024 * 1024, Math.max(10 * 1024 * 1024, Math.floor(parsedMax)))
        : 250 * 1024 * 1024;

    const safeRole: 'edit' | 'view' = requestedRole === 'view' ? 'view' : 'edit';
    const id = 'sp_' + crypto.randomBytes(8).toString('hex');
    const token = sealSpaceCapability({
      v: 1,
      id,
      label: cleanLabel,
      folderId,
      createdAt: Date.now(),
      credType: useOffline ? 'refresh' : 'access',
      cred: useOffline ? refreshToken : accessToken,
      ownerEmail: typeof ownerEmail === 'string' ? ownerEmail.slice(0, 120) : undefined,
      expiresAt: safeExpiresAt,
      passcodeHash,
      maxBytes: safeMaxBytes,
      role: safeRole,
    });

    return res.status(200).json({
      id,
      label: cleanLabel,
      folderId,
      token,
      role: safeRole,
      hasPasscode: Boolean(passcodeHash),
      expiresAt: safeExpiresAt,
      isOfflineCapable: useOffline,
      isPersistentServerKey: isPersistentKeyConfigured(),
    });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Failed to create shared space' });
  }
}
