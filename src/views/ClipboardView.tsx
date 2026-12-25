import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Copy,
  ExternalLink,
  Pin,
  RefreshCw,
  Search,
  Trash2,
  ArrowUpLeft,
  X,
} from 'lucide-react';
import type { ClipboardItem, SyncStatusState } from '../types/app';
import {
  classifyContent,
  getSafeExternalUrl,
  HISTORY_LIMIT,
} from '../services/driveClipboardEngine';
import { formatExactTimestamp, formatRelativeTime } from '../utils/formatters';

interface ClipboardViewProps {
  isSignedIn: boolean;
  liveText: string;
  liveDeviceLabel: string;
  items: ClipboardItem[];
  history: ClipboardItem[];
  status: SyncStatusState;
  onLiveTextChange: (text: string) => void;
  onRecordHistory: (text: string) => void;
  onPinItem: (text: string) => void;
  onDeleteItem: (id: string) => void;
  onDeleteHistoryItem: (id: string) => void;
  onClearHistory: () => void;
  onClearLive: () => void;
  onSyncNow: () => void;
  onSignIn: () => void;
}

export const ClipboardView: React.FC<ClipboardViewProps> = ({
  isSignedIn,
  liveText,
  liveDeviceLabel,
  items,
  history,
  status,
  onLiveTextChange,
  onRecordHistory,
  onPinItem,
  onDeleteItem,
  onDeleteHistoryItem,
  onClearHistory,
  onClearLive,
  onSyncNow,
  onSignIn,
}) => {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [monoMode, setMonoMode] = useState<'auto' | 'mono' | 'sans'>('auto');
  const [autoCopy, setAutoCopy] = useState(false);
  const [listTab, setListTab] = useState<'history' | 'pinned'>('history');
  const [searchQuery, setSearchQuery] = useState('');
  const [filterKind, setFilterKind] = useState<'all' | 'text' | 'url' | 'code'>('all');
  const [confirmClearHistory, setConfirmClearHistory] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [, setTick] = useState(0);
  const lastAutoCopiedRef = useRef<string>('');
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  // Keep relative timestamps gently updated
  useEffect(() => {
    const id = setInterval(() => setTick(t => t + 1), 15_000);
    return () => clearInterval(id);
  }, []);

  // Optional auto-copy when tab is focused and remote device updates liveText
  useEffect(() => {
    if (!autoCopy || !liveText || liveText === lastAutoCopiedRef.current) return;
    if (document.visibilityState !== 'visible' || !document.hasFocus()) return;
    if (navigator.clipboard?.writeText) {
      navigator.clipboard
        .writeText(liveText)
        .then(() => {
          lastAutoCopiedRef.current = liveText;
          setNotice('Copied incoming update to clipboard');
          setTimeout(() => setNotice(null), 2200);
        })
        .catch(() => {
          // browsers may block writes without recent gesture
        });
    }
  }, [autoCopy, liveText]);

  const detectedKind = useMemo(() => classifyContent(liveText), [liveText]);
  const useMonospace = monoMode === 'mono' || (monoMode === 'auto' && detectedKind === 'code');
  const liveUrl = useMemo(() => getSafeExternalUrl(liveText), [liveText]);
  const wordCount = useMemo(() => {
    const trimmed = liveText.trim();
    if (!trimmed) return 0;
    return trimmed.split(/\s+/).length;
  }, [liveText]);

  const sourceList = listTab === 'history' ? history : items;

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return sourceList.filter(item => {
      if (filterKind !== 'all' && item.kind !== filterKind) return false;
      if (q && !item.content.toLowerCase().includes(q) && !item.deviceLabel.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [sourceList, filterKind, searchQuery]);

  const copyText = async (text: string, key: string) => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      lastAutoCopiedRef.current = text;
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(prev => (prev === key ? null : prev)), 1800);
    } catch {
      setNotice('Clipboard access blocked by browser. Select and copy manually.');
      setTimeout(() => setNotice(null), 2800);
    }
  };

  const handlePasteFromClipboard = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        onLiveTextChange(text);
        onRecordHistory(text);
      }
    } catch {
      setNotice('Paste directly inside the box with Ctrl+V or long-press.');
      setTimeout(() => setNotice(null), 2800);
    }
  };

  const handleTextareaPaste = () => {
    // Capture the resulting full textarea value immediately after paste commits
    requestAnimationFrame(() => {
      const val = textareaRef.current?.value;
      if (val && val.trim()) {
        onRecordHistory(val);
      }
    });
  };

  const handlePinWithNotice = (text: string) => {
    onPinItem(text);
    setNotice('Pinned to synced snippets');
    setTimeout(() => setNotice(null), 1800);
  };

  const statusText = (() => {
    if (!isSignedIn) return 'Local draft · Sign in with Google to sync across devices';
    if (status.phase === 'syncing') return 'Syncing with Google Drive';
    if (status.phase === 'offline') return 'Offline · Changes saved locally';
    if (status.phase === 'error') return status.error || 'Sync interrupted';
    const devicesLabel = status.activeDevices === 1 ? '1 device' : `${status.activeDevices} devices`;
    return `Synced via Google Drive · ${devicesLabel} · ${formatRelativeTime(status.lastSyncedAt)}`;
  })();

  return (
    <div className="max-w-4xl mx-auto w-full px-4 sm:px-6 py-6 sm:py-8 space-y-8">
      {/* Page Intro + Unboxed Sync Status */}
      <section className="space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
          <div>
            <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight text-slate-900 text-balance">
              Live Clipboard
            </h1>
            <p className="mt-1 text-sm text-slate-600 tabular-nums">
              <span>{statusText}</span>
              {liveDeviceLabel && liveText && (
                <>
                  <span aria-hidden="true"> · </span>
                  <span>Last edit: {liveDeviceLabel}</span>
                </>
              )}
            </p>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            {!isSignedIn && (
              <button
                onClick={onSignIn}
                className="px-4 py-2 text-sm font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-lg transition-colors whitespace-nowrap shrink-0 min-h-[40px]"
              >
                Connect Google Drive
              </button>
            )}
            {isSignedIn && (
              <button
                onClick={onSyncNow}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg transition-colors whitespace-nowrap shrink-0 min-h-[40px]"
                title="Check Google Drive for changes now"
              >
                <RefreshCw
                  className={`w-4 h-4 ${status.phase === 'syncing' ? 'animate-spin' : ''}`}
                />
                <span>Sync now</span>
              </button>
            )}
          </div>
        </div>

        {/* Live Sync Pad (Single-level elevation surface, limitless text) */}
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 border-b border-slate-100 bg-slate-50/70">
            <div className="flex flex-wrap items-center gap-2.5 text-xs text-slate-600">
              <span className="font-medium text-slate-800">
                {detectedKind === 'url' ? 'Link' : detectedKind === 'code' ? 'Code' : 'Text'}
              </span>
              <span aria-hidden="true">·</span>
              <span className="tabular-nums font-mono">{wordCount.toLocaleString()} words</span>
              <span aria-hidden="true">·</span>
              <span className="tabular-nums font-mono">{liveText.length.toLocaleString()} chars</span>
              <span aria-hidden="true">·</span>
              <span className="text-slate-500">No text limit</span>
            </div>

            <div className="flex items-center gap-1 p-0.5 bg-slate-200/70 rounded-lg">
              {(['auto', 'sans', 'mono'] as const).map(mode => (
                <button
                  key={mode}
                  onClick={() => setMonoMode(mode)}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                    monoMode === mode
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {mode === 'auto' ? 'Auto' : mode === 'sans' ? 'Text' : 'Code'}
                </button>
              ))}
            </div>
          </div>

          <textarea
            ref={textareaRef}
            value={liveText}
            onChange={e => onLiveTextChange(e.target.value)}
            onPaste={handleTextareaPaste}
            placeholder="Type or paste any length of text, link, or code snippet here. It syncs straight through your Google Drive app storage and saves automatically to History."
            rows={8}
            spellCheck={!useMonospace}
            className={`w-full p-4 sm:p-5 text-slate-900 placeholder:text-slate-400 bg-white resize-y min-h-[200px] border-0 focus:outline-none focus:ring-0 leading-relaxed ${
              useMonospace ? 'font-mono text-sm' : 'text-[15px]'
            }`}
          />

          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 border-t border-slate-100 bg-slate-50/50">
            <div className="flex flex-wrap items-center gap-2">
              <button
                onClick={() => copyText(liveText, 'live')}
                disabled={!liveText}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-medium text-white bg-blue-700 hover:bg-blue-800 disabled:opacity-40 disabled:cursor-not-allowed rounded-lg transition-colors whitespace-nowrap shrink-0 min-h-[40px]"
              >
                {copiedKey === 'live' ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
                <span>{copiedKey === 'live' ? 'Copied' : 'Copy'}</span>
              </button>

              <button
                onClick={handlePasteFromClipboard}
                className="px-3.5 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg transition-colors whitespace-nowrap shrink-0 min-h-[40px]"
              >
                Paste
              </button>

              <button
                onClick={() => handlePinWithNotice(liveText)}
                disabled={!liveText.trim()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed rounded-lg transition-colors whitespace-nowrap shrink-0 min-h-[40px]"
              >
                <Pin className="w-4 h-4" />
                <span>Pin</span>
              </button>

              {liveUrl && (
                <a
                  href={liveUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium text-blue-700 bg-white border border-slate-200 hover:bg-blue-50 rounded-lg transition-colors whitespace-nowrap shrink-0 min-h-[40px]"
                >
                  <ExternalLink className="w-4 h-4" />
                  <span>Open link</span>
                </a>
              )}

              <button
                onClick={onClearLive}
                disabled={!liveText}
                className="px-3 py-2 text-sm font-medium text-slate-500 hover:text-red-700 hover:bg-red-50 disabled:opacity-40 disabled:cursor-not-allowed rounded-lg transition-colors whitespace-nowrap shrink-0 min-h-[40px]"
              >
                Clear
              </button>
            </div>

            <label className="inline-flex items-center gap-2 text-xs text-slate-600 select-none cursor-pointer whitespace-nowrap shrink-0">
              <input
                type="checkbox"
                checked={autoCopy}
                onChange={e => setAutoCopy(e.target.checked)}
                className="w-4 h-4 rounded border-slate-300 text-blue-700"
              />
              <span>Auto-copy when focused</span>
            </label>
          </div>
        </div>

        {notice && (
          <p className="text-xs text-slate-600" role="status">
            {notice}
          </p>
        )}
      </section>

      {/* Auto-History (up to 100 newest) & Pinned Snippets */}
      <section className="space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-3 flex-wrap">
            <div className="flex items-center gap-0.5 p-0.5 bg-slate-200/70 rounded-lg">
              <button
                onClick={() => {
                  setListTab('history');
                  setConfirmClearHistory(false);
                }}
                className={`px-3 py-1.5 text-sm font-medium rounded-md transition-colors whitespace-nowrap shrink-0 min-h-[36px] tabular-nums ${
                  listTab === 'history'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                History ({history.length}/{HISTORY_LIMIT})
              </button>
              <button
                onClick={() => {
                  setListTab('pinned');
                  setConfirmClearHistory(false);
                }}
                className={`px-3 py-1.5 text-sm font-medium rounded-md transition-colors whitespace-nowrap shrink-0 min-h-[36px] tabular-nums ${
                  listTab === 'pinned'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Pinned ({items.length})
              </button>
            </div>

            {listTab === 'history' && history.length > 0 && (
              confirmClearHistory ? (
                <div className="inline-flex items-center gap-1.5 text-xs">
                  <button
                    onClick={() => {
                      onClearHistory();
                      setConfirmClearHistory(false);
                    }}
                    className="px-2.5 py-1.5 font-medium text-white bg-red-600 hover:bg-red-700 rounded-md transition-colors whitespace-nowrap"
                  >
                    Confirm clear
                  </button>
                  <button
                    onClick={() => setConfirmClearHistory(false)}
                    className="px-2 py-1.5 font-medium text-slate-600 hover:text-slate-900 rounded-md transition-colors"
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <button
                  onClick={() => setConfirmClearHistory(true)}
                  className="text-xs font-medium text-slate-500 hover:text-red-700 transition-colors whitespace-nowrap"
                >
                  Clear history
                </button>
              )
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={e => setSearchQuery(e.target.value)}
                placeholder={listTab === 'history' ? 'Search history' : 'Search pinned'}
                className="pl-9 pr-8 py-1.5 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 placeholder:text-slate-400 w-44 sm:w-52 min-h-[38px]"
              />
              {searchQuery && (
                <button
                  onClick={() => setSearchQuery('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700"
                  aria-label="Clear search"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            <div className="flex items-center gap-0.5 p-0.5 bg-slate-200/70 rounded-lg">
              {(['all', 'text', 'url', 'code'] as const).map(kind => (
                <button
                  key={kind}
                  onClick={() => setFilterKind(kind)}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 min-h-[32px] ${
                    filterKind === kind
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {kind === 'all' ? 'All' : kind === 'url' ? 'Links' : kind === 'code' ? 'Code' : 'Text'}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl divide-y divide-slate-100">
          {filteredItems.length === 0 ? (
            <div className="px-6 py-12 text-center space-y-2">
              <p className="text-sm font-medium text-slate-700">
                {sourceList.length === 0
                  ? listTab === 'history'
                    ? 'No clipboard history yet'
                    : 'No pinned snippets yet'
                  : 'No entries match your filter'}
              </p>
              <p className="text-xs text-slate-500">
                {sourceList.length === 0
                  ? listTab === 'history'
                    ? 'Paste, clear, or pause after typing above — the newest 100 entries save here automatically with timestamps.'
                    : 'Click Pin on any clipboard text or history entry to keep it saved permanently.'
                  : 'Try clearing your search or switching back to All.'}
              </p>
            </div>
          ) : (
            filteredItems.map(item => {
              const safeUrl = item.kind === 'url' ? getSafeExternalUrl(item.content) : null;
              const isHistory = listTab === 'history';
              const exactTime = formatExactTimestamp(item.createdAt);
              return (
                <article
                  key={item.id}
                  className="px-4 sm:px-5 py-4 flex flex-col sm:flex-row sm:items-start justify-between gap-4 hover:bg-slate-50/60 transition-colors"
                >
                  <div className="min-w-0 flex-1 space-y-2">
                    <div className="flex flex-wrap items-center gap-1.5 text-xs text-slate-500 tabular-nums">
                      <span className="capitalize">
                        {item.kind === 'url' ? 'Link' : item.kind}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>{item.deviceLabel}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono text-slate-600">{exactTime}</span>
                      <span aria-hidden="true">·</span>
                      <span>{formatRelativeTime(item.createdAt)}</span>
                    </div>

                    {safeUrl ? (
                      <a
                        href={safeUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="block text-sm font-medium text-blue-700 hover:underline break-all"
                      >
                        {item.content}
                      </a>
                    ) : (
                      <pre
                        className={`whitespace-pre-wrap break-words text-slate-800 m-0 max-h-60 overflow-y-auto ${
                          item.kind === 'code'
                            ? 'font-mono text-xs sm:text-[13px] bg-slate-50 border border-slate-100 rounded-lg p-3 leading-relaxed'
                            : 'font-sans text-sm leading-relaxed'
                        }`}
                      >
                        {item.content}
                      </pre>
                    )}
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      onClick={() => copyText(item.content, item.id)}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 rounded-lg transition-colors whitespace-nowrap min-h-[36px]"
                      title="Copy entry"
                    >
                      {copiedKey === item.id ? (
                        <Check className="w-3.5 h-3.5 text-emerald-700" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                      <span>{copiedKey === item.id ? 'Copied' : 'Copy'}</span>
                    </button>

                    {isHistory && (
                      <button
                        onClick={() => handlePinWithNotice(item.content)}
                        className="p-2 text-slate-500 hover:text-blue-700 hover:bg-blue-50 rounded-lg transition-colors min-h-[36px] min-w-[36px] flex items-center justify-center"
                        title="Pin permanently"
                        aria-label="Pin entry permanently"
                      >
                        <Pin className="w-4 h-4" />
                      </button>
                    )}

                    <button
                      onClick={() => onLiveTextChange(item.content)}
                      className="p-2 text-slate-500 hover:text-slate-900 hover:bg-slate-100 rounded-lg transition-colors min-h-[36px] min-w-[36px] flex items-center justify-center"
                      title="Load into live pad"
                      aria-label="Load entry into live pad"
                    >
                      <ArrowUpLeft className="w-4 h-4" />
                    </button>

                    <button
                      onClick={() =>
                        isHistory ? onDeleteHistoryItem(item.id) : onDeleteItem(item.id)
                      }
                      className="p-2 text-slate-400 hover:text-red-700 hover:bg-red-50 rounded-lg transition-colors min-h-[36px] min-w-[36px] flex items-center justify-center"
                      title="Delete across devices"
                      aria-label="Delete entry"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </article>
              );
            })
          )}
        </div>
      </section>
    </div>
  );
};
