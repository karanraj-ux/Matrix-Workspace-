import {
  checkRateLimit,
  isAllowedCallerOrigin,
  isOfflineOAuthConfigured,
} from '../../lib/dropProtocol.js';

export default async function handler(req: any, res: any) {
  const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
  const hostHeader =
    typeof req.headers['x-forwarded-host'] === 'string'
      ? req.headers['x-forwarded-host'].split(',')[0].trim()
      : typeof req.headers.host === 'string'
      ? req.headers.host
      : undefined;
  const allowedOrigin = originHeader ? isAllowedCallerOrigin(originHeader, hostHeader) : null;
  if (allowedOrigin) {
    res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Vary', 'Origin');
  }
  if (req.method === 'OPTIONS') {
    return res.status(allowedOrigin ? 204 : 403).end();
  }
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    if (!isOfflineOAuthConfigured()) {
      return res.status(501).json({
        error: 'Offline OAuth is not configured on this server yet.',
      });
    }

    if (originHeader && !allowedOrigin) {
      return res.status(403).json({ error: 'Forbidden origin' });
    }

    const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown')
      .split(',')[0]
      .trim();
    if (!checkRateLimit(`refresh:${ip}`, 20, 60_000)) {
      return res.status(429).json({ error: 'Too many refresh requests. Wait a minute.' });
    }

    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
    const { refreshToken } = body;
    if (typeof refreshToken !== 'string' || refreshToken.length < 20) {
      return res.status(400).json({ error: 'Missing valid refresh token' });
    }

    const clientId = process.env.GOOGLE_CLIENT_ID!.trim();
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET!.trim();

    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      }).toString(),
    });

    const data = (await tokenRes.json().catch(() => ({}))) as {
      access_token?: string;
      expires_in?: number;
      error?: string;
    };

    if (!tokenRes.ok || !data.access_token) {
      return res.status(401).json({
        error: data.error
          ? `Session expired (${data.error}). Sign in again.`
          : 'Session expired. Sign in again.',
      });
    }

    return res.status(200).json({
      accessToken: data.access_token,
      expiresIn: data.expires_in || 3600,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Failed to refresh session' });
  }
}
