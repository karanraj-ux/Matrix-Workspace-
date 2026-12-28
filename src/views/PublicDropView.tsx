import React, { useEffect, useRef, useState } from 'react';
import { apiUrl } from '../services/apiBase';
import {
  CheckCircle2,
  FileUp,
  Pause,
  Play,
  Send,
  AlertCircle,
  RotateCcw,
} from 'lucide-react';
import type { UploadProgressState } from '../types/app';
import {
  listPendingJournalEntries,
  loadJournalEntry,
  makeJournalKey,
  removeJournalEntry,
  saveJournalEntry,
  type ResumeJournalEntry,
} from '../services/resumeJournal';
import { formatBytes, formatEta, formatExpiryCutoff, formatSpeed } from '../utils/formatters';
import { chooseInitialChunkBytes } from '../utils/uploadBrain';

interface PublicDropMeta {
  id: string;
  label: string;
  maxBytes: number;
  allowText: boolean;
  createdAt: number;
  isOfflineCapable: boolean;
  expiresAt?: number | null;
  requiresPasscode?: boolean;
  maxFiles?: number | null;
  maxTotalBytes?: number | null;
  blockDuplicates?: boolean;
  requireSenderName?: boolean;
  autoSubfolder?: boolean;
  askSenderNote?: boolean;
  autoTrashHours?: number | null;
  allowedExtensions?: string[];
  thankYouMessage?: string;
  instructions?: string;
  usage?: { count: number; totalBytes: number } | null;
  challenge: {
    nonce: string;
    difficulty: number;
    ts: number;
    sig: string;
  };
}

interface DropQueueEntry {
  id: string;
  file: File;
  status: 'queued' | 'active' | 'completed' | 'deduplicated' | 'error';
  message?: string;
}

interface PublicDropViewProps {
  token: string;
  onGoHome: () => void;
}

async function hashTokenShort(token: string): Promise<string> {
  const bytes = new TextEncoder().encode(token);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest).slice(0, 8), b => b.toString(16).padStart(2, '0')).join('');
}

export const PublicDropView: React.FC<PublicDropViewProps> = ({ token, onGoHome }) => {
  const [meta, setMeta] = useState<PublicDropMeta | null>(null);
  const [metaError, setMetaError] = useState<string | null>(null);
  const [isLoadingMeta, setIsLoadingMeta] = useState(true);
  const [isDragging, setIsDragging] = useState(false);
  const [tokenHash, setTokenHash] = useState('');
  const [pendingResumes, setPendingResumes] = useState<ResumeJournalEntry[]>([]);

  const [upload, setUpload] = useState<UploadProgressState>({
    status: 'idle',
    fileName: '',
    fileSize: 0,
    uploadedBytes: 0,
    speedBps: 0,
    chunkBytes: 8 * 1024 * 1024,
    etaSeconds: null,
  });

  // Optional link protection & naming fields
  const [passcode, setPasscode] = useState('');
  const [senderName, setSenderName] = useState('');
  const [senderNote, setSenderNote] = useState('');

  // Note state
  const [noteTitle, setNoteTitle] = useState('');
  const [noteContent, setNoteContent] = useState('');
  const [noteStatus, setNoteStatus] = useState<'idle' | 'sending' | 'sent' | 'error'>('idle');
  const [noteError, setNoteError] = useState<string | null>(null);

  const workerRef = useRef<Worker | null>(null);
  const activeFileRef = useRef<File | null>(null);
  const activeSessionRef = useRef<{ uri: string; journalKey: string; fingerprint: string } | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [queue, setQueue] = useState<DropQueueEntry[]>([]);
  const queueRef = useRef<DropQueueEntry[]>([]);
  const isAdvancingQueueRef = useRef(false);

  const updateQueue = (updater: (prev: DropQueueEntry[]) => DropQueueEntry[]) => {
    const next = updater(queueRef.current);
    queueRef.current = next;
    setQueue(next);
  };

  const enqueueFiles = (fileList: FileList | File[]) => {
    const incoming = Array.from(fileList).filter(Boolean);
    if (incoming.length === 0) return;
    const entries: DropQueueEntry[] = incoming.map(file => ({
      id: 'dq_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7),
      file,
      status: 'queued',
    }));
    const hasActive = queueRef.current.some(e => e.status === 'active');
    updateQueue(prev => [...prev, ...entries]);
    if (!hasActive && !isAdvancingQueueRef.current) {
      const first = entries[0];
      if (first) {
        isAdvancingQueueRef.current = true;
        updateQueue(prev => prev.map(e => (e.id === first.id ? { ...e, status: 'active' } : e)));
        void startFileUpload(first.file, first.id).finally(() => {
          isAdvancingQueueRef.current = false;
        });
      }
    }
  };

  const finishQueueItemAndAdvance = (
    queueId: string | undefined,
    finalStatus: 'completed' | 'deduplicated' | 'error',
    message?: string
  ) => {
    if (!queueId) return;
    updateQueue(prev =>
      prev.map(e => (e.id === queueId ? { ...e, status: finalStatus, message } : e))
    );
    const nextItem = queueRef.current.find(e => e.status === 'queued');
    if (nextItem) {
      updateQueue(prev => prev.map(e => (e.id === nextItem.id ? { ...e, status: 'active' } : e)));
      setTimeout(() => {
        void startFileUpload(nextItem.file, nextItem.id);
      }, 250);
    }
  };

  const fetchMeta = async (): Promise<PublicDropMeta | null> => {
    const res = await fetch(apiUrl('/api/drop/meta'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || 'Drop link unavailable.');
    }
    return data as PublicDropMeta;
  };

  useEffect(() => {
    let cancelled = false;
    setIsLoadingMeta(true);
    setMetaError(null);

    Promise.all([fetchMeta(), hashTokenShort(token)])
      .then(async ([loadedMeta, h]) => {
        if (cancelled) return;
        setMeta(loadedMeta);
        setTokenHash(h);
        const pending = await listPendingJournalEntries(h);
        if (!cancelled) setPendingResumes(pending);
      })
      .catch(err => {
        if (!cancelled) setMetaError(err instanceof Error ? err.message : 'Link unavailable.');
      })
      .finally(() => {
        if (!cancelled) setIsLoadingMeta(false);
      });

    return () => {
      cancelled = true;
      workerRef.current?.terminate();
      workerRef.current = null;
    };
  }, [token]);

  const ensureWorker = (): Worker => {
    if (!workerRef.current) {
      workerRef.current = new Worker(new URL('../workers/uploadWorker.ts', import.meta.url), {
        type: 'module',
      });
    }
    return workerRef.current;
  };

  const startFileUpload = async (file: File, queueId?: string) => {
    if (!meta) return;
    if (file.size === 0) {
      const msg = 'Empty files cannot be uploaded.';
      setUpload(prev => ({ ...prev, status: 'error', fileName: file.name, message: msg }));
      finishQueueItemAndAdvance(queueId, 'error', msg);
      return;
    }
    if (file.size > meta.maxBytes) {
      const msg = `File exceeds the ${formatBytes(meta.maxBytes)} limit for this link.`;
      setUpload(prev => ({
        ...prev,
        status: 'error',
        fileName: file.name,
        fileSize: file.size,
        message: msg,
      }));
      finishQueueItemAndAdvance(queueId, 'error', msg);
      return;
    }

    if (Array.isArray(meta.allowedExtensions) && meta.allowedExtensions.length > 0) {
      const base = file.name.split(/[/\\]/).pop() || '';
      const dotIdx = base.lastIndexOf('.');
      const ext = dotIdx > 0 && dotIdx < base.length - 1 ? base.slice(dotIdx + 1).toLowerCase() : '';
      if (!ext || !meta.allowedExtensions.includes(ext)) {
        const listLabel = meta.allowedExtensions.map(item => `.${item}`).join(', ');
        const msg = `Only ${listLabel} files are allowed on this link.`;
        setUpload(prev => ({
          ...prev,
          status: 'error',
          fileName: file.name,
          fileSize: file.size,
          message: msg,
        }));
        finishQueueItemAndAdvance(queueId, 'error', msg);
        return;
      }
    }

    if (meta.requiresPasscode && !passcode.trim()) {
      const msg = 'Enter the link passcode above before uploading.';
      setUpload(prev => ({ ...prev, status: 'error', fileName: file.name, message: msg }));
      if (queueId) updateQueue(prev => prev.map(e => (e.id === queueId ? { ...e, status: 'queued', message: msg } : e)));
      return;
    }
    if (meta.requireSenderName && !senderName.trim()) {
      const msg = 'Enter your name above so files are labeled properly.';
      setUpload(prev => ({ ...prev, status: 'error', fileName: file.name, message: msg }));
      if (queueId) updateQueue(prev => prev.map(e => (e.id === queueId ? { ...e, status: 'queued', message: msg } : e)));
      return;
    }

    activeFileRef.current = file;
    const worker = ensureWorker();
    const initialChunkBytes = chooseInitialChunkBytes(file.size);

    setUpload({
      status: 'verifying',
      fileName: file.name,
      fileSize: file.size,
      uploadedBytes: 0,
      speedBps: 0,
      chunkBytes: initialChunkBytes,
      etaSeconds: null,
    });

    // Zero-wait startup: refresh link metadata AND fingerprint the file in parallel
    let activeMeta = meta;
    let preHeaderHex = '';
    let preFingerprint = '';
    try {
      const fpPromise = new Promise<{ headerHex: string; fingerprint: string }>((resolve, reject) => {
        const onFpMsg = (ev: MessageEvent<any>) => {
          const m = ev.data;
          if (!m) return;
          if (m.type === 'stage') {
            setUpload(prev => ({ ...prev, status: m.stage }));
          } else if (m.type === 'fingerprinted') {
            worker.removeEventListener('message', onFpMsg);
            resolve({ headerHex: m.headerHex, fingerprint: m.fingerprint });
          } else if (m.type === 'error') {
            worker.removeEventListener('message', onFpMsg);
            reject(new Error(m.error || 'Could not inspect file.'));
          }
        };
        worker.addEventListener('message', onFpMsg);
        worker.postMessage({ type: 'fingerprint', file });
      });

      const [refreshed, fp] = await Promise.all([fetchMeta(), fpPromise]);
      if (refreshed) {
        activeMeta = refreshed;
        setMeta(refreshed);
      }
      preHeaderHex = fp.headerHex;
      preFingerprint = fp.fingerprint;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Link is no longer available.';
      setUpload(prev => ({
        ...prev,
        status: 'error',
        message: msg,
      }));
      finishQueueItemAndAdvance(queueId, 'error', msg);
      return;
    }

    worker.onmessage = async (ev: MessageEvent<any>) => {
      const msg = ev.data;

      if (msg.type === 'stage') {
        setUpload(prev => ({ ...prev, status: msg.stage }));
        return;
      }

      if (msg.type === 'pow_solved' || msg.type === 'prepared') {
        const headerHex = msg.headerHex || preHeaderHex;
        const fingerprint = msg.fingerprint || preFingerprint;
        const powSolution = msg.powSolution;
        const jKey = await makeJournalKey(tokenHash || (await hashTokenShort(token)), fingerprint);

        // Check crash-safe IndexedDB journal for an existing resumable Drive session
        const existingJournal = await loadJournalEntry(jKey);
        if (existingJournal && existingJournal.sessionUri && existingJournal.fileSize === file.size) {
          activeSessionRef.current = {
            uri: existingJournal.sessionUri,
            journalKey: jKey,
            fingerprint,
          };
          setUpload(prev => ({
            ...prev,
            status: 'uploading',
            uploadedBytes: existingJournal.uploadedBytes,
            message: 'Resuming previous upload...',
          }));
          worker.postMessage({
            type: 'upload',
            file,
            sessionUri: existingJournal.sessionUri,
            startOffset: existingJournal.uploadedBytes,
            initialChunkBytes,
          });
          return;
        }

        // Request a new single-use Origin-bound resumable upload session
        setUpload(prev => ({ ...prev, status: 'requesting_session' }));
        try {
          const res = await fetch(apiUrl('/api/drop/session'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              token,
              fileName: file.name,
              fileSize: file.size,
              mimeType: file.type || 'application/octet-stream',
              headerHex,
              fastFingerprint: fingerprint,
              pow: { ...activeMeta.challenge, solution: powSolution },
              passcode: meta.requiresPasscode ? passcode : undefined,
              senderName: senderName.trim() || undefined,
              senderNote: meta.askSenderNote && senderNote.trim() ? senderNote.trim() : undefined,
            }),
          });
          const data = await res.json();
          if (!res.ok) {
            throw new Error(data.error || 'Could not start upload session.');
          }

          if (data.deduplicated) {
            await removeJournalEntry(jKey);
            setUpload({
              status: 'completed',
              fileName: file.name,
              fileSize: file.size,
              uploadedBytes: file.size,
              speedBps: 0,
              chunkBytes: 0,
              etaSeconds: 0,
              deduplicated: true,
              fileId: data.fileId,
              sha256: fingerprint.slice(0, 16),
            });
            finishQueueItemAndAdvance(queueId, 'deduplicated', 'Already received');
            return;
          }

          activeSessionRef.current = {
            uri: data.sessionUri,
            journalKey: jKey,
            fingerprint,
          };
          await saveJournalEntry({
            key: jKey,
            tokenHash: tokenHash || (await hashTokenShort(token)),
            fingerprint,
            fileName: file.name,
            fileSize: file.size,
            mimeType: file.type || 'application/octet-stream',
            sessionUri: data.sessionUri,
            uploadedBytes: 0,
            updatedAt: Date.now(),
          });

          setUpload(prev => ({ ...prev, status: 'uploading', message: undefined }));
          worker.postMessage({
            type: 'upload',
            file,
            sessionUri: data.sessionUri,
            startOffset: 0,
            initialChunkBytes,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Session initialization failed.';
          setUpload(prev => ({
            ...prev,
            status: 'error',
            message: msg,
          }));
          finishQueueItemAndAdvance(queueId, 'error', msg);
        }
        return;
      }

      if (msg.type === 'progress') {
        setUpload(prev => ({
          ...prev,
          status: 'uploading',
          uploadedBytes: msg.uploadedBytes,
          speedBps: msg.speedBps || prev.speedBps,
          chunkBytes: msg.chunkBytes || prev.chunkBytes,
          etaSeconds: msg.etaSeconds ?? prev.etaSeconds,
          message: undefined,
        }));
        if (activeSessionRef.current) {
          saveJournalEntry({
            key: activeSessionRef.current.journalKey,
            tokenHash,
            fingerprint: activeSessionRef.current.fingerprint,
            fileName: file.name,
            fileSize: file.size,
            mimeType: file.type || 'application/octet-stream',
            sessionUri: activeSessionRef.current.uri,
            uploadedBytes: msg.uploadedBytes,
            updatedAt: Date.now(),
          });
        }
        return;
      }

      if (msg.type === 'paused') {
        setUpload(prev => ({
          ...prev,
          status: 'paused',
          uploadedBytes: msg.uploadedBytes ?? prev.uploadedBytes,
          chunkBytes: msg.chunkBytes ?? prev.chunkBytes,
          message: 'Paused — safe to resume',
        }));
        return;
      }

      if (msg.type === 'session_expired') {
        if (activeSessionRef.current) {
          await removeJournalEntry(activeSessionRef.current.journalKey);
          activeSessionRef.current = null;
        }
        startFileUpload(file, queueId);
        return;
      }

      if (msg.type === 'completed') {
        const fp = activeSessionRef.current?.fingerprint || '';
        if (activeSessionRef.current) {
          await removeJournalEntry(activeSessionRef.current.journalKey);
        }
        setPendingResumes(await listPendingJournalEntries(tokenHash));
        setUpload(prev => ({
          ...prev,
          status: 'completed',
          uploadedBytes: file.size,
          speedBps: msg.speedBps || prev.speedBps,
          chunkBytes: msg.chunkBytes || prev.chunkBytes,
          etaSeconds: 0,
          sha256: fp.slice(0, 16),
          fileId: msg.fileId,
          message: undefined,
        }));
        finishQueueItemAndAdvance(queueId, 'completed');
        return;
      }

      if (msg.type === 'error') {
        const errText = msg.error || 'Upload failed.';
        setUpload(prev => ({
          ...prev,
          status: 'error',
          uploadedBytes: msg.uploadedBytes ?? prev.uploadedBytes,
          message: errText,
        }));
        finishQueueItemAndAdvance(queueId, 'error', errText);
      }
    };

    worker.postMessage({
      type: 'pow',
      challenge: activeMeta.challenge,
    });
  };

  const handlePause = () => {
    workerRef.current?.postMessage({ type: 'pause' });
  };

  const handleResume = () => {
    if (activeFileRef.current && activeSessionRef.current) {
      const worker = ensureWorker();
      setUpload(prev => ({ ...prev, status: 'uploading', message: 'Resuming...' }));
      worker.postMessage({
        type: 'upload',
        file: activeFileRef.current,
        sessionUri: activeSessionRef.current.uri,
        startOffset: upload.uploadedBytes,
        initialChunkBytes: chooseInitialChunkBytes(activeFileRef.current.size),
      });
    } else if (activeFileRef.current) {
      startFileUpload(activeFileRef.current);
    }
  };

  const handleSendNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!meta || !noteContent.trim()) return;
    setNoteStatus('sending');
    setNoteError(null);

    try {
      const activeMeta = (await fetchMeta()) || meta;
      const noteWorker = new Worker(new URL('../workers/uploadWorker.ts', import.meta.url), {
        type: 'module',
      });
      const powSolution = await new Promise<string>((resolve, reject) => {
        noteWorker.onmessage = (ev: MessageEvent<any>) => {
          if (ev.data.type === 'prepared') {
            noteWorker.terminate();
            resolve(ev.data.powSolution);
          } else if (ev.data.type === 'error') {
            noteWorker.terminate();
            reject(new Error(ev.data.error));
          }
        };
        noteWorker.onerror = () => {
          noteWorker.terminate();
          reject(new Error('Verification worker failed'));
        };
        noteWorker.postMessage({
          type: 'prepare',
          file: new File(['note'], 'note.txt', { type: 'text/plain' }),
          challenge: activeMeta.challenge,
        });
      });

      const res = await fetch(apiUrl('/api/drop/note'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token,
          title: noteTitle.trim(),
          content: noteContent,
          pow: { ...activeMeta.challenge, solution: powSolution },
          passcode: meta.requiresPasscode ? passcode : undefined,
          senderName: senderName.trim() || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not send note.');
      setNoteStatus('sent');
      setNoteTitle('');
      setNoteContent('');
    } catch (err) {
      setNoteStatus('error');
      setNoteError(err instanceof Error ? err.message : 'Failed to send note.');
    }
  };

  const progressPct =
    upload.fileSize > 0 ? Math.min(100, Math.round((upload.uploadedBytes / upload.fileSize) * 100)) : 0;

  return (
    <div className="min-h-screen bg-[#F8FAFC] flex flex-col">
      <header className="border-b border-slate-200 bg-white px-4 sm:px-6 h-14 flex items-center justify-between gap-4">
        <button
          onClick={onGoHome}
          className="text-base font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0"
        >
          DriveShield
        </button>
        <span className="text-xs text-slate-500 whitespace-nowrap shrink-0">
          Upload-only link
        </span>
      </header>

      <main className="flex-1 w-full max-w-xl mx-auto px-4 sm:px-6 py-10 sm:py-14 space-y-6">
        {isLoadingMeta ? (
          <div className="bg-white border border-slate-200 rounded-xl p-8 space-y-3">
            <div className="h-6 w-1/2 bg-slate-100 rounded animate-pulse" />
            <div className="h-4 w-3/4 bg-slate-100 rounded animate-pulse" />
          </div>
        ) : metaError || !meta ? (
          <div className="bg-white border border-slate-200 rounded-xl p-8 text-center space-y-4">
            <AlertCircle className="w-8 h-8 text-red-600 mx-auto" />
            <div className="space-y-1">
              <h1 className="text-xl font-semibold text-slate-900">Link unavailable</h1>
              <p className="text-sm text-slate-600">{metaError || 'This drop link is invalid.'}</p>
            </div>
            <button
              onClick={onGoHome}
              className="px-4 py-2 text-sm font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors min-h-[40px]"
            >
              Go to DriveShield
            </button>
          </div>
        ) : (
          <>
            <div className="space-y-1.5">
              <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight text-slate-900 text-balance">
                {meta.label}
              </h1>
              <p className="text-sm text-slate-600 tabular-nums">
                No sign-in required · Max {formatBytes(meta.maxBytes)} per file
                {meta.expiresAt ? ` · ${formatExpiryCutoff(meta.expiresAt)}` : ''}
                {meta.maxFiles
                  ? ` · ${Math.max(0, meta.maxFiles - (meta.usage?.count || 0))} of ${meta.maxFiles} left`
                  : ''}
                {Array.isArray(meta.allowedExtensions) && meta.allowedExtensions.length > 0
                  ? ` · Allowed: ${meta.allowedExtensions.map(ext => ext.toUpperCase()).join(', ')}`
                  : ''}
                {' · You cannot view other files'}
              </p>
              {meta.instructions && (
                <p className="text-sm text-slate-800 bg-blue-50/70 border border-blue-100 rounded-lg px-3.5 py-2.5 leading-relaxed">
                  {meta.instructions}
                </p>
              )}
            </div>

            {(meta.requiresPasscode || meta.requireSenderName || meta.autoSubfolder || meta.askSenderNote) && (
              <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-3.5">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                  {meta.requiresPasscode && (
                    <div className="space-y-1.5">
                      <label htmlFor="drop-passcode" className="text-xs font-medium text-slate-700 block">
                        Link passcode
                      </label>
                      <input
                        id="drop-passcode"
                        type="password"
                        value={passcode}
                        onChange={e => setPasscode(e.target.value)}
                        placeholder="Enter passcode from owner"
                        className="w-full px-3 py-2 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 min-h-[40px]"
                      />
                    </div>
                  )}
                  {(meta.requireSenderName || meta.autoSubfolder) && (
                    <div className="space-y-1.5">
                      <label htmlFor="drop-sender-name" className="text-xs font-medium text-slate-700 block">
                        Your name {meta.requireSenderName ? '(required)' : '(optional)'}
                      </label>
                      <input
                        id="drop-sender-name"
                        type="text"
                        value={senderName}
                        onChange={e => setSenderName(e.target.value)}
                        maxLength={40}
                        placeholder={meta.autoSubfolder ? 'Used to organize your folder' : 'Added before filename'}
                        className="w-full px-3 py-2 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 min-h-[40px]"
                      />
                    </div>
                  )}
                </div>
                {meta.askSenderNote && (
                  <div className="space-y-1.5">
                    <label htmlFor="drop-sender-note" className="text-xs font-medium text-slate-700 block">
                      Note for owner (optional)
                    </label>
                    <input
                      id="drop-sender-note"
                      type="text"
                      value={senderNote}
                      onChange={e => setSenderNote(e.target.value)}
                      maxLength={500}
                      placeholder="Short context about what you are sending"
                      className="w-full px-3 py-2 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 min-h-[40px]"
                    />
                  </div>
                )}
              </div>
            )}

            {pendingResumes.length > 0 && upload.status === 'idle' && (
              <div className="p-4 bg-blue-50 border border-blue-200 rounded-xl text-sm text-blue-900 flex items-start justify-between gap-3">
                <div className="space-y-1">
                  <p className="font-medium">Interrupted upload found</p>
                  <p className="text-xs text-blue-800 tabular-nums">
                    Re-select {pendingResumes[0].fileName} to resume from {formatBytes(pendingResumes[0].uploadedBytes)} of {formatBytes(pendingResumes[0].fileSize)}.
                  </p>
                </div>
                <button
                  onClick={() => fileInputRef.current?.click()}
                  className="px-3 py-1.5 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-lg whitespace-nowrap shrink-0 min-h-[36px]"
                >
                  Select file
                </button>
              </div>
            )}

            {/* File Drop Zone */}
            <div
              onDragOver={e => {
                e.preventDefault();
                setIsDragging(true);
              }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={e => {
                e.preventDefault();
                setIsDragging(false);
                if (e.dataTransfer.files?.length) enqueueFiles(e.dataTransfer.files);
              }}
              className={`bg-white border-2 border-dashed rounded-xl p-8 sm:p-10 text-center transition-colors ${
                isDragging ? 'border-blue-700 bg-blue-50/40' : 'border-slate-300'
              }`}
            >
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept={
                  Array.isArray(meta.allowedExtensions) && meta.allowedExtensions.length > 0
                    ? meta.allowedExtensions.map(ext => `.${ext}`).join(',')
                    : undefined
                }
                className="hidden"
                onChange={e => {
                  if (e.target.files?.length) enqueueFiles(e.target.files);
                  e.target.value = '';
                }}
              />

              {upload.status === 'idle' && (
                <div className="space-y-4">
                  <FileUp className="w-8 h-8 text-slate-400 mx-auto" />
                  <div className="space-y-1">
                    <p className="text-sm font-medium text-slate-900">
                      Drop one or more files here, or choose from your device
                    </p>
                    <p className="text-xs text-slate-500">
                      Streams directly into the owner's Google Drive with automatic resume.
                    </p>
                  </div>
                  <button
                    onClick={() => fileInputRef.current?.click()}
                    className="px-5 py-2.5 text-sm font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-lg transition-colors min-h-[44px]"
                  >
                    Choose files
                  </button>
                </div>
              )}

              {(upload.status === 'verifying' ||
                upload.status === 'hashing' ||
                upload.status === 'requesting_session' ||
                upload.status === 'uploading' ||
                upload.status === 'paused') && (
                <div className="space-y-4 text-left">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-slate-900 truncate">{upload.fileName}</p>
                      <p className="text-xs text-slate-500 tabular-nums">
                        {upload.status === 'verifying' && 'Checking file signature...'}
                        {upload.status === 'hashing' && 'Preparing secure upload...'}
                        {upload.status === 'requesting_session' && 'Connecting directly to Google Drive...'}
                        {(upload.status === 'uploading' || upload.status === 'paused') &&
                          `${formatBytes(upload.uploadedBytes)} of ${formatBytes(upload.fileSize)} (${progressPct}%)`}
                      </p>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      {upload.status === 'uploading' && (
                        <button
                          onClick={handlePause}
                          className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg min-h-[36px]"
                        >
                          <Pause className="w-3.5 h-3.5" />
                          <span>Pause</span>
                        </button>
                      )}
                      {upload.status === 'paused' && (
                        <button
                          onClick={handleResume}
                          className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-lg min-h-[36px]"
                        >
                          <Play className="w-3.5 h-3.5" />
                          <span>Resume</span>
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="h-2 bg-slate-100 rounded-full overflow-hidden">
                    <div
                      className="h-full bg-blue-700 transition-all duration-150"
                      style={{ width: `${progressPct}%` }}
                    />
                  </div>

                  <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 font-mono tabular-nums">
                    {upload.speedBps > 0 && <span>{formatSpeed(upload.speedBps)}</span>}
                    {upload.speedBps > 0 && <span aria-hidden="true">·</span>}
                    <span>
                      {upload.chunkBytes >= upload.fileSize
                        ? 'Continuous stream'
                        : `Chunk ${formatBytes(upload.chunkBytes)}`}
                    </span>
                    {upload.etaSeconds !== null && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{formatEta(upload.etaSeconds)}</span>
                      </>
                    )}
                  </div>
                  {upload.message && <p className="text-xs text-slate-600">{upload.message}</p>}
                </div>
              )}

              {upload.status === 'completed' && (
                <div className="space-y-4">
                  <CheckCircle2 className="w-9 h-9 text-emerald-600 mx-auto" />
                  <div className="space-y-1">
                    <p className="text-base font-semibold text-slate-900">
                      {upload.deduplicated ? 'Already received' : 'Upload complete'}
                    </p>
                    <p className="text-sm text-slate-600 tabular-nums">
                      {upload.fileName} · {formatBytes(upload.fileSize)}
                    </p>
                    {meta.thankYouMessage && (
                      <p className="text-sm text-slate-700 max-w-md mx-auto pt-1 leading-relaxed">
                        {meta.thankYouMessage}
                      </p>
                    )}
                    {upload.sha256 && (
                      <p className="text-xs text-slate-500 font-mono tabular-nums">
                        Ref: {upload.sha256}
                      </p>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <button
                      onClick={() => {
                        activeFileRef.current = null;
                        activeSessionRef.current = null;
                        updateQueue(() => []);
                        setUpload({
                          status: 'idle',
                          fileName: '',
                          fileSize: 0,
                          uploadedBytes: 0,
                          speedBps: 0,
                          chunkBytes: 8 * 1024 * 1024,
                          etaSeconds: null,
                        });
                      }}
                      className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg min-h-[40px]"
                    >
                      <RotateCcw className="w-4 h-4" />
                      <span>Send more files</span>
                    </button>
                  </div>
                </div>
              )}

              {upload.status === 'error' && (
                <div className="space-y-4">
                  <AlertCircle className="w-8 h-8 text-red-600 mx-auto" />
                  <div className="space-y-1">
                    <p className="text-sm font-semibold text-slate-900">Upload stopped</p>
                    <p className="text-xs text-red-700">{upload.message}</p>
                  </div>
                  <div className="flex items-center justify-center gap-2">
                    {activeFileRef.current && (
                      <button
                        onClick={handleResume}
                        className="px-4 py-2 text-sm font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-lg min-h-[40px]"
                      >
                        Retry upload
                      </button>
                    )}
                    <button
                      onClick={() => fileInputRef.current?.click()}
                      className="px-4 py-2 text-sm font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg min-h-[40px]"
                    >
                      Choose another file
                    </button>
                  </div>
                </div>
              )}
            </div>

            {queue.length > 1 && (
              <div className="bg-white border border-slate-200 rounded-xl divide-y divide-slate-100">
                <div className="px-4 py-2.5 flex items-center justify-between text-xs text-slate-600 tabular-nums">
                  <span className="font-medium text-slate-800">Upload queue</span>
                  <span>
                    {queue.filter(q => q.status === 'completed' || q.status === 'deduplicated').length} of {queue.length} done
                  </span>
                </div>
                {queue.map(item => (
                  <div key={item.id} className="px-4 py-2.5 flex items-center justify-between gap-3 text-xs">
                    <span className="truncate text-slate-800 min-w-0">
                      {item.file.name}
                      <span className="ml-2 text-slate-400 font-mono tabular-nums">
                        {formatBytes(item.file.size)}
                      </span>
                    </span>
                    <span
                      className={`shrink-0 font-medium ${
                        item.status === 'completed' || item.status === 'deduplicated'
                          ? 'text-emerald-700'
                          : item.status === 'error'
                          ? 'text-red-700'
                          : item.status === 'active'
                          ? 'text-blue-700'
                          : 'text-slate-500'
                      }`}
                    >
                      {item.status === 'completed'
                        ? 'Done'
                        : item.status === 'deduplicated'
                        ? 'Already sent'
                        : item.status === 'active'
                        ? 'Uploading'
                        : item.status === 'error'
                        ? 'Failed'
                        : 'Queued'}
                    </span>
                  </div>
                ))}
              </div>
            )}

            {/* Optional Quick Text / Link Note */}
            {meta.allowText && (
              <form
                onSubmit={handleSendNote}
                className="bg-white border border-slate-200 rounded-xl p-5 space-y-3"
              >
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-semibold text-slate-900">Or send a text note / link</h2>
                  {noteStatus === 'sent' && (
                    <span className="text-xs font-medium text-emerald-700">Saved to Drive</span>
                  )}
                </div>
                {noteStatus === 'sent' && meta.thankYouMessage && (
                  <p className="text-xs text-emerald-800 leading-relaxed">
                    {meta.thankYouMessage}
                  </p>
                )}
                <input
                  type="text"
                  value={noteTitle}
                  onChange={e => setNoteTitle(e.target.value)}
                  maxLength={60}
                  placeholder="Optional title"
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 min-h-[40px]"
                />
                <textarea
                  value={noteContent}
                  onChange={e => {
                    setNoteContent(e.target.value);
                    if (noteStatus === 'sent') setNoteStatus('idle');
                  }}
                  rows={3}
                  maxLength={200_000}
                  placeholder="Paste text, a URL, or a short message..."
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 resize-y"
                />
                {noteError && <p className="text-xs text-red-700">{noteError}</p>}
                <div className="flex justify-end">
                  <button
                    type="submit"
                    disabled={!noteContent.trim() || noteStatus === 'sending'}
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-medium text-slate-900 bg-slate-100 hover:bg-slate-200 disabled:opacity-40 rounded-lg transition-colors min-h-[40px]"
                  >
                    <Send className="w-4 h-4" />
                    <span>{noteStatus === 'sending' ? 'Sending...' : 'Send note'}</span>
                  </button>
                </div>
              </form>
            )}
          </>
        )}
      </main>

      <footer className="py-6 text-center text-xs text-slate-500">
        <a href="/privacy" className="hover:text-slate-800 transition-colors">Privacy Policy</a>
        <span aria-hidden="true" className="mx-2">·</span>
        <a href="/terms" className="hover:text-slate-800 transition-colors">Terms of Service</a>
      </footer>
    </div>
  );
};
