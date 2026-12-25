import {
  checkLinkNotRevoked,
  checkRateLimit,
  resolveOwnerAccessToken,
  unsealCapability,
  uploadTextNoteToDrive,
  verifyPowSolution,
} from '../../lib/dropProtocol.js';

export default async function handler(req: any, res: any) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
    const { token, title, content, pow } = body;

    const cap = unsealCapability(typeof token === 'string' ? token : '');
    if (!cap) {
      return res.status(404).json({ error: 'Invalid or expired drop link.' });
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

    if (!verifyPowSolution(cap.id, pow || {})) {
      return res.status(403).json({ error: 'Security check failed. Refresh the page and try again.' });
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

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const saved = await uploadTextNoteToDrive({
      accessToken,
      folderId: cap.folderId,
      title: typeof title === 'string' && title.trim() ? title.trim().slice(0, 60) : `note_${timestamp}`,
      content,
    });

    return res.status(200).json({
      status: 'ok',
      fileId: saved.id,
      fileName: saved.name,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Failed to save note' });
  }
}
