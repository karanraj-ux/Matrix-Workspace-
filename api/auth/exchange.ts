import {
  checkRateLimit,
  getServerConfigStatus,
  isAllowedCallerOrigin,
  isOfflineOAuthConfigured,
} from '../../lib/dropProtocol.js';

export default async function handler(req: any, res: any) {
  if (req.method === 'GET') {
    return res.status(200).json(getServerConfigStatus());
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

    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    const hostHeader =
      typeof req.headers['x-forwarded-host'] === 'string'
        ? req.headers['x-forwarded-host'].split(',')[0].trim()
        : typeof req.headers.host === 'string'
        ? req.headers.host
        : undefined;
    if (originHeader && !isAllowedCallerOrigin(originHeader, hostHeader)) {
      return res.status(403).json({ error: 'Forbidden origin' });
    }

    const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown')
      .split(',')[0]
      .trim();
    if (!checkRateLimit(`exchange:${ip}`, 12, 60_000)) {
      res.setHeader('Retry-After', '60');
      return res.status(429).json({ error: 'Too many sign-in attempts. Wait a minute.' });
    }

    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
    const { code } = body;
    if (typeof code !== 'string' || code.length < 10) {
      return res.status(400).json({ error: 'Missing authorization code' });
    }

    const clientId = process.env.GOOGLE_CLIENT_ID!.trim();
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET!.trim();

    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: 'postmessage',
        grant_type: 'authorization_code',
      }).toString(),
    });

    const data = (await tokenRes.json().catch(() => ({}))) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      error?: string;
      error_description?: string;
    };

    if (!tokenRes.ok || !data.access_token) {
      const codeHint = data.error ? ` (${data.error})` : '';
      return res.status(400).json({
        error: `Failed to exchange authorization code${codeHint}. Check GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET in Vercel and Authorized JavaScript origins in Google Cloud.`,
      });
    }

    return res.status(200).json({
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      hasRefreshToken: Boolean(data.refresh_token),
      expiresIn: data.expires_in || 3600,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'OAuth exchange failed' });
  }
}
