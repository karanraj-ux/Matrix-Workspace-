import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import {
  Bell,
  BellOff,
  Check,
  Copy,
  Download,
  ExternalLink,
  Eye,
  FileUp,
  FolderPlus,
  Link2,
  Lock,
  LockOpen,
  Pin,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Users,
  WifiOff,
  X,
} from 'lucide-react';
import type {
  ClipboardItem,
  DriveFolderOption,
  GoogleAccountSession,
  SharedSpaceFileItem,
  TeamSpaceRecord,
} from '../types/app';
import { apiUrl, PRODUCTION_API_ORIGIN } from '../services/apiBase';
import { getSafeExternalUrl } from '../services/driveClipboardEngine';
import { isTauriDesktop } from '../services/tauriPerch';
import {
  createTeamDriveFolder,
  extractFolderIdFromInput,
  listSharedWithMeFolders,
  loadSavedTeamSpaces,
  saveSavedTeamSpaces,
  saveTeamSpacesRegistry,
  syncTeamSpacesRegistry,
  TeamFolderEngine,
  verifyAccessibleDriveFolder,
  type TeamFolderSnapshot,
} from '../services/teamFolderEngine';
import {
  decryptClipboardText,
  encryptClipboardText,
  isEncryptedPayload,
  verifyPassphraseAgainstSamples,
} from '../utils/clipboardCrypto';
import { downloadSpaceFileViaRelay, triggerBlobSave } from '../utils/spaceDownload';
import { formatBytes, formatExactTimestamp, formatTimeOnly } from '../utils/formatters';

interface TeamSpacesViewProps {
  session: GoogleAccountSession | null;
  offlineOAuthEnabled: boolean;
  hasMasterKey: boolean;
  onSignIn: () => void;
}

interface SpaceUploadQueueItem {
  id: string;
  spaceId: string;
  file: File;
  status: 'queued' | 'uploading' | 'done' | 'error';
  progress: number;
  error?: string;
}

const EXPIRY_OPTIONS = [
  { label: 'No expiry', value: '' },
  { label: '24 hours', value: '24' },
  { label: '7 days', value: '168' },
  { label: '30 days', value: '720' },
];

function buildShareUrl(token: string): string {
  const origin = isTauriDesktop() ? PRODUCTION_API_ORIGIN : window.location.origin;
  return `${origin}/?s=${encodeURIComponent(token)}`;
}

export const TeamSpacesView: React.FC<TeamSpacesViewProps> = ({
  session,
  offlineOAuthEnabled,
  hasMasterKey,
  onSignIn,
}) => {
  const [spaces, setSpaces] = useState<TeamSpaceRecord[]>(() => loadSavedTeamSpaces());
  const [allSpacesWithTombstones, setAllSpacesWithTombstones] = useState<TeamSpaceRecord[]>(() =>
    loadSavedTeamSpaces()
  );
  const [activeSpaceId, setActiveSpaceId] = useState<string | null>(() => {
    const saved = loadSavedTeamSpaces();
    return saved[0]?.id || null;
  });

  // Creation / Join state
  const [createMode, setCreateMode] = useState<'none' | 'link' | 'folder'>('none');
  const [newLabel, setNewLabel] = useState('');
  const [newPasscode, setNewPasscode] = useState('');
  const [newExpiryHours, setNewExpiryHours] = useState('');
  const [newRole, setNewRole] = useState<'edit' | 'view'>('edit');
  const [folderIdInput, setFolderIdInput] = useState('');
  const [sharedFolders, setSharedFolders] = useState<DriveFolderOption[]>([]);
  const [loadingFolders, setLoadingFolders] = useState(false);
  const [busyCreate, setBusyCreate] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  // Room runtime state (unified for Option A & Option B)
  const [liveText, setLiveText] = useState('');
  const [liveUpdatedBy, setLiveUpdatedBy] = useState('');
  const [items, setItems] = useState<ClipboardItem[]>([]);
  const [history, setHistory] = useState<ClipboardItem[]>([]);
  const [files, setFiles] = useState<SharedSpaceFileItem[]>([]);
  const [participants, setParticipants] = useState(1);
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null);
  const [syncPhase, setSyncPhase] = useState<'idle' | 'syncing' | 'synced' | 'error'>('idle');
  const [roomError, setRoomError] = useState<string | null>(null);
  const [pendingOfflineText, setPendingOfflineText] = useState<string | null>(null);

  // In-memory passcodes for Option B rooms (never persisted to localStorage or Drive!)
  const [linkPasscodes, setLinkPasscodes] = useState<Record<string, string>>({});
  const [linkUnlockInput, setLinkUnlockInput] = useState('');
  const [linkNeedsUnlock, setLinkNeedsUnlock] = useState(false);
  const [linkUnlockError, setLinkUnlockError] = useState<string | null>(null);

  // Optional E2EE passphrase for Option A folders (in-memory only!)
  const [folderE2eeKeys, setFolderE2eeKeys] = useState<Record<string, string>>({});
  const [showE2eePanel, setShowE2eePanel] = useState(false);
  const [e2eeInput, setE2eeInput] = useState('');
  const [e2eeError, setE2eeError] = useState<string | null>(null);
  const [decryptedLive, setDecryptedLive] = useState('');
  const [decryptedItems, setDecryptedItems] = useState<Record<string, string>>({});

  // Multi-file upload queue + drag state + chunked download progress
  const [uploadQueue, setUploadQueue] = useState<SpaceUploadQueueItem[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const [downloadProgress, setDownloadProgress] = useState<Record<string, number>>({});
  const processingQueueRef = useRef(false);

  // Optional background alert toggle
  const [alertsEnabled, setAlertsEnabled] = useState(false);
  const lastSeenFingerprintRef = useRef<string>('');
  const lastServerUpdatedRef = useRef<number>(0);

  // Share QR modal & UX helpers
  const [qrUrl, setQrUrl] = useState<string | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const folderEngineRef = useRef<TeamFolderEngine | null>(null);
  const linkDirtyRef = useRef(false);
  const linkPushTimerRef = useRef<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const activeSpace = useMemo(
    () => spaces.find(s => s.id === activeSpaceId) || null,
    [spaces, activeSpaceId]
  );

  const activeE2eeKey = activeSpace ? folderE2eeKeys[activeSpace.id] || '' : '';

  const showNotice = useCallback((msg: string, ms = 2400) => {
    setNotice(msg);
    window.setTimeout(() => setNotice(prev => (prev === msg ? null : prev)), ms);
  }, []);

  // Sync saved Team Spaces list across the user's own devices via appDataFolder (no passcodes!)
  useEffect(() => {
    if (!session?.accessToken) return;
    let active = true;
    void syncTeamSpacesRegistry(session.accessToken, loadSavedTeamSpaces()).then(synced => {
      if (!active) return;
      setSpaces(synced);
      setAllSpacesWithTombstones(synced);
      setActiveSpaceId(prev => (prev && synced.some(s => s.id === prev) ? prev : synced[0]?.id || null));
    });
    return () => {
      active = false;
    };
  }, [session?.accessToken]);

  const persistSpaces = useCallback(
    (nextActive: TeamSpaceRecord[], tombstones: TeamSpaceRecord[] = nextActive) => {
      setSpaces(nextActive);
      setAllSpacesWithTombstones(tombstones);
      saveSavedTeamSpaces(nextActive);
      if (session?.accessToken) {
        void saveTeamSpacesRegistry(session.accessToken, tombstones);
      }
    },
    [session?.accessToken]
  );

  const copyText = useCallback(
    async (text: string, id: string, label = 'Copied') => {
      try {
        await navigator.clipboard.writeText(text);
        setCopiedId(id);
        showNotice(label, 1600);
        window.setTimeout(() => setCopiedId(prev => (prev === id ? null : prev)), 1500);
      } catch {
        showNotice('Could not copy automatically.');
      }
    },
    [showNotice]
  );

  const maybeNotifyUpdate = useCallback(
    (label: string, nextItems: ClipboardItem[], nextFiles: SharedSpaceFileItem[]) => {
      const fp = `${label}:${nextItems[0]?.id || ''}:${nextFiles[0]?.id || ''}:${nextFiles.length}:${nextItems.length}`;
      if (
        alertsEnabled &&
        lastSeenFingerprintRef.current &&
        lastSeenFingerprintRef.current !== fp &&
        document.hidden &&
        typeof Notification !== 'undefined' &&
        Notification.permission === 'granted'
      ) {
        try {
          new Notification(label || 'Team Space updated', {
            body: 'A new snippet or file was added.',
          });
        } catch {
          // ignore
        }
      }
      lastSeenFingerprintRef.current = fp;
    },
    [alertsEnabled]
  );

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

  // Decrypt Option A encrypted text payloads whenever raw values or passphrase change
  useEffect(() => {
    let cancelled = false;
    if (!activeSpace || activeSpace.mode !== 'folder') {
      setDecryptedLive(liveText);
      setDecryptedItems({});
      return;
    }
    (async () => {
      if (isEncryptedPayload(liveText)) {
        if (!activeE2eeKey) {
          if (!cancelled) setDecryptedLive('');
        } else {
          try {
            const plain = await decryptClipboardText(liveText, activeE2eeKey);
            if (!cancelled) setDecryptedLive(plain);
          } catch {
            if (!cancelled) setDecryptedLive('');
          }
        }
      } else if (!cancelled) {
        setDecryptedLive(liveText);
      }

      const nextMap: Record<string, string> = {};
      await Promise.all(
        items.map(async item => {
          if (!isEncryptedPayload(item.content)) {
            nextMap[item.id] = item.content;
          } else if (activeE2eeKey) {
            try {
              nextMap[item.id] = await decryptClipboardText(item.content, activeE2eeKey);
            } catch {
              nextMap[item.id] = '[Locked — wrong passphrase]';
            }
          } else {
            nextMap[item.id] = '[Encrypted — unlock to view]';
          }
        })
      );
      if (!cancelled) setDecryptedItems(nextMap);
    })();
    return () => {
      cancelled = true;
    };
  }, [activeSpace, liveText, items, activeE2eeKey]);

  // Keep QR image generated for modal
  useEffect(() => {
    if (!qrUrl) {
      setQrDataUrl(null);
      return;
    }
    let active = true;
    QRCode.toDataURL(qrUrl, { width: 220, margin: 1 })
      .then(url => {
        if (active) setQrDataUrl(url);
      })
      .catch(() => {
        if (active) setQrDataUrl(null);
      });
    return () => {
      active = false;
    };
  }, [qrUrl]);

  // Option A lifecycle: mount TeamFolderEngine for selected folder space
  useEffect(() => {
    if (linkPushTimerRef.current !== null) {
      window.clearTimeout(linkPushTimerRef.current);
      linkPushTimerRef.current = null;
    }
    linkDirtyRef.current = false;
    setPendingOfflineText(null);
    lastServerUpdatedRef.current = 0;
    lastSeenFingerprintRef.current = '';

    folderEngineRef.current?.stop();
    folderEngineRef.current = null;
    setRoomError(null);
    setLinkNeedsUnlock(false);
    setLinkUnlockError(null);

    if (!activeSpace || activeSpace.mode !== 'folder') return;
    if (!session?.accessToken || !activeSpace.folderId) {
      setLiveText('');
      setItems([]);
      setHistory([]);
      setFiles([]);
      setSyncPhase('idle');
      return;
    }

    const handleSnap = (snap: TeamFolderSnapshot) => {
      setLiveText(snap.liveText);
      setLiveUpdatedBy(snap.liveUpdatedBy);
      setItems(snap.items);
      setHistory(snap.history);
      setFiles(snap.files);
      setParticipants(snap.participants);
      setLastSyncedAt(snap.lastSyncedAt);
      setSyncPhase(snap.phase);
      setRoomError(snap.error || null);
      maybeNotifyUpdate(activeSpace.label, snap.items, snap.files);
    };

    const engine = new TeamFolderEngine(
      activeSpace.folderId,
      session.accessToken,
      session.name || session.email,
      handleSnap
    );
    folderEngineRef.current = engine;
    engine.start();

    return () => {
      engine.stop();
      folderEngineRef.current = null;
    };
  }, [activeSpace, session?.accessToken, session?.name, session?.email, maybeNotifyUpdate]);

  useEffect(() => {
    if (session?.accessToken && folderEngineRef.current) {
      folderEngineRef.current.updateToken(session.accessToken);
    }
  }, [session?.accessToken]);

  // Option B smart polling reader
  const fetchLinkRoom = useCallback(
    async (space: TeamSpaceRecord, pw: string, silent = false, forceFull = false) => {
      if (!space.token) return false;
      if (!silent) setSyncPhase('syncing');
      try {
        const res = await fetch(apiUrl('/api/space/sync'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            token: space.token,
            action: 'read',
            passcode: pw,
            sinceUpdatedAt: forceFull ? 0 : lastServerUpdatedRef.current,
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (res.status === 401 && String(data.error || '').toLowerCase().includes('passcode')) {
          setLinkNeedsUnlock(true);
          setSyncPhase('idle');
          return false;
        }
        if (!res.ok) {
          throw new Error(data.error || 'Could not load shared space.');
        }
        setLinkNeedsUnlock(false);
        setLinkUnlockError(null);
        if (typeof data.updatedAt === 'number' && data.updatedAt > 0) {
          lastServerUpdatedRef.current = data.updatedAt;
        }
        if (!data.unchanged) {
          if (!linkDirtyRef.current && typeof data.liveText === 'string') {
            setLiveText(data.liveText);
            setLiveUpdatedBy(data.liveUpdatedBy || '');
          }
          const nextItems = Array.isArray(data.items) ? data.items : [];
          const nextFiles = Array.isArray(data.files) ? data.files : [];
          setItems(nextItems);
          setHistory(Array.isArray(data.history) ? data.history : []);
          setFiles(nextFiles);
          maybeNotifyUpdate(space.label, nextItems, nextFiles);
        }
        setParticipants(1);
        setLastSyncedAt(Date.now());
        setSyncPhase('synced');
        setRoomError(null);
        return true;
      } catch (err) {
        setRoomError(err instanceof Error ? err.message : 'Shared link sync failed');
        setSyncPhase('error');
        return false;
      }
    },
    [maybeNotifyUpdate]
  );

  const pushLinkWrite = useCallback(
    async (space: TeamSpaceRecord, payload: Record<string, unknown>) => {
      const pw = linkPasscodes[space.id] || '';
      const res = await fetch(apiUrl('/api/space/sync'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: space.token,
          action: 'write',
          passcode: pw,
          actorLabel: session?.name || session?.email || 'Owner',
          ...payload,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not sync update.');
      linkDirtyRef.current = false;
      setPendingOfflineText(null);
      if (typeof data.updatedAt === 'number' && data.updatedAt > 0) {
        lastServerUpdatedRef.current = data.updatedAt;
      }
      if (Array.isArray(data.items)) setItems(data.items);
      if (Array.isArray(data.history)) setHistory(data.history);
      if (Array.isArray(data.files)) setFiles(data.files);
      setLastSyncedAt(Date.now());
      setSyncPhase('synced');
    },
    [linkPasscodes, session?.name, session?.email]
  );

  // Option B smart 3s polling + offline draft retry
  useEffect(() => {
    if (!activeSpace || activeSpace.mode !== 'link' || !activeSpace.token) return;
    const savedPw = linkPasscodes[activeSpace.id] || '';
    if (activeSpace.hasPasscode && !savedPw) {
      setLinkNeedsUnlock(true);
      setLiveText('');
      setItems([]);
      setHistory([]);
      setFiles([]);
      setSyncPhase('idle');
      return;
    }
    void fetchLinkRoom(activeSpace, savedPw, false, true);
    const id = window.setInterval(() => {
      if (pendingOfflineText !== null && navigator.onLine) {
        void pushLinkWrite(activeSpace, { liveText: pendingOfflineText }).catch(() => {});
        return;
      }
      if (document.hidden && !alertsEnabled) return;
      if (linkDirtyRef.current) return;
      void fetchLinkRoom(activeSpace, savedPw, true, false);
    }, 3000);

    const onOnline = () => {
      if (pendingOfflineText !== null) {
        void pushLinkWrite(activeSpace, { liveText: pendingOfflineText })
          .then(() => showNotice('Back online — synced your draft'))
          .catch(() => {});
      }
    };
    window.addEventListener('online', onOnline);

    return () => {
      window.clearInterval(id);
      window.removeEventListener('online', onOnline);
    };
  }, [activeSpace, linkPasscodes, alertsEnabled, pendingOfflineText, fetchLinkRoom, pushLinkWrite, showNotice]);

  const handleLoadSharedFolders = async () => {
    if (!session?.accessToken) return;
    setLoadingFolders(true);
    setCreateError(null);
    try {
      const list = await listSharedWithMeFolders(session.accessToken);
      setSharedFolders(list);
      if (list.length === 0) showNotice('No "Shared with me" Drive folders found yet.');
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : 'Could not load folders');
    } finally {
      setLoadingFolders(false);
    }
  };

  // Create Option B (Zero-login passcode capability link with Edit or View-only role)
  const handleCreateLinkSpace = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!session?.accessToken) {
      setCreateError('Sign in with Google Drive to host a shared link.');
      return;
    }
    const label = newLabel.trim() || 'Team Clipboard';
    const trimmedPw = newPasscode.trim();
    if (trimmedPw && trimmedPw.length < 4) {
      setCreateError('Passcode must be at least 4 characters (or leave blank).');
      return;
    }
    setBusyCreate(true);
    setCreateError(null);
    try {
      const expiresAt = newExpiryHours
        ? Date.now() + Number(newExpiryHours) * 3600 * 1000
        : null;
      const res = await fetch(apiUrl('/api/space/create'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accessToken: session.accessToken,
          refreshToken: session.refreshToken,
          label,
          role: newRole,
          passcode: trimmedPw || undefined,
          expiresAt,
          ownerEmail: session.email,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.token) {
        throw new Error(data.error || 'Could not create shared space.');
      }
      const now = Date.now();
      const record: TeamSpaceRecord = {
        id: data.id,
        label: data.label || label,
        mode: 'link',
        role: data.role === 'view' ? 'view' : 'edit',
        folderId: data.folderId,
        token: data.token,
        hasPasscode: Boolean(data.hasPasscode),
        expiresAt: data.expiresAt ?? null,
        isOfflineCapable: Boolean(data.isOfflineCapable),
        createdAt: now,
        updatedAt: now,
      };
      if (trimmedPw) {
        setLinkPasscodes(prev => ({ ...prev, [record.id]: trimmedPw }));
      }
      const nextActive = [record, ...spaces];
      const nextAll = [record, ...allSpacesWithTombstones.filter(s => s.id !== record.id)];
      persistSpaces(nextActive, nextAll);
      setActiveSpaceId(record.id);
      setCreateMode('none');
      setNewLabel('');
      setNewPasscode('');
      setNewExpiryHours('');
      setNewRole('edit');
      showNotice(
        record.role === 'view'
          ? 'View-only share link created!'
          : 'Shareable clipboard link created!'
      );
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : 'Creation failed');
    } finally {
      setBusyCreate(false);
    }
  };

  // Create or Join Option A (Shared Drive folder between separate Gmail accounts)
  const handleCreateOrJoinFolder = async (existingFolderId?: string) => {
    if (!session?.accessToken) {
      setCreateError('Sign in with Google Drive to connect a shared folder.');
      return;
    }
    setBusyCreate(true);
    setCreateError(null);
    try {
      let folder: DriveFolderOption;
      if (existingFolderId) {
        const cleanId = extractFolderIdFromInput(existingFolderId);
        folder = await verifyAccessibleDriveFolder(session.accessToken, cleanId);
      } else {
        folder = await createTeamDriveFolder(session.accessToken, newLabel.trim() || 'Shared');
      }
      const existing = spaces.find(s => s.mode === 'folder' && s.folderId === folder.id);
      if (existing) {
        setActiveSpaceId(existing.id);
        setCreateMode('none');
        return;
      }
      const now = Date.now();
      const record: TeamSpaceRecord = {
        id: `fl_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        label: newLabel.trim() || folder.name.replace(/^DriveShield Team - /i, ''),
        mode: 'folder',
        folderId: folder.id,
        createdAt: now,
        updatedAt: now,
      };
      const nextActive = [record, ...spaces];
      const nextAll = [record, ...allSpacesWithTombstones.filter(s => s.id !== record.id)];
      persistSpaces(nextActive, nextAll);
      setActiveSpaceId(record.id);
      setCreateMode('none');
      setNewLabel('');
      setFolderIdInput('');
      showNotice(
        existingFolderId
          ? 'Joined shared Drive folder!'
          : 'Created! Click "Share in Drive" to invite another Gmail account.'
      );
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : 'Folder setup failed');
    } finally {
      setBusyCreate(false);
    }
  };

  const handleUnlockLinkRoom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeSpace || activeSpace.mode !== 'link') return;
    setLinkUnlockError(null);
    const ok = await fetchLinkRoom(activeSpace, linkUnlockInput, false, true);
    if (ok) {
      setLinkPasscodes(prev => ({ ...prev, [activeSpace.id]: linkUnlockInput }));
      setLinkUnlockInput('');
    } else {
      setLinkUnlockError('Incorrect passcode.');
    }
  };

  const handleLiveTextChange = (nextPlain: string) => {
    if (!activeSpace || activeSpace.role === 'view') return;
    if (activeSpace.mode === 'folder') {
      setDecryptedLive(nextPlain);
      if (!folderEngineRef.current) return;
      if (activeE2eeKey && nextPlain) {
        void encryptClipboardText(nextPlain, activeE2eeKey).then(enc =>
          folderEngineRef.current?.setLiveText(enc)
        );
      } else {
        folderEngineRef.current.setLiveText(nextPlain);
      }
      return;
    }

    setLiveText(nextPlain);
    setLiveUpdatedBy(session?.name || session?.email || 'Owner');
    linkDirtyRef.current = true;
    if (linkPushTimerRef.current !== null) window.clearTimeout(linkPushTimerRef.current);
    linkPushTimerRef.current = window.setTimeout(() => {
      linkPushTimerRef.current = null;
      void pushLinkWrite(activeSpace, { liveText: nextPlain }).catch(() => {
        setPendingOfflineText(nextPlain);
      });
    }, 600);
  };

  const handlePinLive = async () => {
    if (!activeSpace || activeSpace.role === 'view') return;
    const textToPin = activeSpace.mode === 'folder' ? decryptedLive : liveText;
    if (!textToPin.trim()) return;
    if (activeSpace.mode === 'folder') {
      const payload = activeE2eeKey
        ? await encryptClipboardText(textToPin, activeE2eeKey)
        : textToPin;
      folderEngineRef.current?.pinItem(payload);
      showNotice('Pinned to shared folder');
    } else {
      await pushLinkWrite(activeSpace, { pinText: textToPin });
      showNotice('Pinned for everyone in this space');
    }
  };

  const handleSaveSnapshot = async () => {
    if (!activeSpace || activeSpace.role === 'view') return;
    const textToSave = activeSpace.mode === 'folder' ? decryptedLive : liveText;
    if (!textToSave.trim()) return;
    if (activeSpace.mode === 'folder') {
      const payload = activeE2eeKey
        ? await encryptClipboardText(textToSave, activeE2eeKey)
        : textToSave;
      folderEngineRef.current?.recordHistory(payload);
      showNotice('Saved snapshot to history');
    } else {
      await pushLinkWrite(activeSpace, { liveText: textToSave, recordHistory: true });
      showNotice('Saved snapshot to history');
    }
  };

  const handleDeleteItem = async (id: string) => {
    if (!activeSpace || activeSpace.role === 'view') return;
    if (activeSpace.mode === 'folder') {
      folderEngineRef.current?.deleteItem(id);
    } else {
      await pushLinkWrite(activeSpace, { deleteItemId: id });
    }
    showNotice('Snippet removed');
  };

  const uploadSingleSpaceFile = useCallback(
    async (entry: SpaceUploadQueueItem) => {
      const targetSpace = spaces.find(s => s.id === entry.spaceId);
      if (!targetSpace) throw new Error('Space no longer active.');
      const selectedFile = entry.file;
      if (selectedFile.size <= 0) {
        throw new Error('Cannot upload an empty (0-byte) file.');
      }

      if (targetSpace.mode === 'folder') {
        if (!folderEngineRef.current) throw new Error('Folder sync is not ready.');
        await folderEngineRef.current.uploadFile(selectedFile, pct => {
          setUploadQueue(prev =>
            prev.map(q => (q.id === entry.id ? { ...q, progress: pct } : q))
          );
        });
        return;
      }

      const pw = linkPasscodes[targetSpace.id] || '';
      const sessRes = await fetch(apiUrl('/api/space/sync'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: targetSpace.token,
          action: 'upload_session',
          passcode: pw,
          actorLabel: session?.name || session?.email || 'Owner',
          fileName: selectedFile.name,
          fileSize: selectedFile.size,
          mimeType: selectedFile.type || 'application/octet-stream',
        }),
      });
      const sessData = await sessRes.json().catch(() => ({}));
      if (!sessRes.ok || !sessData.sessionUri) {
        throw new Error(sessData.error || 'Could not start upload.');
      }

      const uploaded = await new Promise<{ id?: string; size?: string }>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('PUT', sessData.sessionUri);
        xhr.setRequestHeader('Content-Type', selectedFile.type || 'application/octet-stream');
        xhr.upload.onprogress = e => {
          if (e.lengthComputable) {
            const pct = Math.round((e.loaded / e.total) * 100);
            setUploadQueue(prev =>
              prev.map(q => (q.id === entry.id ? { ...q, progress: pct } : q))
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
        xhr.onerror = () => reject(new Error('Network error during upload.'));
        xhr.send(selectedFile);
      });

      if (!uploaded.id || Number(uploaded.size || 0) <= 0) {
        throw new Error('Upload verification failed: 0 bytes saved.');
      }

      const regRes = await fetch(apiUrl('/api/space/sync'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: targetSpace.token,
          action: 'register_file',
          passcode: pw,
          actorLabel: session?.name || session?.email || 'Owner',
          driveFileId: uploaded.id,
          name: selectedFile.name,
        }),
      });
      if (!regRes.ok) {
        const d = await regRes.json().catch(() => ({}));
        throw new Error(d.error || 'Could not register uploaded file.');
      }
      await fetchLinkRoom(targetSpace, pw, true, true);
    },
    [spaces, linkPasscodes, session?.name, session?.email, fetchLinkRoom]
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
    uploadSingleSpaceFile(nextItem)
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
  }, [uploadQueue, uploadSingleSpaceFile]);

  const enqueueFiles = (list: FileList | File[]) => {
    if (!activeSpace || activeSpace.role === 'view') return;
    const incoming = Array.from(list);
    if (incoming.length === 0) return;
    const newEntries: SpaceUploadQueueItem[] = incoming.map(file => ({
      id: `tu_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      spaceId: activeSpace.id,
      file,
      status: 'queued',
      progress: 0,
    }));
    setUploadQueue(prev => [...prev, ...newEntries]);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleDownloadFile = async (file: SharedSpaceFileItem) => {
    if (!activeSpace) return;
    setDownloadProgress(prev => ({ ...prev, [file.id]: 1 }));
    try {
      if (activeSpace.mode === 'folder') {
        if (!folderEngineRef.current) throw new Error('Folder sync is not ready.');
        await folderEngineRef.current.downloadFile(file);
      } else {
        let downloadedBlob: Blob | null = null;
        if (session?.accessToken) {
          const directRes = await fetch(
            `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.driveFileId)}?alt=media`,
            {
              headers: { Authorization: `Bearer ${session.accessToken}` },
              cache: 'no-store',
            }
          ).catch(() => null);
          if (directRes && directRes.ok) {
            downloadedBlob = await directRes.blob();
          }
        }
        if (!downloadedBlob) {
          const pw = linkPasscodes[activeSpace.id] || '';
          downloadedBlob = await downloadSpaceFileViaRelay({
            token: activeSpace.token!,
            passcode: pw,
            fileId: file.driveFileId,
            fileName: file.name,
            expectedSize: file.size,
            mimeType: file.mimeType,
            onProgress: pct => setDownloadProgress(prev => ({ ...prev, [file.id]: pct })),
          });
        }
        if (file.size > 0 && downloadedBlob.size === 0) {
          throw new Error('Download returned 0 bytes — please retry.');
        }
        if (file.size > 0 && downloadedBlob.size < file.size) {
          throw new Error('Download was incomplete — please retry.');
        }
        triggerBlobSave(downloadedBlob, file.name);
      }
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

  const handleDeleteFile = async (file: SharedSpaceFileItem) => {
    if (!activeSpace || activeSpace.role === 'view') return;
    try {
      if (activeSpace.mode === 'folder') {
        await folderEngineRef.current?.deleteFile(file);
      } else {
        await pushLinkWrite(activeSpace, { deleteFileId: file.id });
      }
      showNotice('File removed from space');
    } catch (err) {
      showNotice(err instanceof Error ? err.message : 'Remove failed', 3000);
    }
  };

  const handleRevokeLink = async (space: TeamSpaceRecord) => {
    if (!space.token || !session?.accessToken) {
      showNotice('Sign in as the space owner to revoke this link.');
      return;
    }
    try {
      const res = await fetch(apiUrl('/api/space/sync'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: space.token,
          action: 'revoke',
          accessToken: session.accessToken,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not revoke link.');
      const nextActive = spaces.filter(s => s.id !== space.id);
      const nextAll = allSpacesWithTombstones.map(s =>
        s.id === space.id ? { ...s, deleted: true, updatedAt: Date.now() } : s
      );
      persistSpaces(nextActive, nextAll);
      setActiveSpaceId(nextActive[0]?.id || null);
      showNotice('Share link revoked permanently.');
    } catch (err) {
      showNotice(err instanceof Error ? err.message : 'Revoke failed', 3200);
    }
  };

  const handleRemoveFromList = (spaceId: string) => {
    const nextActive = spaces.filter(s => s.id !== spaceId);
    const nextAll = allSpacesWithTombstones.map(s =>
      s.id === spaceId ? { ...s, deleted: true, updatedAt: Date.now() } : s
    );
    persistSpaces(nextActive, nextAll);
    if (activeSpaceId === spaceId) setActiveSpaceId(nextActive[0]?.id || null);
    showNotice('Removed from your synced list.');
  };

  const handleUnlockFolderE2ee = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeSpace) return;
    const pw = e2eeInput.trim();
    if (pw.length < 4) {
      setE2eeError('Passphrase must be at least 4 characters.');
      return;
    }
    const samples = [liveText, ...items.map(i => i.content)];
    const valid = await verifyPassphraseAgainstSamples(samples, pw);
    if (!valid) {
      setE2eeError('Wrong passphrase for the encrypted text in this folder.');
      return;
    }
    setFolderE2eeKeys(prev => ({ ...prev, [activeSpace.id]: pw }));
    setE2eeInput('');
    setE2eeError(null);
    setShowE2eePanel(false);
    showNotice('Folder encryption unlocked');
  };

  const hasEncryptedInFolder =
    activeSpace?.mode === 'folder' &&
    (isEncryptedPayload(liveText) || items.some(i => isEncryptedPayload(i.content)));

  const activeQueue = activeSpace
    ? uploadQueue.filter(q => q.spaceId === activeSpace.id)
    : [];
  const activeQueueDone = activeQueue.filter(q => q.status === 'done').length;
  const isViewOnly = activeSpace?.role === 'view';

  return (
    <div className="space-y-6">
      {notice && (
        <div className="bg-blue-50 border border-blue-200 text-blue-900 text-xs px-3.5 py-2.5 rounded-lg">
          {notice}
        </div>
      )}

      {/* Action Cards: Both Option A & Option B */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <button
          type="button"
          onClick={() => {
            setCreateError(null);
            setCreateMode(m => (m === 'link' ? 'none' : 'link'));
          }}
          className={`text-left p-4 rounded-xl border transition-colors ${
            createMode === 'link'
              ? 'bg-blue-50 border-[#0037B0]'
              : 'bg-white border-slate-200 hover:border-slate-300'
          }`}
        >
          <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
            <Link2 className="w-4 h-4 text-[#0037B0] shrink-0" />
            <span>Share Link (No login needed)</span>
          </div>
          <p className="mt-1 text-xs text-slate-600 leading-relaxed">
            Anyone with your link and passcode can sync text and large files in their browser — choose Edit or View-only.
          </p>
        </button>

        <button
          type="button"
          onClick={() => {
            setCreateError(null);
            setCreateMode(m => (m === 'folder' ? 'none' : 'folder'));
          }}
          className={`text-left p-4 rounded-xl border transition-colors ${
            createMode === 'folder'
              ? 'bg-blue-50 border-[#0037B0]'
              : 'bg-white border-slate-200 hover:border-slate-300'
          }`}
        >
          <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
            <FolderPlus className="w-4 h-4 text-[#0037B0] shrink-0" />
            <span>Shared Drive Folder (2 Gmail accounts)</span>
          </div>
          <p className="mt-1 text-xs text-slate-600 leading-relaxed">
            Each person signs in with their own Gmail account and syncs directly through one shared Drive folder.
          </p>
        </button>
      </div>

      {/* Create Option B Form */}
      {createMode === 'link' && (
        <form
          onSubmit={handleCreateLinkSpace}
          className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-3.5"
        >
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-900">Create a no-login Share Link</h2>
            <button
              type="button"
              onClick={() => setCreateMode('none')}
              className="p-1 text-slate-400 hover:text-slate-700"
              aria-label="Close"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {!session && (
            <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-900">
              <span>Sign in with Google Drive to host this shared space in your Drive.</span>
              <button
                type="button"
                onClick={onSignIn}
                className="px-3 py-1.5 font-semibold text-white bg-[#0037B0] hover:bg-[#1D4ED8] rounded-md"
              >
                Sign in
              </button>
            </div>
          )}

          {!offlineOAuthEnabled && session && (
            <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
              Links created right now expire in ~1 hour. Configure offline Google OAuth on the server for 24/7 links.
            </p>
          )}
          {!hasMasterKey && (
            <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
              Server signing key is temporary — set DROP_MASTER_KEY in Vercel so links stay valid across redeploys.
            </p>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="space-y-1">
              <label className="text-xs font-medium text-slate-700">Space name</label>
              <input
                type="text"
                value={newLabel}
                onChange={e => setNewLabel(e.target.value)}
                maxLength={60}
                placeholder="e.g. Project Room"
                className="w-full px-3 py-2 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 min-h-[40px]"
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium text-slate-700">Access role</label>
              <select
                value={newRole}
                onChange={e => setNewRole(e.target.value === 'view' ? 'view' : 'edit')}
                className="w-full px-3 py-2 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 min-h-[40px]"
              >
                <option value="edit">Can edit &amp; upload</option>
                <option value="view">View &amp; download only</option>
              </select>
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium text-slate-700">Passcode (optional)</label>
              <input
                type="password"
                value={newPasscode}
                onChange={e => setNewPasscode(e.target.value)}
                maxLength={64}
                placeholder="Min 4 chars"
                className="w-full px-3 py-2 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 min-h-[40px]"
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium text-slate-700">Expiry</label>
              <select
                value={newExpiryHours}
                onChange={e => setNewExpiryHours(e.target.value)}
                className="w-full px-3 py-2 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 min-h-[40px]"
              >
                {EXPIRY_OPTIONS.map(o => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {createError && <p className="text-xs font-medium text-red-700">{createError}</p>}

          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => setCreateMode('none')}
              className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg min-h-[38px]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={busyCreate || !session}
              className="px-4 py-2 text-xs font-semibold text-white bg-[#0037B0] hover:bg-[#1D4ED8] disabled:opacity-50 rounded-lg min-h-[38px]"
            >
              {busyCreate ? 'Creating...' : 'Create Share Link'}
            </button>
          </div>
        </form>
      )}

      {/* Create / Join Option A Form */}
      {createMode === 'folder' && (
        <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-900">
              Shared Drive Folder (Separate Gmail accounts)
            </h2>
            <button
              type="button"
              onClick={() => setCreateMode('none')}
              className="p-1 text-slate-400 hover:text-slate-700"
              aria-label="Close"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {!session ? (
            <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-900">
              <span>Sign in with your own Google account to create or join a shared folder.</span>
              <button
                type="button"
                onClick={onSignIn}
                className="px-3 py-1.5 font-semibold text-white bg-[#0037B0] hover:bg-[#1D4ED8] rounded-md"
              >
                Sign in
              </button>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-2 p-3 rounded-lg border border-slate-200">
                  <p className="text-xs font-semibold text-slate-800">Start a new shared folder</p>
                  <input
                    type="text"
                    value={newLabel}
                    onChange={e => setNewLabel(e.target.value)}
                    maxLength={60}
                    placeholder="e.g. Friend Sync"
                    className="w-full px-3 py-2 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 min-h-[38px]"
                  />
                  <button
                    type="button"
                    disabled={busyCreate}
                    onClick={() => void handleCreateOrJoinFolder()}
                    className="w-full py-2 text-xs font-semibold text-white bg-[#0037B0] hover:bg-[#1D4ED8] disabled:opacity-50 rounded-lg min-h-[38px]"
                  >
                    {busyCreate ? 'Creating...' : 'Create folder in my Drive'}
                  </button>
                </div>

                <div className="space-y-2 p-3 rounded-lg border border-slate-200">
                  <p className="text-xs font-semibold text-slate-800">Join a friend&apos;s folder</p>
                  <input
                    type="text"
                    value={folderIdInput}
                    onChange={e => setFolderIdInput(e.target.value)}
                    placeholder="Paste Folder ID or Drive URL"
                    className="w-full px-3 py-2 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 min-h-[38px]"
                  />
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={busyCreate || !folderIdInput.trim()}
                      onClick={() => void handleCreateOrJoinFolder(folderIdInput)}
                      className="flex-1 py-2 text-xs font-semibold text-white bg-[#0037B0] hover:bg-[#1D4ED8] disabled:opacity-50 rounded-lg min-h-[38px]"
                    >
                      Join folder
                    </button>
                    <button
                      type="button"
                      disabled={loadingFolders}
                      onClick={() => void handleLoadSharedFolders()}
                      className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg min-h-[38px] whitespace-nowrap"
                    >
                      {loadingFolders ? '...' : 'Browse shared'}
                    </button>
                  </div>
                  <p className="text-[11px] text-slate-500 leading-relaxed">
                    Google&apos;s privacy scope only lets each Gmail account open folders it created or granted to this app. If a friend&apos;s folder shows access denied, use <span className="font-semibold">Share Link (No login needed)</span> instead.
                  </p>
                </div>
              </div>

              {sharedFolders.length > 0 && (
                <div className="space-y-1.5">
                  <p className="text-xs font-medium text-slate-600">Folders shared with your Gmail</p>
                  <div className="max-h-40 overflow-y-auto border border-slate-200 rounded-lg divide-y divide-slate-100">
                    {sharedFolders.map(f => (
                      <button
                        key={f.id}
                        type="button"
                        onClick={() => void handleCreateOrJoinFolder(f.id)}
                        className="w-full px-3 py-2 text-left text-xs text-slate-800 hover:bg-slate-50 flex items-center justify-between gap-2"
                      >
                        <span className="truncate">{f.name}</span>
                        <span className="text-[#0037B0] font-semibold shrink-0">Join</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {createError && <p className="text-xs font-medium text-red-700">{createError}</p>}
        </div>
      )}

      {/* Room Switcher */}
      {spaces.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          {spaces.map(s => (
            <button
              key={s.id}
              type="button"
              onClick={() => setActiveSpaceId(s.id)}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border transition-colors min-h-[34px] ${
                activeSpaceId === s.id
                  ? 'bg-[#0037B0] text-white border-[#0037B0]'
                  : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
              }`}
            >
              {s.role === 'view' ? (
                <Eye className="w-3.5 h-3.5" />
              ) : s.mode === 'link' ? (
                <Link2 className="w-3.5 h-3.5" />
              ) : (
                <Users className="w-3.5 h-3.5" />
              )}
              <span className="truncate max-w-[160px]">{s.label}</span>
            </button>
          ))}
        </div>
      )}

      {/* Active Space Panel */}
      {!activeSpace ? (
        <div className="bg-white border border-slate-200 rounded-xl p-6 text-center space-y-2">
          <Users className="w-7 h-7 text-slate-400 mx-auto" />
          <p className="text-sm font-medium text-slate-800">No shared spaces yet</p>
          <p className="text-xs text-slate-500 max-w-md mx-auto">
            Your Team Spaces sync automatically across your signed-in devices. Create a Share Link for zero-login guests, or connect a Shared Drive Folder for separate Gmail accounts.
          </p>
        </div>
      ) : (
        <div className="space-y-5">
          {/* Room Header & Controls */}
          <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="min-w-0 space-y-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-base font-semibold text-slate-900 truncate">{activeSpace.label}</h2>
                <span className="text-[11px] font-medium text-slate-500">
                  {activeSpace.mode === 'link'
                    ? activeSpace.role === 'view'
                      ? 'Share Link · View only'
                      : 'Share Link · Can edit'
                    : 'Shared Drive Folder'}
                </span>
              </div>
              <p className="text-xs text-slate-500">
                {syncPhase === 'syncing'
                  ? 'Syncing...'
                  : lastSyncedAt
                  ? `Synced ${formatTimeOnly(lastSyncedAt)}${
                      activeSpace.mode === 'folder' ? ` · ${participants} device(s)` : ''
                    }`
                  : 'Ready'}
                {liveUpdatedBy && ` · Last edit: ${liveUpdatedBy}`}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {activeSpace.mode === 'link' && activeSpace.token && (
                <>
                  <button
                    type="button"
                    onClick={() =>
                      void copyText(buildShareUrl(activeSpace.token!), `url_${activeSpace.id}`, 'Share link copied')
                    }
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-[#0037B0] hover:bg-[#1D4ED8] rounded-lg min-h-[34px]"
                  >
                    {copiedId === `url_${activeSpace.id}` ? (
                      <Check className="w-3.5 h-3.5" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                    <span>Copy link</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setQrUrl(buildShareUrl(activeSpace.token!))}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg min-h-[34px]"
                    title="Show QR code"
                  >
                    <QrCode className="w-3.5 h-3.5" />
                    <span>QR</span>
                  </button>
                </>
              )}

              {activeSpace.mode === 'folder' && activeSpace.folderId && (
                <>
                  <a
                    href={`https://drive.google.com/drive/folders/${encodeURIComponent(activeSpace.folderId)}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-[#0037B0] hover:bg-[#1D4ED8] rounded-lg min-h-[34px]"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>Share in Drive</span>
                  </a>
                  <button
                    type="button"
                    onClick={() =>
                      void copyText(activeSpace.folderId!, `fid_${activeSpace.id}`, 'Folder ID copied')
                    }
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg min-h-[34px]"
                  >
                    <Copy className="w-3.5 h-3.5" />
                    <span>Copy ID</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setE2eeError(null);
                      setShowE2eePanel(v => !v);
                    }}
                    className={`inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border min-h-[34px] ${
                      activeE2eeKey
                        ? 'text-emerald-800 bg-emerald-50 border-emerald-200'
                        : hasEncryptedInFolder
                        ? 'text-amber-900 bg-amber-50 border-amber-200'
                        : 'text-slate-700 bg-white border-slate-200 hover:bg-slate-50'
                    }`}
                  >
                    {activeE2eeKey ? <LockOpen className="w-3.5 h-3.5" /> : <Lock className="w-3.5 h-3.5" />}
                    <span>{activeE2eeKey ? 'Encrypted' : 'Encrypt'}</span>
                  </button>
                </>
              )}

              <button
                type="button"
                onClick={() => void handleToggleAlerts()}
                title={alertsEnabled ? 'Disable background alerts' : 'Alert me on updates while tab is hidden'}
                aria-label={alertsEnabled ? 'Disable alerts' : 'Enable alerts'}
                className={`p-2 rounded-lg border min-h-[34px] ${
                  alertsEnabled
                    ? 'text-[#0037B0] bg-blue-50 border-blue-200'
                    : 'text-slate-600 bg-white border-slate-200 hover:bg-slate-50'
                }`}
              >
                {alertsEnabled ? <Bell className="w-3.5 h-3.5" /> : <BellOff className="w-3.5 h-3.5" />}
              </button>

              <button
                type="button"
                onClick={() => {
                  if (activeSpace.mode === 'folder') void folderEngineRef.current?.syncNow(true);
                  else void fetchLinkRoom(activeSpace, linkPasscodes[activeSpace.id] || '', false, true);
                }}
                className="p-2 text-slate-600 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg min-h-[34px]"
                aria-label="Sync now"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${syncPhase === 'syncing' ? 'animate-spin' : ''}`} />
              </button>

              {activeSpace.mode === 'link' && session && (
                <button
                  type="button"
                  onClick={() => void handleRevokeLink(activeSpace)}
                  className="px-2.5 py-1.5 text-xs font-medium text-red-700 bg-white border border-red-200 hover:bg-red-50 rounded-lg min-h-[34px]"
                >
                  Revoke
                </button>
              )}

              <button
                type="button"
                onClick={() => handleRemoveFromList(activeSpace.id)}
                className="p-2 text-slate-400 hover:text-red-700 rounded-lg"
                title="Remove from list"
                aria-label="Remove space from list"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          {pendingOfflineText !== null && (
            <div className="bg-amber-50 border border-amber-200 text-amber-900 text-xs px-3.5 py-2.5 rounded-lg flex items-center gap-2">
              <WifiOff className="w-4 h-4 shrink-0" />
              <span>Offline — your latest edit is saved locally and will retry automatically when reconnected.</span>
            </div>
          )}

          {roomError && (
            <div className="bg-amber-50 border border-amber-200 text-amber-900 text-xs px-3.5 py-2.5 rounded-lg">
              {roomError}
            </div>
          )}

          {/* Option A needs Google sign-in */}
          {activeSpace.mode === 'folder' && !session && (
            <div className="bg-white border border-slate-200 rounded-xl p-5 flex flex-wrap items-center justify-between gap-3">
              <p className="text-sm text-slate-700">
                Sign in with your Gmail account to sync with this shared Google Drive folder.
              </p>
              <button
                type="button"
                onClick={onSignIn}
                className="px-4 py-2 text-xs font-semibold text-white bg-[#0037B0] hover:bg-[#1D4ED8] rounded-lg min-h-[36px]"
              >
                Sign in with Google
              </button>
            </div>
          )}

          {/* Option A E2EE Passphrase Panel */}
          {activeSpace.mode === 'folder' && (showE2eePanel || (hasEncryptedInFolder && !activeE2eeKey)) && (
            <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-2.5">
              <p className="text-xs font-semibold text-slate-900">
                {activeE2eeKey ? 'Folder encryption active (AES-256)' : 'Optional folder passphrase lock'}
              </p>
              {activeE2eeKey ? (
                <button
                  type="button"
                  onClick={() =>
                    setFolderE2eeKeys(prev => {
                      const next = { ...prev };
                      delete next[activeSpace.id];
                      return next;
                    })
                  }
                  className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg"
                >
                  Lock folder text
                </button>
              ) : (
                <form onSubmit={handleUnlockFolderE2ee} className="flex flex-col sm:flex-row gap-2">
                  <input
                    type="password"
                    value={e2eeInput}
                    onChange={e => {
                      setE2eeInput(e.target.value);
                      setE2eeError(null);
                    }}
                    placeholder="Shared passphrase (min 4 chars)"
                    className="flex-1 px-3 py-2 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 min-h-[38px]"
                  />
                  <button
                    type="submit"
                    className="px-4 py-2 text-xs font-semibold text-white bg-[#0037B0] hover:bg-[#1D4ED8] rounded-lg min-h-[38px]"
                  >
                    {hasEncryptedInFolder ? 'Unlock' : 'Enable'}
                  </button>
                </form>
              )}
              {e2eeError && <p className="text-xs text-red-700">{e2eeError}</p>}
            </div>
          )}

          {/* Option B Passcode Prompt inside Team Spaces */}
          {activeSpace.mode === 'link' && linkNeedsUnlock ? (
            <form
              onSubmit={handleUnlockLinkRoom}
              className="bg-white border border-slate-200 rounded-xl p-5 space-y-3 max-w-md"
            >
              <p className="text-sm font-semibold text-slate-900">Enter space passcode</p>
              <p className="text-xs text-slate-600">
                Passcodes are never stored in Drive or browser storage. Enter it to open and sync this room.
              </p>
              <div className="flex gap-2">
                <input
                  type="password"
                  value={linkUnlockInput}
                  onChange={e => setLinkUnlockInput(e.target.value)}
                  placeholder="Passcode"
                  className="flex-1 px-3 py-2 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 min-h-[38px]"
                />
                <button
                  type="submit"
                  className="px-4 py-2 text-xs font-semibold text-white bg-[#0037B0] hover:bg-[#1D4ED8] rounded-lg min-h-[38px]"
                >
                  Unlock
                </button>
              </div>
              {linkUnlockError && <p className="text-xs text-red-700">{linkUnlockError}</p>}
            </form>
          ) : (
            (activeSpace.mode === 'link' || Boolean(session)) && (
              <>
                {/* Live Pad */}
                <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
                  <textarea
                    value={activeSpace.mode === 'folder' ? decryptedLive : liveText}
                    onChange={e => handleLiveTextChange(e.target.value)}
                    readOnly={isViewOnly}
                    placeholder={
                      isViewOnly
                        ? 'This is a view-only link. Copy text or download files below.'
                        : 'Type or paste shared text, links, or code here...'
                    }
                    rows={6}
                    className="w-full p-4 text-sm text-slate-900 bg-white focus:outline-none resize-y min-h-[150px]"
                  />
                  <div className="px-4 py-3 border-t border-slate-100 flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        void copyText(
                          activeSpace.mode === 'folder' ? decryptedLive : liveText,
                          'team_live'
                        )
                      }
                      disabled={!(activeSpace.mode === 'folder' ? decryptedLive : liveText)}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-[#0037B0] hover:bg-[#1D4ED8] disabled:opacity-50 rounded-lg min-h-[36px]"
                    >
                      {copiedId === 'team_live' ? (
                        <Check className="w-3.5 h-3.5" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                      <span>{copiedId === 'team_live' ? 'Copied' : 'Copy'}</span>
                    </button>
                    {!isViewOnly && (
                      <>
                        <button
                          type="button"
                          onClick={async () => {
                            try {
                              const text = await navigator.clipboard.readText();
                              if (text) {
                                handleLiveTextChange(text);
                                showNotice('Pasted and syncing...');
                              }
                            } catch {
                              showNotice('Press Ctrl+V / Cmd+V inside the box to paste');
                            }
                          }}
                          className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg min-h-[36px]"
                        >
                          Paste
                        </button>
                        <button
                          type="button"
                          onClick={() => void handlePinLive()}
                          className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg min-h-[36px]"
                        >
                          <Pin className="w-3.5 h-3.5" />
                          <span>Pin</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleSaveSnapshot()}
                          className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg min-h-[36px]"
                        >
                          Save snapshot
                        </button>
                        <button
                          type="button"
                          disabled={!(activeSpace.mode === 'folder' ? decryptedLive : liveText)}
                          onClick={() => handleLiveTextChange('')}
                          className="px-2.5 py-2 text-xs font-medium text-slate-500 hover:text-red-700 disabled:opacity-40 rounded-lg min-h-[36px]"
                        >
                          Clear
                        </button>
                      </>
                    )}
                  </div>
                </section>

                {/* Shared Files (Multi-file drag & drop queue + chunked Range downloads) */}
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
                      <h3 className="text-sm font-semibold text-slate-900">
                        Shared Files{files.length > 0 ? ` (${files.length})` : ''}
                      </h3>
                      <p className="text-xs text-slate-500">
                        {isViewOnly
                          ? 'View-only link — verified chunked downloads active'
                          : 'Drag & drop multiple files or click Upload · Verified non-empty transfers'}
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

                  {activeQueue.length > 0 && (
                    <div className="border border-slate-200 rounded-lg p-3 space-y-2">
                      <div className="flex items-center justify-between text-xs text-slate-600">
                        <span>
                          Upload queue · {activeQueueDone} of {activeQueue.length} done
                        </span>
                        {activeQueueDone > 0 && (
                          <button
                            type="button"
                            onClick={() =>
                              setUploadQueue(prev =>
                                prev.filter(q => !(q.spaceId === activeSpace.id && q.status === 'done'))
                              )
                            }
                            className="font-medium text-[#0037B0] hover:underline"
                          >
                            Clear done
                          </button>
                        )}
                      </div>
                      <div className="space-y-1.5">
                        {activeQueue.map(q => (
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
                                {formatBytes(file.size)} · {file.uploadedBy} ·{' '}
                                {formatExactTimestamp(file.createdAt)}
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
                                  onClick={() => void handleDeleteFile(file)}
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
                  <section className="space-y-2">
                    <h3 className="text-sm font-semibold text-slate-900">Pinned Snippets</h3>
                    <div className="space-y-2">
                      {items.map(item => {
                        const display =
                          activeSpace.mode === 'folder'
                            ? decryptedItems[item.id] ?? item.content
                            : item.content;
                        const safeUrl = getSafeExternalUrl(display);
                        return (
                          <div
                            key={item.id}
                            className="bg-white border border-slate-200 rounded-xl p-3.5 flex items-start justify-between gap-3"
                          >
                            <div className="min-w-0 flex-1 space-y-1">
                              <p className="text-sm text-slate-900 whitespace-pre-wrap break-words">
                                {display}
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
                                onClick={() => void copyText(display, item.id)}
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

                {/* History */}
                {history.length > 0 && (
                  <section className="space-y-2">
                    <h3 className="text-sm font-semibold text-slate-900">Recent Snapshots</h3>
                    <div className="bg-white border border-slate-200 rounded-xl divide-y divide-slate-100">
                      {history.slice(0, 12).map(h => {
                        const locked = activeSpace.mode === 'folder' && isEncryptedPayload(h.content);
                        return (
                          <div
                            key={h.id}
                            className="px-4 py-2.5 flex items-center justify-between gap-3"
                          >
                            <div className="min-w-0">
                              <p className="text-xs text-slate-800 truncate">
                                {locked ? 'Encrypted snapshot' : h.content}
                              </p>
                              <p className="text-[11px] text-slate-500">
                                {h.deviceLabel} · {formatExactTimestamp(h.createdAt)}
                              </p>
                            </div>
                            {!locked && (
                              <button
                                type="button"
                                onClick={() => void copyText(h.content, h.id)}
                                className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg shrink-0"
                                aria-label="Copy snapshot"
                              >
                                {copiedId === h.id ? (
                                  <Check className="w-3.5 h-3.5 text-emerald-600" />
                                ) : (
                                  <Copy className="w-3.5 h-3.5" />
                                )}
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </section>
                )}
              </>
            )
          )}

          <div className="flex items-center gap-1.5 text-[11px] text-slate-500">
            <ShieldCheck className="w-3.5 h-3.5 text-[#006C4A]" />
            <span>
              {activeSpace.mode === 'link'
                ? 'Passcodes are hashed on the server, large downloads stream in 3 MB chunks, and owner Drive tokens never reach guests.'
                : 'Your room list syncs via your private appDataFolder without saving passcodes.'}
            </span>
          </div>
        </div>
      )}

      {/* QR Code Modal */}
      {qrUrl && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4"
          onClick={() => setQrUrl(null)}
        >
          <div
            className="bg-white border border-slate-200 rounded-2xl p-6 max-w-xs w-full text-center space-y-4 shadow-xl"
            onClick={e => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-900">Scan to join space</h3>
              <button
                type="button"
                onClick={() => setQrUrl(null)}
                className="p-1 text-slate-400 hover:text-slate-700"
                aria-label="Close QR dialog"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            {qrDataUrl && (
              <img
                src={qrDataUrl}
                alt="QR code for shared clipboard link"
                className="mx-auto rounded-lg border border-slate-200"
              />
            )}
            <button
              type="button"
              onClick={() => void copyText(qrUrl, 'qr_copy', 'Link copied')}
              className="w-full py-2 text-xs font-semibold text-white bg-[#0037B0] hover:bg-[#1D4ED8] rounded-lg"
            >
              Copy link
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
