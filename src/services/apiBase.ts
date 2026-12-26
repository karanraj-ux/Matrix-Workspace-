import { isTauriDesktop } from './tauriPerch';

export const PRODUCTION_API_ORIGIN = 'https://matrix-workspace.vercel.app';

/**
 * Resolves relative `/api/...` paths cleanly across Web/Vercel and Tauri desktop.
 * - On Web/PWA: keeps relative `/api/...` (same origin).
 * - Inside Tauri (`tauri://localhost`): routes to live Vercel backend.
 */
export function apiUrl(path: string): string {
  const normalized = path.startsWith('/') ? path : `/${path}`;
  if (isTauriDesktop()) {
    return `${PRODUCTION_API_ORIGIN}${normalized}`;
  }
  return normalized;
}
