import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  ImagePlus,
  Lock,
  LockOpen,
  Pin,
  RefreshCw,
  Search,
  Trash2,
  ArrowUpLeft,
  X,
} from 'lucide-react';
import type { ClipboardItem, GoogleAccountSession, SyncStatusState } from '../types/app';
import { TeamSpacesView } from './TeamSpacesView';
import {
  classifyContent,
  getSafeExternalUrl,
} from '../services/driveClipboardEngine';
import {
  decryptClipboardText,
  encryptClipboardText,
  isEncryptedPayload,
  verifyPassphraseAgainstSamples,
} from '../utils/clipboardCrypto';
import { formatBytes, formatExactTimestamp, formatTimeOnly } from '../utils/formatters';

const AUTO_SYNC_FOCUS_KEY = 'ds_auto_sync_focus_v1';

interface ClipboardViewProps {
  isSignedIn: boolean;
  session?: GoogleAccountSession | null;
  offlineOAuthEnabled?: boolean;
  hasMasterKey?: boolean;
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
  session = null,
  offlineOAuthEnabled = false,
  hasMasterKey = true,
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
  const [spaceTab, setSpaceTab] = useState<'personal' | 'team'>('personal');
  const [listTab, setListTab] = useState<'history' | 'pinned'>('history');
  const [searchQuery, setSearchQuery] = useState('');
  const [filterKind, setFilterKind] = useState<'all' | 'text' | 'url' | 'code' | 'image'>('all');
  const [confirmClearHistory, setConfirmClearHistory] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // Optional client-side E2EE passphrase (stays in memory only, never sent to Drive/server)
  const [passphrase, setPassphrase] = useState<string>('');
  const [passphraseInput, setPassphraseInput] = useState<string>('');
  const [showLockPanel, setShowLockPanel] = useState(false);
  const [lockError, setLockError] = useState<string | null>(null);
  const [isCheckingLock, setIsCheckingLock] = useState(false);
  const [editorText, setEditorText] = useState<string>(() =>
    isEncryptedPayload(liveText) ? '' : liveText
  );
  const [decryptedMap, setDecryptedMap] = useState<Record<string, string>>({});
  const lastAutoCopiedRef = useRef<string>('');
  const lastAutoSyncedRef = useRef<string>('');
  const lastLocalEncryptRef = useRef<string>('');
  const encryptTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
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
          text !== editorText
        ) {
          lastAutoSyncedRef.current = text;
          pushLiveText(text);
          pushRecordHistory(text);
          showNotice('Synced clipboard on focus', 1800);
        }
      } catch {
        // browsers silently block readText without granted clipboard-read permission
      }
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [autoSyncFocus, isSignedIn, editorText, passphrase]);

  // Optional auto-copy when tab is focused and remote device updates liveText
  useEffect(() => {
    if (!autoCopy || !editorText || editorText === lastAutoCopiedRef.current) return;
    if (document.visibilityState !== 'visible' || !document.hasFocus()) return;
    if (navigator.clipboard?.writeText) {
      navigator.clipboard
        .writeText(editorText)
        .then(() => {
          lastAutoCopiedRef.current = editorText;
          showNotice('Copied incoming update to clipboard', 2200);
        })
        .catch(() => {
          // browsers may block writes without recent gesture
        });
    }
  }, [autoCopy, editorText]);

  const liveIsEncrypted = isEncryptedPayload(liveText);
  const liveIsLocked = liveIsEncrypted && !passphrase;
  const hasAnyEncrypted = useMemo(
    () =>
      liveIsEncrypted ||
      history.some(i => isEncryptedPayload(i.content)) ||
      items.some(i => isEncryptedPayload(i.content)),
    [liveIsEncrypted, history, items]
  );

  // Keep editorText synced when liveText arrives from another device or unlocks
  useEffect(() => {
    if (!isEncryptedPayload(liveText)) {
      setEditorText(liveText);
      return;
    }
    if (liveText === lastLocalEncryptRef.current) return;
    if (!passphrase) {
      setEditorText('');
      return;
    }
    let active = true;
    decryptClipboardText(liveText, passphrase)
      .then(plain => {
        if (active) setEditorText(plain);
      })
      .catch(() => {
        if (active) setEditorText('');
      });
    return () => {
      active = false;
    };
  }, [liveText, passphrase]);

  // Decrypt history & pinned items whenever passphrase or lists update
  useEffect(() => {
    if (!passphrase) {
      setDecryptedMap({});
      return;
    }
    const allEncrypted = [...history, ...items].filter(i => isEncryptedPayload(i.content));
    if (allEncrypted.length === 0) return;
    let active = true;
    Promise.all(
      allEncrypted.map(async entry => {
        try {
          const plain = await decryptClipboardText(entry.content, passphrase);
          return [entry.id, plain] as const;
        } catch {
          return null;
        }
      })
    ).then(results => {
      if (!active) return;
      const next: Record<string, string> = {};
      for (const pair of results) {
        if (pair) next[pair[0]] = pair[1];
      }
      setDecryptedMap(next);
    });
    return () => {
      active = false;
    };
  }, [passphrase, history, items]);

  useEffect(() => {
    return () => {
      if (encryptTimerRef.current) clearTimeout(encryptTimerRef.current);
    };
  }, []);

  const pushLiveText = (plain: string) => {
    setEditorText(plain);
    if (!passphrase) {
      onLiveTextChange(plain);
      return;
    }
    if (encryptTimerRef.current) clearTimeout(encryptTimerRef.current);
    if (!plain) {
      lastLocalEncryptRef.current = '';
      onLiveTextChange('');
      return;
    }
    const activePass = passphrase;
    encryptTimerRef.current = setTimeout(() => {
      void encryptClipboardText(plain, activePass).then(cipher => {
        lastLocalEncryptRef.current = cipher;
        onLiveTextChange(cipher);
      });
    }, 180);
  };

  const pushRecordHistory = (plain: string) => {
    if (!plain.trim()) return;
    if (!passphrase) {
      onRecordHistory(plain);
      return;
    }
    const activePass = passphrase;
    void encryptClipboardText(plain, activePass).then(cipher => {
      onRecordHistory(cipher);
    });
  };

  const pushPinItem = (plain: string) => {
    if (!plain.trim()) return;
    if (!passphrase) {
      onPinItem(plain);
      return;
    }
    const activePass = passphrase;
    void encryptClipboardText(plain, activePass).then(cipher => {
      onPinItem(cipher);
    });
  };

  const handleEnableOrUnlock = async (e: React.FormEvent) => {
    e.preventDefault();
    const candidate = passphraseInput.trim();
    if (candidate.length < 4) {
      setLockError('Passphrase must be at least 4 characters.');
      return;
    }
    setLockError(null);
    setIsCheckingLock(true);
    try {
      const samples = [
        liveText,
        ...history.map(i => i.content),
        ...items.map(i => i.content),
      ];
      const ok = await verifyPassphraseAgainstSamples(samples, candidate);
      if (!ok) {
        setLockError('Incorrect passphrase for the encrypted items on this device.');
        return;
      }
      setPassphrase(candidate);
      setPassphraseInput('');
      setShowLockPanel(false);

      // If turning on encryption for plaintext currently in pad, encrypt it right away
      if (editorText && !isEncryptedPayload(liveText)) {
        const cipher = await encryptClipboardText(editorText, candidate);
        lastLocalEncryptRef.current = cipher;
        onLiveTextChange(cipher);
      }
      showNotice(
        hasAnyEncrypted
          ? 'Clipboard unlocked on this device'
          : 'Encryption enabled — enter this same passphrase on your other device to view',
        3200
      );
    } finally {
      setIsCheckingLock(false);
    }
  };

  const handleDisableEncryption = () => {
    const currentPlain = editorText;
    setPassphrase('');
    setPassphraseInput('');
    setShowLockPanel(false);
    if (currentPlain) {
      lastLocalEncryptRef.current = '';
      onLiveTextChange(currentPlain);
    }
    showNotice('Encryption turned off for new edits on this device', 2600);
  };

  const detectedKind = useMemo(() => classifyContent(editorText), [editorText]);
  const useMonospace = monoMode === 'mono' || (monoMode === 'auto' && detectedKind === 'code');
  const liveUrl = useMemo(() => getSafeExternalUrl(editorText), [editorText]);
  const wordCount = useMemo(() => {
    const trimmed = editorText.trim();
    if (!trimmed) return 0;
    return trimmed.split(/\s+/).length;
  }, [editorText]);

  const sourceList = listTab === 'history' ? history : items;

  const getDisplayContent = (item: ClipboardItem): { text: string; locked: boolean } => {
    if (!isEncryptedPayload(item.content)) {
      return { text: item.content, locked: false };
    }
    const dec = decryptedMap[item.id];
    if (typeof dec === 'string') {
      return { text: dec, locked: false };
    }
    return { text: '', locked: true };
  };

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return sourceList.filter(item => {
      if (filterKind !== 'all' && item.kind !== filterKind) return false;
      if (q) {
        const resolved = isEncryptedPayload(item.content) ? decryptedMap[item.id] || '' : item.content;
        const hay = `${resolved} ${item.imageName || ''} ${item.deviceLabel} ${item.kind}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [sourceList, filterKind, searchQuery, decryptedMap]);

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
      const resolved = getDisplayContent(target);
      if (resolved.locked || !resolved.text) return;
      e.preventDefault();
      void copyText(resolved.text, target.id);
      showNotice(`Copied item #${digit} (${listTab})`, 1600);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [filteredItems, listTab, decryptedMap]);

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
              pushLiveText(text);
              pushRecordHistory(text);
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
        pushLiveText(text);
        pushRecordHistory(text);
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
        pushRecordHistory(val);
      }
    });
  };

  const handleTrimWhitespace = () => {
    if (!editorText) return;
    const cleaned = editorText
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map(line => line.trimEnd())
      .join('\n')
      .trim();
    if (cleaned !== editorText) {
      pushLiveText(cleaned);
      setNotice('Trimmed extra whitespace');
      setTimeout(() => setNotice(null), 1600);
    }
  };

  const handlePinWithNotice = (text: string) => {
    pushPinItem(text);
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
    <div className="max-w-4xl mx-auto w-full px-4 sm:px-6 py-6 sm:py-8 space-y-6">
      {/* Personal vs Team Spaces Sub-Tab */}
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div
          role="tablist"
          aria-label="Clipboard scope"
          className="inline-flex p-1 rounded-xl bg-slate-100 border border-slate-200"
        >
          <button
            type="button"
            role="tab"
            aria-selected={spaceTab === 'personal'}
            onClick={() => setSpaceTab('personal')}
            className={`px-3.5 py-1.5 text-xs sm:text-sm font-semibold rounded-lg transition-colors whitespace-nowrap min-h-[34px] ${
              spaceTab === 'personal'
                ? 'bg-white text-slate-900 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Personal
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={spaceTab === 'team'}
            onClick={() => setSpaceTab('team')}
            className={`px-3.5 py-1.5 text-xs sm:text-sm font-semibold rounded-lg transition-colors whitespace-nowrap min-h-[34px] ${
              spaceTab === 'team'
                ? 'bg-white text-slate-900 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Team Spaces
          </button>
        </div>
      </div>

      {spaceTab === 'team' ? (
        <TeamSpacesView
          session={session}
          offlineOAuthEnabled={offlineOAuthEnabled}
          hasMasterKey={hasMasterKey}
          onSignIn={onSignIn}
        />
      ) : (
        <>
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

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => {
                setLockError(null);
                setShowLockPanel(prev => !prev);
              }}
              className={`inline-flex items-center gap-1.5 px-3 py-2 text-sm font-medium rounded-lg border transition-colors whitespace-nowrap shrink-0 min-h-[40px] ${
                passphrase
                  ? 'text-emerald-800 bg-emerald-50 border-emerald-200 hover:bg-emerald-100'
                  : hasAnyEncrypted
                  ? 'text-amber-900 bg-amber-50 border-amber-200 hover:bg-amber-100'
                  : 'text-slate-700 bg-white border-slate-200 hover:bg-slate-50'
              }`}
              title="Optional end-to-end passphrase encryption for clipboard text"
            >
              {passphrase ? <LockOpen className="w-4 h-4" /> : <Lock className="w-4 h-4" />}
              <span>
                {passphrase ? 'Encrypted' : hasAnyEncrypted ? 'Unlock' : 'Encrypt'}
              </span>
            </button>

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

        {/* Optional Passphrase Lock Panel (zero server knowledge) */}
        {(showLockPanel || liveIsLocked) && (
          <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-3">
            <div className="flex items-start justify-between gap-3">
              <div className="space-y-0.5">
                <p className="text-sm font-semibold text-slate-900">
                  {passphrase
                    ? 'Clipboard encryption is active'
                    : hasAnyEncrypted
                    ? 'Unlock encrypted clipboard'
                    : 'Encrypt clipboard text across devices'}
                </p>
                <p className="text-xs text-slate-600">
                  {passphrase
                    ? 'New text is locked in your browser with AES-256 before syncing to Drive. Use this same passphrase on your other device.'
                    : hasAnyEncrypted
                    ? 'Enter your passphrase on this device to view locked notes. The passphrase never leaves your browser.'
                    : 'Optional safety lock: encrypts text in your browser before it reaches Google Drive. Lose the passphrase and locked text cannot be recovered.'}
                </p>
              </div>
              {showLockPanel && (
                <button
                  type="button"
                  onClick={() => setShowLockPanel(false)}
                  className="p-1 text-slate-400 hover:text-slate-700 rounded"
                  aria-label="Close encryption panel"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>

            {passphrase ? (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setPassphrase('');
                    setShowLockPanel(false);
                    showNotice('Locked — enter passphrase to view encrypted items', 2200);
                  }}
                  className="px-3.5 py-2 text-xs font-medium text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors min-h-[36px]"
                >
                  Lock now
                </button>
                <button
                  type="button"
                  onClick={handleDisableEncryption}
                  className="px-3.5 py-2 text-xs font-medium text-red-700 hover:bg-red-50 rounded-lg transition-colors min-h-[36px]"
                >
                  Turn off encryption
                </button>
              </div>
            ) : (
              <form onSubmit={handleEnableOrUnlock} className="flex flex-col sm:flex-row gap-2">
                <input
                  type="password"
                  value={passphraseInput}
                  onChange={e => {
                    setPassphraseInput(e.target.value);
                    setLockError(null);
                  }}
                  placeholder={hasAnyEncrypted ? 'Enter passphrase to unlock' : 'Create passphrase (min 4 chars)'}
                  className="flex-1 px-3 py-2 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 min-h-[40px]"
                  autoComplete="off"
                />
                <button
                  type="submit"
                  disabled={isCheckingLock}
                  className="px-4 py-2 text-sm font-medium text-white bg-blue-700 hover:bg-blue-800 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap min-h-[40px]"
                >
                  {isCheckingLock ? 'Checking...' : hasAnyEncrypted ? 'Unlock' : 'Enable lock'}
                </button>
              </form>
            )}
            {lockError && <p className="text-xs text-red-700">{lockError}</p>}
          </div>
        )}

        {/* Live Sync Pad (Single-level elevation surface, limitless text) */}
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 border-b border-slate-100 bg-slate-50/70">
            <div className="flex flex-wrap items-center gap-2.5 text-xs text-slate-600">
              <span className="font-medium text-slate-800">
                {liveIsLocked
                  ? 'Locked'
                  : detectedKind === 'url'
                  ? 'Link'
                  : detectedKind === 'code'
                  ? 'Code'
                  : 'Text'}
              </span>
              <span aria-hidden="true">·</span>
              <span className="tabular-nums font-mono">{wordCount.toLocaleString()} words</span>
              <span aria-hidden="true">·</span>
              <span className="tabular-nums font-mono">{editorText.length.toLocaleString()} chars</span>
              <span aria-hidden="true">·</span>
              <span className="text-slate-500">
                {passphrase ? 'AES-256 locked' : 'No text limit'}
              </span>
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
            value={editorText}
            onChange={e => pushLiveText(e.target.value)}
            onPaste={handleTextareaPaste}
            disabled={liveIsLocked}
            placeholder={
              liveIsLocked
                ? 'This synced clipboard is encrypted. Enter your passphrase above to unlock and edit it.'
                : 'Type or paste any length of text, link, or code snippet here. It syncs straight through your Google Drive app storage and saves automatically to History.'
            }
            rows={8}
            spellCheck={!useMonospace}
            className={`w-full p-4 sm:p-5 text-slate-900 placeholder:text-slate-400 bg-white disabled:bg-slate-50 resize-y min-h-[200px] border-0 focus:outline-none focus:ring-0 leading-relaxed ${
              useMonospace ? 'font-mono text-sm' : 'text-[15px]'
            }`}
          />

          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 border-t border-slate-100 bg-slate-50/50">
            <div className="flex flex-wrap items-center gap-2">
              <button
                onClick={() => copyText(editorText, 'live')}
                disabled={!editorText || liveIsLocked}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-medium text-white bg-blue-700 hover:bg-blue-800 disabled:opacity-40 disabled:cursor-not-allowed rounded-lg transition-colors whitespace-nowrap shrink-0 min-h-[40px]"
              >
                {copiedKey === 'live' ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
                <span>{copiedKey === 'live' ? 'Copied' : 'Copy'}</span>
              </button>

              <button
                onClick={handlePasteFromClipboard}
                disabled={liveIsLocked}
                className="px-3.5 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 disabled:opacity-40 rounded-lg transition-colors whitespace-nowrap shrink-0 min-h-[40px]"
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
                onClick={() => handlePinWithNotice(editorText)}
                disabled={!editorText.trim() || liveIsLocked}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed rounded-lg transition-colors whitespace-nowrap shrink-0 min-h-[40px]"
              >
                <Pin className="w-4 h-4" />
                <span>Pin</span>
              </button>

              <button
                onClick={handleTrimWhitespace}
                disabled={!editorText || liveIsLocked}
                className="px-3 py-2 text-sm font-medium text-slate-600 bg-white border border-slate-200 hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed rounded-lg transition-colors whitespace-nowrap shrink-0 min-h-[40px]"
                title="Remove leading and trailing extra whitespace"
              >
                Trim
              </button>

              {liveUrl && !liveIsLocked && (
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
                onClick={() => {
                  if (encryptTimerRef.current) clearTimeout(encryptTimerRef.current);
                  lastLocalEncryptRef.current = '';
                  setEditorText('');
                  onClearLive();
                }}
                disabled={!editorText && !liveIsEncrypted}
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
              const isEnc = !isImage && isEncryptedPayload(item.content);
              const resolved = !isImage ? getDisplayContent(item) : { text: '', locked: false };
              const displayKind = isEnc && !resolved.locked ? classifyContent(resolved.text) : item.kind;
              const safeUrl = !resolved.locked && displayKind === 'url' ? getSafeExternalUrl(resolved.text) : null;
              const isHistory = listTab === 'history';
              const exactTime = formatExactTimestamp(item.createdAt);
              const shortcutNum = !isImage && !resolved.locked && idx < 9 ? idx + 1 : null;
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
                        {isEnc ? 'Encrypted' : displayKind === 'url' ? 'Link' : displayKind}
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
                    ) : resolved.locked ? (
                      <div className="flex items-center justify-between gap-3 py-2 px-3 bg-slate-50 border border-slate-200 rounded-lg text-xs text-slate-600">
                        <span className="inline-flex items-center gap-1.5">
                          <Lock className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                          <span>Locked — enter your passphrase above to view this entry</span>
                        </span>
                        <button
                          type="button"
                          onClick={() => setShowLockPanel(true)}
                          className="font-medium text-blue-700 hover:underline whitespace-nowrap shrink-0"
                        >
                          Unlock
                        </button>
                      </div>
                    ) : safeUrl ? (
                      <a
                        href={safeUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="block text-sm font-medium text-blue-700 hover:underline break-all"
                      >
                        {resolved.text}
                      </a>
                    ) : (
                      <pre
                        className={`whitespace-pre-wrap break-words text-slate-800 m-0 max-h-60 overflow-y-auto ${
                          displayKind === 'code'
                            ? 'font-mono text-xs sm:text-[13px] bg-slate-50 border border-slate-100 rounded-lg p-3 leading-relaxed'
                            : 'font-sans text-sm leading-relaxed'
                        }`}
                      >
                        {resolved.text}
                      </pre>
                    )}
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    {!isImage && !resolved.locked && (
                      <button
                        onClick={() => copyText(resolved.text, item.id)}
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

                    {isHistory && !isImage && !resolved.locked && (
                      <button
                        onClick={() => handlePinWithNotice(resolved.text)}
                        className="p-2 text-slate-500 hover:text-blue-700 hover:bg-blue-50 rounded-lg transition-colors min-h-[36px] min-w-[36px] flex items-center justify-center"
                        title="Pin permanently"
                        aria-label="Pin entry permanently"
                      >
                        <Pin className="w-4 h-4" />
                      </button>
                    )}

                    {!isImage && !resolved.locked && (
                      <button
                        onClick={() => pushLiveText(resolved.text)}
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
        </>
      )}
    </div>
  );
};
