import React, { useCallback, useEffect, useRef, useState } from 'react';
import { LogOut, X } from 'lucide-react';
import firebaseConfig from '../firebase-applet-config.json';
import {
  DriveClipboardEngine,
  type DriveClipboardSnapshot,
} from './services/driveClipboardEngine';
import type { GoogleAccountSession } from './types/app';
import { ClipboardView } from './views/ClipboardView';
import { DropLinksView } from './views/DropLinksView';
import { PublicDropView } from './views/PublicDropView';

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
  const [session, setSession] = useState<GoogleAccountSession | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [isSigningIn, setIsSigningIn] = useState(false);
  const [offlineOAuthEnabled, setOfflineOAuthEnabled] = useState(false);

  const engineRef = useRef<DriveClipboardEngine | null>(null);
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

  // Check if backend has offline OAuth credentials configured
  useEffect(() => {
    fetch('/api/auth/exchange')
      .then(r => (r.ok ? r.json() : null))
      .then(data => {
        if (data?.offlineEnabled) setOfflineOAuthEnabled(true);
      })
      .catch(() => {
        // ignore in offline mode
      });
  }, []);

  // Initialize pure Google Drive CRDT Live Clipboard engine
  useEffect(() => {
    const engine = new DriveClipboardEngine(
      snap => setClipboardSnap(snap),
      () => {
        setAuthError('Your Google Drive session expired. Click Connect Google to keep syncing.');
      }
    );
    engineRef.current = engine;
    setClipboardSnap(engine.getLocalSnapshot());
    return () => {
      engine.stop();
      engineRef.current = null;
    };
  }, []);

  // Start or refresh sync when owner signs in
  useEffect(() => {
    const engine = engineRef.current;
    if (!engine) return;
    if (session?.accessToken) {
      engine.start(session.accessToken);
    }
  }, [session?.accessToken]);

  const navigate = useCallback((nextPath: string) => {
    window.history.pushState({}, '', nextPath);
    setLocationKey(`${window.location.pathname}${window.location.search}${window.location.hash}`);
  }, []);

  const handleSignIn = useCallback(
    (preferOffline = false) => {
      setAuthError(null);
      if (!window.google?.accounts?.oauth2) {
        setAuthError('Google Sign-In is still loading. Please try again in a moment.');
        return;
      }
      setIsSigningIn(true);

      // Use Authorization Code flow when offline OAuth is configured on the server
      if (preferOffline && offlineOAuthEnabled) {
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
              const exRes = await fetch('/api/auth/exchange', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ code: resp.code, redirectUri: 'postmessage' }),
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
    engineRef.current?.stop();
    setSession(null);
    setAuthError(null);
  };

  // Public Blind Drop route (/?d=<token> or legacy /d/:token) — zero login required
  const dropToken = parseDropTokenFromLocation({
    pathname: window.location.pathname,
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

  return (
    <div className="min-h-screen bg-[#F8FAFC] flex flex-col">
      {/* 3-Zone Top Bar Contract */}
      <header className="sticky top-0 z-30 bg-white border-b border-slate-200 px-4 sm:px-6 h-14 flex items-center justify-between gap-8">
        {/* Zone 1: Brand wordmark */}
        <button
          onClick={() => {
            setActiveTab('clipboard');
            navigate('/');
          }}
          className="text-base font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0"
        >
          DriveShield
        </button>

        {/* Zone 2: Minimal navigation links */}
        <nav className="flex items-center gap-6 text-sm font-medium">
          <button
            onClick={() => setActiveTab('clipboard')}
            className={`py-4 border-b-2 transition-colors whitespace-nowrap shrink-0 ${
              activeTab === 'clipboard'
                ? 'border-blue-700 text-slate-900'
                : 'border-transparent text-slate-600 hover:text-slate-900'
            }`}
          >
            Clipboard
          </button>
          <button
            onClick={() => setActiveTab('drops')}
            className={`py-4 border-b-2 transition-colors whitespace-nowrap shrink-0 ${
              activeTab === 'drops'
                ? 'border-blue-700 text-slate-900'
                : 'border-transparent text-slate-600 hover:text-slate-900'
            }`}
          >
            Drop Links
          </button>
        </nav>

        {/* Zone 3: Single primary action */}
        <div className="flex items-center gap-2 shrink-0">
          {session ? (
            <button
              onClick={handleSignOut}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0 min-h-[36px]"
              title={`Signed in as ${session.email} — click to sign out`}
            >
              <span className="hidden sm:inline truncate max-w-[140px]">{session.email}</span>
              <LogOut className="w-3.5 h-3.5 shrink-0" />
            </button>
          ) : (
            <button
              onClick={() => handleSignIn(offlineOAuthEnabled)}
              disabled={isSigningIn}
              className="px-3.5 py-2 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap shrink-0 min-h-[36px]"
            >
              {isSigningIn ? 'Connecting...' : 'Sign in'}
            </button>
          )}
        </div>
      </header>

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

      <main className="flex-1 flex flex-col">
        {activeTab === 'clipboard' ? (
          <ClipboardView
            isSignedIn={Boolean(session)}
            liveText={clipboardSnap.liveText}
            liveDeviceLabel={clipboardSnap.liveDeviceLabel}
            items={clipboardSnap.items}
            history={clipboardSnap.history}
            status={clipboardSnap.status}
            onLiveTextChange={text => engineRef.current?.setLiveText(text)}
            onRecordHistory={text => engineRef.current?.recordHistory(text)}
            onPinItem={text => engineRef.current?.pinItem(text)}
            onDeleteItem={id => engineRef.current?.deleteItem(id)}
            onDeleteHistoryItem={id => engineRef.current?.deleteHistoryItem(id)}
            onClearHistory={() => engineRef.current?.clearHistory()}
            onClearLive={() => engineRef.current?.clearLiveText()}
            onSyncNow={() => engineRef.current?.syncNow()}
            onSignIn={() => handleSignIn(offlineOAuthEnabled)}
          />
        ) : (
          <DropLinksView
            session={session}
            offlineOAuthEnabled={offlineOAuthEnabled}
            deviceFiles={clipboardSnap.deviceFiles}
            currentDeviceId={engineRef.current?.getDeviceId() || ''}
            onAddDeviceFile={meta => engineRef.current?.addDeviceFile(meta)}
            onDeleteDeviceFile={id => engineRef.current?.deleteDeviceFile(id)}
            onSyncNow={() => engineRef.current?.syncNow()}
            onSignIn={handleSignIn}
            onNavigateToDrop={token => navigate(`/?d=${encodeURIComponent(token)}`)}
          />
        )}
      </main>

      <footer className="border-t border-slate-200 bg-white px-4 sm:px-6 py-4 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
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
  );
}
