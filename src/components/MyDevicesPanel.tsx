import React, { useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  Download,
  ExternalLink,
  Pause,
  Play,
  RefreshCw,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type {
  DeviceDropFileItem,
  GoogleAccountSession,
  UploadProgressState,
} from '../types/app';
import { ensureDropFolder } from '../services/driveDropRegistry';
import {
  loadJournalEntry,
  makeJournalKey,
  removeJournalEntry,
  saveJournalEntry,
} from '../services/resumeJournal';
import {
  formatBytes,
  formatEta,
  formatExactTimestamp,
  formatRelativeTime,
  formatSpeed,
} from '../utils/formatters';

const INBOX_FOLDER_NAME = 'DriveShield Inbox';
const LARGE_BLOB_THRESHOLD = 500 * 1024 * 1024; // 500 MB — suggest native Drive app if streaming save unavailable

interface FileSystemWritableFileStreamLike {
  write: (chunk: Uint8Array) => Promise<void>;
  close: () => Promise<void>;
  abort: () => Promise<void>;
}

interface FileSystemFileHandleLike {
  createWritable: () => Promise<FileSystemWritableFileStreamLike>;
}

declare global {
  interface Window {
    showSaveFilePicker?: (options?: {
      suggestedName?: string;
    }) => Promise<FileSystemFileHandleLike>;
  }
}

interface MyDevicesPanelProps {
  session: GoogleAccountSession;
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
}

function makeSimpleFingerprint(file: File): string {
  return `${file.size}_${file.lastModified}_${file.name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48)}`;
}

async function createOwnerResumableSession(
  accessToken: string,
  folderId: string,
  file: File
): Promise<string> {
  const mimeType = file.type || 'application/octet-stream';
  const res = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,size',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': mimeType,
        'X-Upload-Content-Length': String(file.size),
      },
      body: JSON.stringify({
        name: file.name,
        parents: [folderId],
        mimeType,
      }),
    }
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(
      res.status === 401
        ? 'Your Google session expired. Sign in again to upload.'
        : `Could not start Google Drive upload (${res.status}): ${errText.slice(0, 120)}`
    );
  }
  const location = res.headers.get('Location') || res.headers.get('location');
  if (!location) {
    throw new Error('Google Drive did not return a resumable upload address.');
  }
  return location;
}

export const MyDevicesPanel: React.FC<MyDevicesPanelProps> = ({
  session,
  deviceFiles,
  currentDeviceId,
  onAddDeviceFile,
  onDeleteDeviceFile,
  onSyncNow,
}) => {
  const [autoDeleteAfterDownload, setAutoDeleteAfterDownload] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [downloadProgress, setDownloadProgress] = useState<number | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [upload, setUpload] = useState<UploadProgressState>({
    status: 'idle',
    fileName: '',
    fileSize: 0,
    uploadedBytes: 0,
    speedBps: 0,
    chunkBytes: 0,
    etaSeconds: null,
  });

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const workerRef = useRef<Worker | null>(null);
  const activeFileRef = useRef<File | null>(null);
  const activeSessionUriRef = useRef<string | null>(null);
  const activeJournalKeyRef = useRef<string | null>(null);
  const activeFolderIdRef = useRef<string | null>(null);
  const activeAutoDeleteRef = useRef<boolean>(false);

  useEffect(() => {
    return () => {
      workerRef.current?.terminate();
      workerRef.current = null;
    };
  }, []);

  const stopWorker = () => {
    if (workerRef.current) {
      workerRef.current.terminate();
      workerRef.current = null;
    }
  };

  const launchWorkerUpload = (file: File, sessionUri: string, startOffset: number) => {
    stopWorker();
    const worker = new Worker(new URL('../workers/uploadWorker.ts', import.meta.url), {
      type: 'module',
    });
    workerRef.current = worker;

    worker.onmessage = async (event: MessageEvent) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'progress') {
        const uploadedBytes = Number(msg.uploadedBytes || 0);
        setUpload(prev => ({
          ...prev,
          status: 'uploading',
          uploadedBytes,
          speedBps: Number(msg.speedBps || 0),
          chunkBytes: Number(msg.chunkBytes || prev.chunkBytes),
          etaSeconds: typeof msg.etaSeconds === 'number' ? msg.etaSeconds : null,
        }));
        if (activeJournalKeyRef.current && activeSessionUriRef.current) {
          void saveJournalEntry({
            key: activeJournalKeyRef.current,
            tokenHash: 'mydevices',
            fingerprint: makeSimpleFingerprint(file),
            fileName: file.name,
            fileSize: file.size,
            mimeType: file.type || 'application/octet-stream',
            sessionUri: activeSessionUriRef.current,
            uploadedBytes,
            updatedAt: Date.now(),
          });
        }
        return;
      }

      if (msg.type === 'paused') {
        setUpload(prev => ({
          ...prev,
          status: 'paused',
          uploadedBytes: Number(msg.uploadedBytes ?? prev.uploadedBytes),
          speedBps: 0,
          etaSeconds: null,
        }));
        return;
      }

      if (msg.type === 'session_expired') {
        if (activeJournalKeyRef.current) {
          await removeJournalEntry(activeJournalKeyRef.current);
        }
        // Automatically open a fresh session and restart cleanly
        try {
          const folderId =
            activeFolderIdRef.current ||
            (await ensureDropFolder(session.accessToken, INBOX_FOLDER_NAME)).id;
          activeFolderIdRef.current = folderId;
          const freshUri = await createOwnerResumableSession(session.accessToken, folderId, file);
          activeSessionUriRef.current = freshUri;
          setUpload(prev => ({ ...prev, status: 'uploading', uploadedBytes: 0 }));
          launchWorkerUpload(file, freshUri, 0);
        } catch (err) {
          setUpload(prev => ({
            ...prev,
            status: 'error',
            message: err instanceof Error ? err.message : 'Session expired',
          }));
        }
        return;
      }

      if (msg.type === 'completed') {
        const driveFileId = typeof msg.fileId === 'string' ? msg.fileId : '';
        if (activeJournalKeyRef.current) {
          await removeJournalEntry(activeJournalKeyRef.current);
        }
        stopWorker();

        setUpload(prev => ({
          ...prev,
          status: 'completed',
          uploadedBytes: file.size,
          speedBps: Number(msg.speedBps || prev.speedBps),
          etaSeconds: 0,
          fileId: driveFileId || undefined,
          message: 'Sent to DriveShield Inbox — syncing to your other devices now.',
        }));

        if (driveFileId && activeFolderIdRef.current) {
          onAddDeviceFile({
            driveFileId,
            name: file.name,
            size: file.size,
            mimeType: file.type || 'application/octet-stream',
            folderId: activeFolderIdRef.current,
            autoDeleteAfterDownload: activeAutoDeleteRef.current,
          });
        }
        return;
      }

      if (msg.type === 'error') {
        stopWorker();
        setUpload(prev => ({
          ...prev,
          status: 'error',
          uploadedBytes: Number(msg.uploadedBytes ?? prev.uploadedBytes),
          message: msg.error || 'Upload interrupted',
        }));
      }
    };

    worker.onerror = () => {
      stopWorker();
      setUpload(prev => ({
        ...prev,
        status: 'error',
        message: 'Background upload worker stopped unexpectedly.',
      }));
    };

    worker.postMessage({
      type: 'upload',
      file,
      sessionUri,
      startOffset,
    });
  };

  const handleStartUpload = async (file: File) => {
    setError(null);
    setNotice(null);

    if (file.size === 0) {
      setError('Empty (0 byte) files are not supported.');
      return;
    }

    activeFileRef.current = file;
    activeAutoDeleteRef.current = autoDeleteAfterDownload;

    setUpload({
      status: 'requesting_session',
      fileName: file.name,
      fileSize: file.size,
      uploadedBytes: 0,
      speedBps: 0,
      chunkBytes: 8 * 1024 * 1024,
      etaSeconds: null,
      message: 'Preparing DriveShield Inbox folder...',
    });

    try {
      const folder = await ensureDropFolder(session.accessToken, INBOX_FOLDER_NAME);
      activeFolderIdRef.current = folder.id;

      const journalKey = await makeJournalKey('mydevices', makeSimpleFingerprint(file));
      activeJournalKeyRef.current = journalKey;

      const existing = await loadJournalEntry(journalKey);
      let sessionUri = existing?.sessionUri || '';
      let startOffset = existing?.uploadedBytes || 0;

      if (!sessionUri) {
        sessionUri = await createOwnerResumableSession(session.accessToken, folder.id, file);
        startOffset = 0;
        await saveJournalEntry({
          key: journalKey,
          tokenHash: 'mydevices',
          fingerprint: makeSimpleFingerprint(file),
          fileName: file.name,
          fileSize: file.size,
          mimeType: file.type || 'application/octet-stream',
          sessionUri,
          uploadedBytes: 0,
          updatedAt: Date.now(),
        });
      } else {
        setNotice(`Resuming interrupted upload of ${file.name}...`);
      }

      activeSessionUriRef.current = sessionUri;
      setUpload(prev => ({
        ...prev,
        status: 'uploading',
        uploadedBytes: startOffset,
        message: undefined,
      }));
      launchWorkerUpload(file, sessionUri, startOffset);
    } catch (err) {
      setUpload(prev => ({
        ...prev,
        status: 'error',
        message: err instanceof Error ? err.message : 'Could not start upload',
      }));
    }
  };

  const handlePauseToggle = () => {
    if (upload.status === 'uploading' && workerRef.current) {
      workerRef.current.postMessage({ type: 'pause' });
      return;
    }
    if (
      (upload.status === 'paused' || upload.status === 'error') &&
      activeFileRef.current &&
      activeSessionUriRef.current
    ) {
      setUpload(prev => ({ ...prev, status: 'uploading', message: undefined }));
      launchWorkerUpload(
        activeFileRef.current,
        activeSessionUriRef.current,
        upload.uploadedBytes
      );
    }
  };

  const handleCancelUpload = async () => {
    stopWorker();
    if (activeJournalKeyRef.current) {
      await removeJournalEntry(activeJournalKeyRef.current);
    }
    activeFileRef.current = null;
    activeSessionUriRef.current = null;
    activeJournalKeyRef.current = null;
    setUpload({
      status: 'idle',
      fileName: '',
      fileSize: 0,
      uploadedBytes: 0,
      speedBps: 0,
      chunkBytes: 0,
      etaSeconds: null,
    });
  };

  const deleteFromDrive = async (driveFileId: string): Promise<void> => {
    const res = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveFileId)}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${session.accessToken}` },
      }
    );
    if (!res.ok && res.status !== 404) {
      throw new Error(`Could not delete file from Google Drive (${res.status})`);
    }
  };

  const handleDownload = async (file: DeviceDropFileItem) => {
    setError(null);
    setNotice(null);

    const canStreamToDisk = typeof window.showSaveFilePicker === 'function';
    if (!canStreamToDisk && file.size > LARGE_BLOB_THRESHOLD) {
      setNotice(
        `This file is ${formatBytes(file.size)}. For best reliability on this browser, tap "Open in Drive" to download it directly without using browser memory.`
      );
      return;
    }

    setDownloadingId(file.id);
    setDownloadProgress(0);
    try {
      const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
        file.driveFileId
      )}?alt=media`;

      if (canStreamToDisk && window.showSaveFilePicker) {
        const handle = await window.showSaveFilePicker({ suggestedName: file.name });
        const res = await fetch(url, {
          headers: { Authorization: `Bearer ${session.accessToken}` },
        });
        if (!res.ok || !res.body) {
          throw new Error(
            res.status === 404
              ? 'This file is no longer in your Google Drive.'
              : `Download failed (${res.status})`
          );
        }
        const writable = await handle.createWritable();
        const reader = res.body.getReader();
        let received = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              await writable.write(value);
              received += value.byteLength;
              if (file.size > 0) {
                setDownloadProgress(Math.min(100, Math.round((received / file.size) * 100)));
              }
            }
          }
          await writable.close();
        } catch (streamErr) {
          await writable.abort().catch(() => {});
          throw streamErr;
        }
      } else {
        const res = await fetch(url, {
          headers: { Authorization: `Bearer ${session.accessToken}` },
        });
        if (!res.ok) {
          throw new Error(
            res.status === 404
              ? 'This file is no longer in your Google Drive.'
              : `Download failed (${res.status})`
          );
        }
        const blob = await res.blob();
        const blobUrl = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = blobUrl;
        anchor.download = file.name;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        setTimeout(() => URL.revokeObjectURL(blobUrl), 5000);
        setDownloadProgress(100);
      }

      if (file.autoDeleteAfterDownload) {
        await deleteFromDrive(file.driveFileId).catch(() => {});
        onDeleteDeviceFile(file.id);
        setNotice(`Downloaded "${file.name}" and cleaned up from Google Drive.`);
      } else {
        setNotice(`Downloaded "${file.name}".`);
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        // User cancelled save dialog — silent
      } else {
        setError(err instanceof Error ? err.message : 'Download failed');
      }
    } finally {
      setDownloadingId(null);
      setDownloadProgress(null);
    }
  };

  const handleDelete = async (file: DeviceDropFileItem) => {
    setError(null);
    setDeletingId(file.id);
    try {
      await deleteFromDrive(file.driveFileId);
      onDeleteDeviceFile(file.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not delete file');
    } finally {
      setDeletingId(null);
    }
  };

  const handleRefresh = () => {
    setIsRefreshing(true);
    onSyncNow();
    setTimeout(() => setIsRefreshing(false), 600);
  };

  const pct =
    upload.fileSize > 0
      ? Math.min(100, Math.round((upload.uploadedBytes / upload.fileSize) * 100))
      : 0;

  return (
    <div className="space-y-6">
      {error && (
        <div className="p-3.5 bg-red-50 border border-red-200 rounded-lg text-sm text-red-800 flex items-center justify-between gap-3">
          <span>{error}</span>
          <button
            onClick={() => setError(null)}
            className="text-red-700 hover:text-red-900 shrink-0"
            aria-label="Dismiss error"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {notice && (
        <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-lg text-sm text-slate-700 flex items-center justify-between gap-3">
          <span>{notice}</span>
          <button
            onClick={() => setNotice(null)}
            className="text-slate-500 hover:text-slate-800 shrink-0"
            aria-label="Dismiss notice"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Direct Laptop <-> Phone Upload Surface */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Send to your other devices
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Streams directly from your browser into DriveShield Inbox at full speed. Supports 5 GB+ files with crash-safe resume.
            </p>
          </div>
          <label className="inline-flex items-center gap-2 text-xs text-slate-700 cursor-pointer select-none whitespace-nowrap shrink-0">
            <input
              type="checkbox"
              checked={autoDeleteAfterDownload}
              onChange={e => setAutoDeleteAfterDownload(e.target.checked)}
              className="w-4 h-4 rounded border-slate-300 text-blue-700"
            />
            <span>Delete after download</span>
          </label>
        </div>

        <input
          ref={fileInputRef}
          type="file"
          className="hidden"
          onChange={e => {
            const picked = e.target.files?.[0];
            e.target.value = '';
            if (picked) void handleStartUpload(picked);
          }}
        />

        {upload.status === 'idle' || upload.status === 'completed' ? (
          <div
            onDragOver={e => {
              e.preventDefault();
              setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={e => {
              e.preventDefault();
              setIsDragging(false);
              const dropped = e.dataTransfer.files?.[0];
              if (dropped) void handleStartUpload(dropped);
            }}
            onClick={() => fileInputRef.current?.click()}
            role="button"
            tabIndex={0}
            onKeyDown={e => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                fileInputRef.current?.click();
              }
            }}
            className={`border-2 border-dashed rounded-xl px-6 py-10 text-center cursor-pointer transition-colors space-y-2 ${
              isDragging
                ? 'border-blue-600 bg-blue-50/50'
                : 'border-slate-300 hover:border-slate-400 bg-slate-50/60'
            }`}
          >
            {upload.status === 'completed' ? (
              <>
                <CheckCircle2 className="w-7 h-7 text-emerald-700 mx-auto" />
                <p className="text-sm font-medium text-slate-900">{upload.fileName} sent</p>
                <p className="text-xs text-slate-500">
                  {upload.message || 'Ready on your other devices.'} Click or drop another file to send more.
                </p>
              </>
            ) : (
              <>
                <Upload className="w-7 h-7 text-slate-500 mx-auto" />
                <p className="text-sm font-medium text-slate-900">
                  Drop a file here or click to choose
                </p>
                <p className="text-xs text-slate-500">
                  No Wi-Fi pairing or Bluetooth needed · Appears on your phone in ~1–2 seconds
                </p>
              </>
            )}
          </div>
        ) : (
          <div className="border border-slate-200 rounded-xl p-4 space-y-3 bg-slate-50/50">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="text-sm font-semibold text-slate-900 truncate">{upload.fileName}</p>
                <p className="text-xs text-slate-600 tabular-nums mt-0.5">
                  {upload.status === 'requesting_session'
                    ? upload.message || 'Starting upload...'
                    : `${formatBytes(upload.uploadedBytes)} / ${formatBytes(upload.fileSize)} (${pct}%)`}
                  {upload.status === 'uploading' && upload.speedBps > 0 && (
                    <>
                      <span aria-hidden="true"> · </span>
                      <span>{formatSpeed(upload.speedBps)}</span>
                      <span aria-hidden="true"> · </span>
                      <span>{formatEta(upload.etaSeconds)}</span>
                    </>
                  )}
                  {upload.status === 'paused' && (
                    <>
                      <span aria-hidden="true"> · </span>
                      <span>Paused</span>
                    </>
                  )}
                  {upload.status === 'error' && upload.message && (
                    <>
                      <span aria-hidden="true"> · </span>
                      <span className="text-red-700">{upload.message}</span>
                    </>
                  )}
                </p>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                {(upload.status === 'uploading' ||
                  upload.status === 'paused' ||
                  upload.status === 'error') && (
                  <button
                    type="button"
                    onClick={handlePauseToggle}
                    className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-slate-800 bg-white border border-slate-200 hover:bg-slate-100 rounded-lg transition-colors whitespace-nowrap min-h-[34px]"
                  >
                    {upload.status === 'uploading' ? (
                      <>
                        <Pause className="w-3.5 h-3.5" />
                        <span>Pause</span>
                      </>
                    ) : (
                      <>
                        <Play className="w-3.5 h-3.5" />
                        <span>Resume</span>
                      </>
                    )}
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleCancelUpload}
                  className="p-1.5 text-slate-400 hover:text-red-700 hover:bg-red-50 rounded-lg transition-colors"
                  title="Cancel upload"
                  aria-label="Cancel upload"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="h-2 bg-slate-200 rounded-full overflow-hidden">
              <div
                className={`h-full transition-all duration-200 ${
                  upload.status === 'error'
                    ? 'bg-red-600'
                    : upload.status === 'paused'
                    ? 'bg-amber-500'
                    : 'bg-blue-700'
                }`}
                style={{ width: `${Math.max(upload.status === 'requesting_session' ? 8 : 0, pct)}%` }}
              />
            </div>

            {upload.chunkBytes > 0 && upload.status === 'uploading' && (
              <p className="text-[11px] text-slate-500 font-mono tabular-nums">
                Adaptive chunk: {formatBytes(upload.chunkBytes)} · Direct browser to Google Drive
              </p>
            )}
          </div>
        )}
      </div>

      {/* Synced Files Across Devices */}
      <section className="space-y-3">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-base font-semibold text-slate-900">
            Inbox files
            <span className="ml-2 text-sm font-normal text-slate-500 tabular-nums">
              {deviceFiles.length}
            </span>
          </h2>
          <button
            type="button"
            onClick={handleRefresh}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg transition-colors whitespace-nowrap min-h-[34px]"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl divide-y divide-slate-100">
          {deviceFiles.length === 0 ? (
            <div className="px-6 py-12 text-center space-y-1.5">
              <p className="text-sm font-medium text-slate-700">No device files yet</p>
              <p className="text-xs text-slate-500">
                Upload a file above from your laptop or phone — it will show up here on every device signed in with your Gmail.
              </p>
            </div>
          ) : (
            deviceFiles.map(file => {
              const isFromThisDevice = file.deviceId === currentDeviceId;
              const isDownloading = downloadingId === file.id;
              const isDeleting = deletingId === file.id;
              const driveViewUrl = `https://drive.google.com/file/d/${encodeURIComponent(
                file.driveFileId
              )}/view`;

              return (
                <div
                  key={file.id}
                  className="px-4 sm:px-5 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4 hover:bg-slate-50/60 transition-colors"
                >
                  <div className="min-w-0 space-y-1">
                    <p className="text-sm font-semibold text-slate-900 truncate">{file.name}</p>
                    <div className="flex flex-wrap items-center gap-1.5 text-xs text-slate-500 tabular-nums">
                      <span className="font-mono text-slate-700">{formatBytes(file.size)}</span>
                      <span aria-hidden="true">·</span>
                      <span>
                        {isFromThisDevice ? `This device (${file.deviceLabel})` : file.deviceLabel}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono text-slate-600">
                        {formatExactTimestamp(file.createdAt)}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>{formatRelativeTime(file.createdAt)}</span>
                      {file.autoDeleteAfterDownload && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="text-amber-800">Auto-delete after download</span>
                        </>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => handleDownload(file)}
                      disabled={isDownloading || isDeleting}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap min-h-[36px]"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>
                        {isDownloading
                          ? downloadProgress !== null
                            ? `${downloadProgress}%`
                            : 'Saving...'
                          : 'Download'}
                      </span>
                    </button>

                    <a
                      href={driveViewUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="p-2 text-slate-600 hover:bg-slate-100 rounded-lg transition-colors min-h-[36px] min-w-[36px] flex items-center justify-center"
                      title="Open in Google Drive"
                      aria-label={`Open ${file.name} in Google Drive`}
                    >
                      <ExternalLink className="w-4 h-4" />
                    </a>

                    <button
                      type="button"
                      onClick={() => handleDelete(file)}
                      disabled={isDeleting}
                      className="p-2 text-slate-400 hover:text-red-700 hover:bg-red-50 disabled:opacity-40 rounded-lg transition-colors min-h-[36px] min-w-[36px] flex items-center justify-center"
                      title="Delete from Google Drive across devices"
                      aria-label={`Delete ${file.name}`}
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </section>
    </div>
  );
};
