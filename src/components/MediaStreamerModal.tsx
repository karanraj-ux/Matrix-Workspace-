import React, { useState, useRef, useEffect } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { X, Play, Pause, SkipForward, SkipBack, ShieldCheck, Film, Layers, CheckCircle2, AlertTriangle } from 'lucide-react';
import { ShardManifest, ShardChunk } from '../services/shardingService';

export interface StoredManifestRecord {
  id: string;
  manifestFileId?: string;
  manifest: ShardManifest;
  sourceAccountEmail: string;
}

interface MediaStreamerModalProps {
  isOpen: boolean;
  onClose: () => void;
  record: StoredManifestRecord | null;
}

export const MediaStreamerModal: React.FC<MediaStreamerModalProps> = ({
  isOpen,
  onClose,
  record,
}) => {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [activeChunkIndex, setActiveChunkIndex] = useState(0);

  useEffect(() => {
    setActiveChunkIndex(0);
    setCurrentTime(0);
    setDuration(0);
  }, [record?.id]);

  if (!isOpen || !record) return null;

  const chunks: ShardChunk[] = record.manifest.chunks || [];
  const currentChunk = chunks[activeChunkIndex] || chunks[0];
  const streamUrl = currentChunk
    ? `/api/public-chunk?fileId=${encodeURIComponent(currentChunk.driveFileId)}`
    : '';

  const formatTime = (seconds: number) => {
    if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
    const hrs = Math.floor(seconds / 3600);
    const mins = Math.floor((seconds % 3600) / 60);
    const secs = Math.floor(seconds % 60);
    if (hrs > 0) {
      return `${hrs}:${mins < 10 ? '0' : ''}${mins}:${secs < 10 ? '0' : ''}${secs}`;
    }
    return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
  };

  const handleSkip = (seconds: number) => {
    if (!videoRef.current) return;
    const vid = videoRef.current;
    const targetTime = vid.currentTime + seconds;

    if (vid.duration && targetTime > vid.duration && activeChunkIndex < chunks.length - 1) {
      setActiveChunkIndex(prev => prev + 1);
      return;
    }
    if (targetTime < 0 && activeChunkIndex > 0) {
      setActiveChunkIndex(prev => prev - 1);
      return;
    }

    vid.currentTime = Math.min(vid.duration || Infinity, Math.max(0, targetTime));
  };

  return (
    <AnimatePresence>
      <div className="fixed inset-0 z-50 bg-slate-950/85 backdrop-blur-md flex items-center justify-center p-4">
        <motion.div
          initial={{ opacity: 0, scale: 0.95 }}
          animate={{ opacity: 1, scale: 1 }}
          exit={{ opacity: 0, scale: 0.95 }}
          className="bg-slate-900 border border-slate-800 rounded-3xl max-w-4xl w-full overflow-hidden shadow-2xl flex flex-col"
        >
          {/* Header */}
          <div className="flex items-center justify-between px-6 py-4 border-b border-slate-800 bg-slate-900/90">
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-10 h-10 rounded-xl bg-indigo-600/20 border border-indigo-500/30 text-indigo-400 flex items-center justify-center shrink-0">
                <Film size={20} />
              </div>
              <div className="min-w-0">
                <h3 className="text-sm font-bold text-white truncate max-w-md">
                  {record.manifest.filename}
                </h3>
                <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
                  <span>{(record.manifest.totalSize / (1024 * 1024)).toFixed(2)} MB</span>
                  <span>•</span>
                  <span className="text-emerald-400 flex items-center gap-1 font-semibold">
                    <ShieldCheck size={12} /> HTTP 206 Byte-Range Stream (Zero-RAM)
                  </span>
                  {chunks.length > 1 && (
                    <>
                      <span>•</span>
                      <span className="text-indigo-400 font-semibold">
                        Shard {activeChunkIndex + 1}/{chunks.length} ({currentChunk?.accountEmail})
                      </span>
                    </>
                  )}
                </div>
              </div>
            </div>

            <button
              onClick={onClose}
              className="p-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-400 hover:text-white transition-colors cursor-pointer"
            >
              <X size={18} />
            </button>
          </div>

          {/* Multi-Drive Shard Selector Bar (if file spans multiple macro-shards) */}
          {chunks.length > 1 && (
            <div className="px-6 py-2.5 bg-slate-950/60 border-b border-slate-800 flex items-center gap-2 overflow-x-auto">
              <span className="text-[11px] font-bold text-slate-400 flex items-center gap-1 shrink-0">
                <Layers size={12} className="text-indigo-400" /> Drive Segments:
              </span>
              {chunks.map((c, idx) => (
                <button
                  key={c.driveFileId || idx}
                  onClick={() => setActiveChunkIndex(idx)}
                  className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold transition-all cursor-pointer shrink-0 flex items-center gap-1.5 ${
                    activeChunkIndex === idx
                      ? 'bg-indigo-600 text-white shadow-xs'
                      : 'bg-slate-800 text-slate-400 hover:bg-slate-700 hover:text-slate-200'
                  }`}
                >
                  <span>Part {idx + 1}</span>
                  <span className="text-[10px] opacity-75">({(c.chunkSizeBytes / (1024 * 1024)).toFixed(1)} MB)</span>
                </button>
              ))}
            </div>
          )}

          {/* Encrypted Warning if AES-GCM is enabled on raw stream */}
          {record.manifest.isEncrypted && (
            <div className="px-6 py-2 bg-amber-500/10 border-b border-amber-500/20 flex items-center justify-between text-[11px] text-amber-300">
              <div className="flex items-center gap-2">
                <AlertTriangle size={13} className="text-amber-400 shrink-0" />
                <span>
                  Note: This file is AES-256-GCM encrypted. For instant unbuffered HTTP 206 Range seeking (+10m skip), upload videos in unencrypted Macro-Shard mode, or use Direct Disk Repackaging.
                </span>
              </div>
            </div>
          )}

          {/* Video Player Area */}
          <div className="relative bg-black aspect-video flex items-center justify-center group">
            {streamUrl ? (
              <video
                key={streamUrl}
                ref={videoRef}
                src={streamUrl}
                controls
                autoPlay
                className="w-full h-full object-contain"
                onPlay={() => setIsPlaying(true)}
                onPause={() => setIsPlaying(false)}
                onTimeUpdate={() => {
                  if (videoRef.current) setCurrentTime(videoRef.current.currentTime);
                }}
                onLoadedMetadata={() => {
                  if (videoRef.current) setDuration(videoRef.current.duration);
                }}
                onEnded={() => {
                  if (activeChunkIndex < chunks.length - 1) {
                    setActiveChunkIndex(prev => prev + 1);
                  }
                }}
              />
            ) : (
              <div className="text-center p-6 text-slate-400 text-xs">
                No streamable chunks available for this file.
              </div>
            )}
          </div>

          {/* Custom Skip Controls Bar (-10m / -30s / +30s / +10m Skip) */}
          <div className="px-6 py-4 bg-slate-900 border-t border-slate-800 flex flex-col sm:flex-row items-center justify-between gap-4">
            <div className="flex items-center gap-2 flex-wrap">
              <button
                onClick={() => handleSkip(-600)}
                className="px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold flex items-center gap-1.5 cursor-pointer transition-colors"
                title="Skip back 10 minutes (-10m) via HTTP 206 Range request"
              >
                <SkipBack size={14} />
                <span>-10m</span>
              </button>

              <button
                onClick={() => handleSkip(-30)}
                className="px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold flex items-center gap-1.5 cursor-pointer transition-colors"
                title="Skip back 30 seconds"
              >
                <span>-30s</span>
              </button>

              <button
                onClick={() => {
                  if (!videoRef.current) return;
                  if (isPlaying) videoRef.current.pause();
                  else videoRef.current.play();
                }}
                className="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer transition-colors"
              >
                {isPlaying ? <Pause size={14} /> : <Play size={14} />}
                <span>{isPlaying ? 'Pause' : 'Play'}</span>
              </button>

              <button
                onClick={() => handleSkip(30)}
                className="px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold flex items-center gap-1.5 cursor-pointer transition-colors"
                title="Skip forward 30 seconds"
              >
                <span>+30s</span>
              </button>

              <button
                onClick={() => handleSkip(600)}
                className="px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer shadow-lg transition-colors"
                title="Instant +10 minute skip via HTTP 206 Range request"
              >
                <span>+10m Skip</span>
                <SkipForward size={14} />
              </button>
            </div>

            <div className="flex items-center gap-3 text-xs text-slate-400 font-mono">
              <span className="flex items-center gap-1 text-[11px] text-emerald-400 font-sans font-semibold">
                <CheckCircle2 size={12} /> Direct CDN Range Pipe
              </span>
              <span>•</span>
              <span>
                {formatTime(currentTime)} / {formatTime(duration)}
              </span>
            </div>
          </div>
        </motion.div>
      </div>
    </AnimatePresence>
  );
};
