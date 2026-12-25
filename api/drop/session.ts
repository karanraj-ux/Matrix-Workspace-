import {
  checkLinkNotRevoked,
  checkRateLimit,
  createDriveResumableSession,
  findBlindDuplicateByDigest,
  hasBlockedExecutableSignature,
  isAllowedCallerOrigin,
  resolveOwnerAccessToken,
  sanitizeFilename,
  unsealCapability,
  verifyPowSolution,
} from '../../lib/dropProtocol.js';

export default async function handler(req: any, res: any) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
    const { token, fileName, fileSize, mimeType, headerHex, fastFingerprint, pow } = body;

    const cap = unsealCapability(typeof token === 'string' ? token : '');
    if (!cap) {
      return res.status(404).json({ error: 'Invalid or expired drop link.' });
    }

    // Sliding-window rate limiting per link + caller IP
    const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown')
      .split(',')[0]
      .trim();
    if (!checkRateLimit(`${cap.id}:${ip}`, 30, 60_000)) {
      return res.status(429).json({ error: 'Too many upload requests. Please wait a minute and retry.' });
    }

    // Verify invisible Proof-of-Work challenge
    if (!verifyPowSolution(cap.id, pow || {})) {
      return res.status(403).json({ error: 'Security check failed. Refresh the page and try again.' });
    }

    // Validate caller Origin so Google locks direct browser PUT CORS to this origin
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    const hostHeader = typeof req.headers.host === 'string' ? req.headers.host : undefined;
    const safeOrigin = isAllowedCallerOrigin(originHeader, hostHeader);
    if (!safeOrigin) {
      return res.status(400).json({ error: 'Unsupported browser origin for direct upload.' });
    }

    // Reject spoofed executable magic-byte headers
    if (hasBlockedExecutableSignature(headerHex)) {
      return res.status(400).json({ error: 'Executable binaries are not permitted through this drop link.' });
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

    // Blind content-addressed deduplication (never reveals other uploaders' filenames)
    if (typeof fastFingerprint === 'string' && fastFingerprint.length >= 16) {
      const dup = await findBlindDuplicateByDigest(accessToken, cap.folderId, fastFingerprint);
      if (dup.exists) {
        return res.status(200).json({
          deduplicated: true,
          fileId: dup.fileId,
        });
      }
    }

    const safeName = sanitizeFilename(fileName, 'uploaded_file');
    const safeMime =
      typeof mimeType === 'string' && mimeType.length > 0 && mimeType.length < 120
        ? mimeType
        : 'application/octet-stream';

    const sessionUri = await createDriveResumableSession({
      accessToken,
      folderId: cap.folderId,
      fileName: safeName,
      mimeType: safeMime,
      fileSize: Math.floor(size),
      origin: safeOrigin,
      fastFingerprint: typeof fastFingerprint === 'string' ? fastFingerprint : undefined,
    });

    return res.status(200).json({
      deduplicated: false,
      sessionUri,
      sanitizedName: safeName,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Failed to initialize upload session' });
  }
}
