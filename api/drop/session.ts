import {
  checkLinkNotRevoked,
  checkRateLimit,
  countLinkUploads,
  createDriveResumableSession,
  ensureSenderSubfolder,
  findBlindDuplicateByDigest,
  hasBlockedExecutableSignature,
  isAllowedCallerOrigin,
  isAllowedFilenameExtension,
  isCapabilityExpired,
  resolveOwnerAccessToken,
  sanitizeFilename,
  sanitizeSenderPrefix,
  unsealCapability,
  uploadTextNoteToDrive,
  verifyPasscode,
  verifyPowSolution,
} from '../../lib/dropProtocol.js';

export default async function handler(req: any, res: any) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
    const {
      token,
      fileName,
      fileSize,
      mimeType,
      headerHex,
      fastFingerprint,
      pow,
      passcode,
      senderName,
      senderNote,
    } = body;

    const cap = unsealCapability(typeof token === 'string' ? token : '');
    if (!cap) {
      return res.status(404).json({ error: 'Invalid or expired drop link.' });
    }

    if (isCapabilityExpired(cap)) {
      return res.status(410).json({ error: 'This drop link has passed its expiry deadline.' });
    }

    // Sliding-window rate limiting per link + caller IP
    const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown')
      .split(',')[0]
      .trim();
    if (!checkRateLimit(`${cap.id}:${ip}`, 30, 60_000)) {
      return res.status(429).json({ error: 'Too many upload requests. Please wait a minute and retry.' });
    }

    // Verify optional passcode before doing Drive lookups
    if (cap.passcodeHash && !verifyPasscode(passcode, cap.passcodeHash)) {
      return res.status(401).json({ error: 'Incorrect passcode for this drop link.' });
    }

    // Verify invisible Proof-of-Work challenge
    if (!verifyPowSolution(cap.id, pow || {})) {
      return res.status(403).json({ error: 'Security check failed. Refresh the page and try again.' });
    }

    // Validate caller Origin so Google locks direct browser PUT CORS to this origin
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    const hostHeader =
      typeof req.headers['x-forwarded-host'] === 'string'
        ? req.headers['x-forwarded-host'].split(',')[0].trim()
        : typeof req.headers.host === 'string'
        ? req.headers.host
        : undefined;
    const safeOrigin = isAllowedCallerOrigin(originHeader, hostHeader);
    if (!safeOrigin) {
      return res.status(400).json({ error: 'Unsupported browser origin for direct upload.' });
    }

    // Reject spoofed executable magic-byte headers or executable MIME hints
    const BLOCKED_MIMES = new Set([
      'application/x-msdownload',
      'application/x-msdos-program',
      'application/x-executable',
      'application/x-dosexec',
      'application/x-sh',
    ]);
    const normalizedMime = typeof mimeType === 'string' ? mimeType.split(';')[0].trim().toLowerCase() : '';
    if (hasBlockedExecutableSignature(headerHex) || BLOCKED_MIMES.has(normalizedMime)) {
      return res.status(400).json({ error: 'Executable binaries are not permitted through this drop link.' });
    }

    // Re-validate allowed file extensions server-side before issuing a Drive session
    if (Array.isArray(cap.allowedExtensions) && cap.allowedExtensions.length > 0) {
      if (!isAllowedFilenameExtension(fileName, cap.allowedExtensions)) {
        const listLabel = cap.allowedExtensions.map(ext => `.${ext}`).join(', ');
        return res.status(400).json({
          error: `Only ${listLabel} files are allowed on this drop link.`,
        });
      }
    }

    const senderPrefix = sanitizeSenderPrefix(senderName);
    if (cap.requireSenderName && !senderPrefix) {
      return res.status(400).json({ error: 'Please enter your name before uploading.' });
    }

    const size = Number(fileSize);
    if (!Number.isFinite(size) || size <= 0) {
      return res.status(400).json({ error: 'Empty or invalid file size.' });
    }
    if (size > cap.maxBytes) {
      return res.status(413).json({ error: 'File exceeds the size limit for this drop link.' });
    }

    const accessToken = await resolveOwnerAccessToken(cap);

    // Check revocation epoch stored in owner's Google Drive appDataFolder
    const isActive = await checkLinkNotRevoked(accessToken, cap.id, cap.epoch);
    if (!isActive) {
      return res.status(410).json({ error: 'This drop link has been revoked by its owner.' });
    }

    // Enforce per-link upload count & total quota directly against Drive (zero external DB)
    if (cap.maxFiles || cap.maxTotalBytes) {
      const usage = await countLinkUploads(accessToken, cap.folderId, cap.id);
      if (cap.maxFiles && usage.count >= cap.maxFiles) {
        return res.status(410).json({
          error: `Upload limit reached (${cap.maxFiles} ${cap.maxFiles === 1 ? 'file' : 'files'} max for this link).`,
        });
      }
      if (cap.maxTotalBytes && usage.totalBytes + Math.floor(size) > cap.maxTotalBytes) {
        return res.status(413).json({
          error: 'This file would exceed the remaining total quota for this drop link.',
        });
      }
    }

    // Blind content-addressed deduplication (respects owner toggle)
    if (cap.blockDuplicates !== false && typeof fastFingerprint === 'string' && fastFingerprint.length >= 16) {
      const dup = await findBlindDuplicateByDigest(accessToken, cap.folderId, fastFingerprint, cap.id);
      if (dup.exists) {
        return res.status(200).json({
          deduplicated: true,
          fileId: dup.fileId,
        });
      }
    }

    const cleanSenderNote =
      typeof senderNote === 'string' ? senderNote.trim().slice(0, 2000) : '';

    // Auto-organize into SenderName - YYYY-MM-DD subfolder when enabled
    let targetFolderId = cap.folderId;
    let subfolderName = '';
    if (cap.autoSubfolder) {
      const sub = await ensureSenderSubfolder(accessToken, cap.folderId, senderPrefix);
      targetFolderId = sub.id;
      subfolderName = sub.name;
    }

    const fileExpiresAt =
      typeof cap.autoTrashHours === 'number' && cap.autoTrashHours > 0
        ? Date.now() + cap.autoTrashHours * 3600_000
        : null;

    // Save optional full sender message alongside the uploaded file (best-effort)
    if (cleanSenderNote && cap.askSenderNote) {
      const header = senderPrefix ? `From: ${senderPrefix.replace(/_/g, ' ')}\n` : '';
      const timeLine = `Sent: ${new Date().toISOString()}\n`;
      const fileLine = `File: ${sanitizeFilename(fileName, 'uploaded_file')}\n\n`;
      await uploadTextNoteToDrive({
        accessToken,
        folderId: targetFolderId,
        title: `${senderPrefix || 'sender'}_message_${Date.now().toString(36)}`,
        content: `${header}${timeLine}${fileLine}${cleanSenderNote}`,
        linkId: cap.id,
        expiresAt: fileExpiresAt,
        senderName: senderPrefix || undefined,
      }).catch(() => {});
    }

    const rawSafeName = sanitizeFilename(fileName, 'uploaded_file');
    const finalName = senderPrefix ? sanitizeFilename(`${senderPrefix}_${rawSafeName}`, rawSafeName) : rawSafeName;
    const safeMime =
      typeof mimeType === 'string' && mimeType.length > 0 && mimeType.length < 120
        ? mimeType
        : 'application/octet-stream';

    const sessionUri = await createDriveResumableSession({
      accessToken,
      folderId: targetFolderId,
      fileName: finalName,
      mimeType: safeMime,
      fileSize: Math.floor(size),
      origin: safeOrigin,
      linkId: cap.id,
      fastFingerprint: typeof fastFingerprint === 'string' ? fastFingerprint : undefined,
      expiresAt: fileExpiresAt,
      senderName: senderPrefix || undefined,
      senderNote: cleanSenderNote || undefined,
    });

    return res.status(200).json({
      deduplicated: false,
      sessionUri,
      sanitizedName: finalName,
      subfolderName: subfolderName || undefined,
    });
  } catch (err: any) {
    const msg = String(err?.message || '');
    const isAuthErr = msg.includes('expired') || msg.includes('revoked') || msg.includes('not configured');
    return res.status(isAuthErr ? 401 : 500).json({
      error: isAuthErr
        ? 'Owner authorization expired. Ask the owner for a fresh link.'
        : msg || 'Failed to initialize upload session',
    });
  }
}
