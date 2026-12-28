import React, { useCallback, useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { formatBytes } from '../utils/formatters';

interface StorageQuotaState {
  usedBytes: number;
  limitBytes: number | null;
}

interface StorageMeterBarProps {
  accessToken: string | null;
  refreshKey?: number;
}

export const StorageMeterBar: React.FC<StorageMeterBarProps> = ({ accessToken, refreshKey = 0 }) => {
  const [quota, setQuota] = useState<StorageQuotaState | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);

  const fetchQuota = useCallback(
    async (userTriggered = false) => {
      if (!accessToken) {
        setQuota(null);
        return;
      }
      if (userTriggered) setIsRefreshing(true);
      try {
        const res = await fetch(
          'https://www.googleapis.com/drive/v3/about?fields=storageQuota(limit,usage)',
          { headers: { Authorization: `Bearer ${accessToken}` } }
        );
        if (!res.ok) return;
        const data = (await res.json()) as {
          storageQuota?: { limit?: string; usage?: string };
        };
        const usedRaw = Number(data?.storageQuota?.usage ?? 0);
        const limitRaw = data?.storageQuota?.limit !== undefined ? Number(data.storageQuota.limit) : NaN;
        setQuota({
          usedBytes: Number.isFinite(usedRaw) && usedRaw >= 0 ? usedRaw : 0,
          limitBytes: Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : null,
        });
      } catch {
        // Keep last aggregate reading quietly on transient network hiccups
      } finally {
        if (userTriggered) setIsRefreshing(false);
      }
    },
    [accessToken]
  );

  useEffect(() => {
    if (!accessToken) {
      setQuota(null);
      return;
    }
    void fetchQuota(false);
  }, [accessToken, refreshKey, fetchQuota]);

  if (!accessToken || !quota) return null;

  const pct =
    quota.limitBytes && quota.limitBytes > 0
      ? Math.min(100, Math.max(0, (quota.usedBytes / quota.limitBytes) * 100))
      : 0;
  const freeBytes =
    quota.limitBytes && quota.limitBytes > 0
      ? Math.max(0, quota.limitBytes - quota.usedBytes)
      : null;

  const barColor =
    pct >= 95 ? 'bg-red-600' : pct >= 85 ? 'bg-amber-500' : 'bg-blue-700';
  const textTone =
    pct >= 95 ? 'text-red-700' : pct >= 85 ? 'text-amber-800' : 'text-slate-600';

  return (
    <div
      className="shrink-0 bg-white border-b border-slate-200 px-4 sm:px-6 py-2"
      aria-label="Google Drive storage usage"
    >
      <div className="max-w-4xl mx-auto flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs">
        <span className="font-medium text-slate-700 whitespace-nowrap shrink-0">
          Google Drive
        </span>

        {quota.limitBytes !== null && (
          <div className="flex-1 min-w-[96px] max-w-[320px] h-1.5 bg-slate-100 rounded-full overflow-hidden">
            <div
              className={`h-full rounded-full transition-all duration-200 ${barColor}`}
              style={{ width: `${pct}%` }}
            />
          </div>
        )}

        <div className={`ml-auto flex items-center gap-2 font-mono tabular-nums ${textTone}`}>
          {quota.limitBytes !== null && freeBytes !== null ? (
            <span className="whitespace-nowrap">
              {formatBytes(quota.usedBytes)} / {formatBytes(quota.limitBytes)}
              <span aria-hidden="true" className="mx-1.5 text-slate-400">·</span>
              {formatBytes(freeBytes)} free
            </span>
          ) : (
            <span className="whitespace-nowrap">{formatBytes(quota.usedBytes)} used</span>
          )}

          <button
            type="button"
            onClick={() => fetchQuota(true)}
            className="p-1 text-slate-400 hover:text-slate-700 rounded transition-colors shrink-0"
            title="Refresh Drive storage quota"
            aria-label="Refresh Drive storage quota"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>
    </div>
  );
};
