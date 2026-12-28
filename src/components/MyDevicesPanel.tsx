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
  OnlineDeviceInfo,
  UploadProgressState,
} from '../types/app';
import type { IncomingDirectFile } from '../services/directTransferService';
import { ensureDropFolder } from '../services/driveDropRegistry';
import {
  loadJournalEntry,
  makeJournalKey,
  removeJournalEntry,
  saveJournalEntry,
} from '../services/resumeJournal';
import {
  chooseInitialChunkBytes,
  PARALLEL_FILE_CONCURRENCY,
  shouldUseDirectMultipart,
} from '../utils/uploadBrain';
import {
  formatBytes,
  formatEta,
  formatExactTimestamp,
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

const MAX_DIRECT_BYTES = 350 * 1024 * 1024; // Keep direct device-to-device memory usage smooth on mobile

interface MyDevicesPanelProps {
  session: GoogleAccountSession;
  deviceFiles: DeviceDropFileItem[];
  currentDeviceId: string;
  onlineDevices: OnlineDeviceInfo[];
  incomingDirect: IncomingDirectFile[];
  onDismissIncoming: (transferId: string) => void;
  onTryDirectTransfer: (
    file: File,
    targetDeviceId: string,
    onProgress: (uploadedBytes: number, speedBps: number) => void
  ) => Promise<{ delivered: boolean; speedBps: number }>;
  pendingSharedFiles?: File[];
  onConsumeSharedFiles?: () => void;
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
}

interface UploadTask {
  id: string;
  file: File;
  mode: 'direct' | 'multipart' | 'resumable';
  targetLabel?: string;
  autoDelete: boolean;
  maxDownloads: number | null;
  expiresAt: number | null;
  state: UploadProgressState;
  folderId?: string;
  sessionUri?: string;
  journalKey?: string;
  worker?: Worker | null;
  abortController?: AbortController | null;
}

function makeSimpleFingerprint(file: File): string {
  return `${file.size}_${file.lastModified}_${file.name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48)}`;
}

async function createOwnerResumableSession(
  accessToken: string,
  folderId: string,
  file: File,
  expiresAt: number | null
): Promise<string> {
  const mimeType = file.type || 'application/octet-stream';
  const appProperties: Record<string, string> = { ds_source: 'device_inbox' };
  if (typeof expiresAt === 'number' && expiresAt > 0) {
    appProperties.ds_expires_at = String(Math.floor(expiresAt));
  }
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
        appProperties,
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

async function uploadDirectMultipart(
  accessToken: string,
  folderId: string,
  file: File,
  expiresAt: number | null,
  signal: AbortSignal
): Promise<{ id: string; speedBps: number }> {
  const start = performance.now();
  const mimeType = file.type || 'application/octet-stream';
  const boundary = 'ds_mp_' + Math.random().toString(36).slice(2, 12);
  const appProperties: Record<string, string> = { ds_source: 'device_inbox' };
  if (typeof expiresAt === 'number' && expiresAt > 0) {
    appProperties.ds_expires_at = String(Math.floor(expiresAt));
  }
  const fileBytes = await file.arrayBuffer();
  if (file.size > 0 && fileBytes.byteLength === 0) {
    throw new Error(`Could not read bytes for "${file.name}". Please choose the file again.`);
  }
  const metadata = JSON.stringify({
    name: file.name,
    parents: [folderId],
    mimeType,
    appProperties,
  });
  const body = new Blob(
    [
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n`,
      `--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`,
      fileBytes,
      `\r\n--${boundary}--`,
    ],
    { type: `multipart/related; boundary=${boundary}` }
  );

  const res = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,size',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': `multipart/related; boundary=${boundary}`,
      },
      body,
      signal,
    }
  );

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(
      res.status === 401
        ? 'Your Google session expired. Sign in again to upload.'
        : `Upload failed (${res.status}): ${errText.slice(0, 120)}`
    );
  }
  const data = (await res.json()) as { id?: string; size?: string | number };
  if (!data.id) throw new Error('Google Drive did not return a file ID.');
  const uploadedSize = data.size !== undefined ? Number(data.size) : fileBytes.byteLength;
  if (file.size > 0 && Number.isFinite(uploadedSize) && uploadedSize === 0) {
    await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(data.id)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${accessToken}` },
    }).catch(() => {});
    throw new Error(`Upload of "${file.name}" arrived empty (0 bytes) in Google Drive. Please try again.`);
  }
  const elapsedSec = Math.max(0.05, (performance.now() - start) / 1000);
  return { id: data.id, speedBps: fileBytes.byteLength / elapsedSec };
}

export const MyDevicesPanel: React.FC<MyDevicesPanelProps> = ({
  session,
  deviceFiles,
  currentDeviceId,
  onlineDevices,
  incomingDirect,
  onDismissIncoming,
  onTryDirectTransfer,
  pendingSharedFiles,
  onConsumeSharedFiles,
  onAddDeviceFile,
  onRecordDeviceFileDownload,
  onDeleteDeviceFile,
  onSyncNow,
}) => {
  const [burnLimit, setBurnLimit] = useState<string>('');
  const [expireHours, setExpireHours] = useState<string>('');
  const [isDragging, setIsDragging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [downloadProgress, setDownloadProgress] = useState<number | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [tasks, setTasks] = useState<UploadTask[]>([]);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const tasksRef = useRef<UploadTask[]>([]);
  const cachedFolderIdRef = useRef<string | null>(null);
  const isMountedRef = useRef(true);
  const onlineDevicesRef = useRef<OnlineDeviceInfo[]>(onlineDevices);
  onlineDevicesRef.current = onlineDevices;

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      for (const t of tasksRef.current) {
        t.worker?.terminate();
        t.abortController?.abort();
      }
    };
  }, []);

  const syncTasks = (updater: (prev: UploadTask[]) => UploadTask[]) => {
    tasksRef.current = updater(tasksRef.current);
    if (isMountedRef.current) {
      setTasks([...tasksRef.current]);
    }
  };

  const patchTask = (id: string, patch: (task: UploadTask) => UploadTask) => {
    syncTasks(prev => prev.map(t => (t.id === id ? patch(t) : t)));
  };

  const getInboxFolderId = async (): Promise<string> => {
    if (cachedFolderIdRef.current) return cachedFolderIdRef.current;
    const cacheKey = `ds_inbox_folder_${session.email}`;
    try {
      const saved = localStorage.getItem(cacheKey);
      if (saved && /^[a-zA-Z0-9_-]{6,200}$/.test(saved)) {
        cachedFolderIdRef.current = saved;
        return saved;
      }
    } catch {
      // ignore storage errors
    }
    const folder = await ensureDropFolder(session.accessToken, INBOX_FOLDER_NAME);
    cachedFolderIdRef.current = folder.id;
    try {
      localStorage.setItem(cacheKey, folder.id);
    } catch {
      // ignore storage errors
    }
    return folder.id;
  };

  const pumpQueue = () => {
    const activeCount = tasksRef.current.filter(
      t => t.state.status === 'requesting_session' || t.state.status === 'uploading'
    ).length;
    const available = PARALLEL_FILE_CONCURRENCY - activeCount;
    if (available <= 0) return;

    const queued = tasksRef.current.filter(t => t.state.status === 'verifying').slice(0, available);
    for (const task of queued) {
      void runTask(task);
    }
  };

  const launchWorkerForTask = (
    taskId: string,
    file: File,
    sessionUri: string,
    startOffset: number,
    journalKey: string,
    folderId: string,
    autoDelete: boolean,
    maxDownloads: number | null,
    expiresAt: number | null
  ) => {
    const initialChunkBytes = chooseInitialChunkBytes(file.size);
    const worker = new Worker(new URL('../workers/uploadWorker.ts', import.meta.url), {
      type: 'module',
    });

    patchTask(taskId, t => ({
      ...t,
      worker,
      sessionUri,
      journalKey,
      folderId,
      state: {
        ...t.state,
        status: 'uploading',
        chunkBytes: initialChunkBytes,
        message: undefined,
      },
    }));

    worker.onmessage = async (event: MessageEvent) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'progress') {
        const uploadedBytes = Number(msg.uploadedBytes || 0);
        patchTask(taskId, t => ({
          ...t,
          state: {
            ...t.state,
            status: 'uploading',
            uploadedBytes,
            speedBps: Number(msg.speedBps || 0),
            chunkBytes: Number(msg.chunkBytes || t.state.chunkBytes),
            etaSeconds: typeof msg.etaSeconds === 'number' ? msg.etaSeconds : null,
          },
        }));
        void saveJournalEntry({
          key: journalKey,
          tokenHash: 'mydevices',
          fingerprint: makeSimpleFingerprint(file),
          fileName: file.name,
          fileSize: file.size,
          mimeType: file.type || 'application/octet-stream',
          sessionUri,
          uploadedBytes,
          updatedAt: Date.now(),
        });
        return;
      }

      if (msg.type === 'paused') {
        worker.terminate();
        patchTask(taskId, t => ({
          ...t,
          worker: null,
          state: {
            ...t.state,
            status: 'paused',
            uploadedBytes: Number(msg.uploadedBytes ?? t.state.uploadedBytes),
            speedBps: 0,
            etaSeconds: null,
          },
        }));
        pumpQueue();
        return;
      }

      if (msg.type === 'session_expired') {
        worker.terminate();
        await removeJournalEntry(journalKey);
        try {
          const freshUri = await createOwnerResumableSession(session.accessToken, folderId, file, expiresAt);
          launchWorkerForTask(taskId, file, freshUri, 0, journalKey, folderId, autoDelete, maxDownloads, expiresAt);
        } catch (err) {
          patchTask(taskId, t => ({
            ...t,
            worker: null,
            state: {
              ...t.state,
              status: 'error',
              message: err instanceof Error ? err.message : 'Session expired',
            },
          }));
          pumpQueue();
        }
        return;
      }

      if (msg.type === 'completed') {
        worker.terminate();
        await removeJournalEntry(journalKey);
        const driveFileId = typeof msg.fileId === 'string' ? msg.fileId : '';
        const reportedSize =
          typeof msg.uploadedSize === 'number' && Number.isFinite(msg.uploadedSize)
            ? msg.uploadedSize
            : undefined;
        if (driveFileId && file.size > 0 && reportedSize === 0) {
          await deleteFromDrive(driveFileId).catch(() => {});
          patchTask(taskId, t => ({
            ...t,
            worker: null,
            state: {
              ...t.state,
              status: 'error',
              message: `Upload of "${file.name}" arrived empty (0 bytes) in Google Drive. Please try again.`,
            },
          }));
          pumpQueue();
          return;
        }
        patchTask(taskId, t => ({
          ...t,
          worker: null,
          state: {
            ...t.state,
            status: 'completed',
            uploadedBytes: file.size,
            speedBps: Number(msg.speedBps || t.state.speedBps),
            etaSeconds: 0,
            fileId: driveFileId || undefined,
            message: 'Synced to DriveShield Inbox',
          },
        }));
        if (driveFileId) {
          onAddDeviceFile({
            driveFileId,
            name: file.name,
            size: reportedSize && reportedSize > 0 ? reportedSize : file.size,
            mimeType: file.type || 'application/octet-stream',
            folderId,
            autoDeleteAfterDownload: autoDelete,
            maxDownloads,
            expiresAt,
          });
        }
        pumpQueue();
        return;
      }

      if (msg.type === 'error') {
        worker.terminate();
        patchTask(taskId, t => ({
          ...t,
          worker: null,
          state: {
            ...t.state,
            status: 'error',
            uploadedBytes: Number(msg.uploadedBytes ?? t.state.uploadedBytes),
            message: msg.error || 'Upload interrupted',
          },
        }));
        pumpQueue();
      }
    };

    worker.onerror = () => {
      worker.terminate();
      patchTask(taskId, t => ({
        ...t,
        worker: null,
        state: {
          ...t.state,
          status: 'error',
          message: 'Background upload worker stopped unexpectedly.',
        },
      }));
      pumpQueue();
    };

    worker.postMessage({
      type: 'upload',
      file,
      sessionUri,
      startOffset,
      initialChunkBytes,
    });
  };

  const runTask = async (task: UploadTask) => {
    // Try seamless fast device-to-device transfer first when another signed-in device is online
    if (task.mode === 'direct') {
      const target = onlineDevicesRef.current[0];
      if (target && task.file.size <= MAX_DIRECT_BYTES) {
        patchTask(task.id, t => ({
          ...t,
          targetLabel: target.deviceLabel,
          state: {
            ...t.state,
            status: 'requesting_session',
            message: `Sending directly to ${target.deviceLabel}...`,
          },
        }));

        const directResult = await onTryDirectTransfer(
          task.file,
          target.deviceId,
          (uploadedBytes, speedBps) => {
            patchTask(task.id, t => ({
              ...t,
              state: {
                ...t.state,
                status: 'uploading',
                uploadedBytes,
                speedBps,
                etaSeconds:
                  speedBps > 0 ? Math.max(0, (t.file.size - uploadedBytes) / speedBps) : null,
                message: `Sending directly to ${target.deviceLabel}`,
              },
            }));
          }
        );

        if (directResult.delivered) {
          patchTask(task.id, t => ({
            ...t,
            state: {
              ...t.state,
              status: 'completed',
              uploadedBytes: t.file.size,
              speedBps: directResult.speedBps,
              etaSeconds: 0,
              message: `Delivered directly to ${target.deviceLabel}`,
            },
          }));
          pumpQueue();
          return;
        }
      }

      // Silently send to DriveShield Inbox so the user just experiences effortless transfer
      const nextMode: 'multipart' | 'resumable' = shouldUseDirectMultipart(task.file.size)
        ? 'multipart'
        : 'resumable';
      task = {
        ...task,
        mode: nextMode,
        targetLabel: undefined,
      };
      patchTask(task.id, t => ({
        ...t,
        mode: nextMode,
        targetLabel: undefined,
        state: {
          ...t.state,
          uploadedBytes: 0,
          speedBps: 0,
          etaSeconds: null,
          chunkBytes: nextMode === 'multipart' ? t.file.size : chooseInitialChunkBytes(t.file.size),
          status: 'requesting_session',
          message: 'Sending to DriveShield Inbox...',
        },
      }));
    } else {
      patchTask(task.id, t => ({
        ...t,
        state: { ...t.state, status: 'requesting_session', message: 'Sending to DriveShield Inbox...' },
      }));
    }

    try {
      const folderId = await getInboxFolderId();

      // Fast path for files under 10 MB: single multipart upload (skips resumable round-trips)
      if (task.mode === 'multipart') {
        const ac = new AbortController();
        patchTask(task.id, t => ({
          ...t,
          folderId,
          abortController: ac,
          state: { ...t.state, status: 'uploading', message: 'Fast direct upload' },
        }));
        const result = await uploadDirectMultipart(session.accessToken, folderId, task.file, task.expiresAt, ac.signal);
        patchTask(task.id, t => ({
          ...t,
          abortController: null,
          state: {
            ...t.state,
            status: 'completed',
            uploadedBytes: task.file.size,
            speedBps: result.speedBps,
            etaSeconds: 0,
            fileId: result.id,
            message: 'Fast upload complete',
          },
        }));
        onAddDeviceFile({
          driveFileId: result.id,
          name: task.file.name,
          size: task.file.size,
          mimeType: task.file.type || 'application/octet-stream',
          folderId,
          autoDeleteAfterDownload: task.autoDelete,
          maxDownloads: task.maxDownloads,
          expiresAt: task.expiresAt,
        });
        pumpQueue();
        return;
      }

      // Resumable path for >= 10 MB files with network-aware chunk sizing & crash recovery
      const journalKey = await makeJournalKey('mydevices', makeSimpleFingerprint(task.file));
      const existing = await loadJournalEntry(journalKey);
      let sessionUri = existing?.sessionUri || '';
      let startOffset = existing?.uploadedBytes || 0;

      if (!sessionUri) {
        sessionUri = await createOwnerResumableSession(session.accessToken, folderId, task.file, task.expiresAt);
        startOffset = 0;
        await saveJournalEntry({
          key: journalKey,
          tokenHash: 'mydevices',
          fingerprint: makeSimpleFingerprint(task.file),
          fileName: task.file.name,
          fileSize: task.file.size,
          mimeType: task.file.type || 'application/octet-stream',
          sessionUri,
          uploadedBytes: 0,
          updatedAt: Date.now(),
        });
      }

      launchWorkerForTask(
        task.id,
        task.file,
        sessionUri,
        startOffset,
        journalKey,
        folderId,
        task.autoDelete,
        task.maxDownloads,
        task.expiresAt
      );
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        syncTasks(prev => prev.filter(t => t.id !== task.id));
        pumpQueue();
        return;
      }
      const errMsg = err instanceof Error ? err.message : 'Could not start upload';
      if (errMsg.includes('(404)')) {
        cachedFolderIdRef.current = null;
        try {
          localStorage.removeItem(`ds_inbox_folder_${session.email}`);
        } catch {
          // ignore
        }
      }
      patchTask(task.id, t => ({
        ...t,
        abortController: null,
        state: {
          ...t.state,
          status: 'error',
          message: errMsg,
        },
      }));
      pumpQueue();
    }
  };

  const handleEnqueueFiles = (fileList: FileList | File[]) => {
    setError(null);
    setNotice(null);
    const files = Array.from(fileList);
    if (files.length === 0) return;

    const valid = files.filter(f => f.size > 0);
    if (valid.length < files.length) {
      setError('Skipped empty (0 byte) file(s).');
    }
    if (valid.length === 0) return;

    const parsedBurn = burnLimit ? Number(burnLimit) : null;
    const parsedExpire = expireHours ? Date.now() + Number(expireHours) * 3600_000 : null;
    const peerOnline = onlineDevicesRef.current.length > 0;
    const newTasks: UploadTask[] = valid.map(file => {
      const tryDirect = peerOnline && file.size <= MAX_DIRECT_BYTES;
      const multipart = shouldUseDirectMultipart(file.size);
      const mode: UploadTask['mode'] = tryDirect ? 'direct' : multipart ? 'multipart' : 'resumable';
      return {
        id: 'u_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7),
        file,
        mode,
        targetLabel: tryDirect ? onlineDevicesRef.current[0].deviceLabel : undefined,
        autoDelete: parsedBurn === 1,
        maxDownloads: parsedBurn,
        expiresAt: parsedExpire,
        state: {
          status: 'verifying', // queued state until pumpQueue starts it
          fileName: file.name,
          fileSize: file.size,
          uploadedBytes: 0,
          speedBps: 0,
          chunkBytes: multipart ? file.size : chooseInitialChunkBytes(file.size),
          etaSeconds: null,
          message: 'Queued',
        },
      };
    });

    syncTasks(prev => [...newTasks, ...prev]);
    pumpQueue();
  };

  // Auto-enqueue files passed from OS Share Target
  useEffect(() => {
    if (pendingSharedFiles && pendingSharedFiles.length > 0) {
      handleEnqueueFiles(pendingSharedFiles);
      onConsumeSharedFiles?.();
    }
  }, [pendingSharedFiles]);

  const handlePauseOrResume = (task: UploadTask) => {
    if (task.state.status === 'uploading' && task.worker) {
      task.worker.postMessage({ type: 'pause' });
      return;
    }
    if (task.state.status === 'paused' || task.state.status === 'error') {
      if (task.mode === 'resumable' && task.sessionUri && task.journalKey && task.folderId) {
        launchWorkerForTask(
          task.id,
          task.file,
          task.sessionUri,
          task.state.uploadedBytes,
          task.journalKey,
          task.folderId,
          task.autoDelete,
          task.maxDownloads,
          task.expiresAt
        );
      } else {
        patchTask(task.id, t => ({ ...t, state: { ...t.state, status: 'verifying', message: 'Queued' } }));
        pumpQueue();
      }
    }
  };

  const handleCancelOrDismiss = async (task: UploadTask) => {
    task.worker?.terminate();
    task.abortController?.abort();
    if (task.journalKey && task.state.status !== 'completed') {
      await removeJournalEntry(task.journalKey);
    }
    syncTasks(prev => prev.filter(t => t.id !== task.id));
    pumpQueue();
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

    const shouldStreamLargeToDisk =
      file.size > LARGE_BLOB_THRESHOLD && typeof window.showSaveFilePicker === 'function';
    if (file.size > LARGE_BLOB_THRESHOLD && !shouldStreamLargeToDisk) {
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

      if (shouldStreamLargeToDisk && window.showSaveFilePicker) {
        const handle = await window.showSaveFilePicker({ suggestedName: file.name });
        const res = await fetch(url, {
          headers: { Authorization: `Bearer ${session.accessToken}` },
          cache: 'no-store',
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
            if (value && value.byteLength > 0) {
              await writable.write(value);
              received += value.byteLength;
              if (file.size > 0) {
                setDownloadProgress(Math.min(100, Math.round((received / file.size) * 100)));
              }
            }
          }
          if (file.size > 0 && received === 0) {
            throw new Error(
              `Downloaded file "${file.name}" is empty (0 bytes) — the original upload may be empty in Google Drive.`
            );
          }
          if (file.size > 0 && received < file.size) {
            throw new Error(
              `Download of "${file.name}" was incomplete (${formatBytes(received)} of ${formatBytes(file.size)}). Please try again.`
            );
          }
          await writable.close();
        } catch (streamErr) {
          await writable.abort().catch(() => {});
          throw streamErr;
        }
      } else {
        // Fetch and verify full bytes in memory first so we never save a 0-byte placeholder to disk
        const res = await fetch(url, {
          headers: { Authorization: `Bearer ${session.accessToken}` },
          cache: 'no-store',
        });
        if (!res.ok) {
          throw new Error(
            res.status === 404
              ? 'This file is no longer in your Google Drive.'
              : res.status === 401
              ? 'Your Google session expired. Sign in again to download.'
              : `Download failed (${res.status})`
          );
        }
        const totalExpected = Number(res.headers.get('content-length') || file.size || 0);
        let blob: Blob;
        if (res.body && totalExpected > 0) {
          const reader = res.body.getReader();
          const chunks: BlobPart[] = [];
          let received = 0;
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              chunks.push(value);
              received += value.byteLength;
              setDownloadProgress(Math.min(99, Math.round((received / totalExpected) * 100)));
            }
          }
          blob = new Blob(chunks, {
            type: res.headers.get('content-type') || file.mimeType || 'application/octet-stream',
          });
        } else {
          blob = await res.blob();
        }

        if (file.size > 0 && blob.size === 0) {
          throw new Error(
            `Downloaded file "${file.name}" is empty (0 bytes) — the original file in Google Drive may be empty or incomplete.`
          );
        }
        if (file.size > 0 && blob.size < file.size) {
          throw new Error(
            `Download of "${file.name}" was incomplete (${formatBytes(blob.size)} of ${formatBytes(file.size)}). Please try again.`
          );
        }

        const blobUrl = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = blobUrl;
        anchor.download = file.name;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
        setDownloadProgress(100);
      }

      const maxLimit = file.maxDownloads ?? (file.autoDeleteAfterDownload ? 1 : null);
      if (maxLimit) {
        const { nextCount, shouldBurn } = onRecordDeviceFileDownload(file.id);
        if (shouldBurn) {
          await deleteFromDrive(file.driveFileId).catch(() => {});
          onDeleteDeviceFile(file.id);
          setNotice(
            `Downloaded "${file.name}" (${nextCount}/${maxLimit}) — automatically removed from Drive.`
          );
        } else {
          setNotice(
            `Downloaded "${file.name}" (${nextCount} of ${maxLimit} downloads used).`
          );
        }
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

      {/* Smart Upload Queue Surface */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Send to your other devices
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              {onlineDevices.length > 0
                ? `Fast device transfer ready · ${onlineDevices[0].deviceLabel} online${
                    onlineDevices.length > 1 ? ` (+${onlineDevices.length - 1} more)` : ''
                  }`
                : 'Files automatically move at top speed across your laptop and phone with crash-safe resume.'}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <select
              aria-label="Burn after downloads"
              value={burnLimit}
              onChange={e => setBurnLimit(e.target.value)}
              className="px-2.5 py-1.5 text-xs bg-white border border-slate-200 rounded-lg text-slate-700 min-h-[34px]"
            >
              <option value="">Keep after download</option>
              <option value="1">Burn after 1 download</option>
              <option value="3">Burn after 3 downloads</option>
              <option value="5">Burn after 5 downloads</option>
            </select>
            <select
              aria-label="Auto-trash schedule"
              value={expireHours}
              onChange={e => setExpireHours(e.target.value)}
              className="px-2.5 py-1.5 text-xs bg-white border border-slate-200 rounded-lg text-slate-700 min-h-[34px]"
            >
              <option value="">No expiry</option>
              <option value="24">Auto-trash in 24h</option>
              <option value="168">Auto-trash in 7d</option>
              <option value="720">Auto-trash in 30d</option>
            </select>
          </div>
        </div>

        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={e => {
            if (e.target.files?.length) {
              handleEnqueueFiles(e.target.files);
            }
            e.target.value = '';
          }}
        />

        <div
          onDragOver={e => {
            e.preventDefault();
            setIsDragging(true);
          }}
          onDragLeave={() => setIsDragging(false)}
          onDrop={e => {
            e.preventDefault();
            setIsDragging(false);
            if (e.dataTransfer.files?.length) {
              handleEnqueueFiles(e.dataTransfer.files);
            }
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
          className={`border-2 border-dashed rounded-xl px-6 py-9 text-center cursor-pointer transition-colors space-y-2 ${
            isDragging
              ? 'border-blue-600 bg-blue-50/50'
              : 'border-slate-300 hover:border-slate-400 bg-slate-50/60'
          }`}
        >
          <Upload className="w-7 h-7 text-slate-500 mx-auto" />
          <p className="text-sm font-medium text-slate-900">
            Drop one or more files here, or click to choose
          </p>
          <p className="text-xs text-slate-500">
            Direct browser to Google Drive · Supports 5 GB+ with crash-safe resume
          </p>
        </div>

        {tasks.length > 0 && (
          <div className="space-y-2">
            {tasks.length > 1 && (
              <div className="flex items-center justify-between gap-2 text-xs text-slate-600 px-1 tabular-nums">
                <span>
                  {tasks.filter(t => t.state.status === 'completed').length} of {tasks.length} completed
                </span>
                {tasks.some(t => t.state.status === 'completed') && (
                  <button
                    type="button"
                    onClick={() => syncTasks(prev => prev.filter(t => t.state.status !== 'completed'))}
                    className="font-medium text-blue-700 hover:text-blue-800 transition-colors"
                  >
                    Clear completed
                  </button>
                )}
              </div>
            )}
            <div className="divide-y divide-slate-100 border border-slate-200 rounded-xl overflow-hidden">
            {tasks.map(task => {
              const { state } = task;
              const pct =
                state.fileSize > 0
                  ? Math.min(100, Math.round((state.uploadedBytes / state.fileSize) * 100))
                  : 0;
              return (
                <div key={task.id} className="p-4 space-y-2.5 bg-slate-50/40">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-slate-900 truncate flex items-center gap-1.5">
                        {state.status === 'completed' && (
                          <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
                        )}
                        <span className="truncate">{state.fileName}</span>
                      </p>
                      <p className="text-xs text-slate-600 tabular-nums mt-0.5">
                        <span>{formatBytes(state.fileSize)}</span>
                        <span aria-hidden="true"> · </span>
                        <span>
                          {task.mode === 'direct'
                            ? task.targetLabel
                              ? `Direct to ${task.targetLabel}`
                              : 'Fast device transfer'
                            : task.mode === 'multipart'
                            ? 'DriveShield Inbox'
                            : state.chunkBytes >= state.fileSize
                            ? 'DriveShield Inbox · Continuous stream'
                            : `DriveShield Inbox · ${formatBytes(state.chunkBytes)} chunk`}
                        </span>
                        {state.status === 'verifying' && (
                          <>
                            <span aria-hidden="true"> · </span>
                            <span>Queued</span>
                          </>
                        )}
                        {state.status === 'requesting_session' && (
                          <>
                            <span aria-hidden="true"> · </span>
                            <span>{state.message || 'Starting...'}</span>
                          </>
                        )}
                        {state.status === 'uploading' && (
                          <>
                            <span aria-hidden="true"> · </span>
                            <span>
                              {task.mode === 'multipart' ? 'Sending...' : `${pct}%`}
                            </span>
                            {state.speedBps > 0 && (
                              <>
                                <span aria-hidden="true"> · </span>
                                <span>{formatSpeed(state.speedBps)}</span>
                              </>
                            )}
                            {state.etaSeconds !== null && task.mode !== 'multipart' && (
                              <>
                                <span aria-hidden="true"> · </span>
                                <span>{formatEta(state.etaSeconds)}</span>
                              </>
                            )}
                          </>
                        )}
                        {state.status === 'paused' && (
                          <>
                            <span aria-hidden="true"> · </span>
                            <span>Paused at {pct}%</span>
                          </>
                        )}
                        {state.status === 'completed' && (
                          <>
                            <span aria-hidden="true"> · </span>
                            <span className="text-emerald-700">
                              {task.mode === 'direct' ? 'Delivered directly' : 'Sent'}
                              {state.speedBps > 0 ? ` (${formatSpeed(state.speedBps)})` : ''}
                            </span>
                          </>
                        )}
                        {state.status === 'error' && state.message && (
                          <>
                            <span aria-hidden="true"> · </span>
                            <span className="text-red-700">{state.message}</span>
                          </>
                        )}
                      </p>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      {task.mode === 'resumable' &&
                        (state.status === 'uploading' ||
                          state.status === 'paused' ||
                          state.status === 'error') && (
                          <button
                            type="button"
                            onClick={() => handlePauseOrResume(task)}
                            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-800 bg-white border border-slate-200 hover:bg-slate-100 rounded-lg transition-colors whitespace-nowrap min-h-[32px]"
                          >
                            {state.status === 'uploading' ? (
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
                        onClick={() => handleCancelOrDismiss(task)}
                        className="p-1.5 text-slate-400 hover:text-red-700 hover:bg-red-50 rounded-lg transition-colors"
                        title={state.status === 'completed' ? 'Dismiss' : 'Cancel upload'}
                        aria-label={state.status === 'completed' ? 'Dismiss' : 'Cancel upload'}
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </div>
                  </div>

                  {state.status !== 'completed' && (
                    <div className="h-1.5 bg-slate-200 rounded-full overflow-hidden">
                      <div
                        className={`h-full transition-all duration-200 ${
                          state.status === 'error'
                            ? 'bg-red-600'
                            : state.status === 'paused'
                            ? 'bg-amber-500'
                            : 'bg-blue-700'
                        }`}
                        style={{
                          width: `${
                            state.status === 'requesting_session'
                              ? 8
                              : task.mode === 'multipart' && state.status === 'uploading'
                              ? 65
                              : pct
                          }%`,
                        }}
                      />
                    </div>
                  )}
                </div>
              );
            })}
            </div>
          </div>
        )}
      </div>

      {/* Incoming Direct Device Transfers */}
      {incomingDirect.length > 0 && (
        <section className="space-y-3">
          <h2 className="text-base font-semibold text-slate-900">
            Incoming from your device
          </h2>
          <div className="bg-white border border-slate-200 rounded-xl divide-y divide-slate-100">
            {incomingDirect.map(item => {
              const pct =
                item.fileSize > 0
                  ? Math.min(100, Math.round((item.receivedBytes / item.fileSize) * 100))
                  : 0;
              return (
                <div key={item.transferId} className="p-4 sm:p-5 space-y-2.5">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-slate-900 truncate flex items-center gap-1.5">
                        {item.status === 'completed' && (
                          <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
                        )}
                        <span className="truncate">{item.fileName}</span>
                      </p>
                      <p className="text-xs text-slate-600 tabular-nums mt-0.5">
                        <span>{formatBytes(item.fileSize)}</span>
                        <span aria-hidden="true"> · </span>
                        <span>
                          {item.status === 'completed'
                            ? `Received from ${item.fromDeviceLabel}`
                            : item.status === 'receiving'
                            ? `Receiving from ${item.fromDeviceLabel} · ${pct}%`
                            : `Connecting to ${item.fromDeviceLabel}...`}
                        </span>
                        {item.speedBps > 0 && (
                          <>
                            <span aria-hidden="true"> · </span>
                            <span>{formatSpeed(item.speedBps)}</span>
                          </>
                        )}
                      </p>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      {item.status === 'completed' && item.blobUrl && (
                        <a
                          href={item.blobUrl}
                          download={item.fileName}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-lg transition-colors whitespace-nowrap min-h-[34px]"
                        >
                          <Download className="w-3.5 h-3.5" />
                          <span>Save</span>
                        </a>
                      )}
                      <button
                        type="button"
                        onClick={() => onDismissIncoming(item.transferId)}
                        className="p-1.5 text-slate-400 hover:text-red-700 hover:bg-red-50 rounded-lg transition-colors"
                        aria-label="Dismiss incoming file"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                  {item.status !== 'completed' && (
                    <div className="h-1.5 bg-slate-200 rounded-full overflow-hidden">
                      <div
                        className="h-full bg-blue-700 transition-all duration-200"
                        style={{ width: `${item.status === 'connecting' ? 10 : pct}%` }}
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}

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
                      {(file.maxDownloads || file.autoDeleteAfterDownload) && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="text-amber-800">
                            Burn {file.downloadCount || 0}/{file.maxDownloads || 1} downloads
                          </span>
                        </>
                      )}
                      {file.expiresAt && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className={Date.now() >= file.expiresAt ? 'text-red-700' : 'text-slate-600'}>
                            {Date.now() >= file.expiresAt
                              ? 'Expired'
                              : `Expires ${formatExactTimestamp(file.expiresAt)}`}
                          </span>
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
