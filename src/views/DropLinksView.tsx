import React, { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { apiUrl } from '../services/apiBase';
import { Bell, Check, Copy, Download, ExternalLink, FolderPlus, Plus, QrCode, ShieldOff, Trash2, X } from 'lucide-react';
import type {
  DeviceDropFileItem,
  DriveFolderOption,
  DropLinkRecord,
  GoogleAccountSession,
  OnlineDeviceInfo,
} from '../types/app';
import type { IncomingDirectFile } from '../services/directTransferService';
import {
  addLinkToRegistry,
  deleteLinkFromRegistry,
  ensureDropFolder,
  listDriveFolders,
  loadDropLinkRegistry,
  revokeLinkInRegistry,
} from '../services/driveDropRegistry';
import { formatBytes, formatExactTimestamp, formatExpiryCutoff } from '../utils/formatters';
import { MyDevicesPanel } from '../components/MyDevicesPanel';

interface DropLinksViewProps {
  session: GoogleAccountSession | null;
  offlineOAuthEnabled: boolean;
  hasMasterKey?: boolean;
  deviceFiles: DeviceDropFileItem[];
  currentDeviceId: string;
  onAddDeviceFile: (meta: {
    driveFileId: string;
    name: string;
    size: number;
    mimeType: string;
    folderId: string;
    autoDeleteAfterDownload?: boolean;
    maxDownloads?: number | null;
    expiresAt?: number | null;
  }) => void;
  onRecordDeviceFileDownload: (id: string) => { nextCount: number; shouldBurn: boolean };
  onDeleteDeviceFile: (id: string) => void;
  onSyncNow: () => void;
  onlineDevices: OnlineDeviceInfo[];
  incomingDirect: IncomingDirectFile[];
  onDismissIncoming: (transferId: string) => void;
  onTryDirectTransfer: (
    file: File,
    targetDeviceId: string,
    onProgress: (uploadedBytes: number, speedBps: number) => void
  ) => Promise<{ delivered: boolean; speedBps: number }>;
  onSignIn: (requestOffline?: boolean) => void;
  onNavigateToDrop: (token: string) => void;
  initialSubTab?: 'receive' | 'devices';
  pendingSharedFiles?: File[];
  onConsumeSharedFiles?: () => void;
}

const SIZE_OPTIONS = [
  { label: '100 MB', bytes: 100 * 1024 * 1024 },
  { label: '1 GB', bytes: 1024 * 1024 * 1024 },
  { label: '10 GB', bytes: 10 * 1024 * 1024 * 1024 },
  { label: '50 GB', bytes: 50 * 1024 * 1024 * 1024 },
];

const MAX_FILES_OPTIONS = [
  { label: 'Unlimited', value: '' },
  { label: '1 (single use)', value: '1' },
  { label: '5 uploads', value: '5' },
  { label: '20 uploads', value: '20' },
  { label: '50 uploads', value: '50' },
];

const TOTAL_QUOTA_OPTIONS = [
  { label: 'Unlimited', value: '' },
  { label: '1 GB total', value: String(1 * 1024 * 1024 * 1024) },
  { label: '5 GB total', value: String(5 * 1024 * 1024 * 1024) },
  { label: '20 GB total', value: String(20 * 1024 * 1024 * 1024) },
  { label: '50 GB total', value: String(50 * 1024 * 1024 * 1024) },
];

const AUTO_TRASH_OPTIONS = [
  { label: 'Keep files', value: '' },
  { label: '24 hours', value: '24' },
  { label: '3 days', value: '72' },
  { label: '7 days', value: '168' },
  { label: '30 days', value: '720' },
];

const FILE_TYPE_PRESETS: Array<{ id: FileTypePreset; label: string; exts: string[] }> = [
  { id: 'any', label: 'Any file', exts: [] },
  { id: 'images', label: 'Images (JPG, PNG, WEBP, GIF, HEIC)', exts: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'heic'] },
  { id: 'videos', label: 'Videos (MP4, MOV, MKV, WEBM)', exts: ['mp4', 'mov', 'mkv', 'webm', 'avi'] },
  { id: 'documents', label: 'Documents (PDF, DOC, DOCX, TXT, CSV, XLSX)', exts: ['pdf', 'doc', 'docx', 'txt', 'csv', 'xls', 'xlsx', 'ppt', 'pptx'] },
  { id: 'archives', label: 'Archives (ZIP, RAR, 7Z, TAR, GZ)', exts: ['zip', 'rar', '7z', 'tar', 'gz'] },
  { id: 'custom', label: 'Custom extensions', exts: [] },
];

type FileTypePreset = 'any' | 'images' | 'videos' | 'documents' | 'archives' | 'custom';

const ALERTS_ENABLED_KEY = 'ds_drop_alerts_v1';
const ALERTS_SOUND_KEY = 'ds_drop_sound_v1';

function normalizeExtensionsInput(raw: string): string[] {
  const seen = new Set<string>();
  for (const part of raw.split(/[\s,;]+/)) {
    const cleaned = part.trim().toLowerCase().replace(/^\.+/, '');
    if (/^[a-z0-9]{1,10}$/.test(cleaned)) {
      seen.add(cleaned);
    }
    if (seen.size >= 20) break;
  }
  return Array.from(seen);
}

function playGentleChime(): void {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    const playNote = (freq: number, startOffset: number, duration: number) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + startOffset);
      gain.gain.setValueAtTime(0.0001, now + startOffset);
      gain.gain.exponentialRampToValueAtTime(0.07, now + startOffset + 0.03);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + startOffset + duration);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + startOffset);
      osc.stop(now + startOffset + duration + 0.02);
    };
    playNote(523.25, 0, 0.24);
    playNote(659.25, 0.14, 0.34);
    setTimeout(() => {
      void ctx.close().catch(() => {});
    }, 800);
  } catch {
    // Browser autoplay policies may block audio until user interacts
  }
}

function formatTrashDuration(hours: number): string {
  if (hours % 24 === 0) return `${hours / 24}d`;
  return `${hours}h`;
}

type ExpiryPreset = 'never' | '1h' | '12h' | 'tonight' | '24h' | '7d' | 'custom';

function computeExpiryTimestamp(preset: ExpiryPreset, customLocalValue: string): number | null {
  const now = Date.now();
  if (preset === 'never') return null;
  if (preset === '1h') return now + 60 * 60 * 1000;
  if (preset === '12h') return now + 12 * 60 * 60 * 1000;
  if (preset === '24h') return now + 24 * 60 * 60 * 1000;
  if (preset === '7d') return now + 7 * 24 * 60 * 60 * 1000;
  if (preset === 'tonight') {
    const end = new Date();
    end.setHours(23, 59, 59, 0);
    if (end.getTime() <= now + 60_000) {
      end.setDate(end.getDate() + 1);
    }
    return end.getTime();
  }
  if (preset === 'custom' && customLocalValue) {
    const parsed = new Date(customLocalValue).getTime();
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export const DropLinksView: React.FC<DropLinksViewProps> = ({
  session,
  offlineOAuthEnabled,
  hasMasterKey = true,
  deviceFiles,
  currentDeviceId,
  onAddDeviceFile,
  onRecordDeviceFileDownload,
  onDeleteDeviceFile,
  onSyncNow,
  onlineDevices,
  incomingDirect,
  onDismissIncoming,
  onTryDirectTransfer,
  onSignIn,
  onNavigateToDrop,
  initialSubTab = 'receive',
  pendingSharedFiles,
  onConsumeSharedFiles,
}) => {
  const [subTab, setSubTab] = useState<'receive' | 'devices'>(initialSubTab);

  useEffect(() => {
    if (initialSubTab === 'devices') setSubTab('devices');
  }, [initialSubTab]);
  const [folders, setFolders] = useState<DriveFolderOption[]>([]);
  const [links, setLinks] = useState<DropLinkRecord[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);

  // Create form state
  const [folderMode, setFolderMode] = useState<'new' | 'existing'>('new');
  const [newFolderName, setNewFolderName] = useState('DriveShield Drop Box');
  const [selectedFolderId, setSelectedFolderId] = useState('');
  const [label, setLabel] = useState('');
  const [maxBytes, setMaxBytes] = useState(SIZE_OPTIONS[2].bytes);
  const [allowText, setAllowText] = useState(true);
  const [expiryPreset, setExpiryPreset] = useState<ExpiryPreset>('never');
  const [customExpiry, setCustomExpiry] = useState('');
  const [passcode, setPasscode] = useState('');
  const [maxFiles, setMaxFiles] = useState('');
  const [maxTotalBytes, setMaxTotalBytes] = useState('');
  const [blockDuplicates, setBlockDuplicates] = useState(true);
  const [requireSenderName, setRequireSenderName] = useState(false);
  const [autoSubfolder, setAutoSubfolder] = useState(true);
  const [askSenderNote, setAskSenderNote] = useState(false);
  const [autoTrashHours, setAutoTrashHours] = useState('');
  const [fileTypePreset, setFileTypePreset] = useState<FileTypePreset>('any');
  const [customExtensions, setCustomExtensions] = useState('');
  const [thankYouMessage, setThankYouMessage] = useState('');
  const [instructions, setInstructions] = useState('');
  const [isCreating, setIsCreating] = useState(false);

  // Privacy-safe upload arrival alerts (counts only — never filenames)
  const [alertsEnabled, setAlertsEnabled] = useState<boolean>(() => {
    try {
      return localStorage.getItem(ALERTS_ENABLED_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [soundEnabled, setSoundEnabled] = useState<boolean>(() => {
    try {
      return localStorage.getItem(ALERTS_SOUND_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [arrivalToast, setArrivalToast] = useState<string | null>(null);
  const linkCountsRef = useRef<Map<string, number>>(new Map());
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Feedback & QR modal
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [qrCopied, setQrCopied] = useState(false);
  const [qrState, setQrState] = useState<{ label: string; url: string; dataUrl: string } | null>(null);

  useEffect(() => {
    if (!session) {
      setFolders([]);
      setLinks([]);
      return;
    }
    let cancelled = false;
    setIsLoading(true);
    setError(null);
    Promise.all([
      loadDropLinkRegistry(session.accessToken),
      listDriveFolders(session.accessToken),
    ])
      .then(([{ registry }, folderList]) => {
        if (cancelled) return;
        setLinks(registry.links);
        setFolders(folderList);
        if (folderList.length > 0 && !selectedFolderId) {
          setSelectedFolderId(folderList[0].id);
        }
      })
      .catch(err => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Failed to load Drive data');
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [session?.accessToken]);

  // Persist alert preferences locally
  useEffect(() => {
    try {
      localStorage.setItem(ALERTS_ENABLED_KEY, alertsEnabled ? '1' : '0');
    } catch {
      // ignore storage quota errors
    }
  }, [alertsEnabled]);

  useEffect(() => {
    try {
      localStorage.setItem(ALERTS_SOUND_KEY, soundEnabled ? '1' : '0');
    } catch {
      // ignore storage quota errors
    }
  }, [soundEnabled]);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  // Poll aggregate upload counts ONLY (never fetches file names or metadata)
  useEffect(() => {
    if (!session?.accessToken || !alertsEnabled) {
      return;
    }
    const activeLinks = links.filter(
      l =>
        !l.revoked &&
        (!l.expiresAt || Date.now() < l.expiresAt) &&
        /^[a-zA-Z0-9_-]{6,80}$/.test(l.id)
    );
    if (activeLinks.length === 0) return;

    let cancelled = false;
    const checkCounts = async () => {
      if (cancelled || document.visibilityState === 'hidden') return;
      for (const link of activeLinks.slice(0, 12)) {
        if (cancelled) return;
        try {
          const q = encodeURIComponent(
            `trashed = false and mimeType != 'application/vnd.google-apps.folder' and appProperties has { key='ds_link_id' and value='${link.id}' }`
          );
          const res = await fetch(
            `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)&pageSize=100`,
            { headers: { Authorization: `Bearer ${session.accessToken}` } }
          );
          if (!res.ok) continue;
          const data = (await res.json()) as { files?: Array<{ id: string }> };
          const count = Array.isArray(data.files) ? data.files.length : 0;
          const prev = linkCountsRef.current.get(link.id);
          linkCountsRef.current.set(link.id, count);
          if (typeof prev === 'number' && count > prev && !cancelled) {
            const msg = `New upload received on ${link.label}`;
            setArrivalToast(msg);
            if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
            toastTimerRef.current = setTimeout(() => {
              setArrivalToast(curr => (curr === msg ? null : curr));
            }, 5000);
            if (soundEnabled) playGentleChime();
          }
        } catch {
          // ignore transient network failures silently
        }
      }
    };

    void checkCounts();
    const timer = setInterval(() => {
      void checkCounts();
    }, 45_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [session?.accessToken, alertsEnabled, soundEnabled, links]);

  const buildShareUrl = (token: string) => `${window.location.origin}/?d=${encodeURIComponent(token)}`;

  const handleCreateLink = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!session) {
      onSignIn(offlineOAuthEnabled);
      return;
    }

    setIsCreating(true);
    setError(null);
    setWarning(null);
    try {
      let targetFolder: DriveFolderOption;
      if (folderMode === 'existing' && selectedFolderId) {
        const found = folders.find(f => f.id === selectedFolderId);
        if (!found) throw new Error('Choose a valid Drive folder.');
        targetFolder = found;
      } else {
        targetFolder = await ensureDropFolder(session.accessToken, newFolderName);
        if (!folders.some(f => f.id === targetFolder.id)) {
          setFolders(prev => [targetFolder, ...prev]);
        }
      }

      const expiresAt = computeExpiryTimestamp(expiryPreset, customExpiry);
      if (expiryPreset === 'custom' && (!expiresAt || expiresAt <= Date.now() + 60_000)) {
        throw new Error('Choose a valid future date and time for expiry.');
      }
      if (passcode.trim() && passcode.trim().length < 4) {
        throw new Error('Passcode must be at least 4 characters.');
      }

      const presetObj = FILE_TYPE_PRESETS.find(p => p.id === fileTypePreset);
      const resolvedExtensions =
        fileTypePreset === 'custom'
          ? normalizeExtensionsInput(customExtensions)
          : presetObj?.exts || [];
      if (fileTypePreset === 'custom' && resolvedExtensions.length === 0) {
        throw new Error('Enter at least one valid extension (for example: .pdf, .mp4, .zip).');
      }

      const res = await fetch(apiUrl('/api/drop/create'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accessToken: session.accessToken,
          refreshToken: session.refreshToken,
          folderId: targetFolder.id,
          folderName: targetFolder.name,
          label: label.trim() || targetFolder.name,
          maxBytes,
          allowText,
          ownerEmail: session.email,
          expiresAt,
          passcode: passcode.trim() || undefined,
          maxFiles: maxFiles ? Number(maxFiles) : null,
          maxTotalBytes: maxTotalBytes ? Number(maxTotalBytes) : null,
          blockDuplicates,
          requireSenderName,
          autoSubfolder,
          askSenderNote,
          autoTrashHours: autoTrashHours ? Number(autoTrashHours) : null,
          allowedExtensions: resolvedExtensions.length > 0 ? resolvedExtensions : undefined,
          thankYouMessage: thankYouMessage.trim() || undefined,
          instructions: instructions.trim() || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not create drop link');

      const record: DropLinkRecord = {
        id: data.id,
        label: data.label,
        folderId: data.folderId,
        folderName: data.folderName,
        maxBytes: data.maxBytes,
        allowText: data.allowText,
        revocationEpoch: data.revocationEpoch,
        revoked: false,
        createdAt: Date.now(),
        token: data.token,
        isOfflineCapable: Boolean(data.isOfflineCapable),
        expiresAt: data.expiresAt ?? null,
        hasPasscode: Boolean(data.hasPasscode),
        maxFiles: data.maxFiles ?? null,
        maxTotalBytes: data.maxTotalBytes ?? null,
        blockDuplicates: data.blockDuplicates !== false,
        requireSenderName: Boolean(data.requireSenderName),
        autoSubfolder: Boolean(data.autoSubfolder),
        askSenderNote: Boolean(data.askSenderNote),
        autoTrashHours: data.autoTrashHours ?? null,
        allowedExtensions: Array.isArray(data.allowedExtensions) ? data.allowedExtensions : [],
        thankYouMessage: typeof data.thankYouMessage === 'string' ? data.thankYouMessage : '',
        instructions: typeof data.instructions === 'string' ? data.instructions : '',
      };

      const updatedRegistry = await addLinkToRegistry(session.accessToken, record);
      setLinks(updatedRegistry.links);
      setLabel('');
      setPasscode('');
      setCustomExpiry('');
      setFileTypePreset('any');
      setCustomExtensions('');
      setThankYouMessage('');
      setInstructions('');

      if (!data.isOfflineCapable) {
        setWarning(
          data.isPersistentServerKey
            ? 'Link created using your active Google session (~1 hour). Connect with offline OAuth secrets enabled for always-on links.'
            : 'Preview mode active: this link works while the current server session and Google token remain valid.'
        );
      }

      const url = buildShareUrl(record.token);
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(url).catch(() => {});
        setCopiedId(record.id);
        setTimeout(() => setCopiedId(null), 2000);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create drop link');
    } finally {
      setIsCreating(false);
    }
  };

  const handleCopyLink = async (link: DropLinkRecord) => {
    try {
      await navigator.clipboard.writeText(buildShareUrl(link.token));
      setCopiedId(link.id);
      setTimeout(() => setCopiedId(prev => (prev === link.id ? null : prev)), 1800);
    } catch {
      setError('Clipboard access blocked. Open the link and copy it from your address bar.');
    }
  };

  const handleOpenQr = async (link: DropLinkRecord) => {
    const url = buildShareUrl(link.token);
    const dataUrl = await QRCode.toDataURL(url, {
      width: 512,
      margin: 2,
      color: { dark: '#0f172a', light: '#ffffff' },
    });
    setQrCopied(false);
    setQrState({ label: link.label, url, dataUrl });
  };

  const handleDownloadQrPng = async () => {
    if (!qrState) return;
    try {
      const img = new Image();
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error('Could not render QR image'));
        img.src = qrState.dataUrl;
      });
      const width = 640;
      const height = 780;
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, width, height);

      ctx.strokeStyle = '#e2e8f0';
      ctx.lineWidth = 4;
      ctx.strokeRect(20, 20, width - 40, height - 40);

      ctx.fillStyle = '#0f172a';
      ctx.font = 'bold 28px system-ui, -apple-system, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('DriveShield', width / 2, 74);

      ctx.drawImage(img, 80, 100, 480, 480);

      ctx.fillStyle = '#0f172a';
      ctx.font = '600 26px system-ui, -apple-system, sans-serif';
      const title = qrState.label.length > 34 ? `${qrState.label.slice(0, 31)}...` : qrState.label;
      ctx.fillText(title, width / 2, 646);

      ctx.fillStyle = '#64748b';
      ctx.font = '400 20px system-ui, -apple-system, sans-serif';
      ctx.fillText('Scan to upload privately · No sign-in required', width / 2, 690);

      const pngUrl = canvas.toDataURL('image/png');
      const slug =
        qrState.label
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 40) || 'drop-link';
      const a = document.createElement('a');
      a.href = pngUrl;
      a.download = `driveshield-qr-${slug}.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch {
      setError('Could not export QR image.');
    }
  };

  const handleRevoke = async (linkId: string) => {
    if (!session) return;
    try {
      const updated = await revokeLinkInRegistry(session.accessToken, linkId);
      setLinks(updated.links);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not revoke link');
    }
  };

  const handleDelete = async (linkId: string) => {
    if (!session) return;
    try {
      const updated = await deleteLinkFromRegistry(session.accessToken, linkId);
      setLinks(updated.links);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not delete link');
    }
  };

  if (!session) {
    return (
      <div className="max-w-4xl mx-auto w-full px-4 sm:px-6 py-12">
        <div className="bg-white border border-slate-200 rounded-xl p-8 text-center space-y-4">
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
            Blind Drop Links
          </h1>
          <p className="text-sm text-slate-600 max-w-md mx-auto leading-relaxed">
            Create an upload-only link into any folder in your Google Drive. Senders never need to sign in and cannot view, edit, or delete other files.
          </p>
          <button
            onClick={() => onSignIn(offlineOAuthEnabled)}
            className="inline-flex items-center justify-center px-5 py-2.5 text-sm font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-lg transition-colors min-h-[44px]"
          >
            Connect Google Drive
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-4xl mx-auto w-full px-4 sm:px-6 py-6 sm:py-8 space-y-8">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div className="space-y-1">
          <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight text-slate-900">
            {subTab === 'receive' ? 'Blind Drop Links' : 'My Devices'}
          </h1>
          <p className="text-sm text-slate-600">
            {subTab === 'receive'
              ? 'Let anyone upload directly into your Google Drive folder without logging in. Files belong to you and bypass our server.'
              : 'Send large files (even 5 GB+) straight between your own laptop and phone through DriveShield Inbox.'}
          </p>
        </div>

        <div className="flex items-center gap-0.5 p-0.5 bg-slate-200/70 rounded-lg self-start sm:self-auto shrink-0">
          <button
            type="button"
            onClick={() => setSubTab('receive')}
            className={`px-3.5 py-1.5 text-sm font-medium rounded-md transition-colors whitespace-nowrap shrink-0 min-h-[38px] ${
              subTab === 'receive'
                ? 'bg-white text-slate-900 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Receive (Blind Links)
          </button>
          <button
            type="button"
            onClick={() => setSubTab('devices')}
            className={`px-3.5 py-1.5 text-sm font-medium rounded-md transition-colors whitespace-nowrap shrink-0 min-h-[38px] tabular-nums ${
              subTab === 'devices'
                ? 'bg-white text-slate-900 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            My Devices{deviceFiles.length > 0 ? ` (${deviceFiles.length})` : ''}
          </button>
        </div>
      </div>

      {subTab === 'devices' ? (
        <MyDevicesPanel
          session={session}
          deviceFiles={deviceFiles}
          currentDeviceId={currentDeviceId}
          onlineDevices={onlineDevices}
          incomingDirect={incomingDirect}
          onDismissIncoming={onDismissIncoming}
          onTryDirectTransfer={onTryDirectTransfer}
          pendingSharedFiles={pendingSharedFiles}
          onConsumeSharedFiles={onConsumeSharedFiles}
          onAddDeviceFile={onAddDeviceFile}
          onRecordDeviceFileDownload={onRecordDeviceFileDownload}
          onDeleteDeviceFile={onDeleteDeviceFile}
          onSyncNow={onSyncNow}
        />
      ) : (
        <>
          {error && (
            <div className="p-3.5 bg-red-50 border border-red-200 rounded-lg text-sm text-red-800 flex items-center justify-between gap-3">
              <span>{error}</span>
              <button onClick={() => setError(null)} className="text-red-700 hover:text-red-900" aria-label="Dismiss error">
                <X className="w-4 h-4" />
              </button>
            </div>
          )}

          {warning && (
            <div className="p-3.5 bg-amber-50 border border-amber-200 rounded-lg text-sm text-amber-900 flex items-center justify-between gap-3">
              <span>{warning}</span>
              <button onClick={() => setWarning(null)} className="text-amber-700 hover:text-amber-900" aria-label="Dismiss notice">
                <X className="w-4 h-4" />
              </button>
            </div>
          )}

          {/* Create Blind Drop Form */}
      <form
        onSubmit={handleCreateLink}
        className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6 space-y-5"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-base font-semibold text-slate-900">Create a drop link</h2>

          <div className="flex items-center gap-1 p-0.5 bg-slate-100 rounded-lg">
            <button
              type="button"
              onClick={() => setFolderMode('new')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                folderMode === 'new' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              New folder
            </button>
            <button
              type="button"
              onClick={() => setFolderMode('existing')}
              disabled={folders.length === 0}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 disabled:opacity-40 ${
                folderMode === 'existing' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Existing folder
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-slate-700 block">
              {folderMode === 'new' ? 'Target folder name in Drive' : 'Select Drive folder'}
            </label>
            {folderMode === 'new' ? (
              <div className="relative">
                <FolderPlus className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={newFolderName}
                  onChange={e => setNewFolderName(e.target.value)}
                  required
                  maxLength={80}
                  placeholder="DriveShield Drop Box"
                  className="w-full pl-9 pr-3 py-2 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 min-h-[42px]"
                />
              </div>
            ) : (
              <select
                value={selectedFolderId}
                onChange={e => setSelectedFolderId(e.target.value)}
                className="w-full px-3 py-2 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 min-h-[42px]"
              >
                {folders.map(f => (
                  <option key={f.id} value={f.id}>
                    {f.name}
                  </option>
                ))}
              </select>
            )}
          </div>

          <div className="space-y-1.5">
            <label className="text-xs font-medium text-slate-700 block">
              Page title shown to senders
            </label>
            <input
              type="text"
              value={label}
              onChange={e => setLabel(e.target.value)}
              maxLength={80}
              placeholder="Optional (defaults to folder name)"
              className="w-full px-3 py-2 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 min-h-[42px]"
            />
          </div>
        </div>

        {/* Protection, Expiry & Anti-Abuse Limits */}
        <div className="pt-4 border-t border-slate-100 space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
            <div className="space-y-1.5">
              <label htmlFor="expiry-preset" className="text-xs font-medium text-slate-700 block">
                Link expires
              </label>
              <select
                id="expiry-preset"
                value={expiryPreset}
                onChange={e => setExpiryPreset(e.target.value as ExpiryPreset)}
                className="w-full px-2.5 py-2 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 min-h-[40px]"
              >
                <option value="never">Never</option>
                <option value="1h">In 1 hour</option>
                <option value="12h">In 12 hours</option>
                <option value="tonight">Tonight 11:59 PM</option>
                <option value="24h">In 24 hours</option>
                <option value="7d">In 7 days</option>
                <option value="custom">Custom date & time</option>
              </select>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="max-files" className="text-xs font-medium text-slate-700 block">
                Upload count limit
              </label>
              <select
                id="max-files"
                value={maxFiles}
                onChange={e => setMaxFiles(e.target.value)}
                className="w-full px-2.5 py-2 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 min-h-[40px]"
              >
                {MAX_FILES_OPTIONS.map(opt => (
                  <option key={opt.label} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="max-total" className="text-xs font-medium text-slate-700 block">
                Total link quota
              </label>
              <select
                id="max-total"
                value={maxTotalBytes}
                onChange={e => setMaxTotalBytes(e.target.value)}
                className="w-full px-2.5 py-2 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 min-h-[40px]"
              >
                {TOTAL_QUOTA_OPTIONS.map(opt => (
                  <option key={opt.label} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="link-passcode" className="text-xs font-medium text-slate-700 block">
                Passcode (optional)
              </label>
              <input
                id="link-passcode"
                type="password"
                value={passcode}
                onChange={e => setPasscode(e.target.value)}
                maxLength={64}
                placeholder="Min 4 characters"
                className="w-full px-3 py-2 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 min-h-[40px]"
              />
            </div>
          </div>

          {expiryPreset === 'custom' && (
            <div className="max-w-xs space-y-1.5">
              <label htmlFor="custom-expiry" className="text-xs font-medium text-slate-700 block">
                Exact cutoff date & time
              </label>
              <input
                id="custom-expiry"
                type="datetime-local"
                value={customExpiry}
                onChange={e => setCustomExpiry(e.target.value)}
                required
                className="w-full px-3 py-2 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 min-h-[40px]"
              />
            </div>
          )}

          {/* File-type allowlist & custom confirmation message */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
            <div className="space-y-1.5">
              <label htmlFor="file-type-preset" className="text-xs font-medium text-slate-700 block">
                Allowed file types
              </label>
              <select
                id="file-type-preset"
                value={fileTypePreset}
                onChange={e => setFileTypePreset(e.target.value as FileTypePreset)}
                className="w-full px-2.5 py-2 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 min-h-[40px]"
              >
                {FILE_TYPE_PRESETS.map(opt => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))}
              </select>
              {fileTypePreset === 'custom' && (
                <input
                  type="text"
                  value={customExtensions}
                  onChange={e => setCustomExtensions(e.target.value)}
                  maxLength={160}
                  placeholder=".pdf, .mp4, .zip"
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 font-mono min-h-[40px]"
                />
              )}
            </div>

            <div className="space-y-1.5">
              <label htmlFor="thank-you-msg" className="text-xs font-medium text-slate-700 block">
                Thank-you message (optional)
              </label>
              <input
                id="thank-you-msg"
                type="text"
                value={thankYouMessage}
                onChange={e => setThankYouMessage(e.target.value)}
                maxLength={240}
                placeholder="Shown after upload completes (e.g., Thanks! I will review this today.)"
                className="w-full px-3 py-2 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 min-h-[40px]"
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="owner-instructions" className="text-xs font-medium text-slate-700 block">
              Instructions for senders (optional)
            </label>
            <input
              id="owner-instructions"
              type="text"
              value={instructions}
              onChange={e => setInstructions(e.target.value)}
              maxLength={240}
              placeholder="e.g., Upload your final PDF named RollNo_Project.pdf before 6 PM."
              className="w-full px-3 py-2 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 min-h-[40px]"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-4 pt-1">
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2.5">
              <div className="flex items-center gap-2">
                <label htmlFor="max-size" className="text-xs font-medium text-slate-700 whitespace-nowrap">
                  Max per file
                </label>
                <select
                  id="max-size"
                  value={maxBytes}
                  onChange={e => setMaxBytes(Number(e.target.value))}
                  className="px-2.5 py-1.5 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 min-h-[38px] tabular-nums"
                >
                  {SIZE_OPTIONS.map(opt => (
                    <option key={opt.bytes} value={opt.bytes}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex items-center gap-2">
                <label htmlFor="auto-trash" className="text-xs font-medium text-slate-700 whitespace-nowrap">
                  Auto-trash after
                </label>
                <select
                  id="auto-trash"
                  value={autoTrashHours}
                  onChange={e => setAutoTrashHours(e.target.value)}
                  className="px-2.5 py-1.5 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 min-h-[38px]"
                >
                  {AUTO_TRASH_OPTIONS.map(opt => (
                    <option key={opt.label} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              <label className="inline-flex items-center gap-2 text-sm text-slate-700 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={allowText}
                  onChange={e => setAllowText(e.target.checked)}
                  className="w-4 h-4 rounded border-slate-300 text-blue-700"
                />
                <span>Allow text notes</span>
              </label>

              <label className="inline-flex items-center gap-2 text-sm text-slate-700 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={blockDuplicates}
                  onChange={e => setBlockDuplicates(e.target.checked)}
                  className="w-4 h-4 rounded border-slate-300 text-blue-700"
                />
                <span>Block duplicate files</span>
              </label>

              <label className="inline-flex items-center gap-2 text-sm text-slate-700 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={requireSenderName}
                  onChange={e => setRequireSenderName(e.target.checked)}
                  className="w-4 h-4 rounded border-slate-300 text-blue-700"
                />
                <span>Require sender name</span>
              </label>

              <label className="inline-flex items-center gap-2 text-sm text-slate-700 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={autoSubfolder}
                  onChange={e => setAutoSubfolder(e.target.checked)}
                  className="w-4 h-4 rounded border-slate-300 text-blue-700"
                />
                <span>Auto-subfolder by sender</span>
              </label>

              <label className="inline-flex items-center gap-2 text-sm text-slate-700 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={askSenderNote}
                  onChange={e => setAskSenderNote(e.target.checked)}
                  className="w-4 h-4 rounded border-slate-300 text-blue-700"
                />
                <span>Ask sender note</span>
              </label>
            </div>

            <button
              type="submit"
              disabled={isCreating}
              className="inline-flex items-center gap-1.5 px-5 py-2.5 text-sm font-medium text-white bg-blue-700 hover:bg-blue-800 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap shrink-0 min-h-[42px]"
            >
              <Plus className="w-4 h-4" />
              <span>{isCreating ? 'Creating...' : 'Create link'}</span>
            </button>
          </div>
        </div>

        {!hasMasterKey && (
          <p className="text-xs text-red-700 pt-1">
            Server key missing: add <span className="font-mono">DROP_MASTER_KEY</span> in Vercel Environment Variables and redeploy so links never stop working when the server restarts.
          </p>
        )}

        {!offlineOAuthEnabled && (
          <p className="text-xs text-slate-500 pt-1">
            Links currently inherit your active sign-in session (~1 hour). Add <span className="font-mono">GOOGLE_CLIENT_ID</span> and <span className="font-mono">GOOGLE_CLIENT_SECRET</span> in Vercel to enable 24/7 always-on links.
          </p>
        )}

        {offlineOAuthEnabled && session && !session.refreshToken && (
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs text-amber-800">
            <span>This session lasts ~1 hour. Reconnect once to enable 24/7 always-on links.</span>
            <button
              type="button"
              onClick={() => onSignIn(true)}
              className="px-3 py-1.5 font-medium text-amber-900 bg-amber-100 hover:bg-amber-200 rounded-md transition-colors whitespace-nowrap"
            >
              Enable 24/7 links
            </button>
          </div>
        )}
      </form>

      {/* Links List */}
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-base font-semibold text-slate-900">
            Your links
            <span className="ml-2 text-sm font-normal text-slate-500 tabular-nums">
              {links.length}
            </span>
          </h2>

          <div className="flex flex-wrap items-center gap-4 text-xs text-slate-600">
            <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={alertsEnabled}
                onChange={e => setAlertsEnabled(e.target.checked)}
                className="w-3.5 h-3.5 rounded border-slate-300 text-blue-700"
              />
              <Bell className="w-3.5 h-3.5 text-slate-500" />
              <span>Alert on new upload</span>
            </label>

            {alertsEnabled && (
              <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={soundEnabled}
                  onChange={e => {
                    const next = e.target.checked;
                    setSoundEnabled(next);
                    if (next) playGentleChime();
                  }}
                  className="w-3.5 h-3.5 rounded border-slate-300 text-blue-700"
                />
                <span>Chime sound</span>
              </label>
            )}
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl divide-y divide-slate-100">
          {isLoading ? (
            <div className="p-6 space-y-3">
              <div className="h-5 w-1/3 bg-slate-100 rounded animate-pulse" />
              <div className="h-4 w-2/3 bg-slate-100 rounded animate-pulse" />
            </div>
          ) : links.length === 0 ? (
            <div className="px-6 py-12 text-center space-y-1.5">
              <p className="text-sm font-medium text-slate-700">No drop links created yet</p>
              <p className="text-xs text-slate-500">
                Create one above to receive files or text straight into your Google Drive.
              </p>
            </div>
          ) : (
            links.map(link => (
              <div
                key={link.id}
                className="px-4 sm:px-5 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex items-center gap-2">
                    <span className={`text-sm font-semibold truncate ${link.revoked ? 'text-slate-400 line-through' : 'text-slate-900'}`}>
                      {link.label}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 text-xs text-slate-500 tabular-nums">
                    <span>
                      {link.revoked
                        ? 'Revoked'
                        : link.expiresAt && Date.now() >= link.expiresAt
                        ? 'Expired'
                        : 'Active'}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>Folder: {link.folderName}</span>
                    <span aria-hidden="true">·</span>
                    <span>Max {formatBytes(link.maxBytes)}</span>
                    {link.maxFiles && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{link.maxFiles} max</span>
                      </>
                    )}
                    {link.maxTotalBytes && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>Quota {formatBytes(link.maxTotalBytes)}</span>
                      </>
                    )}
                    {link.hasPasscode && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>Passcode</span>
                      </>
                    )}
                    {link.requireSenderName && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>Sender required</span>
                      </>
                    )}
                    {link.autoSubfolder && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>Auto-subfolder</span>
                      </>
                    )}
                    {link.askSenderNote && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>Sender note</span>
                      </>
                    )}
                    {link.autoTrashHours && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>Auto-trash {formatTrashDuration(link.autoTrashHours)}</span>
                      </>
                    )}
                    {Array.isArray(link.allowedExtensions) && link.allowedExtensions.length > 0 && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>Only: {link.allowedExtensions.slice(0, 5).map(e => e.toUpperCase()).join(', ')}{link.allowedExtensions.length > 5 ? ` +${link.allowedExtensions.length - 5}` : ''}</span>
                      </>
                    )}
                    {link.thankYouMessage && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>Custom reply</span>
                      </>
                    )}
                    {link.expiresAt && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{formatExpiryCutoff(link.expiresAt)}</span>
                      </>
                    )}
                    <span aria-hidden="true">·</span>
                    <span>{link.isOfflineCapable ? 'Always-on' : 'Session link'}</span>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono">{formatExactTimestamp(link.createdAt)}</span>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                  {!link.revoked && (
                    <>
                      <button
                        onClick={() => handleCopyLink(link)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap min-h-[36px]"
                      >
                        {copiedId === link.id ? <Check className="w-3.5 h-3.5 text-emerald-700" /> : <Copy className="w-3.5 h-3.5" />}
                        <span>{copiedId === link.id ? 'Copied' : 'Copy link'}</span>
                      </button>

                      <button
                        onClick={() => handleOpenQr(link)}
                        className="p-2 text-slate-600 hover:bg-slate-100 rounded-lg transition-colors min-h-[36px] min-w-[36px] flex items-center justify-center"
                        title="Show QR code"
                        aria-label="Show QR code"
                      >
                        <QrCode className="w-4 h-4" />
                      </button>

                      <button
                        onClick={() => onNavigateToDrop(link.token)}
                        className="p-2 text-slate-600 hover:bg-slate-100 rounded-lg transition-colors min-h-[36px] min-w-[36px] flex items-center justify-center"
                        title="Open drop page preview"
                        aria-label="Open drop page preview"
                      >
                        <ExternalLink className="w-4 h-4" />
                      </button>

                      <button
                        onClick={() => handleRevoke(link.id)}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-amber-800 hover:bg-amber-50 rounded-lg transition-colors whitespace-nowrap min-h-[36px]"
                        title="Revoke this link immediately"
                      >
                        <ShieldOff className="w-3.5 h-3.5" />
                        <span>Revoke</span>
                      </button>
                    </>
                  )}

                  <button
                    onClick={() => handleDelete(link.id)}
                    className="p-2 text-slate-400 hover:text-red-700 hover:bg-red-50 rounded-lg transition-colors min-h-[36px] min-w-[36px] flex items-center justify-center"
                    title="Remove link from list"
                    aria-label="Remove link"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </section>

      {/* QR Code Modal */}
      {qrState && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4"
          onClick={() => setQrState(null)}
        >
          <div
            className="bg-white border border-slate-200 rounded-xl p-6 max-w-sm w-full space-y-4 text-center"
            onClick={e => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900 truncate pr-2">
                {qrState.label}
              </h3>
              <button
                onClick={() => setQrState(null)}
                className="p-1 text-slate-400 hover:text-slate-700 rounded"
                aria-label="Close QR dialog"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <img
              src={qrState.dataUrl}
              alt={`QR code for ${qrState.label}`}
              className="mx-auto w-56 h-56 rounded-lg border border-slate-100"
            />
            <p className="text-xs text-slate-500">
              Scan to open the upload-only drop page on any phone.
            </p>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={async () => {
                  await navigator.clipboard.writeText(qrState.url).catch(() => {});
                  setQrCopied(true);
                  setTimeout(() => setQrCopied(false), 1800);
                }}
                className="inline-flex items-center justify-center gap-1.5 py-2.5 px-3 text-sm font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-lg transition-colors min-h-[42px]"
              >
                {qrCopied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
                <span>{qrCopied ? 'Copied' : 'Copy link'}</span>
              </button>
              <button
                type="button"
                onClick={handleDownloadQrPng}
                className="inline-flex items-center justify-center gap-1.5 py-2.5 px-3 text-sm font-medium text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors min-h-[42px]"
              >
                <Download className="w-4 h-4" />
                <span>Download PNG</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Non-blocking upload arrival toast (count-only, zero filenames) */}
      {arrivalToast && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-5 right-5 z-50 bg-slate-900 text-white text-sm px-4 py-3 rounded-xl shadow-lg flex items-center gap-3 max-w-xs"
        >
          <Bell className="w-4 h-4 text-blue-300 shrink-0" />
          <span className="leading-snug">{arrivalToast}</span>
          <button
            type="button"
            onClick={() => setArrivalToast(null)}
            className="text-slate-400 hover:text-white shrink-0"
            aria-label="Dismiss notification"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}
        </>
      )}
    </div>
  );
};
