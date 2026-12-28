import React, { useEffect, useState } from 'react';
import { Download, ExternalLink, Laptop, Monitor, Smartphone, X } from 'lucide-react';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

const RELEASES_URL = 'https://github.com/karanraj-ux/Matrix-Workspace-/releases/latest';

interface PWAInstallButtonProps {
  compact?: boolean;
}

export const PWAInstallButton: React.FC<PWAInstallButtonProps> = ({ compact = false }) => {
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [isInstalled, setIsInstalled] = useState(false);
  const [isIOS, setIsIOS] = useState(false);
  const [showMenu, setShowMenu] = useState(false);
  const [showIOSGuide, setShowIOSGuide] = useState(false);

  useEffect(() => {
    const standalone =
      window.matchMedia('(display-mode: standalone)').matches ||
      (window.navigator as unknown as { standalone?: boolean }).standalone === true;
    setIsInstalled(standalone);

    const ua = window.navigator.userAgent.toLowerCase();
    setIsIOS(/iphone|ipad|ipod/.test(ua));

    const onBeforeInstall = (e: Event) => {
      e.preventDefault();
      setDeferredPrompt(e as BeforeInstallPromptEvent);
    };
    const onInstalled = () => {
      setIsInstalled(true);
      setDeferredPrompt(null);
    };

    window.addEventListener('beforeinstallprompt', onBeforeInstall);
    window.addEventListener('appinstalled', onInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', onBeforeInstall);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, []);

  const handleInstallPWA = async () => {
    if (deferredPrompt) {
      await deferredPrompt.prompt();
      const { outcome } = await deferredPrompt.userChoice;
      if (outcome === 'accepted') {
        setIsInstalled(true);
        setDeferredPrompt(null);
        setShowMenu(false);
      }
      return;
    }
    setShowIOSGuide(true);
  };

  return (
    <>
      <button
        type="button"
        onClick={() => {
          setShowIOSGuide(false);
          setShowMenu(true);
        }}
        title={isInstalled ? 'Desktop apps' : 'Download app'}
        aria-label={isInstalled ? 'Desktop apps' : 'Download app'}
        className={
          compact
            ? 'inline-flex items-center justify-center gap-1.5 w-9 h-9 md:w-auto md:px-2.5 rounded-[8px] border border-slate-200 bg-white hover:bg-slate-100 text-xs font-medium text-blue-700 transition-colors whitespace-nowrap shrink-0'
            : 'inline-flex items-center gap-1.5 text-xs font-medium text-blue-700 hover:text-blue-800 transition-colors whitespace-nowrap shrink-0'
        }
      >
        <Download className="w-3.5 h-3.5 shrink-0" />
        <span className={compact ? 'hidden md:inline' : ''}>
          {isInstalled ? 'Desktop apps' : 'Download app'}
        </span>
      </button>

      {showMenu && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-[2px] flex items-center justify-center p-4"
          onClick={() => setShowMenu(false)}
        >
          <div
            className="bg-white border border-slate-200 rounded-2xl p-5 max-w-sm w-full space-y-3 text-left shadow-xl"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="Download UseDrive"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">Get UseDrive</h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  Install on your phone or dock on any edge of Windows &amp; Mac.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowMenu(false)}
                className="p-1 text-slate-400 hover:text-slate-700 rounded-lg"
                aria-label="Close download menu"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-2">
              {!isInstalled && (
                <button
                  type="button"
                  onClick={() => void handleInstallPWA()}
                  className="w-full flex items-center justify-between gap-3 p-3 rounded-xl border border-slate-200 hover:border-blue-300 hover:bg-blue-50/50 transition-colors text-left"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <span className="w-9 h-9 rounded-lg bg-blue-50 text-blue-700 flex items-center justify-center shrink-0">
                      <Smartphone className="w-4 h-4" />
                    </span>
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-slate-900">
                        {isIOS ? 'iPhone / iPad (PWA)' : 'Android & Browser (PWA)'}
                      </div>
                      <div className="text-[11px] text-slate-500 truncate">
                        {deferredPrompt
                          ? 'One-tap install · works offline'
                          : isIOS
                          ? 'Tap Share → Add to Home Screen'
                          : 'Install from browser menu · works offline'}
                      </div>
                    </div>
                  </div>
                  <Download className="w-4 h-4 text-blue-700 shrink-0" />
                </button>
              )}

              {showIOSGuide && (
                <div className="rounded-xl bg-slate-50 border border-slate-200 p-3 text-[11px] text-slate-600 leading-relaxed">
                  {isIOS ? (
                    <>
                      In Safari, tap the <strong>Share</strong> icon, then select{' '}
                      <strong>Add to Home Screen</strong>.
                    </>
                  ) : (
                    <>
                      Open your browser menu (<strong>⋮</strong>) and tap{' '}
                      <strong>Install app</strong> or <strong>Add to Home screen</strong>.
                    </>
                  )}
                </div>
              )}

              <a
                href={RELEASES_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="w-full flex items-center justify-between gap-3 p-3 rounded-xl border border-slate-200 hover:border-slate-300 hover:bg-slate-50 transition-colors"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <span className="w-9 h-9 rounded-lg bg-slate-100 text-slate-800 flex items-center justify-center shrink-0">
                    <Monitor className="w-4 h-4" />
                  </span>
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-slate-900">
                      Windows (.exe / .msi)
                    </div>
                    <div className="text-[11px] text-slate-500 truncate">
                      Tauri v2 · Win 10/11 · 4-edge perch
                    </div>
                  </div>
                </div>
                <ExternalLink className="w-4 h-4 text-slate-400 shrink-0" />
              </a>

              <a
                href={RELEASES_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="w-full flex items-center justify-between gap-3 p-3 rounded-xl border border-slate-200 hover:border-slate-300 hover:bg-slate-50 transition-colors"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <span className="w-9 h-9 rounded-lg bg-slate-100 text-slate-800 flex items-center justify-center shrink-0">
                    <Laptop className="w-4 h-4" />
                  </span>
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-slate-900">
                      macOS (.dmg Universal)
                    </div>
                    <div className="text-[11px] text-slate-500 truncate">
                      Apple Silicon &amp; Intel · Cmd+Shift+M
                    </div>
                  </div>
                </div>
                <ExternalLink className="w-4 h-4 text-slate-400 shrink-0" />
              </a>
            </div>

            <p className="text-[11px] text-slate-400 text-center pt-1">
              Dark OLED &amp; Normal Glass modes included on desktop
            </p>
          </div>
        </div>
      )}
    </>
  );
};
