import type { DirectTransferSignal } from '../types/app';

const ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

const CHUNK_SIZE = 64 * 1024; // 64 KB ordered data-channel chunks
const BUFFER_LOW_THRESHOLD = 256 * 1024;
const CONNECT_TIMEOUT_MS = 5000;
const SIGNAL_MAX_AGE_MS = 45_000;

export interface IncomingDirectFile {
  transferId: string;
  fromDeviceLabel: string;
  fileName: string;
  fileSize: number;
  mimeType: string;
  receivedBytes: number;
  speedBps: number;
  status: 'connecting' | 'receiving' | 'completed' | 'failed';
  blobUrl?: string;
}

interface PendingSender {
  pc: RTCPeerConnection;
  channel: RTCDataChannel;
  file: File;
  timer: ReturnType<typeof setTimeout>;
  resolved: boolean;
  onProgress: (uploadedBytes: number, speedBps: number) => void;
  resolve: (result: { delivered: boolean; speedBps: number }) => void;
}

interface ActiveReceiver {
  pc: RTCPeerConnection;
  chunks: ArrayBuffer[];
  meta: {
    fileName: string;
    fileSize: number;
    mimeType: string;
    fromDeviceLabel: string;
  };
  receivedBytes: number;
  startedAt: number;
  smoothedSpeed: number;
  lastEmitAt: number;
}

function waitForIceComplete(pc: RTCPeerConnection, timeoutMs = 2200): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise(resolve => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      pc.removeEventListener('icegatheringstatechange', onChange);
      clearTimeout(timer);
      resolve();
    };
    const onChange = () => {
      if (pc.iceGatheringState === 'complete') finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    pc.addEventListener('icegatheringstatechange', onChange);
  });
}

export class DirectTransferService {
  private deviceId: string;
  private deviceLabel: string;
  private publishSignal: (signal: DirectTransferSignal) => void;
  private onIncomingUpdate: (items: IncomingDirectFile[]) => void;

  private pendingSenders = new Map<string, PendingSender>();
  private activeReceivers = new Map<string, ActiveReceiver>();
  private seenSignalIds = new Set<string>();
  private incomingList = new Map<string, IncomingDirectFile>();

  constructor(
    deviceId: string,
    deviceLabel: string,
    publishSignal: (signal: DirectTransferSignal) => void,
    onIncomingUpdate: (items: IncomingDirectFile[]) => void
  ) {
    this.deviceId = deviceId;
    this.deviceLabel = deviceLabel;
    this.publishSignal = publishSignal;
    this.onIncomingUpdate = onIncomingUpdate;
  }

  destroy(): void {
    for (const s of this.pendingSenders.values()) {
      clearTimeout(s.timer);
      try { s.channel.close(); } catch {}
      try { s.pc.close(); } catch {}
    }
    this.pendingSenders.clear();
    for (const r of this.activeReceivers.values()) {
      try { r.pc.close(); } catch {}
    }
    this.activeReceivers.clear();
    for (const item of this.incomingList.values()) {
      if (item.blobUrl) URL.revokeObjectURL(item.blobUrl);
    }
    this.incomingList.clear();
  }

  dismissIncoming(transferId: string): void {
    const existing = this.incomingList.get(transferId);
    if (existing?.blobUrl) URL.revokeObjectURL(existing.blobUrl);
    this.incomingList.delete(transferId);
    this.emitIncoming();
  }

  async sendFileDirect(
    file: File,
    targetDeviceId: string,
    onProgress: (uploadedBytes: number, speedBps: number) => void
  ): Promise<{ delivered: boolean; speedBps: number }> {
    if (typeof RTCPeerConnection === 'undefined') {
      return { delivered: false, speedBps: 0 };
    }

    const transferId = 'dt_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    const channel = pc.createDataChannel('ds_file', { ordered: true });
    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = BUFFER_LOW_THRESHOLD;

    return new Promise(resolve => {
      const cleanup = () => {
        const p = this.pendingSenders.get(transferId);
        if (p) clearTimeout(p.timer);
        this.pendingSenders.delete(transferId);
        try { channel.close(); } catch {}
        try { pc.close(); } catch {}
      };

      const finish = (delivered: boolean, speedBps: number) => {
        const p = this.pendingSenders.get(transferId);
        if (!p || p.resolved) return;
        p.resolved = true;
        cleanup();
        resolve({ delivered, speedBps });
      };

      const timer = setTimeout(() => {
        finish(false, 0);
      }, CONNECT_TIMEOUT_MS);

      const sender: PendingSender = {
        pc,
        channel,
        file,
        timer,
        resolved: false,
        onProgress,
        resolve,
      };
      this.pendingSenders.set(transferId, sender);

      channel.onopen = async () => {
        clearTimeout(timer);
        try {
          const startedAt = performance.now();
          let sent = 0;
          let smoothedSpeed = 0;

          channel.send(
            JSON.stringify({
              type: 'file-meta',
              id: transferId,
              name: file.name,
              size: file.size,
              mimeType: file.type || 'application/octet-stream',
            })
          );

          let lastEmit = 0;
          while (sent < file.size) {
            if (channel.readyState !== 'open') throw new Error('Channel closed');
            if (channel.bufferedAmount > BUFFER_LOW_THRESHOLD * 4) {
              await new Promise<void>(res => {
                const onLow = () => {
                  channel.removeEventListener('bufferedamountlow', onLow);
                  res();
                };
                channel.addEventListener('bufferedamountlow', onLow);
              });
            }
            const end = Math.min(file.size, sent + CHUNK_SIZE);
            const buf = await file.slice(sent, end).arrayBuffer();
            channel.send(buf);
            sent = end;

            const now = performance.now();
            const elapsedSec = Math.max(0.05, (now - startedAt) / 1000);
            const inst = sent / elapsedSec;
            smoothedSpeed = smoothedSpeed === 0 ? inst : smoothedSpeed * 0.7 + inst * 0.3;

            if (now - lastEmit > 120 || sent === file.size) {
              lastEmit = now;
              onProgress(sent, smoothedSpeed);
            }
          }

          channel.send(JSON.stringify({ type: 'file-end', id: transferId }));
          // Brief grace window to let receiver flush final packet before closing
          await new Promise(r => setTimeout(r, 350));
          finish(true, smoothedSpeed);
        } catch {
          finish(false, 0);
        }
      };

      channel.onerror = () => finish(false, 0);
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
          finish(false, 0);
        }
      };

      (async () => {
        try {
          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          await waitForIceComplete(pc);
          if (!pc.localDescription?.sdp || sender.resolved) return;

          this.publishSignal({
            id: 'sig_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6),
            transferId,
            fromDeviceId: this.deviceId,
            fromDeviceLabel: this.deviceLabel,
            toDeviceId: targetDeviceId,
            kind: 'offer',
            sdp: pc.localDescription.sdp,
            fileName: file.name,
            fileSize: file.size,
            mimeType: file.type || 'application/octet-stream',
            createdAt: Date.now(),
          });
        } catch {
          finish(false, 0);
        }
      })();
    });
  }

  handleRemoteSignals(signals: DirectTransferSignal[]): void {
    const now = Date.now();
    for (const sig of signals) {
      if (!sig || !sig.id || sig.toDeviceId !== this.deviceId) continue;
      if (this.seenSignalIds.has(sig.id)) continue;
      if (now - sig.createdAt > SIGNAL_MAX_AGE_MS) continue;
      this.seenSignalIds.add(sig.id);

      if (sig.kind === 'answer' && sig.sdp) {
        const sender = this.pendingSenders.get(sig.transferId);
        if (sender && !sender.resolved && sender.pc.signalingState === 'have-local-offer') {
          void sender.pc
            .setRemoteDescription({ type: 'answer', sdp: sig.sdp })
            .catch(() => {});
        }
        continue;
      }

      if (sig.kind === 'reject') {
        const sender = this.pendingSenders.get(sig.transferId);
        if (sender && !sender.resolved) {
          clearTimeout(sender.timer);
          sender.resolved = true;
          this.pendingSenders.delete(sig.transferId);
          try { sender.channel.close(); } catch {}
          try { sender.pc.close(); } catch {}
          sender.resolve({ delivered: false, speedBps: 0 });
        }
        continue;
      }

      if (sig.kind === 'offer' && sig.sdp) {
        void this.acceptOffer(sig);
      }
    }
  }

  private async acceptOffer(sig: DirectTransferSignal): Promise<void> {
    if (typeof RTCPeerConnection === 'undefined') return;
    // Cap direct in-memory receive size on browsers without disk streaming to keep mobile tabs smooth
    const maxDirectReceiveBytes = 350 * 1024 * 1024;
    if ((sig.fileSize || 0) > maxDirectReceiveBytes) {
      this.publishSignal({
        id: 'sig_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6),
        transferId: sig.transferId,
        fromDeviceId: this.deviceId,
        fromDeviceLabel: this.deviceLabel,
        toDeviceId: sig.fromDeviceId,
        kind: 'reject',
        createdAt: Date.now(),
      });
      return;
    }

    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    const receiver: ActiveReceiver = {
      pc,
      chunks: [],
      meta: {
        fileName: sig.fileName || 'received_file',
        fileSize: sig.fileSize || 0,
        mimeType: sig.mimeType || 'application/octet-stream',
        fromDeviceLabel: sig.fromDeviceLabel || 'Other device',
      },
      receivedBytes: 0,
      startedAt: performance.now(),
      smoothedSpeed: 0,
      lastEmitAt: 0,
    };
    this.activeReceivers.set(sig.transferId, receiver);

    this.incomingList.set(sig.transferId, {
      transferId: sig.transferId,
      fromDeviceLabel: receiver.meta.fromDeviceLabel,
      fileName: receiver.meta.fileName,
      fileSize: receiver.meta.fileSize,
      mimeType: receiver.meta.mimeType,
      receivedBytes: 0,
      speedBps: 0,
      status: 'connecting',
    });
    this.emitIncoming();

    pc.ondatachannel = ev => {
      const ch = ev.channel;
      ch.binaryType = 'arraybuffer';
      ch.onmessage = msgEv => {
        if (typeof msgEv.data === 'string') {
          try {
            const ctrl = JSON.parse(msgEv.data);
            if (ctrl.type === 'file-meta') {
              receiver.meta.fileName = ctrl.name || receiver.meta.fileName;
              receiver.meta.fileSize = Number(ctrl.size || receiver.meta.fileSize);
              receiver.meta.mimeType = ctrl.mimeType || receiver.meta.mimeType;
              receiver.startedAt = performance.now();
            } else if (ctrl.type === 'file-end') {
              this.finishReceive(sig.transferId);
            }
          } catch {}
          return;
        }
        const buf = msgEv.data as ArrayBuffer;
        receiver.chunks.push(buf);
        receiver.receivedBytes += buf.byteLength;
        const now = performance.now();
        const elapsedSec = Math.max(0.05, (now - receiver.startedAt) / 1000);
        receiver.smoothedSpeed = receiver.receivedBytes / elapsedSec;
        if (now - receiver.lastEmitAt > 120) {
          receiver.lastEmitAt = now;
          this.incomingList.set(sig.transferId, {
            transferId: sig.transferId,
            fromDeviceLabel: receiver.meta.fromDeviceLabel,
            fileName: receiver.meta.fileName,
            fileSize: receiver.meta.fileSize,
            mimeType: receiver.meta.mimeType,
            receivedBytes: receiver.receivedBytes,
            speedBps: receiver.smoothedSpeed,
            status: 'receiving',
          });
          this.emitIncoming();
        }
      };
      ch.onerror = () => {
        if (this.activeReceivers.has(sig.transferId)) {
          this.failReceive(sig.transferId);
        }
      };
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed') {
        this.failReceive(sig.transferId);
      }
    };

    try {
      await pc.setRemoteDescription({ type: 'offer', sdp: sig.sdp });
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await waitForIceComplete(pc);
      if (!pc.localDescription?.sdp) throw new Error('No local SDP');

      this.publishSignal({
        id: 'sig_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6),
        transferId: sig.transferId,
        fromDeviceId: this.deviceId,
        fromDeviceLabel: this.deviceLabel,
        toDeviceId: sig.fromDeviceId,
        kind: 'answer',
        sdp: pc.localDescription.sdp,
        createdAt: Date.now(),
      });
    } catch {
      this.failReceive(sig.transferId);
    }
  }

  private finishReceive(transferId: string): void {
    const rec = this.activeReceivers.get(transferId);
    if (!rec) return;
    this.activeReceivers.delete(transferId);
    try { rec.pc.close(); } catch {}

    const blob = new Blob(rec.chunks, { type: rec.meta.mimeType });
    if (rec.meta.fileSize > 0 && blob.size === 0) {
      this.incomingList.delete(transferId);
      this.emitIncoming();
      return;
    }
    const blobUrl = URL.createObjectURL(blob);

    // Attempt smooth automatic save into Downloads; keep Save button ready if browser blocks auto-click
    try {
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = rec.meta.fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch {}

    this.incomingList.set(transferId, {
      transferId,
      fromDeviceLabel: rec.meta.fromDeviceLabel,
      fileName: rec.meta.fileName,
      fileSize: rec.meta.fileSize || blob.size,
      mimeType: rec.meta.mimeType,
      receivedBytes: blob.size,
      speedBps: rec.smoothedSpeed,
      status: 'completed',
      blobUrl,
    });
    this.emitIncoming();
  }

  private failReceive(transferId: string): void {
    const rec = this.activeReceivers.get(transferId);
    if (rec) {
      this.activeReceivers.delete(transferId);
      try { rec.pc.close(); } catch {}
    }
    this.incomingList.delete(transferId);
    this.emitIncoming();
  }

  private emitIncoming(): void {
    this.onIncomingUpdate(Array.from(this.incomingList.values()));
  }
}
