import {
  checkLinkNotRevoked,
  checkRateLimit,
  countLinkUploads,
  ensureSenderSubfolder,
  isCapabilityExpired,
  resolveOwnerAccessToken,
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
    const { token, title, content, pow, passcode, senderName } = body;

    const cap = unsealCapability(typeof token === 'string' ? token : '');
    if (!cap) {
      return res.status(404).json({ error: 'Invalid or expired drop link.' });
    }
    if (isCapabilityExpired(cap)) {
      return res.status(410).json({ error: 'This drop link has passed its expiry deadline.' });
    }
    if (!cap.allowText) {
      return res.status(403).json({ error: 'Text notes are disabled for this drop link.' });
    }

    const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown')
      .split(',')[0]
      .trim();
    if (!checkRateLimit(`note:${cap.id}:${ip}`, 20, 60_000)) {
      return res.status(429).json({ error: 'Too many notes sent. Please wait a minute.' });
    }

    if (cap.passcodeHash && !verifyPasscode(passcode, cap.passcodeHash)) {
      return res.status(401).json({ error: 'Incorrect passcode for this drop link.' });
    }

    if (!verifyPowSolution(cap.id, pow || {})) {
      return res.status(403).json({ error: 'Security check failed. Refresh the page and try again.' });
    }

    const senderPrefix = sanitizeSenderPrefix(senderName);
    if (cap.requireSenderName && !senderPrefix) {
      return res.status(400).json({ error: 'Please enter your name before sending.' });
    }

    if (typeof content !== 'string' || !content.trim()) {
      return res.status(400).json({ error: 'Note text cannot be empty.' });
    }
    if (content.length > 200_000) {
      return res.status(413).json({ error: 'Note text is too large (max 200 KB).' });
    }

    const accessToken = await resolveOwnerAccessToken(cap);
    const isActive = await checkLinkNotRevoked(accessToken, cap.id, cap.epoch);
    if (!isActive) {
      return res.status(410).json({ error: 'This drop link has been revoked by its owner.' });
    }

    if (cap.maxFiles) {
      const usage = await countLinkUploads(accessToken, cap.folderId, cap.id);
      if (usage.count >= cap.maxFiles) {
        return res.status(410).json({
          error: `Upload limit reached (${cap.maxFiles} ${cap.maxFiles === 1 ? 'item' : 'items'} max for this link).`,
        });
      }
    }

    let targetFolderId = cap.folderId;
    if (cap.autoSubfolder) {
      const sub = await ensureSenderSubfolder(accessToken, cap.folderId, senderPrefix);
      targetFolderId = sub.id;
    }

    const noteExpiresAt =
      typeof cap.autoTrashHours === 'number' && cap.autoTrashHours > 0
        ? Date.now() + cap.autoTrashHours * 3600_000
        : null;

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const baseTitle = typeof title === 'string' && title.trim() ? title.trim().slice(0, 60) : `note_${timestamp}`;
    const finalTitle = senderPrefix ? `${senderPrefix}_${baseTitle}` : baseTitle;
    const saved = await uploadTextNoteToDrive({
      accessToken,
      folderId: targetFolderId,
      title: finalTitle,
      content,
      linkId: cap.id,
      expiresAt: noteExpiresAt,
      senderName: senderPrefix || undefined,
    });

    return res.status(200).json({
      status: 'ok',
      fileId: saved.id,
      fileName: saved.name,
    });
  } catch (err: any) {
    const msg = String(err?.message || '');
    const isAuthErr = msg.includes('expired') || msg.includes('revoked') || msg.includes('not configured');
    return res.status(isAuthErr ? 401 : 500).json({
      error: isAuthErr
        ? 'Owner authorization expired. Ask the owner for a fresh link.'
        : msg || 'Failed to save note',
    });
  }
}
