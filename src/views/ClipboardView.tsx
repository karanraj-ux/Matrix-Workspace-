import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  ImagePlus,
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
} from '../services/driveClipboardEngine';
import { formatBytes, formatExactTimestamp, formatTimeOnly } from '../utils/formatters';

const AUTO_SYNC_FOCUS_KEY = 'ds_auto_sync_focus_v1';

interface ClipboardViewProps {
  isSignedIn: boolean;
  liveText: string;
  liveDeviceLabel: string;
  items: ClipboardItem[];
  history: ClipboardItem[];
  hasMoreHistory: boolean;
  isLoadingArchive: boolean;
  status: SyncStatusState;
  onLiveTextChange: (text: string) => void;
  onRecordHistory: (text: string) => void;
  onUploadImage: (blob: Blob, name?: string) => Promise<void>;
  onDownloadImage: (imageFileId: string) => Promise<Blob>;
  onLoadOlderHistory: () => Promise<number>;
  onPinItem: (text: string) => void;
  onDeleteItem: (id: string) => void;
  onDeleteHistoryItem: (id: string) => void;
  onClearHistory: () => void;
  onClearLive: () => void;
  onSyncNow: () => void;
  onSignIn: () => void;
}

interface ClipboardImageCardProps {
  item: ClipboardItem;
  onDownloadImage: (imageFileId: string) => Promise<Blob>;
  onNotify: (msg: string) => void;
}

const ClipboardImageCard: React.FC<ClipboardImageCardProps> = ({
  item,
  onDownloadImage,
  onNotify,
}) => {
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [blobState, setBlobState] = useState<Blob | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [copiedImg, setCopiedImg] = useState(false);

  useEffect(() => {
    if (!item.imageFileId) return;
    let active = true;
    let createdUrl: string | null = null;
    setLoadFailed(false);
    onDownloadImage(item.imageFileId)
      .then(blob => {
        if (!active) return;
        setBlobState(blob);
        createdUrl = URL.createObjectURL(blob);
        setPreviewUrl(createdUrl);
      })
      .catch(() => {
        if (active) setLoadFailed(true);
      });
    return () => {
      active = false;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [item.imageFileId, onDownloadImage]);

  const handleCopyImage = async () => {
    if (!blobState) return;
    try {
      let pngBlob = blobState;
      if (blobState.type !== 'image/png') {
        const imgUrl = URL.createObjectURL(blobState);
        try {
          const img = new Image();
          await new Promise<void>((res, rej) => {
            img.onload = () => res();
            img.onerror = () => rej(new Error('decode failed'));
            img.src = imgUrl;
          });
          const canvas = document.createElement('canvas');
          canvas.width = img.naturalWidth;
          canvas.height = img.naturalHeight;
          const ctx = canvas.getContext('2d');
          if (!ctx) throw new Error('canvas unavailable');
          ctx.drawImage(img, 0, 0);
          pngBlob = await new Promise<Blob>((res, rej) =>
            canvas.toBlob(b => (b ? res(b) : rej(new Error('encode failed'))), 'image/png')
          );
        } finally {
          URL.revokeObjectURL(imgUrl);
        }
      }
      const ClipboardItemCtor = (window as unknown as {
        ClipboardItem?: new (data: Record<string, Blob>) => globalThis.ClipboardItem;
      }).ClipboardItem;
      if (!ClipboardItemCtor || !navigator.clipboard?.write) {
        throw new Error('Image copy not supported here');
      }
      await navigator.clipboard.write([new ClipboardItemCtor({ 'image/png': pngBlob })]);
      setCopiedImg(true);
      setTimeout(() => setCopiedImg(false), 1800);
    } catch {
      onNotify('Image copy is not supported on this browser — use Download instead.');
    }
  };

  const handleDownload = () => {
    if (!previewUrl) return;
    const a = document.createElement('a');
    a.href = previewUrl;
    a.download = item.imageName || 'clipboard_image.png';
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  return (
    <div className="space-y-2.5">
      {previewUrl ? (
        <div className="inline-block rounded-lg overflow-hidden border border-slate-200 bg-slate-50">
          <img
            src={previewUrl}
            alt={item.imageName || 'Synced clipboard image'}
            className="max-h-72 max-w-full object-contain block"
          />
        </div>
      ) : loadFailed ? (
        <p className="text-xs text-slate-500">Preview unavailable right now.</p>
      ) : (
        <div className="h-32 w-56 max-w-full bg-slate-100 rounded-lg animate-pulse" />
      )}
      <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 font-mono tabular-nums">
        {item.imageName && <span className="font-sans text-slate-700 truncate max-w-[200px]">{item.imageName}</span>}
        {item.imageWidth && item.imageHeight && (
          <span>
            {item.imageWidth}×{item.imageHeight}
          </span>
        )}
        {typeof item.imageSize === 'number' && <span>{formatBytes(item.imageSize)}</span>}
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={handleCopyImage}
          disabled={!blobState}
          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 disabled:opacity-40 rounded-lg transition-colors whitespace-nowrap min-h-[34px]"
        >
          {copiedImg ? <Check className="w-3.5 h-3.5 text-emerald-700" /> : <Copy className="w-3.5 h-3.5" />}
          <span>{copiedImg ? 'Copied' : 'Copy image'}</span>
        </button>
        <button
          type="button"
          onClick={handleDownload}
          disabled={!previewUrl}
          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 disabled:opacity-40 rounded-lg transition-colors whitespace-nowrap min-h-[34px]"
        >
          <Download className="w-3.5 h-3.5" />
          <span>Download</span>
        </button>
      </div>
    </div>
  );
};

export const ClipboardView: React.FC<ClipboardViewProps> = ({
  isSignedIn,
  liveText,
  liveDeviceLabel,
  items,
  history,
  hasMoreHistory,
  isLoadingArchive,
  status,
  onLiveTextChange,
  onRecordHistory,
  onUploadImage,
  onDownloadImage,
  onLoadOlderHistory,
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
  const [autoSyncFocus, setAutoSyncFocus] = useState<boolean>(() => {
    try {
      return localStorage.getItem(AUTO_SYNC_FOCUS_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [isUploadingImage, setIsUploadingImage] = useState(false);
  const [listTab, setListTab] = useState<'history' | 'pinned'>('history');
  const [searchQuery, setSearchQuery] = useState('');
  const [filterKind, setFilterKind] = useState<'all' | 'text' | 'url' | 'code' | 'image'>('all');
  const [confirmClearHistory, setConfirmClearHistory] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const lastAutoCopiedRef = useRef<string>('');
  const lastAutoSyncedRef = useRef<string>('');
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);

  const showNotice = (msg: string, ms = 2400) => {
    setNotice(msg);
    setTimeout(() => setNotice(prev => (prev === msg ? null : prev)), ms);
  };

  useEffect(() => {
    try {
      localStorage.setItem(AUTO_SYNC_FOCUS_KEY, autoSyncFocus ? '1' : '0');
    } catch {
      // ignore storage failure
    }
  }, [autoSyncFocus]);

  // Optional auto-sync from OS clipboard when tab regains focus (browser-permission gated)
  useEffect(() => {
    if (!autoSyncFocus || !isSignedIn) return;
    const onFocus = async () => {
      if (!navigator.clipboard?.readText) return;
      try {
        const text = await navigator.clipboard.readText();
        if (
          text &&
          text.trim() &&
          text !== lastAutoSyncedRef.current &&
          text !== liveText
        ) {
          lastAutoSyncedRef.current = text;
          onLiveTextChange(text);
          onRecordHistory(text);
          showNotice('Synced clipboard on focus', 1800);
        }
      } catch {
        // browsers silently block readText without granted clipboard-read permission
      }
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [autoSyncFocus, isSignedIn, liveText, onLiveTextChange, onRecordHistory]);

  // Optional auto-copy when tab is focused and remote device updates liveText
  useEffect(() => {
    if (!autoCopy || !liveText || liveText === lastAutoCopiedRef.current) return;
    if (document.visibilityState !== 'visible' || !document.hasFocus()) return;
    if (navigator.clipboard?.writeText) {
      navigator.clipboard
        .writeText(liveText)
        .then(() => {
          lastAutoCopiedRef.current = liveText;
          showNotice('Copied incoming update to clipboard', 2200);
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
      if (q) {
        const hay = `${item.content} ${item.imageName || ''} ${item.deviceLabel} ${item.kind}`.toLowerCase();
        if (!hay.includes(q)) return false;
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

  // Keyboard quick-copy: Ctrl+1..9 / Cmd+1..9 copies visible text item #1–9
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      const digit = Number(e.key);
      if (!Number.isInteger(digit) || digit < 1 || digit > 9) return;
      const target = filteredItems[digit - 1];
      if (!target || target.kind === 'image') return;
      e.preventDefault();
      void copyText(target.content, target.id);
      showNotice(`Copied item #${digit} (${listTab})`, 1600);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [filteredItems, listTab]);

  const handleImageUpload = async (blob: Blob, name?: string) => {
    if (!isSignedIn) {
      showNotice('Sign in with Google Drive to sync images across devices.', 2800);
      return;
    }
    setIsUploadingImage(true);
    try {
      await onUploadImage(blob, name);
      setListTab('history');
      showNotice('Image synced to History across your devices', 2200);
    } catch (err) {
      showNotice(err instanceof Error ? err.message : 'Could not sync image', 3000);
    } finally {
      setIsUploadingImage(false);
    }
  };

  const handlePasteFromClipboard = async () => {
    // Try image + text clipboard read first, then fall back cleanly to readText
    if (navigator.clipboard?.read) {
      try {
        const clipItems = await navigator.clipboard.read();
        for (const ci of clipItems) {
          const imgType = ci.types.find(t => t.startsWith('image/'));
          if (imgType) {
            const imgBlob = await ci.getType(imgType);
            await handleImageUpload(imgBlob);
            return;
          }
        }
        for (const ci of clipItems) {
          if (ci.types.includes('text/plain')) {
            const txtBlob = await ci.getType('text/plain');
            const text = await txtBlob.text();
            if (text) {
              lastAutoSyncedRef.current = text;
              onLiveTextChange(text);
              onRecordHistory(text);
              return;
            }
          }
        }
      } catch {
        // fall through to readText
      }
    }
    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        lastAutoSyncedRef.current = text;
        onLiveTextChange(text);
        onRecordHistory(text);
      }
    } catch {
      showNotice('Paste directly inside the box with Ctrl+V or long-press.', 2800);
    }
  };

  const handleTextareaPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const pastedItems = e.clipboardData?.items;
    if (pastedItems) {
      for (let i = 0; i < pastedItems.length; i++) {
        const entry = pastedItems[i];
        if (entry.type.startsWith('image/')) {
          const file = entry.getAsFile();
          if (file) {
            e.preventDefault();
            void handleImageUpload(file, file.name || undefined);
            return;
          }
        }
      }
    }
    requestAnimationFrame(() => {
      const val = textareaRef.current?.value;
      if (val && val.trim()) {
        lastAutoSyncedRef.current = val;
        onRecordHistory(val);
      }
    });
  };

  const handleTrimWhitespace = () => {
    if (!liveText) return;
    const cleaned = liveText
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map(line => line.trimEnd())
      .join('\n')
      .trim();
    if (cleaned !== liveText) {
      onLiveTextChange(cleaned);
      setNotice('Trimmed extra whitespace');
      setTimeout(() => setNotice(null), 1600);
    }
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
    const timeLabel = status.lastSyncedAt ? `Last synced ${formatTimeOnly(status.lastSyncedAt)}` : 'Connected';
    return `Synced via Google Drive · ${devicesLabel} · ${timeLabel}`;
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

              <input
                ref={imageInputRef}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={e => {
                  const chosen = e.target.files?.[0];
                  if (chosen) void handleImageUpload(chosen, chosen.name);
                  e.target.value = '';
                }}
              />
              <button
                type="button"
                onClick={() => imageInputRef.current?.click()}
                disabled={isUploadingImage}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap shrink-0 min-h-[40px]"
                title="Sync an image or screenshot across devices"
              >
                <ImagePlus className="w-4 h-4" />
                <span>{isUploadingImage ? 'Syncing...' : 'Image'}</span>
              </button>

              <button
                onClick={() => handlePinWithNotice(liveText)}
                disabled={!liveText.trim()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed rounded-lg transition-colors whitespace-nowrap shrink-0 min-h-[40px]"
              >
                <Pin className="w-4 h-4" />
                <span>Pin</span>
              </button>

              <button
                onClick={handleTrimWhitespace}
                disabled={!liveText}
                className="px-3 py-2 text-sm font-medium text-slate-600 bg-white border border-slate-200 hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed rounded-lg transition-colors whitespace-nowrap shrink-0 min-h-[40px]"
                title="Remove leading and trailing extra whitespace"
              >
                Trim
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

            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <label className="inline-flex items-center gap-2 text-xs text-slate-600 select-none cursor-pointer whitespace-nowrap shrink-0">
                <input
                  type="checkbox"
                  checked={autoSyncFocus}
                  onChange={e => setAutoSyncFocus(e.target.checked)}
                  className="w-4 h-4 rounded border-slate-300 text-blue-700"
                />
                <span>Auto-sync on focus</span>
              </label>

              <label className="inline-flex items-center gap-2 text-xs text-slate-600 select-none cursor-pointer whitespace-nowrap shrink-0">
                <input
                  type="checkbox"
                  checked={autoCopy}
                  onChange={e => setAutoCopy(e.target.checked)}
                  className="w-4 h-4 rounded border-slate-300 text-blue-700"
                />
                <span>Auto-copy updates</span>
              </label>
            </div>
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
                History ({history.length})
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
              {(['all', 'text', 'url', 'code', 'image'] as const).map(kind => (
                <button
                  key={kind}
                  onClick={() => setFilterKind(kind)}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 min-h-[32px] ${
                    filterKind === kind
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {kind === 'all'
                    ? 'All'
                    : kind === 'url'
                    ? 'Links'
                    : kind === 'code'
                    ? 'Code'
                    : kind === 'image'
                    ? 'Images'
                    : 'Text'}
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
                    ? 'Paste text, links, code, or screenshots above — every entry saves automatically with timestamps and no cap.'
                    : 'Click Pin on any clipboard text or history entry to keep it saved permanently.'
                  : 'Try clearing your search or switching back to All.'}
              </p>
            </div>
          ) : (
            filteredItems.map((item, idx) => {
              const isImage = item.kind === 'image';
              const safeUrl = item.kind === 'url' ? getSafeExternalUrl(item.content) : null;
              const isHistory = listTab === 'history';
              const exactTime = formatExactTimestamp(item.createdAt);
              const shortcutNum = !isImage && idx < 9 ? idx + 1 : null;
              return (
                <article
                  key={item.id}
                  className="px-4 sm:px-5 py-4 flex flex-col sm:flex-row sm:items-start justify-between gap-4 hover:bg-slate-50/60 transition-colors"
                >
                  <div className="min-w-0 flex-1 space-y-2">
                    <div className="flex flex-wrap items-center gap-1.5 text-xs text-slate-500 tabular-nums">
                      {shortcutNum !== null && (
                        <>
                          <span
                            className="hidden sm:inline font-mono text-[11px] text-slate-400"
                            title={`Press Ctrl+${shortcutNum} to copy`}
                          >
                            Ctrl+{shortcutNum}
                          </span>
                          <span className="hidden sm:inline" aria-hidden="true">·</span>
                        </>
                      )}
                      <span className="capitalize">
                        {item.kind === 'url' ? 'Link' : item.kind}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>{item.deviceLabel}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono text-slate-600">{exactTime}</span>
                    </div>

                    {isImage ? (
                      <ClipboardImageCard
                        item={item}
                        onDownloadImage={onDownloadImage}
                        onNotify={msg => showNotice(msg, 2800)}
                      />
                    ) : safeUrl ? (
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
                    {!isImage && (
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
                    )}

                    {isHistory && !isImage && (
                      <button
                        onClick={() => handlePinWithNotice(item.content)}
                        className="p-2 text-slate-500 hover:text-blue-700 hover:bg-blue-50 rounded-lg transition-colors min-h-[36px] min-w-[36px] flex items-center justify-center"
                        title="Pin permanently"
                        aria-label="Pin entry permanently"
                      >
                        <Pin className="w-4 h-4" />
                      </button>
                    )}

                    {!isImage && (
                      <button
                        onClick={() => onLiveTextChange(item.content)}
                        className="p-2 text-slate-500 hover:text-slate-900 hover:bg-slate-100 rounded-lg transition-colors min-h-[36px] min-w-[36px] flex items-center justify-center"
                        title="Load into live pad"
                        aria-label="Load entry into live pad"
                      >
                        <ArrowUpLeft className="w-4 h-4" />
                      </button>
                    )}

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

        {listTab === 'history' && hasMoreHistory && isSignedIn && (
          <div className="flex justify-center pt-1">
            <button
              type="button"
              onClick={async () => {
                const count = await onLoadOlderHistory();
                if (count > 0) showNotice(`Loaded ${count} older history entries`, 2000);
              }}
              disabled={isLoadingArchive}
              className="px-4 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 disabled:opacity-50 rounded-lg transition-colors min-h-[40px]"
            >
              {isLoadingArchive ? 'Loading older history...' : 'Load older history'}
            </button>
          </div>
        )}
      </section>
    </div>
  );
};
