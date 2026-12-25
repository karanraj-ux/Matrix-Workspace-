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

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', timestamp: Date.now() });
  });

  // Stateless Blind Drop Broker routes (shared identically with Vercel /api/*)
  app.all('/api/auth/exchange', (req, res) => authExchangeHandler(req, res));
  app.post('/api/auth/refresh', (req, res) => authRefreshHandler(req, res));
  app.post('/api/drop/create', (req, res) => dropCreateHandler(req, res));
  app.post('/api/drop/meta', (req, res) => dropMetaHandler(req, res));
  app.post('/api/drop/session', (req, res) => dropSessionHandler(req, res));
  app.post('/api/drop/note', (req, res) => dropNoteHandler(req, res));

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
