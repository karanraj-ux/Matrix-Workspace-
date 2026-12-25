import React, { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { Check, Copy, ExternalLink, FolderPlus, Plus, QrCode, ShieldOff, Trash2, X } from 'lucide-react';
import type {
  DeviceDropFileItem,
  DriveFolderOption,
  DropLinkRecord,
  GoogleAccountSession,
} from '../types/app';
import {
  addLinkToRegistry,
  deleteLinkFromRegistry,
  ensureDropFolder,
  listDriveFolders,
  loadDropLinkRegistry,
  revokeLinkInRegistry,
} from '../services/driveDropRegistry';
import { formatBytes, formatRelativeTime } from '../utils/formatters';
import { MyDevicesPanel } from '../components/MyDevicesPanel';

interface DropLinksViewProps {
  session: GoogleAccountSession | null;
  offlineOAuthEnabled: boolean;
  deviceFiles: DeviceDropFileItem[];
  currentDeviceId: string;
  onAddDeviceFile: (meta: {
    driveFileId: string;
    name: string;
    size: number;
    mimeType: string;
    folderId: string;
    autoDeleteAfterDownload?: boolean;
  }) => void;
  onDeleteDeviceFile: (id: string) => void;
  onSyncNow: () => void;
  onSignIn: (requestOffline?: boolean) => void;
  onNavigateToDrop: (token: string) => void;
}

const SIZE_OPTIONS = [
  { label: '100 MB', bytes: 100 * 1024 * 1024 },
  { label: '1 GB', bytes: 1024 * 1024 * 1024 },
  { label: '10 GB', bytes: 10 * 1024 * 1024 * 1024 },
  { label: '50 GB', bytes: 50 * 1024 * 1024 * 1024 },
];

export const DropLinksView: React.FC<DropLinksViewProps> = ({
  session,
  offlineOAuthEnabled,
  deviceFiles,
  currentDeviceId,
  onAddDeviceFile,
  onDeleteDeviceFile,
  onSyncNow,
  onSignIn,
  onNavigateToDrop,
}) => {
  const [subTab, setSubTab] = useState<'receive' | 'devices'>('receive');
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
  const [isCreating, setIsCreating] = useState(false);

  // Feedback & QR modal
  const [copiedId, setCopiedId] = useState<string | null>(null);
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

      const res = await fetch('/api/drop/create', {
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
      };

      const updatedRegistry = await addLinkToRegistry(session.accessToken, record);
      setLinks(updatedRegistry.links);
      setLabel('');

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
      width: 280,
      margin: 2,
      color: { dark: '#0f172a', light: '#ffffff' },
    });
    setQrState({ label: link.label, url, dataUrl });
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
          onAddDeviceFile={onAddDeviceFile}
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

        <div className="flex flex-wrap items-center justify-between gap-4 pt-1">
          <div className="flex flex-wrap items-center gap-4">
            <div className="flex items-center gap-2">
              <label htmlFor="max-size" className="text-xs font-medium text-slate-700 whitespace-nowrap">
                Max file size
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

            <label className="inline-flex items-center gap-2 text-sm text-slate-700 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={allowText}
                onChange={e => setAllowText(e.target.checked)}
                className="w-4 h-4 rounded border-slate-300 text-blue-700"
              />
              <span>Allow text notes</span>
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

        {!offlineOAuthEnabled && (
          <p className="text-xs text-slate-500 pt-1">
            Links currently inherit your active sign-in session (~1 hour). Set server OAuth credentials in Vercel to enable always-on offline links.
          </p>
        )}
      </form>

      {/* Links List */}
      <section className="space-y-3">
        <h2 className="text-base font-semibold text-slate-900">
          Your links
          <span className="ml-2 text-sm font-normal text-slate-500 tabular-nums">
            {links.length}
          </span>
        </h2>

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
                    <span>{link.revoked ? 'Revoked' : 'Active'}</span>
                    <span aria-hidden="true">·</span>
                    <span>Folder: {link.folderName}</span>
                    <span aria-hidden="true">·</span>
                    <span>Max {formatBytes(link.maxBytes)}</span>
                    <span aria-hidden="true">·</span>
                    <span>{link.isOfflineCapable ? 'Always-on' : 'Session link'}</span>
                    <span aria-hidden="true">·</span>
                    <span>{formatRelativeTime(link.createdAt)}</span>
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
            <button
              onClick={async () => {
                await navigator.clipboard.writeText(qrState.url).catch(() => {});
                setQrState(null);
              }}
              className="w-full py-2.5 text-sm font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-lg transition-colors min-h-[42px]"
            >
              Copy link & close
            </button>
          </div>
        </div>
      )}
        </>
      )}
    </div>
  );
};
