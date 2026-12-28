import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Clipboard, Link2, LogOut, Minimize2, Moon, Pin, ShieldCheck, Sun, X } from 'lucide-react';
import firebaseConfig from '../firebase-applet-config.json';
import {
  DriveClipboardEngine,
  type DriveClipboardSnapshot,
} from './services/driveClipboardEngine';
import {
  DirectTransferService,
  type IncomingDirectFile,
} from './services/directTransferService';
import type { GoogleAccountSession } from './types/app';
import { ClipboardView } from './views/ClipboardView';
import { DropLinksView } from './views/DropLinksView';
import { PublicDropView } from './views/PublicDropView';
import { PublicSpaceView } from './views/PublicSpaceView';
import { PWAInstallButton } from './components/PWAInstallButton';
import { StorageMeterBar } from './components/StorageMeterBar';
import {
  getPerchState,
  isTauriDesktop,
  setPerchEdge,
  setPerchExpanded,
  startDesktopOAuth,
  type PerchEdge,
} from './services/tauriPerch';
import { apiUrl } from './services/apiBase';

declare global {
  interface Window {
    google?: {
      accounts: {
        oauth2: {
          initTokenClient: (config: {
            client_id: string;
            scope: string;
            prompt?: string;
            callback: (resp: { access_token?: string; expires_in?: number; error?: string }) => void;
          }) => { requestAccessToken: (override?: { prompt?: string }) => void };
          initCodeClient: (config: {
            client_id: string;
            scope: string;
            ux_mode: 'popup';
            access_type?: 'offline';
            prompt?: string;
            callback: (resp: { code?: string; error?: string }) => void;
          }) => { requestCode: () => void };
        };
      };
    };
  }
}

const SCOPES =
  'email profile openid https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/drive.appdata';
const CLIENT_ID = firebaseConfig.oAuthClientId;

function parseDropTokenFromLocation(loc: { pathname: string; search: string; hash: string }): string | null {
  try {
    const queryToken = new URLSearchParams(loc.search).get('d');
    if (queryToken && queryToken.length > 10) return queryToken;

    if (loc.hash && loc.hash.startsWith('#d=')) {
      const hashToken = decodeURIComponent(loc.hash.slice(3));
      if (hashToken.length > 10) return hashToken;
    }

    const match = /^\/d\/([^/?#]+)\/?$/.exec(loc.pathname);
    if (match) return decodeURIComponent(match[1]);
    return null;
  } catch {
    return null;
  }
}

function parseSpaceTokenFromLocation(loc: { search: string; hash: string }): string | null {
  try {
    const queryToken = new URLSearchParams(loc.search).get('s');
    if (queryToken && queryToken.length > 10) return queryToken;

    if (loc.hash && loc.hash.startsWith('#s=')) {
      const hashToken = decodeURIComponent(loc.hash.slice(3));
      if (hashToken.length > 10) return hashToken;
    }
    return null;
  } catch {
    return null;
  }
}

async function fetchGoogleProfile(accessToken: string): Promise<{ email: string; name: string; picture?: string }> {
  const res = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) throw new Error('Could not read Google account profile');
  const data = await res.json();
  return {
    email: data.email || 'Google Account',
    name: data.name || data.email || 'Google User',
    picture: data.picture,
  };
}

export default function App() {
  const [locationKey, setLocationKey] = useState(
    () => `${window.location.pathname}${window.location.search}${window.location.hash}`
  );
  const [activeTab, setActiveTab] = useState<'clipboard' | 'drops'>('clipboard');
  const [dropsInitialSubTab, setDropsInitialSubTab] = useState<'receive' | 'devices'>('receive');
  const [storageRefreshKey, setStorageRefreshKey] = useState(0);
  const [session, setSession] = useState<GoogleAccountSession | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [isSigningIn, setIsSigningIn] = useState(false);
  const [offlineOAuthEnabled, setOfflineOAuthEnabled] = useState(false);
  const [hasMasterKey, setHasMasterKey] = useState<boolean>(true);
  const inTauri = isTauriDesktop();
  const [perchEdge, setLocalPerchEdge] = useState<PerchEdge>('top');
  const [perchExpanded, setLocalPerchExpanded] = useState<boolean>(false);
  const [perchPinned, setPerchPinned] = useState<boolean>(false);
  const collapseTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!inTauri) return;
    document.documentElement.classList.add('tauri-window');
    getPerchState()
      .then((s) => {
        if (s) {
          setLocalPerchEdge(s.edge);
          setLocalPerchExpanded(s.expanded);
        }
      })
      .catch(() => {});
    return () => {
      document.documentElement.classList.remove('tauri-window');
    };
  }, [inTauri]);

  const setExpandedBoth = useCallback(async (next: boolean) => {
    if (collapseTimerRef.current) {
      window.clearTimeout(collapseTimerRef.current);
      collapseTimerRef.current = null;
    }
    setLocalPerchExpanded(next);
    await setPerchExpanded(next).catch(() => {});
  }, []);

  const handleEdgeSwitch = useCallback(async (edge: PerchEdge) => {
    setLocalPerchEdge(edge);
    await setPerchEdge(edge).catch(() => {});
  }, []);

  const scheduleAutoCollapse = useCallback(() => {
    if (!inTauri || perchPinned || !perchExpanded) return;
    if (collapseTimerRef.current) window.clearTimeout(collapseTimerRef.current);
    collapseTimerRef.current = window.setTimeout(() => {
      void setExpandedBoth(false);
    }, 650);
  }, [inTauri, perchPinned, perchExpanded, setExpandedBoth]);
  const [oledTheme, setOledTheme] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem('usedrive_theme');
      if (saved === 'oled') return true;
      if (saved === 'light') return false;
      return window.matchMedia('(prefers-color-scheme: dark)').matches;
    } catch {
      return false;
    }
  });

  useEffect(() => {
    document.documentElement.classList.toggle('theme-oled', oledTheme);
    try {
      window.localStorage.setItem('usedrive_theme', oledTheme ? 'oled' : 'light');
    } catch {
      // ignore storage errors
    }
  }, [oledTheme]);
  const [incomingDirect, setIncomingDirect] = useState<IncomingDirectFile[]>([]);
  const [pendingSharedFiles, setPendingSharedFiles] = useState<File[]>([]);
  const [pendingSharedImages, setPendingSharedImages] = useState<File[]>([]);
  const [shareBanner, setShareBanner] = useState<string | null>(null);

  const engineRef = useRef<DriveClipboardEngine | null>(null);
  const engineStartedRef = useRef<boolean>(false);
  const directRef = useRef<DirectTransferService | null>(null);
  const serverConfigPromiseRef = useRef<Promise<{ offlineEnabled: boolean; hasMasterKey: boolean }> | null>(null);
  const [clipboardSnap, setClipboardSnap] = useState<DriveClipboardSnapshot>(() => {
    const temp = new DriveClipboardEngine(() => {});
    return temp.getLocalSnapshot();
  });

  // Track browser navigation cleanly
  useEffect(() => {
    const onPop = () =>
      setLocationKey(`${window.location.pathname}${window.location.search}${window.location.hash}`);
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  // Check if backend has offline OAuth + persistent signing key configured
  useEffect(() => {
    const p = fetch(apiUrl('/api/auth/exchange'))
      .then(r => (r.ok ? r.json() : null))
      .then(data => {
        const offline = Boolean(data?.offlineEnabled);
        const master = data?.hasMasterKey !== false;
        setOfflineOAuthEnabled(offline);
        setHasMasterKey(master);
        return { offlineEnabled: offline, hasMasterKey: master };
      })
      .catch(() => ({ offlineEnabled: false, hasMasterKey: true }));
    serverConfigPromiseRef.current = p;
  }, []);

  // Initialize pure Google Drive CRDT Live Clipboard + invisible Direct Transfer service
  useEffect(() => {
    const engine = new DriveClipboardEngine(
      snap => {
        setClipboardSnap(snap);
        if (snap.remoteSignals.length > 0) {
          directRef.current?.handleRemoteSignals(snap.remoteSignals);
        }
      },
      () => {
        setAuthError('Your Google Drive session expired. Click Connect Google to keep syncing.');
      }
    );
    const direct = new DirectTransferService(
      engine.getDeviceId(),
      engine.getDeviceLabel(),
      sig => engine.publishSignal(sig),
      items => setIncomingDirect(items)
    );
    engineRef.current = engine;
    directRef.current = direct;
    setClipboardSnap(engine.getLocalSnapshot());
    return () => {
      direct.destroy();
      engine.stop();
      directRef.current = null;
      engineRef.current = null;
    };
  }, []);

  // Start once on sign-in; silently swap token on hourly background refreshes
  useEffect(() => {
    const engine = engineRef.current;
    if (!engine) return;
    if (session?.accessToken) {
      if (!engineStartedRef.current) {
        engineStartedRef.current = true;
        engine.start(session.accessToken);
      } else {
        engine.updateToken(session.accessToken);
      }
    }
  }, [session?.accessToken]);

  // Silently renew Google access token 5 min before 1h expiry so active sessions stay connected 24/7
  useEffect(() => {
    if (!session?.refreshToken || !session.expiresAt) return;
    const msUntilRefresh = Math.max(15_000, session.expiresAt - Date.now() - 5 * 60_000);
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(apiUrl('/api/auth/refresh'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refreshToken: session.refreshToken }),
        });
        const data = await res.json();
        if (cancelled) return;
        if (res.ok && data.accessToken) {
          setSession(prev =>
            prev
              ? {
                  ...prev,
                  accessToken: data.accessToken,
                  expiresAt: Date.now() + (data.expiresIn || 3600) * 1000,
                }
              : prev
          );
          setAuthError(null);
        } else {
          setAuthError(data.error || 'Google session expired. Click Sign in to reconnect.');
        }
      } catch {
        // keep current token until next manual sync or retry
      }
    }, msUntilRefresh);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [session?.refreshToken, session?.expiresAt]);

  // Consume Android / OS Share Target items routed by /sw.js to /?shared=1
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('shared') !== '1') return;

    const cleanUrl = () => {
      params.delete('shared');
      const next = `${window.location.pathname}${params.toString() ? `?${params.toString()}` : ''}${window.location.hash}`;
      window.history.replaceState({}, '', next);
    };

    if (typeof caches === 'undefined') {
      cleanUrl();
      return;
    }

    (async () => {
      try {
        const cache = await caches.open('ds-shared-target-v1');
        const metaRes = await cache.match('/__ds_shared_meta');
        if (!metaRes) {
          cleanUrl();
          return;
        }
        const meta = (await metaRes.json()) as {
          title?: string;
          text?: string;
          url?: string;
          files?: Array<{ key: string; name: string; type: string; size: number }>;
        };

        const loadedImages: File[] = [];
        const loadedFiles: File[] = [];
        for (const fMeta of meta.files || []) {
          const fRes = await cache.match(fMeta.key);
          if (!fRes) continue;
          const blob = await fRes.blob();
          const file = new File([blob], fMeta.name || 'shared_file', {
            type: fMeta.type || blob.type || 'application/octet-stream',
          });
          if (file.type.startsWith('image/')) {
            loadedImages.push(file);
          } else {
            loadedFiles.push(file);
          }
        }

        const keys = await cache.keys();
        await Promise.all(keys.map(k => cache.delete(k)));
        cleanUrl();

        const sharedText = [meta.url, meta.text, meta.title]
          .filter(Boolean)
          .find(v => String(v).trim().length > 0);
        if (sharedText && loadedFiles.length === 0 && loadedImages.length === 0) {
          engineRef.current?.setLiveText(sharedText);
          engineRef.current?.recordHistory(sharedText);
          setActiveTab('clipboard');
          setShareBanner('Shared text loaded into your Live Clipboard.');
          return;
        }
        if (sharedText) {
          engineRef.current?.setLiveText(sharedText);
          engineRef.current?.recordHistory(sharedText);
        }

        if (loadedImages.length > 0) {
          setPendingSharedImages(prev => [...prev, ...loadedImages]);
          setActiveTab('clipboard');
          setShareBanner(
            session?.accessToken
              ? 'Syncing shared image to your Clipboard...'
              : 'Sign in with Google Drive to finish syncing the shared image.'
          );
        }
        if (loadedFiles.length > 0) {
          setPendingSharedFiles(prev => [...prev, ...loadedFiles]);
          setActiveTab('drops');
          setDropsInitialSubTab('devices');
          setShareBanner(
            session?.accessToken
              ? 'Sending shared file to your devices...'
              : 'Sign in with Google Drive to send the shared file.'
          );
        }
      } catch {
        cleanUrl();
      }
    })();
  }, []);

  // Once signed in, automatically flush any shared images captured from OS Share sheet
  useEffect(() => {
    if (!session?.accessToken || pendingSharedImages.length === 0 || !engineRef.current) return;
    const batch = [...pendingSharedImages];
    setPendingSharedImages([]);
    (async () => {
      for (const img of batch) {
        await engineRef.current?.uploadClipboardImage(img, img.name).catch(() => {});
      }
      setShareBanner('Shared image synced across your devices.');
    })();
  }, [session?.accessToken, pendingSharedImages]);

  const navigate = useCallback((nextPath: string) => {
    window.history.pushState({}, '', nextPath);
    setLocationKey(`${window.location.pathname}${window.location.search}${window.location.hash}`);
  }, []);

  // On the Vercel website, if opened from Tauri (`?desktop_port=...&desktop_state=...`),
  // hand the live signed-in session straight back to the local desktop app (zero redirect_uri_mismatch!).
  useEffect(() => {
    if (inTauri || !session?.accessToken) return;
    try {
      const params = new URLSearchParams(window.location.search);
      const portStr = params.get('desktop_port');
      const state = params.get('desktop_state');
      const port = portStr ? Number(portStr) : 0;
      if (!state || !Number.isInteger(port) || port < 1024 || port > 65535) return;
      const expiresIn = Math.max(60, Math.floor((session.expiresAt - Date.now()) / 1000));
      const handoff = new URL(`http://127.0.0.1:${port}/oauth/callback`);
      handoff.searchParams.set('state', state);
      handoff.searchParams.set('access_token', session.accessToken);
      if (session.refreshToken) {
        handoff.searchParams.set('refresh_token', session.refreshToken);
      }
      handoff.searchParams.set('expires_in', String(expiresIn));
      window.location.replace(handoff.toString());
    } catch {
      // ignore invalid URL params
    }
  }, [inTauri, session]);

  const handleSignIn = useCallback(
    async (preferOffline = false) => {
      setAuthError(null);
      if (isTauriDesktop()) {
        // Opens the authorized Vercel site in the user's real browser and receives the session back locally.
        setIsSigningIn(true);
        try {
          const tokens = await startDesktopOAuth();
          const profile = await fetchGoogleProfile(tokens.accessToken);
          setSession({
            ...profile,
            accessToken: tokens.accessToken,
            refreshToken: tokens.refreshToken,
            expiresAt: Date.now() + (tokens.expiresIn || 3600) * 1000,
          });
        } catch (err) {
          setAuthError(err instanceof Error ? err.message : 'Desktop sign-in failed.');
        } finally {
          setIsSigningIn(false);
        }
        return;
      }
      if (!window.google?.accounts?.oauth2) {
        setAuthError('Google Sign-In is still loading. Please try again in a moment.');
        return;
      }
      setIsSigningIn(true);

      // Ensure we know server offline OAuth readiness even if user clicks Sign In immediately
      let offlineReady = offlineOAuthEnabled;
      if (serverConfigPromiseRef.current) {
        try {
          const cfg = await serverConfigPromiseRef.current;
          offlineReady = cfg.offlineEnabled;
        } catch {
          // keep current boolean
        }
      }

      // Use Authorization Code flow whenever offline OAuth is configured on the server
      if ((preferOffline || offlineReady) && offlineReady) {
        const codeClient = window.google.accounts.oauth2.initCodeClient({
          client_id: CLIENT_ID,
          scope: SCOPES,
          ux_mode: 'popup',
          access_type: 'offline',
          prompt: 'consent',
          callback: async resp => {
            if (resp.error || !resp.code) {
              setIsSigningIn(false);
              if (resp.error && resp.error !== 'popup_closed_by_user') {
                setAuthError(`Google Sign-In failed: ${resp.error}`);
              }
              return;
            }
            try {
              const exRes = await fetch(apiUrl('/api/auth/exchange'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ code: resp.code }),
              });
              const exData = await exRes.json();
              if (!exRes.ok || !exData.accessToken) {
                throw new Error(exData.error || 'Token exchange failed');
              }
              const profile = await fetchGoogleProfile(exData.accessToken);
              setSession({
                ...profile,
                accessToken: exData.accessToken,
                refreshToken: exData.refreshToken,
                expiresAt: Date.now() + (exData.expiresIn || 3600) * 1000,
              });
              if (!exData.refreshToken) {
                setAuthError(
                  'Signed in, but Google did not return a 24/7 refresh token. Remove UseDrive from your Google Account Third-Party Access and sign in once more.'
                );
              }
            } catch (err) {
              setAuthError(err instanceof Error ? err.message : 'Sign-in failed.');
            } finally {
              setIsSigningIn(false);
            }
          },
        });
        codeClient.requestCode();
        return;
      }

      // Standard client-side token flow (zero secrets required)
      const tokenClient = window.google.accounts.oauth2.initTokenClient({
        client_id: CLIENT_ID,
        scope: SCOPES,
        callback: async resp => {
          if (resp.error || !resp.access_token) {
            setIsSigningIn(false);
            if (resp.error && resp.error !== 'popup_closed_by_user') {
              setAuthError(
                resp.error === 'access_denied'
                  ? 'Access denied by Google. Make sure your OAuth consent screen is set to In production.'
                  : `Google Sign-In failed: ${resp.error}`
              );
            }
            return;
          }
          try {
            const profile = await fetchGoogleProfile(resp.access_token);
            setSession({
              ...profile,
              accessToken: resp.access_token,
              expiresAt: Date.now() + (resp.expires_in || 3600) * 1000,
            });
          } catch (err) {
            setAuthError(err instanceof Error ? err.message : 'Could not fetch profile.');
          } finally {
            setIsSigningIn(false);
          }
        },
      });
      tokenClient.requestAccessToken();
    },
    [offlineOAuthEnabled]
  );

  const handleSignOut = () => {
    directRef.current?.destroy();
    engineRef.current?.stop();
    engineStartedRef.current = false;
    setIncomingDirect([]);
    setSession(null);
    setAuthError(null);
  };

  // Public Blind Drop route (/?d=<token> or legacy /d/:token) — zero login required
  const dropToken = parseDropTokenFromLocation({
    pathname: window.location.pathname,
    search: window.location.search,
    hash: window.location.hash,
  });
  const spaceToken = parseSpaceTokenFromLocation({
    search: window.location.search,
    hash: window.location.hash,
  });
  void locationKey;
  if (dropToken) {
    return (
      <PublicDropView
        token={dropToken}
        onGoHome={() => navigate('/')}
      />
    );
  }
  if (spaceToken) {
    return (
      <PublicSpaceView
        token={spaceToken}
        onGoHome={() => navigate('/')}
      />
    );
  }

  // Tauri v2 collapsed edge pill: hover OR click smoothly opens the real live UseDrive app
  if (inTauri && !perchExpanded) {
    const isVertical = perchEdge === 'left' || perchEdge === 'right';
    return (
      <div
        className="w-screen h-screen flex items-center justify-center bg-transparent select-none overflow-hidden"
        onMouseEnter={() => void setExpandedBoth(true)}
      >
        <button
          type="button"
          onClick={() => void setExpandedBoth(true)}
          aria-label="Open UseDrive Perch"
          className={`backdrop-blur-2xl rounded-full border transition-all duration-150 flex items-center justify-between ${
            oledTheme
              ? 'bg-[#0d0f0d]/92 text-[#e3e2e0] border-white/15 shadow-[0_10px_30px_rgba(0,0,0,0.65)]'
              : 'bg-white/90 text-slate-900 border-slate-900/12 shadow-[0_10px_28px_rgba(15,23,42,0.18)]'
          } ${
            isVertical
              ? 'w-[38px] h-[204px] flex-col py-3 px-1'
              : 'w-[236px] h-[36px] px-3'
          }`}
        >
          <span className="w-5 h-5 rounded-full bg-[#0037B0] text-white text-[10px] font-bold flex items-center justify-center shrink-0">
            U
          </span>
          {!isVertical && (
            <span className="font-display font-bold text-[12px] tracking-tight truncate">
              UseDrive
            </span>
          )}
          <span className="flex items-center gap-1.5">
            <span className="w-2 h-2 rounded-full bg-emerald-400" />
            {!isVertical && (
              <span className="text-[10px] opacity-75">
                {session ? 'Synced' : 'Hover'}
              </span>
            )}
          </span>
        </button>
      </div>
    );
  }

  return (
    <div
      className={`${inTauri ? 'h-screen flex-col rounded-2xl border overflow-hidden shadow-2xl' : 'min-h-screen'} usedrive-canvas flex transition-colors duration-200 ${
        oledTheme ? 'border-white/12' : 'border-slate-300'
      }`}
      onMouseEnter={() => {
        if (collapseTimerRef.current) {
          window.clearTimeout(collapseTimerRef.current);
          collapseTimerRef.current = null;
        }
      }}
      onMouseLeave={scheduleAutoCollapse}
    >
      {inTauri && (
        <div
          className={`shrink-0 h-9 px-3 border-b flex items-center justify-between gap-2 select-none ${
            oledTheme ? 'bg-[#08080a]/90 border-white/10' : 'bg-[#f4f3f1]/95 border-slate-200'
          }`}
        >
          <div className="flex items-center gap-1 min-w-0">
            {(['top', 'right', 'bottom', 'left'] as const).map((edge) => (
              <button
                key={edge}
                type="button"
                onClick={() => void handleEdgeSwitch(edge)}
                className={`px-2 py-0.5 rounded-[6px] text-[10px] font-semibold capitalize transition-colors whitespace-nowrap ${
                  perchEdge === edge
                    ? 'bg-[#0037B0] text-white'
                    : 'text-slate-500 hover:bg-slate-200/70'
                }`}
              >
                {edge}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => setPerchPinned((p) => !p)}
              title={perchPinned ? 'Unpin (auto-collapse on mouse leave)' : 'Pin open'}
              aria-label={perchPinned ? 'Unpin window' : 'Pin window open'}
              className={`w-7 h-7 rounded-[6px] border flex items-center justify-center transition-colors ${
                perchPinned
                  ? 'bg-[#0037B0] text-white border-[#0037B0]'
                  : 'border-slate-200 text-slate-600 hover:bg-slate-100'
              }`}
            >
              <Pin className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => void setExpandedBoth(false)}
              title="Collapse to edge pill"
              aria-label="Collapse to edge pill"
              className="w-7 h-7 rounded-[6px] border border-slate-200 text-slate-600 hover:bg-slate-100 flex items-center justify-center transition-colors"
            >
              <Minimize2 className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      <div className={`flex flex-1 min-w-0 ${inTauri ? 'min-h-0 overflow-hidden' : ''}`}>
      {/* Stitch 240px Workstation Sidebar (Desktop) */}
      <aside className={`hidden lg:flex lg:w-[240px] lg:shrink-0 lg:flex-col lg:justify-between usedrive-rail border-r p-4 ${inTauri ? 'h-full overflow-y-auto overscroll-contain' : 'sticky top-0 h-screen'}`}>
        <div className="space-y-6">
          {/* Brand */}
          <button
            onClick={() => {
              setActiveTab('clipboard');
              navigate('/');
            }}
            className="w-full flex items-center gap-2.5 px-2 py-1 text-left rounded-lg"
          >
            <span className="w-8 h-8 rounded-[10px] bg-[#0037B0] text-white font-display font-bold text-sm flex items-center justify-center shrink-0">
              U
            </span>
            <div className="min-w-0">
              <div className="font-display font-bold text-[15px] leading-tight text-slate-900">
                UseDrive
              </div>
              <div className="text-[11px] text-slate-500 truncate">
                Drive command center
              </div>
            </div>
          </button>

          {/* Navigation */}
          <nav className="space-y-1" aria-label="Workspace navigation">
            <div className="px-2.5 pb-1.5 text-[10px] font-bold uppercase tracking-wider text-slate-500">
              Workspace
            </div>
            <button
              type="button"
              onClick={() => setActiveTab('clipboard')}
              className={`w-full h-10 px-3 rounded-[8px] flex items-center gap-2.5 text-[13px] font-semibold transition-colors ${
                activeTab === 'clipboard'
                  ? 'bg-[#0037B0] text-white'
                  : 'text-slate-700 hover:bg-white/70'
              }`}
            >
              <Clipboard className="w-4 h-4 shrink-0" />
              <span>Live Clipboard</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('drops')}
              className={`w-full h-10 px-3 rounded-[8px] flex items-center gap-2.5 text-[13px] font-semibold transition-colors ${
                activeTab === 'drops'
                  ? 'bg-[#0037B0] text-white'
                  : 'text-slate-700 hover:bg-white/70'
              }`}
            >
              <Link2 className="w-4 h-4 shrink-0" />
              <span>Drop Links</span>
            </button>
          </nav>

          {/* Protection Status Card */}
          <div className="rounded-[10px] border border-slate-200 bg-white p-3.5 space-y-2">
            <div className="flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-[#006C4A]" />
              <span className="text-[12px] font-bold text-slate-900">
                {session ? 'Protected' : 'Local Ready'}
              </span>
            </div>
            <p className="text-[11px] leading-relaxed text-slate-500">
              {session
                ? `${clipboardSnap.status.activeDevices || 1} device(s) synced directly to your own Google Drive.`
                : 'Sign in with Google to sync clipboard and encrypted Drop Links across devices.'}
            </p>
            <div className="flex items-center gap-1.5 text-[11px] font-medium text-[#006C4A]">
              <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
              <span>Zero middle server</span>
            </div>
          </div>
        </div>

        {/* Bottom Controls: Theme + Downloads */}
        <div className="space-y-2.5 pt-4 border-t border-slate-200">
          <div className="grid grid-cols-2 gap-1 p-1 rounded-[8px] bg-white border border-slate-200">
            <button
              type="button"
              onClick={() => setOledTheme(false)}
              className={`h-8 rounded-[6px] text-[11px] font-semibold flex items-center justify-center gap-1 transition-colors ${
                !oledTheme ? 'bg-[#0037B0] text-white' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Sun className="w-3.5 h-3.5" />
              <span>Paper</span>
            </button>
            <button
              type="button"
              onClick={() => setOledTheme(true)}
              className={`h-8 rounded-[6px] text-[11px] font-semibold flex items-center justify-center gap-1 transition-colors ${
                oledTheme ? 'bg-[#1D4ED8] text-white' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Moon className="w-3.5 h-3.5" />
              <span>OLED</span>
            </button>
          </div>
          <div className="px-2 py-1 flex items-center justify-between">
            <PWAInstallButton />
            <span className="tabular-mono text-[10px] text-slate-400">v0.2.2</span>
          </div>
        </div>
      </aside>

      {/* Main Column */}
      <div className={`flex-1 min-w-0 min-h-0 flex flex-col ${inTauri ? 'overflow-y-auto overscroll-contain' : ''}`}>
        {/* 56px Sticky Command Bar */}
        <header className="sticky top-0 z-30 shrink-0 usedrive-topbar border-b px-3 sm:px-6 h-14 flex items-center justify-between gap-2 sm:gap-4">
          <div className="flex items-center gap-2 sm:gap-3 min-w-0">
            {/* Mobile Brand */}
            <button
              onClick={() => {
                setActiveTab('clipboard');
                navigate('/');
              }}
              className="lg:hidden inline-flex items-center gap-2 min-w-0"
            >
              <span className="w-7 h-7 rounded-[8px] bg-[#0037B0] text-white font-display font-bold text-xs flex items-center justify-center shrink-0">
                U
              </span>
              <span className="font-display font-bold text-[15px] text-slate-900 truncate">
                UseDrive
              </span>
            </button>
            <h1 className="hidden lg:block font-display text-[17px] font-semibold text-slate-900 truncate">
              {activeTab === 'clipboard' ? 'Live Clipboard' : 'Drop Links'}
            </h1>
            <span className="hidden md:inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium bg-[#D1FAE5] text-[#064E3B] whitespace-nowrap shrink-0">
              <span className="w-1.5 h-1.5 rounded-full bg-[#006C4A]" />
              {session ? 'Drive Connected' : 'Ready'}
            </span>
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            <div className="lg:hidden">
              <PWAInstallButton compact />
            </div>
            <button
              type="button"
              onClick={() => setOledTheme((v) => !v)}
              title={oledTheme ? 'Switch to Paper Light' : 'Switch to Dark OLED'}
              aria-label={oledTheme ? 'Switch to Paper Light' : 'Switch to Dark OLED'}
              className="w-9 h-9 rounded-[8px] border border-slate-200 bg-white hover:bg-slate-100 text-slate-700 flex items-center justify-center transition-colors shrink-0 lg:hidden"
            >
              {oledTheme ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
            </button>
            {session ? (
              <button
                onClick={handleSignOut}
                className="inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 text-xs font-semibold text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded-[8px] transition-colors whitespace-nowrap shrink-0 min-h-[36px]"
                title={`Signed in as ${session.email} — click to sign out`}
              >
                <span className="hidden sm:inline truncate max-w-[160px]">{session.email}</span>
                <LogOut className="w-3.5 h-3.5 shrink-0" />
              </button>
            ) : (
              <button
                onClick={() => handleSignIn(offlineOAuthEnabled)}
                disabled={isSigningIn}
                className="px-3 sm:px-4 py-2 text-xs font-bold text-white bg-[#0037B0] hover:bg-[#1D4ED8] disabled:opacity-50 rounded-[8px] transition-colors whitespace-nowrap shrink-0 min-h-[36px]"
              >
                {isSigningIn ? (
                  'Connecting...'
                ) : (
                  <>
                    Sign in<span className="hidden sm:inline"> with Google</span>
                  </>
                )}
              </button>
            )}
          </div>
        </header>

        <StorageMeterBar
          accessToken={session?.accessToken || null}
          refreshKey={storageRefreshKey}
        />

      {authError && (
        <div className="bg-amber-50 border-b border-amber-200 px-4 sm:px-6 py-2.5 flex items-center justify-between gap-3 text-xs text-amber-900">
          <span>{authError}</span>
          <button
            onClick={() => setAuthError(null)}
            className="text-amber-700 hover:text-amber-900 shrink-0"
            aria-label="Dismiss notice"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {shareBanner && (
        <div className="bg-blue-50 border-b border-blue-200 px-4 sm:px-6 py-2.5 flex items-center justify-between gap-3 text-xs text-blue-900">
          <span>{shareBanner}</span>
          <button
            onClick={() => setShareBanner(null)}
            className="text-blue-700 hover:text-blue-900 shrink-0"
            aria-label="Dismiss notice"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      <main className="flex-1 min-w-0 flex flex-col">
        {activeTab === 'clipboard' ? (
          <ClipboardView
            isSignedIn={Boolean(session)}
            session={session}
            offlineOAuthEnabled={offlineOAuthEnabled}
            hasMasterKey={hasMasterKey}
            liveText={clipboardSnap.liveText}
            liveDeviceLabel={clipboardSnap.liveDeviceLabel}
            items={clipboardSnap.items}
            history={clipboardSnap.history}
            hasMoreHistory={clipboardSnap.hasMoreHistory}
            isLoadingArchive={clipboardSnap.isLoadingArchive}
            status={clipboardSnap.status}
            onLiveTextChange={text => engineRef.current?.setLiveText(text)}
            onRecordHistory={text => engineRef.current?.recordHistory(text)}
            onUploadImage={async (blob, name) => {
              await engineRef.current?.uploadClipboardImage(blob, name);
              setStorageRefreshKey(k => k + 1);
            }}
            onDownloadImage={imageFileId => {
              if (!engineRef.current) return Promise.reject(new Error('Sync engine not ready'));
              return engineRef.current.downloadClipboardImage(imageFileId);
            }}
            onLoadOlderHistory={() => engineRef.current?.loadOlderHistory() || Promise.resolve(0)}
            onPinItem={text => engineRef.current?.pinItem(text)}
            onDeleteItem={id => {
              engineRef.current?.deleteItem(id);
              setStorageRefreshKey(k => k + 1);
            }}
            onDeleteHistoryItem={id => engineRef.current?.deleteHistoryItem(id)}
            onClearHistory={() => engineRef.current?.clearHistory()}
            onClearLive={() => engineRef.current?.clearLiveText()}
            onSyncNow={() => engineRef.current?.syncNow(true)}
            onSignIn={() => handleSignIn(offlineOAuthEnabled)}
          />
        ) : (
          <DropLinksView
            session={session}
            offlineOAuthEnabled={offlineOAuthEnabled}
            hasMasterKey={hasMasterKey}
            deviceFiles={clipboardSnap.deviceFiles}
            currentDeviceId={engineRef.current?.getDeviceId() || ''}
            onlineDevices={clipboardSnap.onlineDevices}
            incomingDirect={incomingDirect}
            onDismissIncoming={id => directRef.current?.dismissIncoming(id)}
            onTryDirectTransfer={(file, targetDeviceId, onProgress) => {
              if (!directRef.current) return Promise.resolve({ delivered: false, speedBps: 0 });
              return directRef.current.sendFileDirect(file, targetDeviceId, onProgress);
            }}
            pendingSharedFiles={pendingSharedFiles}
            onConsumeSharedFiles={() => setPendingSharedFiles([])}
            initialSubTab={dropsInitialSubTab}
            onAddDeviceFile={meta => {
              engineRef.current?.addDeviceFile(meta);
              setStorageRefreshKey(k => k + 1);
            }}
            onRecordDeviceFileDownload={id =>
              engineRef.current?.recordDeviceFileDownload(id) || { nextCount: 0, shouldBurn: false }
            }
            onDeleteDeviceFile={id => {
              engineRef.current?.deleteDeviceFile(id);
              setStorageRefreshKey(k => k + 1);
            }}
            onSyncNow={() => engineRef.current?.syncNow(true)}
            onSignIn={handleSignIn}
            onNavigateToDrop={token => navigate(`/?d=${encodeURIComponent(token)}`)}
          />
        )}
      </main>

        <footer className="shrink-0 border-t border-slate-200 bg-white px-4 sm:px-6 py-4 pb-24 lg:pb-4 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
          <span>Data stays in your own Google Drive</span>
          <div className="flex items-center gap-3">
            <a href="/privacy" target="_blank" rel="noopener noreferrer" className="hover:text-slate-800 transition-colors">
              Privacy Policy
            </a>
            <span aria-hidden="true">·</span>
            <a href="/terms" target="_blank" rel="noopener noreferrer" className="hover:text-slate-800 transition-colors">
              Terms of Service
            </a>
          </div>
        </footer>
      </div>
      </div>

      {/* Mobile PWA Bottom Navigation Bar */}
      <nav
        className="lg:hidden fixed bottom-0 inset-x-0 z-30 h-16 usedrive-topbar border-t flex items-center justify-around px-4"
        style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}
        aria-label="Mobile navigation"
      >
        <button
          type="button"
          onClick={() => setActiveTab('clipboard')}
          className={`flex flex-col items-center justify-center gap-1 px-4 py-1.5 rounded-xl text-[11px] font-semibold transition-colors ${
            activeTab === 'clipboard' ? 'text-[#0037B0]' : 'text-slate-500'
          }`}
        >
          <Clipboard className="w-5 h-5" />
          <span>Clipboard</span>
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('drops')}
          className={`flex flex-col items-center justify-center gap-1 px-4 py-1.5 rounded-xl text-[11px] font-semibold transition-colors ${
            activeTab === 'drops' ? 'text-[#0037B0]' : 'text-slate-500'
          }`}
        >
          <Link2 className="w-5 h-5" />
          <span>Drop Links</span>
        </button>
      </nav>
    </div>
  );
}
