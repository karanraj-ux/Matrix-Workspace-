import 'dotenv/config';
import express from 'express';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import dropCreateHandler from './api/drop/create.js';
import dropMetaHandler from './api/drop/meta.js';
import dropSessionHandler from './api/drop/session.js';
import dropNoteHandler from './api/drop/note.js';
import authExchangeHandler from './api/auth/exchange.js';
import authRefreshHandler from './api/auth/refresh.js';
import spaceCreateHandler from './api/space/create.js';
import spaceSyncHandler from './api/space/sync.js';
import spaceFileHandler from './api/space/file.js';
import { checkRateLimit, isAllowedCallerOrigin } from './lib/dropProtocol.js';

const DRIVE_FILE_ID_RE = /^[a-zA-Z0-9_-]{10,128}$/;

async function startServer() {
  const app = express();
  const PORT = Number(process.env.PORT) || 3000;
  const isProd = process.env.NODE_ENV === 'production';

  app.disable('x-powered-by');

  // Security headers (production-hardened, dev HMR compatible)
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (isProd) {
      res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload');
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self' https://accounts.google.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob: https://*.googleusercontent.com; connect-src 'self' https://*.googleapis.com https://accounts.google.com https://oauth2.googleapis.com https://drive.usercontent.google.com https://drive.google.com; frame-src https://accounts.google.com; base-uri 'self'; object-src 'none';"
      );
    }
    next();
  });

  app.use(express.json({ limit: '512kb' }));

  // Global API rate limit (per IP, 120 req / min)
  app.use('/api', (req, res, next) => {
    const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown')
      .split(',')[0]
      .trim();
    if (!checkRateLimit(`api:${ip}`, 120, 60_000)) {
      res.setHeader('Retry-After', '60');
      return res.status(429).json({ error: 'Rate limit exceeded. Retry shortly.' });
    }
    next();
  });

  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', timestamp: Date.now() });
  });

  // Validated production-safe public Drive chunk proxy (no wildcard CORS / SSRF guard)
  app.get('/api/public-chunk', async (req, res) => {
    try {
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

      const fileId = typeof req.query.fileId === 'string' ? req.query.fileId.trim() : '';
      if (!DRIVE_FILE_ID_RE.test(fileId)) {
        return res.status(400).json({ error: 'Invalid fileId' });
      }

      const primaryUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&authuser=0`;
      let driveRes = await fetch(primaryUrl, { redirect: 'follow' });
      if (!driveRes.ok) {
        const fallbackUrl = `https://drive.google.com/uc?export=download&id=${encodeURIComponent(fileId)}&confirm=t`;
        driveRes = await fetch(fallbackUrl, { redirect: 'follow' });
      }
      if (!driveRes.ok) {
        return res.status(driveRes.status).json({ error: `Chunk fetch failed: ${driveRes.status}` });
      }

      const contentType = driveRes.headers.get('content-type') || 'application/octet-stream';
      res.setHeader('Content-Type', contentType);
      if (originHeader && isAllowedCallerOrigin(originHeader, hostHeader)) {
        res.setHeader('Access-Control-Allow-Origin', originHeader);
      }
      res.setHeader('Cache-Control', 'private, max-age=300');

      const arrayBuffer = await driveRes.arrayBuffer();
      return res.end(Buffer.from(arrayBuffer));
    } catch {
      return res.status(502).json({ error: 'Upstream chunk fetch error' });
    }
  });

  // Stateless Blind Drop Broker routes (shared identically with Vercel /api/*)
  app.all('/api/auth/exchange', (req, res) => authExchangeHandler(req, res));
  app.post('/api/auth/refresh', (req, res) => authRefreshHandler(req, res));
  app.post('/api/drop/create', (req, res) => dropCreateHandler(req, res));
  app.post('/api/drop/meta', (req, res) => dropMetaHandler(req, res));
  app.post('/api/drop/session', (req, res) => dropSessionHandler(req, res));
  app.post('/api/drop/note', (req, res) => dropNoteHandler(req, res));
  app.post('/api/space/create', (req, res) => spaceCreateHandler(req, res));
  app.post('/api/space/sync', (req, res) => spaceSyncHandler(req, res));
  app.post('/api/space/file', (req, res) => spaceFileHandler(req, res));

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

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
