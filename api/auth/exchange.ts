import { isOfflineOAuthConfigured } from '../../lib/dropProtocol.js';

export default async function handler(req: any, res: any) {
  if (req.method === 'GET') {
    return res.status(200).json({ offlineEnabled: isOfflineOAuthConfigured() });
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
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
    const { code, redirectUri } = body;
    if (typeof code !== 'string' || code.length < 10) {
      return res.status(400).json({ error: 'Missing authorization code' });
    }
    const allowedRedirect =
      redirectUri === 'postmessage' ||
      (typeof redirectUri === 'string' && redirectUri.startsWith('https://'))
        ? redirectUri
        : 'postmessage';

    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: process.env.GOOGLE_CLIENT_ID!,
        client_secret: process.env.GOOGLE_CLIENT_SECRET!,
        redirect_uri: allowedRedirect,
        grant_type: 'authorization_code',
      }).toString(),
    });

    if (!tokenRes.ok) {
      return res.status(400).json({ error: 'Failed to exchange authorization code' });
    }

    const data = (await tokenRes.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    };

    return res.status(200).json({
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresIn: data.expires_in || 3600,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'OAuth exchange failed' });
  }
}
