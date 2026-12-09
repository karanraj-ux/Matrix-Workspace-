import React from 'react';
import { ShieldCheck, ShieldAlert, RefreshCw, HardDrive, PlusCircle, AlertTriangle } from 'lucide-react';
import { AccountToken, StorageQuotaInfo } from '../types';

interface AccountPoolBarProps {
  accounts: AccountToken[];
  activeAccountIds: Set<string>;
  accountQuotas: Record<string, StorageQuotaInfo>;
  onReauthAccount: (account: AccountToken) => void;
  onAddAccount?: () => void;
}

const POOL_COLORS = [
  '#4f46e5', // indigo-600
  '#10b981', // emerald-500
  '#3b82f6', // blue-500
  '#8b5cf6', // violet-500
  '#ec4899', // pink-500
  '#06b6d4', // cyan-500
  '#f59e0b', // amber-500
];

export const AccountPoolBar: React.FC<AccountPoolBarProps> = ({
  accounts,
  activeAccountIds,
  accountQuotas,
  onReauthAccount,
  onAddAccount,
}) => {
  // Include all accounts in the pool view so logged-out / expired accounts are immediately visible with Re-Auth action
  const pooledAccounts = accounts.filter(a => activeAccountIds.has(a.id) || a.isExpired);

  if (pooledAccounts.length === 0) return null;

  const formatBytes = (bytes: number) => {
    if (!bytes || bytes <= 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
  };

  const totalCapacity = pooledAccounts.reduce((acc, a) => {
    const q = accountQuotas[a.id];
    return acc + (q?.totalBytes || 15 * 1024 * 1024 * 1024);
  }, 0);

  const totalUsed = pooledAccounts.reduce((acc, a) => {
    const q = accountQuotas[a.id];
    return acc + (q?.usedBytes || 0);
  }, 0);

  const totalFree = Math.max(0, totalCapacity - totalUsed);
  const expiredCount = pooledAccounts.filter(a => a.isExpired).length;

  return (
    <div className="bg-white border border-slate-200/90 rounded-2xl p-4 shadow-xs space-y-3">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
        <div className="flex items-center gap-2.5">
          <div className="w-9 h-9 rounded-xl bg-indigo-50 border border-indigo-100 text-indigo-600 flex items-center justify-center font-bold text-xs shrink-0">
            <HardDrive size={16} />
          </div>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h4 className="text-xs font-bold text-slate-900">
                Unified Multi-Drive Storage Router ({pooledAccounts.length} Drives Pooled)
              </h4>
              {expiredCount > 0 ? (
                <span className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 border border-amber-200">
                  <AlertTriangle size={10} /> {expiredCount} Drive Offline (RAID-5 + Public Proxy Active)
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200">
                  <ShieldCheck size={10} /> All Drives Healthy
                </span>
              )}
            </div>
            <p className="text-[11px] text-slate-500 mt-0.5">
              <strong>{formatBytes(totalFree)} Free</strong> available for 50GB+ Macro-Sharding •{' '}
              {formatBytes(totalUsed)} used of {formatBytes(totalCapacity)} total pooled capacity
            </p>
          </div>
        </div>

        {/* Account Health & Re-Auth Pills */}
        <div className="flex items-center gap-1.5 flex-wrap">
          {pooledAccounts.map((acc, idx) => {
            const q = accountQuotas[acc.id];
            const limit = q?.totalBytes || 15 * 1024 * 1024 * 1024;
            const free = q ? q.freeBytes : limit;
            const contributionShare = totalCapacity > 0 ? Math.round((limit / totalCapacity) * 100) : Math.round(100 / pooledAccounts.length);
            const isUnhealthy = Boolean(acc.isExpired);
            const color = POOL_COLORS[idx % POOL_COLORS.length];

            return (
              <div
                key={acc.id}
                className={`flex items-center gap-1.5 px-2.5 py-1 rounded-xl text-[11px] border font-medium transition-all ${
                  isUnhealthy
                    ? 'bg-amber-50 text-amber-900 border-amber-300 shadow-2xs'
                    : 'bg-slate-50 text-slate-700 border-slate-200/90'
                }`}
                title={`${acc.email} • Contributes ${formatBytes(limit)} (${contributionShare}% of pool) • ${formatBytes(free)} free`}
              >
                <div
                  className="w-2 h-2 rounded-full shrink-0"
                  style={{
                    backgroundColor: isUnhealthy ? '#f59e0b' : color,
                  }}
                />
                <span className="truncate max-w-[110px] font-semibold">{acc.email}</span>
                <span className="font-mono text-[10px] text-slate-500">
                  {formatBytes(free)} free ({contributionShare}%)
                </span>

                {isUnhealthy && (
                  <button
                    onClick={() => onReauthAccount(acc)}
                    className="ml-1 px-2 py-0.5 rounded-lg bg-amber-600 text-white text-[10px] font-bold hover:bg-amber-700 cursor-pointer flex items-center gap-1 shadow-2xs"
                    title={`1-Click Re-Authenticate ${acc.email} using OAuth login_hint`}
                  >
                    <RefreshCw size={9} />
                    <span>1-Click Re-Auth</span>
                  </button>
                )}
              </div>
            );
          })}

          {onAddAccount && (
            <button
              onClick={onAddAccount}
              className="px-2.5 py-1 rounded-xl text-[11px] font-bold bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 flex items-center gap-1 cursor-pointer transition-colors"
              title="Pool another free 15 GB Gmail account with zero verification blocks"
            >
              <PlusCircle size={12} />
              <span>+ Pool Gmail (+15 GB)</span>
            </button>
          )}
        </div>
      </div>

      {/* Multi-Account Capacity Contribution Segmented Bar */}
      <div className="space-y-1">
        <div className="w-full h-3 bg-slate-100 rounded-full overflow-hidden flex gap-0.5 p-0.5 border border-slate-200">
          {pooledAccounts.map((acc, idx) => {
            const q = accountQuotas[acc.id];
            const limit = q?.totalBytes || 15 * 1024 * 1024 * 1024;
            const share = totalCapacity > 0 ? (limit / totalCapacity) * 100 : 100 / pooledAccounts.length;
            const color = acc.isExpired ? '#f59e0b' : POOL_COLORS[idx % POOL_COLORS.length];

            return (
              <div
                key={acc.id}
                className="h-full first:rounded-l-full last:rounded-r-full transition-all"
                style={{
                  width: `${Math.max(5, share)}%`,
                  backgroundColor: color,
                  opacity: acc.isExpired ? 0.65 : 1,
                }}
                title={`${acc.email}: ${formatBytes(limit)} contributed (${Math.round(share)}% of pool)${acc.isExpired ? ' [OFFLINE - Click Re-Auth]' : ''}`}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
};
