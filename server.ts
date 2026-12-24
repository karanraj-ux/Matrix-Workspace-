import express from 'express';
import path from 'path';
import { Readable } from 'node:stream';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { createServer as createViteServer } from 'vite';

const isPrivateOrReservedIp = (ip: string): boolean => {
  if (ip === '::1' || ip === '::') return true;
  if (ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80:')) return true;
  if (ip.startsWith('::ffff:')) {
    return isPrivateOrReservedIp(ip.slice(7));
  }
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => Number.isNaN(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
};

const assertSafeExternalUrl = async (rawUrl: string): Promise<URL> => {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid URL format');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http:// and https:// URLs are allowed');
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!hostname || hostname === 'localhost' || hostname.endsWith('.local') || hostname.endsWith('.internal')) {
    throw new Error('Local or internal hostnames are not allowed');
  }
  if (isIP(hostname) && isPrivateOrReservedIp(hostname)) {
    throw new Error('Private or loopback IP addresses are not allowed');
  }
  const records = await lookup(hostname, { all: true });
  if (!records.length || records.some(r => isPrivateOrReservedIp(r.address))) {
    throw new Error('Target host resolves to a restricted network address');
  }
  return parsed;
};

const fetchSafeExternalWithRedirects = async (rawUrl: string, maxRedirects = 5): Promise<Response> => {
  let currentUrl = rawUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const safeUrl = await assertSafeExternalUrl(currentUrl);
    const res = await fetch(safeUrl.toString(), { redirect: 'manual' });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) {
        throw new Error('Upstream redirect missing Location header');
      }
      currentUrl = new URL(location, safeUrl).toString();
      continue;
    }
    return res;
  }
  throw new Error('Too many redirects from remote URL');
};

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(express.json({ limit: '2mb' }));

  // Ephemeral in-memory mailbox for 6-digit WebRTC P2P signaling
  interface SignalingRoom {
    code: string;
    offer: string;
    answer?: string;
    createdAt: number;
  }
  const p2pRooms = new Map<string, SignalingRoom>();

  // Cleanup rooms older than 10 minutes
  setInterval(() => {
    const now = Date.now();
    for (const [code, room] of p2pRooms.entries()) {
      if (now - room.createdAt > 10 * 60 * 1000) {
        p2pRooms.delete(code);
      }
    }
  }, 60 * 1000);

  // Health check endpoint
  app.get('/api/health', (req, res) => {
    res.json({ status: 'ok', timestamp: Date.now() });
  });

  // 1. Create 6-Digit P2P Room (Sender)
  app.post('/api/p2p/create-room', (req, res) => {
    try {
      const { offer } = req.body;
      if (!offer || typeof offer !== 'string') {
        res.status(400).json({ error: 'Missing WebRTC offer string' });
        return;
      }

      // Generate a unique 6-digit numeric pairing code (100000 - 999999)
      let code = '';
      let attempts = 0;
      do {
        code = Math.floor(100000 + Math.random() * 900000).toString();
        attempts++;
      } while (p2pRooms.has(code) && attempts < 20);

      p2pRooms.set(code, {
        code,
        offer,
        createdAt: Date.now(),
      });

      res.json({ code, expiresInSeconds: 600 });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // 2. Fetch Offer by 6-Digit Code (Receiver)
  app.get('/api/p2p/room/:code', (req, res) => {
    const code = req.params.code?.replace(/\D/g, '');
    const room = p2pRooms.get(code);
    if (!room) {
      res.status(404).json({ error: 'Room not found or code expired. Please request a new 6-digit code.' });
      return;
    }
    res.json({
      code: room.code,
      offer: room.offer,
      hasAnswer: !!room.answer,
    });
  });

  // 3. Submit Answer for 6-Digit Room (Receiver)
  app.post('/api/p2p/room/:code/answer', (req, res) => {
    const code = req.params.code?.replace(/\D/g, '');
    const { answer } = req.body;
    const room = p2pRooms.get(code);
    if (!room) {
      res.status(404).json({ error: 'Room not found or code expired' });
      return;
    }
    if (!answer || typeof answer !== 'string') {
      res.status(400).json({ error: 'Missing WebRTC answer string' });
      return;
    }
    room.answer = answer;
    res.json({ status: 'ok' });
  });

  // 4. Poll for Answer (Sender)
  app.get('/api/p2p/room/:code/answer', (req, res) => {
    const code = req.params.code?.replace(/\D/g, '');
    const room = p2pRooms.get(code);
    if (!room) {
      res.status(404).json({ error: 'Room expired or closed' });
      return;
    }
    res.json({ answer: room.answer || null });
  });

  // Zero-Auth Public Chunk Proxy with streaming HTTP Range support
  app.get('/api/public-chunk', async (req, res) => {
    try {
      const fileId = req.query.fileId as string;
      if (!fileId || typeof fileId !== 'string' || !/^[a-zA-Z0-9_-]{6,200}$/.test(fileId)) {
        res.status(400).send('Invalid or missing fileId query parameter');
        return;
      }

      const clientRange = req.headers['range'];
      const upstreamHeaders: Record<string, string> = {};
      if (clientRange) {
        upstreamHeaders['Range'] = clientRange;
      }

      // 1. Direct usercontent export download
      const primaryUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&authuser=0`;
      let driveRes = await fetch(primaryUrl, { headers: upstreamHeaders, redirect: 'follow' });

      // 2. Secondary fallback via uc?export=download
      if (!driveRes.ok && !clientRange) {
        const fallbackUrl = `https://drive.google.com/uc?export=download&id=${encodeURIComponent(fileId)}&confirm=t`;
        driveRes = await fetch(fallbackUrl, { redirect: 'follow' });
      }

      if (!driveRes.ok) {
        res.status(driveRes.status).send(`Upstream chunk retrieval failed with status ${driveRes.status}. Make sure the file has public link permissions.`);
        return;
      }

      const contentType = driveRes.headers.get('content-type') || 'application/octet-stream';
      if (contentType.toLowerCase().includes('text/html') && !clientRange) {
        res.status(404).send('Google Drive returned an HTML error/warning page instead of chunk binary data.');
        return;
      }

      res.setHeader('Content-Type', contentType);
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cache-Control', 'public, max-age=86400');

      const contentRange = driveRes.headers.get('content-range');
      if (contentRange) {
        res.setHeader('Content-Range', contentRange);
      }
      const contentLength = driveRes.headers.get('content-length');
      if (contentLength) {
        res.setHeader('Content-Length', contentLength);
      }
      res.status(driveRes.status);

      if (!driveRes.body) {
        res.end();
        return;
      }

      const nodeStream = Readable.fromWeb(driveRes.body as any);
      req.on('close', () => {
        if (!nodeStream.destroyed) nodeStream.destroy();
      });
      nodeStream.on('error', (streamErr) => {
        console.error('Public chunk stream error:', streamErr);
        if (!res.headersSent) {
          res.status(502).send('Stream interrupted');
        } else {
          res.end();
        }
      });
      nodeStream.pipe(res);
    } catch (err: any) {
      console.error('Public chunk proxy server error:', err);
      if (!res.headersSent) {
        res.status(500).send(`Failed to proxy chunk: ${err.message}`);
      }
    }
  });

  // Zero-Disk Remote URL Cloud Ingest to Google Drive Pool (streaming pipe)
  app.post('/api/pool/remote-ingest', async (req, res) => {
    try {
      const { remoteUrl, filename, accessToken, folderId } = req.body;
      if (!remoteUrl || typeof remoteUrl !== 'string') {
        res.status(400).json({ error: 'Missing required remoteUrl' });
        return;
      }
      if (!accessToken || typeof accessToken !== 'string') {
        res.status(400).json({ error: 'Missing target Google Drive accessToken' });
        return;
      }
      if (folderId !== undefined && folderId !== null && (typeof folderId !== 'string' || !/^[a-zA-Z0-9_-]{6,200}$/.test(folderId))) {
        res.status(400).json({ error: 'Invalid folderId format' });
        return;
      }

      const upstreamRes = await fetchSafeExternalWithRedirects(remoteUrl);
      if (!upstreamRes.ok) {
        res.status(upstreamRes.status).json({ error: `Remote URL returned HTTP ${upstreamRes.status}` });
        return;
      }

      const contentType = upstreamRes.headers.get('content-type') || 'application/octet-stream';
      const contentLengthHeader = upstreamRes.headers.get('content-length');
      const parsedLength = contentLengthHeader ? Number(contentLengthHeader) : NaN;
      const hasKnownLength = Number.isFinite(parsedLength) && parsedLength >= 0;

      const rawFilename = (typeof filename === 'string' && filename.trim())
        ? filename.trim()
        : (remoteUrl.split('/').pop()?.split('?')[0] || `remote_ingest_${Date.now()}.bin`);
      const resolvedName = rawFilename.replace(/[\\/\0\r\n]/g, '_').slice(0, 180) || `remote_ingest_${Date.now()}.bin`;

      const initHeaders: Record<string, string> = {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': contentType,
      };
      if (hasKnownLength) {
        initHeaders['X-Upload-Content-Length'] = `${parsedLength}`;
      }

      // Initialize Resumable Upload in target Google Drive
      const initRes = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable', {
        method: 'POST',
        headers: initHeaders,
        body: JSON.stringify({
          name: resolvedName,
          ...(folderId ? { parents: [folderId] } : {}),
          properties: {
            isolatedVault: 'DriveShield_Vault',
            remoteIngestSource: remoteUrl.slice(0, 120),
          },
        }),
      });

      const uploadLocation = initRes.headers.get('Location');
      if (!initRes.ok || !uploadLocation) {
        const errText = await initRes.text().catch(() => '');
        res.status(502).json({ error: `Failed to initialize Drive upload session: ${errText || initRes.statusText}` });
        return;
      }

      let uploadRes: Response;
      let totalSize = hasKnownLength ? parsedLength : 0;

      if (upstreamRes.body && hasKnownLength) {
        // Stream directly to Google Drive without buffering the entire file in server memory
        uploadRes = await fetch(uploadLocation, {
          method: 'PUT',
          headers: {
            'Content-Type': contentType,
            'Content-Length': `${parsedLength}`,
          },
          body: upstreamRes.body as any,
          // @ts-expect-error Node fetch requires duplex: 'half' when streaming request bodies
          duplex: 'half',
        });
      } else {
        const MAX_FALLBACK_BYTES = 100 * 1024 * 1024; // 100 MB safety cap if upstream omits Content-Length
        const arrayBuffer = await upstreamRes.arrayBuffer();
        if (arrayBuffer.byteLength > MAX_FALLBACK_BYTES) {
          res.status(413).json({ error: 'Remote server omitted Content-Length and file exceeds 100 MB safety cap.' });
          return;
        }
        const buffer = Buffer.from(arrayBuffer);
        totalSize = buffer.byteLength;
        uploadRes = await fetch(uploadLocation, {
          method: 'PUT',
          headers: {
            'Content-Type': contentType,
            'Content-Length': `${totalSize}`,
          },
          body: buffer,
        });
      }

      if (!uploadRes.ok) {
        const errText = await uploadRes.text().catch(() => '');
        res.status(502).json({ error: `Failed to stream remote payload to Drive: ${errText || uploadRes.statusText}` });
        return;
      }

      const fileData = await uploadRes.json();
      res.json({
        status: 'ok',
        fileId: fileData.id,
        filename: resolvedName,
        size: totalSize || Number(fileData.size || 0),
        mimeType: contentType,
      });
    } catch (err: any) {
      console.error('Remote ingest error:', err);
      const status = /invalid url|not allowed|restricted network/i.test(err?.message || '') ? 400 : 500;
      res.status(status).json({ error: err.message || 'Remote URL ingest failed' });
    }
  });

  // Standalone public legal pages for OAuth Branding & verification
  const publicDir =
    process.env.NODE_ENV === 'production'
      ? path.join(process.cwd(), 'dist')
      : path.join(process.cwd(), 'public');

  app.get(['/privacy', '/privacy/'], (_req, res) => {
    res.sendFile(path.join(publicDir, 'privacy.html'));
  });

  app.get(['/terms', '/terms/'], (_req, res) => {
    res.sendFile(path.join(publicDir, 'terms.html'));
  });

  // Standalone public legal pages for OAuth Branding & verification
  const publicDir =
    process.env.NODE_ENV === 'production'
      ? path.join(process.cwd(), 'dist')
      : path.join(process.cwd(), 'public');

  app.get(['/privacy', '/privacy/'], (_req, res) => {
    res.sendFile(path.join(publicDir, 'privacy.html'));
  });

  app.get(['/terms', '/terms/'], (_req, res) => {
    res.sendFile(path.join(publicDir, 'terms.html'));
  });

  // Vite middleware for development vs static build for production
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
