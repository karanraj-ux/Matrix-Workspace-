import React, { useEffect, useState } from 'react';
import {
  Clipboard,
  HardDrive,
  Link2,
  Maximize2,
  Minimize2,
  Moon,
  ShieldCheck,
  SlidersHorizontal,
  Sun,
  Upload,
} from 'lucide-react';
import {
  getPerchState,
  isTauriDesktop,
  setPerchEdge,
  setPerchExpanded,
  updatePerchPrefs,
  type PerchEdge,
  type PerchState,
} from '../services/tauriPerch';

type PerchTab = 'shelf' | 'clipboard' | 'drops' | 'settings';

interface PerchOverlayProps {
  userEmail?: string;
  onOpenTab?: (tab: 'clipboard' | 'drops') => void;
}

const DEFAULT_STATE: PerchState = {
  edge: 'top',
  expanded: false,
  autoHide: false,
  hideOnFullscreen: true,
  oledMode: true,
};

const EDGES: { id: PerchEdge; label: string }[] = [
  { id: 'top', label: 'Top' },
  { id: 'right', label: 'Right' },
  { id: 'bottom', label: 'Bottom' },
  { id: 'left', label: 'Left' },
];

export const PerchOverlay: React.FC<PerchOverlayProps> = ({ userEmail, onOpenTab }) => {
  const [perch, setPerch] = useState<PerchState>(DEFAULT_STATE);
  const [activeTab, setActiveTab] = useState<PerchTab>('shelf');
  const [oledShift, setOledShift] = useState(0);

  useEffect(() => {
    if (!isTauriDesktop()) return;
    let mounted = true;
    getPerchState()
      .then((s) => {
        if (mounted && s) setPerch(s);
      })
      .catch(() => {});

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && perch.expanded) {
        void toggleExpanded(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      mounted = false;
      window.removeEventListener('keydown', onKeyDown);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [perch.expanded]);

  // Subtle 2px pixel shift in Dark OLED mode to reduce static burn-in risk
  useEffect(() => {
    if (!perch.oledMode || perch.expanded) {
      setOledShift(0);
      return;
    }
    const timer = window.setInterval(() => {
      setOledShift((prev) => (prev === 0 ? 1 : prev === 1 ? -1 : 0));
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [perch.oledMode, perch.expanded]);

  const toggleExpanded = async (next: boolean) => {
    setPerch((prev) => ({ ...prev, expanded: next }));
    const updated = await setPerchExpanded(next);
    if (updated) setPerch(updated);
  };

  const handleEdgeChange = async (edge: PerchEdge) => {
    setPerch((prev) => ({ ...prev, edge }));
    const updated = await setPerchEdge(edge);
    if (updated) setPerch(updated);
  };

  const handlePrefChange = async (patch: Partial<Pick<PerchState, 'autoHide' | 'hideOnFullscreen' | 'oledMode'>>) => {
    const nextPrefs = {
      autoHide: patch.autoHide ?? perch.autoHide,
      hideOnFullscreen: patch.hideOnFullscreen ?? perch.hideOnFullscreen,
      oledMode: patch.oledMode ?? perch.oledMode,
    };
    setPerch((prev) => ({ ...prev, ...nextPrefs }));
    const updated = await updatePerchPrefs(nextPrefs);
    if (updated) setPerch(updated);
  };

  const isVertical = perch.edge === 'left' || perch.edge === 'right';
  const oled = perch.oledMode;

  const surfaceCls = oled
    ? 'bg-[#09090B]/92 text-zinc-100 border border-white/12 shadow-[0_12px_36px_rgba(0,0,0,0.65)]'
    : 'bg-white/86 text-slate-900 border border-slate-900/10 shadow-[0_12px_36px_rgba(15,23,42,0.16)]';

  const mutedTextCls = oled ? 'text-zinc-400' : 'text-slate-500';
  const subtleCardCls = oled
    ? 'bg-white/[0.04] border border-white/10 hover:bg-white/[0.07]'
    : 'bg-slate-900/[0.03] border border-slate-900/8 hover:bg-slate-900/[0.06]';

  const pillBtnActive = oled
    ? 'bg-white text-zinc-950 font-semibold'
    : 'bg-slate-900 text-white font-semibold';
  const pillBtnIdle = oled
    ? 'text-zinc-400 hover:text-zinc-100 hover:bg-white/8'
    : 'text-slate-600 hover:text-slate-900 hover:bg-slate-900/6';

  const initial = userEmail ? userEmail.charAt(0).toUpperCase() : 'M';

  // Collapsed pill view (adapts to Top/Bottom horizontal OR Left/Right vertical)
  if (!perch.expanded) {
    return (
      <div
        className="w-screen h-screen flex items-center justify-center bg-transparent select-none overflow-hidden"
        style={{
          transform: isVertical
            ? `translateY(${oledShift}px)`
            : `translateX(${oledShift}px)`,
        }}
      >
        <button
          type="button"
          onClick={() => void toggleExpanded(true)}
          aria-label="Open UseDrive Perch"
          className={`backdrop-blur-2xl rounded-full transition-all duration-200 focus-visible:outline-none focus-visible:ring-2 ${
            oled
              ? 'focus-visible:ring-sky-400/70'
              : 'focus-visible:ring-blue-600/70'
          } ${surfaceCls} ${
            isVertical
              ? 'w-[38px] h-[204px] flex flex-col items-center justify-between py-3 px-1'
              : 'h-[36px] w-[236px] flex items-center justify-between px-3'
          }`}
        >
          <span className="flex items-center gap-2">
            <span
              className={`w-5 h-5 rounded-full text-[11px] font-bold flex items-center justify-center ${
                oled ? 'bg-sky-500/20 text-sky-300' : 'bg-blue-600/12 text-blue-700'
              }`}
            >
              {initial}
            </span>
            {!isVertical && (
              <span className="text-[12px] font-semibold tracking-tight truncate max-w-[116px]">
                UseDrive
              </span>
            )}
          </span>

          <span
            className={`flex items-center gap-1.5 ${
              isVertical ? 'flex-col' : ''
            }`}
          >
            <span
              className="w-2 h-2 rounded-full bg-emerald-400"
              title="Protected (sync healthy)"
            />
            <span
              className={`text-[10px] font-medium ${mutedTextCls} ${
                isVertical ? '[writing-mode:vertical-rl]' : ''
              }`}
            >
              {isVertical ? 'OK' : 'Protected'}
            </span>
          </span>

          <Maximize2 className={`w-3.5 h-3.5 ${mutedTextCls}`} />
        </button>
      </div>
    );
  }

  // Expanded island / side drawer view
  return (
    <div className="w-screen h-screen p-1.5 bg-transparent select-none overflow-hidden">
      <div
        className={`w-full h-full rounded-2xl backdrop-blur-2xl flex flex-col overflow-hidden transition-colors duration-200 ${surfaceCls}`}
      >
        {/* Header bar */}
        <header
          className={`flex items-center justify-between px-3.5 py-2.5 border-b ${
            oled ? 'border-white/10' : 'border-slate-900/10'
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            <span
              className={`w-6 h-6 rounded-lg text-[11px] font-bold flex items-center justify-center shrink-0 ${
                oled ? 'bg-sky-500/20 text-sky-300' : 'bg-blue-600/12 text-blue-700'
              }`}
            >
              {initial}
            </span>
            <div className="min-w-0">
              <div className="text-[13px] font-semibold leading-tight truncate">
                UseDrive
              </div>
              <div className={`text-[10px] flex items-center gap-1 ${mutedTextCls}`}>
                <ShieldCheck className="w-3 h-3 text-emerald-400 shrink-0" />
                <span className="truncate">
                  {userEmail ? 'Protected • Synced' : 'Sign in to sync Drive'}
                </span>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            {/* Dark OLED / Normal mode toggle */}
            <button
              type="button"
              onClick={() => void handlePrefChange({ oledMode: !oled })}
              title={oled ? 'Switch to Normal Light Glass' : 'Switch to Dark OLED'}
              aria-label={oled ? 'Switch to Normal Light Glass' : 'Switch to Dark OLED'}
              className={`w-8 h-8 rounded-lg flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${pillBtnIdle}`}
            >
              {oled ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
            </button>
            <button
              type="button"
              onClick={() => void toggleExpanded(false)}
              title="Collapse to edge pill (Esc)"
              aria-label="Collapse to edge pill"
              className={`w-8 h-8 rounded-lg flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${pillBtnIdle}`}
            >
              <Minimize2 className="w-4 h-4" />
            </button>
          </div>
        </header>

        {/* Tabs */}
        <nav
          className={`flex items-center gap-1 px-3 py-2 border-b ${
            oled ? 'border-white/8' : 'border-slate-900/8'
          }`}
          aria-label="Perch sections"
        >
          {(
            [
              { id: 'shelf', label: 'Shelf', icon: HardDrive },
              { id: 'clipboard', label: 'Clipboard', icon: Clipboard },
              { id: 'drops', label: 'Drops', icon: Link2 },
              { id: 'settings', label: 'Perch', icon: SlidersHorizontal },
            ] as const
          ).map(({ id, label, icon: Icon }) => {
            const active = activeTab === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => setActiveTab(id)}
                className={`flex-1 h-8 px-2 rounded-lg text-[11px] flex items-center justify-center gap-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${
                  active ? pillBtnActive : pillBtnIdle
                }`}
              >
                <Icon className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">{label}</span>
              </button>
            );
          })}
        </nav>

        {/* Body */}
        <main className="flex-1 overflow-y-auto p-3.5 space-y-3">
          {activeTab === 'shelf' && (
            <>
              <div
                className={`rounded-xl border border-dashed p-5 text-center transition-colors ${
                  oled
                    ? 'border-white/15 bg-white/[0.03]'
                    : 'border-slate-900/15 bg-slate-900/[0.02]'
                }`}
              >
                <Upload className={`w-5 h-5 mx-auto mb-2 ${mutedTextCls}`} />
                <p className="text-[12px] font-medium">Drop files to stage & encrypt</p>
                <p className={`text-[11px] mt-1 ${mutedTextCls}`}>
                  Splits cleanly across connected Google Drive, OneDrive & Dropbox.
                </p>
              </div>
              <div className={`rounded-xl p-3 flex items-center justify-between ${subtleCardCls}`}>
                <div>
                  <div className="text-[12px] font-medium">Storage health</div>
                  <div className={`text-[11px] ${mutedTextCls}`}>Protected • Auto-repair ready</div>
                </div>
                <span className="w-2.5 h-2.5 rounded-full bg-emerald-400" />
              </div>
            </>
          )}

          {activeTab === 'clipboard' && (
            <div className="space-y-2">
              <div className={`rounded-xl p-3 ${subtleCardCls}`}>
                <div className="text-[12px] font-medium">Live Cross-Device Clipboard</div>
                <p className={`text-[11px] mt-1 ${mutedTextCls}`}>
                  Copy text or images on your laptop or phone PWA to sync here instantly.
                </p>
              </div>
              <button
                type="button"
                onClick={() => onOpenTab?.('clipboard')}
                className={`w-full h-9 rounded-lg text-[12px] transition-colors ${pillBtnActive}`}
              >
                Open Full Clipboard View
              </button>
            </div>
          )}

          {activeTab === 'drops' && (
            <div className="space-y-2">
              <div className={`rounded-xl p-3 ${subtleCardCls}`}>
                <div className="text-[12px] font-medium">Blind Drop Links</div>
                <p className={`text-[11px] mt-1 ${mutedTextCls}`}>
                  Create expiring, download-capped links backed directly by your own Drive.
                </p>
              </div>
              <button
                type="button"
                onClick={() => onOpenTab?.('drops')}
                className={`w-full h-9 rounded-lg text-[12px] transition-colors ${pillBtnActive}`}
              >
                Manage Drop Links
              </button>
            </div>
          )}

          {activeTab === 'settings' && (
            <div className="space-y-3">
              {/* Theme Mode */}
              <div>
                <div className={`text-[11px] font-medium mb-1.5 ${mutedTextCls}`}>
                  Appearance
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  <button
                    type="button"
                    onClick={() => void handlePrefChange({ oledMode: true })}
                    className={`h-9 rounded-lg text-[12px] flex items-center justify-center gap-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${
                      oled ? pillBtnActive : subtleCardCls
                    }`}
                  >
                    <Moon className="w-3.5 h-3.5" />
                    Dark OLED
                  </button>
                  <button
                    type="button"
                    onClick={() => void handlePrefChange({ oledMode: false })}
                    className={`h-9 rounded-lg text-[12px] flex items-center justify-center gap-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${
                      !oled ? pillBtnActive : subtleCardCls
                    }`}
                  >
                    <Sun className="w-3.5 h-3.5" />
                    Normal Glass
                  </button>
                </div>
              </div>

              {/* Edge Dock Switcher */}
              <div>
                <div className={`text-[11px] font-medium mb-1.5 ${mutedTextCls}`}>
                  Dock Edge (any side of laptop / Mac)
                </div>
                <div className="grid grid-cols-4 gap-1.5">
                  {EDGES.map((e) => (
                    <button
                      key={e.id}
                      type="button"
                      onClick={() => void handleEdgeChange(e.id)}
                      className={`h-9 rounded-lg text-[11px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${
                        perch.edge === e.id ? pillBtnActive : subtleCardCls
                      }`}
                    >
                      {e.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Behavior toggles */}
              <div className="space-y-2">
                <label className={`rounded-xl px-3 py-2.5 flex items-center justify-between cursor-pointer ${subtleCardCls}`}>
                  <span className="text-[12px]">Auto-hide when idle</span>
                  <input
                    type="checkbox"
                    checked={perch.autoHide}
                    onChange={(e) => void handlePrefChange({ autoHide: e.target.checked })}
                    className="accent-blue-600 w-4 h-4"
                  />
                </label>
                <label className={`rounded-xl px-3 py-2.5 flex items-center justify-between cursor-pointer ${subtleCardCls}`}>
                  <span className="text-[12px]">Hide over fullscreen apps</span>
                  <input
                    type="checkbox"
                    checked={perch.hideOnFullscreen}
                    onChange={(e) => void handlePrefChange({ hideOnFullscreen: e.target.checked })}
                    className="accent-blue-600 w-4 h-4"
                  />
                </label>
              </div>
            </div>
          )}
        </main>
      </div>
    </div>
  );
};
