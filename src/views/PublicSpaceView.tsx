import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Bell,
  BellOff,
  Check,
  Copy,
  Download,
  ExternalLink,
  Eye,
  FileUp,
  Lock,
  Pin,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Users,
  WifiOff,
} from 'lucide-react';
import type { ClipboardItem, SharedSpaceFileItem } from '../types/app';
import { apiUrl } from '../services/apiBase';
import { getSafeExternalUrl } from '../services/driveClipboardEngine';
import { downloadSpaceFileViaRelay, triggerBlobSave } from '../utils/spaceDownload';
import { formatBytes, formatExactTimestamp, formatExpiryCutoff, formatTimeOnly } from '../utils/formatters';

interface PublicSpaceViewProps {
  token: string;
  onGoHome: () => void;
}

interface SpaceMeta {
  id: string;
  label: string;
  role: 'edit' | 'view';
  requiresPasscode: boolean;
  expiresAt: number | null;
  maxBytes: number;
  isOfflineCapable: boolean;
}

interface SpaceUploadQueueItem {
  id: string;
  file: File;
  status: 'queued' | 'uploading' | 'done' | 'error';
  progress: number;
  error?: string;
}

export const PublicSpaceView: React.FC<PublicSpaceViewProps> = ({ token, onGoHome }) => {
  const [meta, setMeta] = useState<SpaceMeta | null>(null);
  const [loadingMeta, setLoadingMeta] = useState(true);
  const [fatalError, setFatalError] = useState<string | null>(null);

  const [passcodeInput, setPasscodeInput] = useState('');
  const [passcode, setPasscode] = useState('');
  const [actorLabel, setActorLabel] = useState(() => {
    try {
      return localStorage.getItem('ds_space_actor_v1') || 'Guest';
    } catch {
      return 'Guest';
    }
  });
  const [unlocked, setUnlocked] = useState(false);
  const [unlockError, setUnlockError] = useState<string | null>(null);
  const [unlocking, setUnlocking] = useState(false);

  const [liveText, setLiveText] = useState('');
  const [liveUpdatedBy, setLiveUpdatedBy] = useState('');
  const [items, setItems] = useState<ClipboardItem[]>([]);
  const [history, setHistory] = useState<ClipboardItem[]>([]);
  const [files, setFiles] = useState<SharedSpaceFileItem[]>([]);
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null);
  const [isSyncing, setIsSyncing] = useState(false);
  const [pendingOfflineText, setPendingOfflineText] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Multi-file upload queue + drag state
  const [uploadQueue, setUploadQueue] = useState<SpaceUploadQueueItem[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const processingQueueRef = useRef(false);

  // Chunked download progress per file
  const [downloadProgress, setDownloadProgress] = useState<Record<string, number>>({});

  // Optional background alert toggle
  const [alertsEnabled, setAlertsEnabled] = useState(false);
  const lastSeenFingerprintRef = useRef<string>('');
  const lastServerUpdatedRef = useRef<number>(0);

  const dirtyRef = useRef(false);
  const pushTimerRef = useRef<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const isViewOnly = meta?.role === 'view';

  const showNotice = useCallback((msg: string, ms = 2400) => {
    setNotice(msg);
    window.setTimeout(() => setNotice(prev => (prev === msg ? null : prev)), ms);
  }, []);

  const maybeNotifyUpdate = useCallback(
    (nextItems: ClipboardItem[], nextFiles: SharedSpaceFileItem[]) => {
      const fingerprint = `${nextItems[0]?.id || ''}:${nextFiles[0]?.id || ''}:${nextFiles.length}:${nextItems.length}`;
      if (
        alertsEnabled &&
        lastSeenFingerprintRef.current &&
        lastSeenFingerprintRef.current !== fingerprint &&
        document.hidden &&
        typeof Notification !== 'undefined' &&
        Notification.permission === 'granted'
      ) {
        try {
          new Notification(meta?.label || 'Shared Clipboard updated', {
            body: 'A new snippet or file was added to this room.',
          });
        } catch {
          // ignore notification failures
        }
      }
      lastSeenFingerprintRef.current = fingerprint;
    },
    [alertsEnabled, meta?.label]
  );

  const applyRoomPayload = useCallback(
    (data: {
      unchanged?: boolean;
      role?: 'edit' | 'view';
      liveText?: string;
      liveUpdatedBy?: string;
      items?: ClipboardItem[];
      history?: ClipboardItem[];
      files?: SharedSpaceFileItem[];
      updatedAt?: number;
    }) => {
      if (data.role) {
        setMeta(prev => (prev ? { ...prev, role: data.role! } : prev));
      }
      if (typeof data.updatedAt === 'number' && data.updatedAt > 0) {
        lastServerUpdatedRef.current = data.updatedAt;
      }
      if (data.unchanged) {
        setLastSyncedAt(Date.now());
        return;
      }
      if (!dirtyRef.current && typeof data.liveText === 'string') {
        setLiveText(data.liveText);
        setLiveUpdatedBy(data.liveUpdatedBy || '');
      }
      const nextItems = Array.isArray(data.items) ? data.items : null;
      const nextFiles = Array.isArray(data.files) ? data.files : null;
      if (nextItems) setItems(nextItems);
      if (Array.isArray(data.history)) setHistory(data.history);
      if (nextFiles) setFiles(nextFiles);
      if (nextItems && nextFiles) maybeNotifyUpdate(nextItems, nextFiles);
      setLastSyncedAt(Date.now());
    },
    [maybeNotifyUpdate]
  );

  const fetchRoomState = useCallback(
    async (pw: string, silent = false, forceFull = false) => {
      if (!silent) setIsSyncing(true);
      try {
        const res = await fetch(apiUrl('/api/space/sync'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            token,
            action: 'read',
            passcode: pw,
            sinceUpdatedAt: forceFull ? 0 : lastServerUpdatedRef.current,
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.error || 'Could not load shared space.');
        }
        applyRoomPayload(data);
        setUnlockError(null);
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Sync failed';
        if (!silent) showNotice(msg, 3500);
        if (msg.toLowerCase().includes('revoked') || msg.toLowerCase().includes('expired')) {
          setFatalError(msg);
          setUnlocked(false);
        }
        return false;
      } finally {
        if (!silent) setIsSyncing(false);
      }
    },
    [token, applyRoomPayload, showNotice]
  );

  const pushWrite = useCallback(
    async (payload: Record<string, unknown>) => {
      const res = await fetch(apiUrl('/api/space/sync'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token,
          action: 'write',
          passcode,
          actorLabel: actorLabel.trim() || 'Guest',
          ...payload,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Could not update shared clipboard.');
      }
      dirtyRef.current = false;
      setPendingOfflineText(null);
      applyRoomPayload(data);
    },
    [token, passcode, actorLabel, applyRoomPayload]
  );

  // Initial public-safe metadata probe
  useEffect(() => {
    let active = true;
    setLoadingMeta(true);
    setFatalError(null);
    fetch(apiUrl('/api/space/sync'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, action: 'meta' }),
    })
      .then(async res => {
        const data = await res.json().catch(() => ({}));
        if (!active) return;
        if (!res.ok) {
          setFatalError(data.error || 'This shared clipboard link is invalid or expired.');
          return;
        }
        setMeta({
          ...data,
          role: data.role === 'view' ? 'view' : 'edit',
        } as SpaceMeta);
        if (!data.requiresPasscode) {
          const ok = await fetchRoomState('', true, true);
          if (active && ok) setUnlocked(true);
        }
      })
      .catch(() => {
        if (active) setFatalError('Could not reach the shared clipboard server.');
      })
      .finally(() => {
        if (active) setLoadingMeta(false);
      });
    return () => {
      active = false;
    };
  }, [token, fetchRoomState]);

  // Smart polling every 3s (metadata-only when unchanged) + auto-retry offline drafts
  useEffect(() => {
    if (!unlocked) return;
    const id = window.setInterval(() => {
      if (pendingOfflineText !== null && navigator.onLine) {
        void pushWrite({ liveText: pendingOfflineText }).catch(() => {});
        return;
      }
      if (document.hidden && !alertsEnabled) return;
      if (dirtyRef.current) return;
      void fetchRoomState(passcode, true, false);
    }, 3000);

    const onOnline = () => {
      if (pendingOfflineText !== null) {
        void pushWrite({ liveText: pendingOfflineText })
          .then(() => showNotice('Back online — synced your draft'))
          .catch(() => {});
      } else {
        void fetchRoomState(passcode, true, false);
      }
    };
    window.addEventListener('online', onOnline);

    return () => {
      window.clearInterval(id);
      window.removeEventListener('online', onOnline);
      if (pushTimerRef.current !== null) {
        window.clearTimeout(pushTimerRef.current);
        pushTimerRef.current = null;
      }
    };
  }, [unlocked, passcode, alertsEnabled, pendingOfflineText, fetchRoomState, pushWrite, showNotice]);

  const handleToggleAlerts = async () => {
    if (alertsEnabled) {
      setAlertsEnabled(false);
      showNotice('Background alerts off');
      return;
    }
    if (typeof Notification === 'undefined') {
      showNotice('Browser notifications are not supported on this device.');
      return;
    }
    const perm = Notification.permission === 'granted'
      ? 'granted'
      : await Notification.requestPermission().catch(() => 'denied');
    if (perm === 'granted') {
      setAlertsEnabled(true);
      showNotice('Background alerts enabled');
    } else {
      showNotice('Notification permission was declined.');
    }
  };

  const handleUnlock = async (e: React.FormEvent) => {
    e.preventDefault();
    setUnlocking(true);
    setUnlockError(null);
    try {
      localStorage.setItem('ds_space_actor_v1', actorLabel.trim() || 'Guest');
    } catch {
      // ignore
    }
    try {
      const res = await fetch(apiUrl('/api/space/sync'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, action: 'read', passcode: passcodeInput }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setUnlockError(data.error || 'Incorrect passcode.');
        return;
      }
      setPasscode(passcodeInput);
      applyRoomPayload(data);
      setUnlocked(true);
    } catch {
      setUnlockError('Could not unlock this space. Check your connection.');
    } finally {
      setUnlocking(false);
    }
  };

  const handleLiveTextChange = (nextText: string) => {
    if (isViewOnly) return;
    setLiveText(nextText);
    setLiveUpdatedBy(actorLabel.trim() || 'Guest');
    dirtyRef.current = true;
    if (pushTimerRef.current !== null) window.clearTimeout(pushTimerRef.current);
    pushTimerRef.current = window.setTimeout(() => {
      pushTimerRef.current = null;
      void pushWrite({ liveText: nextText }).catch(() => {
        setPendingOfflineText(nextText);
      });
    }, 600);
  };

  const handleSaveSnapshot = async () => {
    if (isViewOnly || !liveText.trim()) return;
    try {
      await pushWrite({ liveText, recordHistory: true });
      showNotice('Saved to shared history');
    } catch (err) {
      showNotice(err instanceof Error ? err.message : 'Save failed', 3000);
    }
  };

  const handlePinLive = async () => {
    if (isViewOnly || !liveText.trim()) return;
    try {
      await pushWrite({ pinText: liveText });
      showNotice('Pinned for everyone in this space');
    } catch (err) {
      showNotice(err instanceof Error ? err.message : 'Pin failed', 3000);
    }
  };

  const handleDeleteItem = async (id: string) => {
    if (isViewOnly) return;
    try {
      await pushWrite({ deleteItemId: id });
      showNotice('Removed pinned snippet');
    } catch (err) {
      showNotice(err instanceof Error ? err.message : 'Delete failed', 3000);
    }
  };

  const handleDeleteFile = async (id: string) => {
    if (isViewOnly) return;
    try {
      await pushWrite({ deleteFileId: id });
      showNotice('File removed from space');
    } catch (err) {
      showNotice(err instanceof Error ? err.message : 'Remove failed', 3000);
    }
  };

  const handleCopy = async (text: string, id: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      window.setTimeout(() => setCopiedId(prev => (prev === id ? null : prev)), 1500);
    } catch {
      showNotice('Copy blocked by browser permissions');
    }
  };

  const handlePasteIntoLive = async () => {
    if (isViewOnly) return;
    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        handleLiveTextChange(text);
        showNotice('Pasted and syncing...');
      }
    } catch {
      showNotice('Press Ctrl+V / Cmd+V inside the box to paste');
    }
  };

  const uploadSingleFile = useCallback(
    async (entryId: string, selectedFile: File) => {
      if (selectedFile.size <= 0) {
        throw new Error('Cannot upload an empty (0-byte) file.');
      }
      if (meta && selectedFile.size > meta.maxBytes) {
        throw new Error(`Exceeds ${formatBytes(meta.maxBytes)} room limit.`);
      }

      const sessRes = await fetch(apiUrl('/api/space/sync'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token,
          action: 'upload_session',
          passcode,
          actorLabel: actorLabel.trim() || 'Guest',
          fileName: selectedFile.name,
          fileSize: selectedFile.size,
          mimeType: selectedFile.type || 'application/octet-stream',
        }),
      });
      const sessData = await sessRes.json().catch(() => ({}));
      if (!sessRes.ok || !sessData.sessionUri) {
        throw new Error(sessData.error || 'Could not start file upload.');
      }

      const uploaded = await new Promise<{ id?: string; size?: string }>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('PUT', sessData.sessionUri);
        xhr.setRequestHeader('Content-Type', selectedFile.type || 'application/octet-stream');
        xhr.upload.onprogress = e => {
          if (e.lengthComputable) {
            const pct = Math.round((e.loaded / e.total) * 100);
            setUploadQueue(prev =>
              prev.map(q => (q.id === entryId ? { ...q, progress: pct } : q))
            );
          }
        };
        xhr.onload = () => {
          if (xhr.status >= 200 && xhr.status < 300) {
            try {
              resolve(JSON.parse(xhr.responseText || '{}'));
            } catch {
              resolve({});
            }
          } else {
            reject(new Error(`Upload failed (${xhr.status})`));
          }
        };
        xhr.onerror = () => reject(new Error('Network error while uploading file.'));
        xhr.send(selectedFile);
      });

      if (!uploaded.id || Number(uploaded.size || 0) <= 0) {
        throw new Error('Upload verification failed: 0 bytes saved.');
      }

      const regRes = await fetch(apiUrl('/api/space/sync'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token,
          action: 'register_file',
          passcode,
          actorLabel: actorLabel.trim() || 'Guest',
          driveFileId: uploaded.id,
          name: selectedFile.name,
        }),
      });
      const regData = await regRes.json().catch(() => ({}));
      if (!regRes.ok) {
        throw new Error(regData.error || 'Could not register uploaded file.');
      }
      await fetchRoomState(passcode, true, true);
    },
    [meta, token, passcode, actorLabel, fetchRoomState]
  );

  // Process multi-file queue sequentially
  useEffect(() => {
    if (processingQueueRef.current) return;
    const nextItem = uploadQueue.find(q => q.status === 'queued');
    if (!nextItem) return;

    processingQueueRef.current = true;
    setUploadQueue(prev =>
      prev.map(q => (q.id === nextItem.id ? { ...q, status: 'uploading', progress: 0 } : q))
    );
    uploadSingleFile(nextItem.id, nextItem.file)
      .then(() => {
        setUploadQueue(prev =>
          prev.map(q => (q.id === nextItem.id ? { ...q, status: 'done', progress: 100 } : q))
        );
      })
      .catch(err => {
        setUploadQueue(prev =>
          prev.map(q =>
            q.id === nextItem.id
              ? {
                  ...q,
                  status: 'error',
                  error: err instanceof Error ? err.message : 'Upload failed',
                }
              : q
          )
        );
      })
      .finally(() => {
        processingQueueRef.current = false;
      });
  }, [uploadQueue, uploadSingleFile]);

  const enqueueFiles = (list: FileList | File[]) => {
    if (isViewOnly) return;
    const incoming = Array.from(list);
    if (incoming.length === 0) return;
    const newEntries: SpaceUploadQueueItem[] = incoming.map(file => ({
      id: `uq_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      file,
      status: 'queued',
      progress: 0,
    }));
    setUploadQueue(prev => [...prev, ...newEntries]);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleDownloadFile = async (file: SharedSpaceFileItem) => {
    setDownloadProgress(prev => ({ ...prev, [file.id]: 1 }));
    try {
      const blob = await downloadSpaceFileViaRelay({
        token,
        passcode,
        fileId: file.driveFileId,
        fileName: file.name,
        expectedSize: file.size,
        mimeType: file.mimeType,
        onProgress: pct => setDownloadProgress(prev => ({ ...prev, [file.id]: pct })),
      });
      triggerBlobSave(blob, file.name);
    } catch (err) {
      showNotice(err instanceof Error ? err.message : 'Download failed', 3500);
    } finally {
      setDownloadProgress(prev => {
        const next = { ...prev };
        delete next[file.id];
        return next;
      });
    }
  };

  if (loadingMeta) {
    return (
      <div className="min-h-screen usedrive-canvas flex items-center justify-center p-6">
        <div className="text-sm text-slate-600 flex items-center gap-2">
          <RefreshCw className="w-4 h-4 animate-spin" />
          <span>Opening shared clipboard space...</span>
        </div>
      </div>
    );
  }

  if (fatalError) {
    return (
      <div className="min-h-screen usedrive-canvas flex items-center justify-center p-6">
        <div className="max-w-md w-full bg-white border border-slate-200 rounded-2xl p-6 space-y-4 text-center">
          <div className="w-11 h-11 rounded-xl bg-red-50 text-red-700 flex items-center justify-center mx-auto">
            <Lock className="w-5 h-5" />
          </div>
          <h1 className="text-lg font-semibold text-slate-900">Space unavailable</h1>
          <p className="text-sm text-slate-600">{fatalError}</p>
          <button
            type="button"
            onClick={onGoHome}
            className="px-4 py-2 text-sm font-semibold text-white bg-[#0037B0] hover:bg-[#1D4ED8] rounded-lg transition-colors"
          >
            Open UseDrive
          </button>
        </div>
      </div>
    );
  }

  if (!unlocked) {
    return (
      <div className="min-h-screen usedrive-canvas flex items-center justify-center p-4 sm:p-6">
        <div className="max-w-md w-full bg-white border border-slate-200 rounded-2xl p-6 sm:p-7 space-y-5 shadow-sm">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-[#0037B0] text-white flex items-center justify-center shrink-0">
              {meta?.role === 'view' ? <Eye className="w-5 h-5" /> : <Users className="w-5 h-5" />}
            </div>
            <div className="min-w-0">
              <h1 className="text-lg font-semibold text-slate-900 truncate">
                {meta?.label || 'Shared Clipboard'}
              </h1>
              <p className="text-xs text-slate-500">
                {meta?.role === 'view' ? 'View & download only' : 'No Google login required'} · Stored in owner&apos;s Drive
              </p>
            </div>
          </div>

          <form onSubmit={handleUnlock} className="space-y-3.5">
            {meta?.role !== 'view' && (
              <div className="space-y-1">
                <label className="text-xs font-medium text-slate-700">Your display name</label>
                <input
                  type="text"
                  value={actorLabel}
                  onChange={e => setActorLabel(e.target.value)}
                  maxLength={40}
                  placeholder="e.g. Alex · Laptop"
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 min-h-[40px]"
                />
              </div>
            )}

            {meta?.requiresPasscode && (
              <div className="space-y-1">
                <label className="text-xs font-medium text-slate-700">Space passcode</label>
                <input
                  type="password"
                  value={passcodeInput}
                  onChange={e => {
                    setPasscodeInput(e.target.value);
                    setUnlockError(null);
                  }}
                  placeholder="Enter passcode"
                  autoFocus
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 min-h-[40px]"
                />
              </div>
            )}

            {unlockError && <p className="text-xs font-medium text-red-700">{unlockError}</p>}

            <button
              type="submit"
              disabled={unlocking}
              className="w-full py-2.5 text-sm font-semibold text-white bg-[#0037B0] hover:bg-[#1D4ED8] disabled:opacity-60 rounded-lg transition-colors min-h-[42px]"
            >
              {unlocking ? 'Unlocking...' : meta?.role === 'view' ? 'Open View-Only Space' : 'Join Shared Space'}
            </button>
          </form>

          <div className="flex items-center justify-center gap-1.5 text-[11px] text-slate-500">
            <ShieldCheck className="w-3.5 h-3.5 text-[#006C4A]" />
            <span>Zero database · Protected with passcode verification</span>
          </div>
        </div>
      </div>
    );
  }

  const queueDoneCount = uploadQueue.filter(q => q.status === 'done').length;

  return (
    <div className="min-h-screen usedrive-canvas flex flex-col">
      <header className="sticky top-0 z-20 usedrive-topbar border-b px-4 sm:px-6 h-14 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-[8px] bg-[#0037B0] text-white flex items-center justify-center shrink-0">
            {isViewOnly ? <Eye className="w-4 h-4" /> : <Users className="w-4 h-4" />}
          </div>
          <div className="min-w-0">
            <h1 className="text-sm font-semibold text-slate-900 truncate">
              {meta?.label || 'Shared Clipboard'}
            </h1>
            <p className="text-[11px] text-slate-500 truncate">
              {isViewOnly ? 'View-only' : 'Guest mode'} · {lastSyncedAt ? `Synced ${formatTimeOnly(lastSyncedAt)}` : 'Connected'}
              {meta?.expiresAt ? ` · ${formatExpiryCutoff(meta.expiresAt)}` : ''}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => void handleToggleAlerts()}
            title={alertsEnabled ? 'Disable background alerts' : 'Alert me on updates while tab is hidden'}
            aria-label={alertsEnabled ? 'Disable alerts' : 'Enable alerts'}
            className={`p-2 rounded-lg border min-h-[36px] ${
              alertsEnabled
                ? 'text-[#0037B0] bg-blue-50 border-blue-200'
                : 'text-slate-600 bg-white border-slate-200 hover:bg-slate-50'
            }`}
          >
            {alertsEnabled ? <Bell className="w-3.5 h-3.5" /> : <BellOff className="w-3.5 h-3.5" />}
          </button>
          <button
            type="button"
            onClick={() => void fetchRoomState(passcode, false, true)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg min-h-[36px]"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isSyncing ? 'animate-spin' : ''}`} />
            <span className="hidden sm:inline">Refresh</span>
          </button>
          <button
            type="button"
            onClick={onGoHome}
            className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg min-h-[36px]"
          >
            Home
          </button>
        </div>
      </header>

      <main className="flex-1 max-w-4xl mx-auto w-full px-4 sm:px-6 py-6 space-y-6">
        {pendingOfflineText !== null && (
          <div className="bg-amber-50 border border-amber-200 text-amber-900 text-xs px-3.5 py-2.5 rounded-lg flex items-center gap-2">
            <WifiOff className="w-4 h-4 shrink-0" />
            <span>Offline — your latest edit is saved locally and will retry automatically when reconnected.</span>
          </div>
        )}

        {notice && (
          <div className="bg-blue-50 border border-blue-200 text-blue-900 text-xs px-3.5 py-2.5 rounded-lg">
            {notice}
          </div>
        )}

        {/* Shared Live Pad */}
        <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-4 py-2.5 border-b border-slate-100 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
            <span className="font-medium text-slate-700">
              {isViewOnly ? 'Shared Live Text (read-only)' : 'Shared Live Text'}
              {liveUpdatedBy ? ` · Last edit by ${liveUpdatedBy}` : ''}
            </span>
            {!isViewOnly && (
              <input
                type="text"
                value={actorLabel}
                onChange={e => {
                  setActorLabel(e.target.value);
                  try {
                    localStorage.setItem('ds_space_actor_v1', e.target.value);
                  } catch {
                    // ignore
                  }
                }}
                maxLength={40}
                aria-label="Your display name"
                className="px-2 py-1 text-xs border border-slate-200 rounded-md text-slate-700 bg-white w-36"
              />
            )}
          </div>

          <textarea
            value={liveText}
            onChange={e => handleLiveTextChange(e.target.value)}
            readOnly={isViewOnly}
            placeholder={
              isViewOnly
                ? 'Nothing shared yet.'
                : 'Type or paste text, links, or code here to share instantly with everyone in this space...'
            }
            rows={7}
            className="w-full p-4 text-sm text-slate-900 bg-white focus:outline-none resize-y min-h-[160px]"
          />

          <div className="px-4 py-3 border-t border-slate-100 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void handleCopy(liveText, 'live')}
              disabled={!liveText}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-[#0037B0] hover:bg-[#1D4ED8] disabled:opacity-50 rounded-lg min-h-[36px]"
            >
              {copiedId === 'live' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copiedId === 'live' ? 'Copied' : 'Copy'}</span>
            </button>
            {!isViewOnly && (
              <>
                <button
                  type="button"
                  onClick={() => void handlePasteIntoLive()}
                  className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg min-h-[36px]"
                >
                  Paste
                </button>
                <button
                  type="button"
                  onClick={() => void handlePinLive()}
                  disabled={!liveText.trim()}
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 disabled:opacity-50 rounded-lg min-h-[36px]"
                >
                  <Pin className="w-3.5 h-3.5" />
                  <span>Pin</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleSaveSnapshot()}
                  disabled={!liveText.trim()}
                  className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 disabled:opacity-50 rounded-lg min-h-[36px]"
                >
                  Save snapshot
                </button>
                <button
                  type="button"
                  onClick={() => handleLiveTextChange('')}
                  disabled={!liveText}
                  className="px-2.5 py-2 text-xs font-medium text-slate-500 hover:text-red-700 disabled:opacity-40 rounded-lg min-h-[36px]"
                >
                  Clear
                </button>
              </>
            )}
          </div>
        </section>

        {/* Shared Files (with multi-file drag-and-drop queue & chunked downloads) */}
        <section
          className={`bg-white border rounded-xl p-4 sm:p-5 space-y-3 transition-colors ${
            isDragging && !isViewOnly ? 'border-[#0037B0] bg-blue-50' : 'border-slate-200'
          }`}
          onDragOver={e => {
            if (isViewOnly) return;
            e.preventDefault();
            setIsDragging(true);
          }}
          onDragLeave={() => setIsDragging(false)}
          onDrop={e => {
            if (isViewOnly) return;
            e.preventDefault();
            setIsDragging(false);
            if (e.dataTransfer.files?.length) enqueueFiles(e.dataTransfer.files);
          }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">
                Shared Files{files.length > 0 ? ` (${files.length})` : ''}
              </h2>
              <p className="text-xs text-slate-500">
                {isViewOnly
                  ? 'Chunked verified downloads — works for large files too'
                  : `Drop multiple files or click Upload · Max ${formatBytes(meta?.maxBytes || 250 * 1024 * 1024)} each`}
              </p>
            </div>
            {!isViewOnly && (
              <div>
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  className="hidden"
                  onChange={e => e.target.files && enqueueFiles(e.target.files)}
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-[#0037B0] hover:bg-[#1D4ED8] rounded-lg min-h-[36px]"
                >
                  <FileUp className="w-3.5 h-3.5" />
                  <span>Upload files</span>
                </button>
              </div>
            )}
          </div>

          {uploadQueue.length > 0 && (
            <div className="border border-slate-200 rounded-lg p-3 space-y-2">
              <div className="flex items-center justify-between text-xs text-slate-600">
                <span>
                  Upload queue · {queueDoneCount} of {uploadQueue.length} done
                </span>
                {queueDoneCount > 0 && (
                  <button
                    type="button"
                    onClick={() => setUploadQueue(prev => prev.filter(q => q.status !== 'done'))}
                    className="font-medium text-[#0037B0] hover:underline"
                  >
                    Clear done
                  </button>
                )}
              </div>
              <div className="space-y-1.5">
                {uploadQueue.map(q => (
                  <div key={q.id} className="flex items-center justify-between gap-2 text-xs">
                    <span className="truncate text-slate-800">{q.file.name}</span>
                    <span
                      className={`shrink-0 tabular-nums font-medium ${
                        q.status === 'done'
                          ? 'text-emerald-700'
                          : q.status === 'error'
                          ? 'text-red-700'
                          : 'text-slate-500'
                      }`}
                    >
                      {q.status === 'queued' && 'Queued'}
                      {q.status === 'uploading' && `${q.progress}%`}
                      {q.status === 'done' && 'Done'}
                      {q.status === 'error' && (q.error || 'Failed')}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {files.length === 0 ? (
            <p className="text-xs text-slate-500 py-2">No shared files yet.</p>
          ) : (
            <div className="divide-y divide-slate-100">
              {files.map(file => {
                const dlPct = downloadProgress[file.id];
                const isDl = dlPct !== undefined;
                return (
                  <div key={file.id} className="py-2.5 flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-slate-900 truncate">{file.name}</p>
                      <p className="text-xs text-slate-500 tabular-nums">
                        {formatBytes(file.size)} · {file.uploadedBy} · {formatExactTimestamp(file.createdAt)}
                      </p>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        disabled={isDl}
                        onClick={() => void handleDownloadFile(file)}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg min-h-[32px] tabular-nums"
                      >
                        <Download className="w-3.5 h-3.5" />
                        <span>{isDl ? `${dlPct}%` : 'Save'}</span>
                      </button>
                      {!isViewOnly && (
                        <button
                          type="button"
                          onClick={() => void handleDeleteFile(file.id)}
                          className="p-1.5 text-slate-400 hover:text-red-700 rounded-lg"
                          aria-label={`Remove ${file.name}`}
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Pinned Snippets */}
        {items.length > 0 && (
          <section className="space-y-2.5">
            <h2 className="text-sm font-semibold text-slate-900">Pinned Snippets</h2>
            <div className="space-y-2">
              {items.map(item => {
                const safeUrl = getSafeExternalUrl(item.content);
                return (
                  <div
                    key={item.id}
                    className="bg-white border border-slate-200 rounded-xl p-3.5 flex items-start justify-between gap-3"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <p className="text-sm text-slate-900 whitespace-pre-wrap break-words">
                        {item.content}
                      </p>
                      <p className="text-[11px] text-slate-500">
                        {item.deviceLabel} · {formatExactTimestamp(item.createdAt)}
                      </p>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      {safeUrl && (
                        <a
                          href={safeUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg"
                          aria-label="Open link"
                        >
                          <ExternalLink className="w-3.5 h-3.5" />
                        </a>
                      )}
                      <button
                        type="button"
                        onClick={() => void handleCopy(item.content, item.id)}
                        className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg"
                        aria-label="Copy snippet"
                      >
                        {copiedId === item.id ? (
                          <Check className="w-3.5 h-3.5 text-emerald-600" />
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                      </button>
                      {!isViewOnly && (
                        <button
                          type="button"
                          onClick={() => void handleDeleteItem(item.id)}
                          className="p-1.5 text-slate-400 hover:text-red-700 rounded-lg"
                          aria-label="Delete snippet"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* Recent History */}
        {history.length > 0 && (
          <section className="space-y-2.5">
            <h2 className="text-sm font-semibold text-slate-900">Recent Snapshots</h2>
            <div className="bg-white border border-slate-200 rounded-xl divide-y divide-slate-100">
              {history.slice(0, 15).map(h => (
                <div key={h.id} className="px-4 py-2.5 flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-xs text-slate-800 truncate">{h.content}</p>
                    <p className="text-[11px] text-slate-500">
                      {h.deviceLabel} · {formatExactTimestamp(h.createdAt)}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleCopy(h.content, h.id)}
                    className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg shrink-0"
                    aria-label="Copy snapshot"
                  >
                    {copiedId === h.id ? (
                      <Check className="w-3.5 h-3.5 text-emerald-600" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                  </button>
                </div>
              ))}
            </div>
          </section>
        )}
      </main>
    </div>
  );
};
