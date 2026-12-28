import {
  checkLinkNotRevoked,
  countLinkUploads,
  createPowChallenge,
  isCapabilityExpired,
  resolveOwnerAccessToken,
  unsealCapability,
} from '../../lib/dropProtocol.js';

export default async function handler(req: any, res: any) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
    const token = typeof body.token === 'string' ? body.token : '';
    const cap = unsealCapability(token);
    if (!cap) {
      return res.status(404).json({ error: 'This drop link is invalid or has expired.' });
    }

    if (isCapabilityExpired(cap)) {
      return res.status(410).json({ error: 'This drop link has passed its expiry deadline.' });
    }

    let usage: { count: number; totalBytes: number } | undefined;

    // Best-effort revocation & usage check against owner's Google Drive
    try {
      const accessToken = await resolveOwnerAccessToken(cap);
      const active = await checkLinkNotRevoked(accessToken, cap.id, cap.epoch);
      if (!active) {
        return res.status(410).json({ error: 'This drop link has been revoked by its owner.' });
      }
      if (cap.maxFiles || cap.maxTotalBytes) {
        usage = await countLinkUploads(accessToken, cap.folderId, cap.id);
        if (cap.maxFiles && usage.count >= cap.maxFiles) {
          return res.status(410).json({
            error: `This drop link has reached its maximum limit of ${cap.maxFiles} ${cap.maxFiles === 1 ? 'upload' : 'uploads'}.`,
          });
        }
        if (cap.maxTotalBytes && usage.totalBytes >= cap.maxTotalBytes) {
          return res.status(410).json({
            error: 'This drop link has reached its total storage quota.',
          });
        }
      }
    } catch (err: any) {
      const msg = String(err?.message || '');
      if (msg.includes('expired') || msg.includes('revoked') || msg.includes('not configured')) {
        return res.status(401).json({ error: 'Owner authorization expired. Ask the owner for a fresh link.' });
      }
    }

    const challenge = createPowChallenge(cap.id);

    // Return only public-safe metadata — never expose folderId, passcode hash, or credentials
    return res.status(200).json({
      id: cap.id,
      label: cap.label,
      maxBytes: cap.maxBytes,
      allowText: cap.allowText,
      createdAt: cap.createdAt,
      isOfflineCapable: cap.credType === 'refresh',
      expiresAt: cap.expiresAt ?? null,
      requiresPasscode: Boolean(cap.passcodeHash),
      maxFiles: cap.maxFiles ?? null,
      maxTotalBytes: cap.maxTotalBytes ?? null,
      blockDuplicates: cap.blockDuplicates !== false,
      requireSenderName: Boolean(cap.requireSenderName),
      autoSubfolder: Boolean(cap.autoSubfolder),
      askSenderNote: Boolean(cap.askSenderNote),
      autoTrashHours: cap.autoTrashHours ?? null,
      allowedExtensions: Array.isArray(cap.allowedExtensions) ? cap.allowedExtensions : [],
      thankYouMessage: typeof cap.thankYouMessage === 'string' ? cap.thankYouMessage : '',
      instructions: typeof cap.instructions === 'string' ? cap.instructions : '',
      usage: usage || null,
      challenge,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Failed to inspect drop link' });
  }
}
