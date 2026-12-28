import crypto from 'node:crypto';
import {
  hashPasscode,
  isOfflineOAuthConfigured,
  isPersistentKeyConfigured,
  isValidDriveId,
  normalizeAllowedExtensions,
  sanitizeFilename,
  sanitizeInstructions,
  sanitizeThankYouMessage,
  sealCapability,
} from '../../lib/dropProtocol.js';

export default async function handler(req: any, res: any) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
    const {
      accessToken,
      refreshToken,
      folderId,
      folderName,
      label,
      maxBytes,
      allowText,
      ownerEmail,
      expiresAt,
      passcode,
      maxFiles,
      maxTotalBytes,
      blockDuplicates,
      requireSenderName,
      autoSubfolder,
      askSenderNote,
      autoTrashHours,
      allowedExtensions,
      thankYouMessage,
      instructions,
    } = body;

    if (!isValidDriveId(folderId)) {
      return res.status(400).json({ error: 'Invalid Google Drive folder ID' });
    }
    if (typeof accessToken !== 'string' || accessToken.length < 20) {
      return res.status(400).json({ error: 'Missing valid Google access token' });
    }

    // Verify caller owns/can access the target folder before minting a capability
    const verifyRes = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(folderId)}?fields=id,name,mimeType,trashed`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (!verifyRes.ok) {
      return res.status(403).json({ error: 'Could not verify access to that Drive folder' });
    }
    const folderMeta = (await verifyRes.json()) as {
      id: string;
      name?: string;
      mimeType?: string;
      trashed?: boolean;
    };
    if (folderMeta.trashed || folderMeta.mimeType !== 'application/vnd.google-apps.folder') {
      return res.status(400).json({ error: 'Selected item is not an active Drive folder' });
    }

    const useOffline =
      typeof refreshToken === 'string' && refreshToken.length > 20 && isOfflineOAuthConfigured();

    const parsedMax = Number(maxBytes);
    const safeMaxBytes =
      Number.isFinite(parsedMax) && parsedMax > 0
        ? Math.min(50 * 1024 * 1024 * 1024, Math.max(1 * 1024 * 1024, Math.floor(parsedMax)))
        : 10 * 1024 * 1024 * 1024;

    let safeExpiresAt: number | null = null;
    if (expiresAt !== undefined && expiresAt !== null && expiresAt !== '') {
      const parsedExp = Number(expiresAt);
      if (!Number.isFinite(parsedExp) || parsedExp <= Date.now() + 60_000) {
        return res.status(400).json({ error: 'Expiry time must be at least 1 minute in the future.' });
      }
      safeExpiresAt = Math.floor(parsedExp);
    }

    let safeMaxFiles: number | null = null;
    if (maxFiles !== undefined && maxFiles !== null && maxFiles !== '') {
      const parsedCount = Number(maxFiles);
      if (Number.isFinite(parsedCount) && parsedCount > 0) {
        safeMaxFiles = Math.min(500, Math.floor(parsedCount));
      }
    }

    let safeMaxTotalBytes: number | null = null;
    if (maxTotalBytes !== undefined && maxTotalBytes !== null && maxTotalBytes !== '') {
      const parsedTotal = Number(maxTotalBytes);
      if (Number.isFinite(parsedTotal) && parsedTotal > 0) {
        safeMaxTotalBytes = Math.min(500 * 1024 * 1024 * 1024, Math.floor(parsedTotal));
      }
    }

    const trimmedPasscode = typeof passcode === 'string' ? passcode.trim() : '';
    if (trimmedPasscode && trimmedPasscode.length < 4) {
      return res.status(400).json({ error: 'Passcode must be at least 4 characters.' });
    }
    const passcodeHash = trimmedPasscode ? hashPasscode(trimmedPasscode.slice(0, 64)) : undefined;

    const safeBlockDuplicates = blockDuplicates !== false;
    const safeRequireSenderName = Boolean(requireSenderName);
    const safeAutoSubfolder = Boolean(autoSubfolder);
    const safeAskSenderNote = Boolean(askSenderNote);

    let safeAutoTrashHours: number | null = null;
    if (autoTrashHours !== undefined && autoTrashHours !== null && autoTrashHours !== '') {
      const parsedHours = Number(autoTrashHours);
      if (Number.isFinite(parsedHours) && parsedHours >= 1 && parsedHours <= 8760) {
        safeAutoTrashHours = Math.floor(parsedHours);
      }
    }

    const safeAllowedExtensions = normalizeAllowedExtensions(allowedExtensions);
    const safeThankYouMessage = sanitizeThankYouMessage(thankYouMessage);
    const safeInstructions = sanitizeInstructions(instructions);

    const id = 'dl_' + crypto.randomBytes(8).toString('hex');
    const cleanLabel = sanitizeFilename(label || folderMeta.name || 'Blind Drop', 'Blind Drop').slice(0, 80);
    const cleanFolderName = sanitizeFilename(folderName || folderMeta.name || 'Drive Folder', 'Drive Folder').slice(0, 80);

    const token = sealCapability({
      v: 1,
      id,
      label: cleanLabel,
      folderId: folderMeta.id,
      folderName: cleanFolderName,
      maxBytes: safeMaxBytes,
      allowText: Boolean(allowText),
      epoch: 1,
      createdAt: Date.now(),
      credType: useOffline ? 'refresh' : 'access',
      cred: useOffline ? refreshToken : accessToken,
      ownerEmail: typeof ownerEmail === 'string' ? ownerEmail.slice(0, 120) : undefined,
      expiresAt: safeExpiresAt,
      passcodeHash,
      maxFiles: safeMaxFiles,
      maxTotalBytes: safeMaxTotalBytes,
      blockDuplicates: safeBlockDuplicates,
      requireSenderName: safeRequireSenderName,
      autoSubfolder: safeAutoSubfolder,
      askSenderNote: safeAskSenderNote,
      autoTrashHours: safeAutoTrashHours,
      allowedExtensions: safeAllowedExtensions.length > 0 ? safeAllowedExtensions : undefined,
      thankYouMessage: safeThankYouMessage || undefined,
      instructions: safeInstructions || undefined,
    });

    return res.status(200).json({
      id,
      token,
      folderId: folderMeta.id,
      folderName: folderMeta.name || cleanFolderName,
      label: cleanLabel,
      maxBytes: safeMaxBytes,
      allowText: Boolean(allowText),
      revocationEpoch: 1,
      isOfflineCapable: useOffline,
      isPersistentServerKey: isPersistentKeyConfigured(),
      expiresAt: safeExpiresAt,
      hasPasscode: Boolean(passcodeHash),
      maxFiles: safeMaxFiles,
      maxTotalBytes: safeMaxTotalBytes,
      blockDuplicates: safeBlockDuplicates,
      requireSenderName: safeRequireSenderName,
      autoSubfolder: safeAutoSubfolder,
      askSenderNote: safeAskSenderNote,
      autoTrashHours: safeAutoTrashHours,
      allowedExtensions: safeAllowedExtensions,
      thankYouMessage: safeThankYouMessage,
      instructions: safeInstructions,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Failed to create drop link' });
  }
}
