import {
  checkLinkNotRevoked,
  createPowChallenge,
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

    // Best-effort revocation check against owner's Google Drive appDataFolder
    try {
      const accessToken = await resolveOwnerAccessToken(cap);
      const active = await checkLinkNotRevoked(accessToken, cap.id, cap.epoch);
      if (!active) {
        return res.status(410).json({ error: 'This drop link has been revoked by its owner.' });
      }
    } catch (err: any) {
      const msg = String(err?.message || '');
      if (msg.includes('expired') || msg.includes('revoked')) {
        return res.status(401).json({ error: 'Owner authorization expired. Ask the owner for a fresh link.' });
      }
    }

    const challenge = createPowChallenge(cap.id);

    // Return only public-safe metadata — never expose folderId or credentials
    return res.status(200).json({
      id: cap.id,
      label: cap.label,
      maxBytes: cap.maxBytes,
      allowText: cap.allowText,
      createdAt: cap.createdAt,
      isOfflineCapable: cap.credType === 'refresh',
      challenge,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Failed to inspect drop link' });
  }
}
