import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertCircle, ExternalLink, Loader2, RefreshCw, Search } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import {
  CompetitorAnalysisError,
  fetchCompetitorAnalysisHistory,
  fetchCompetitorAnalysisHistoryFromPlatform,
} from '../services/competitorAnalysisService';
import type { CompetitorAnalysisRecord } from '../types/reeldata';

interface EngagementRow {
  key: string;
  reelUrl: string;
  username: string;
  publishedAt: string | null;
  followers: number | null;
  views: number | null;
  likes: number | null;
  comments: number | null;
  shares: number | null;
}

function displayNumber(value: number | null | undefined): string {
  return value === null || value === undefined || !Number.isFinite(value)
    ? '—'
    : new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(value);
}

function displayDate(value: string | null): string {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? '—'
    : new Intl.DateTimeFormat(undefined, { day: '2-digit', month: 'short', year: 'numeric' }).format(date);
}

function toRows(analyses: CompetitorAnalysisRecord[]): EngagementRow[] {
  const rows = new Map<string, EngagementRow>();
  for (const analysis of analyses) {
    const username = analysis.profile?.username || analysis.targetUsername || '';
    const followers = analysis.profile?.followersCount ?? null;
    for (const reel of analysis.reels ?? []) {
      const reelUrl = reel.reelUrl || (reel.shortcode ? `https://www.instagram.com/reel/${reel.shortcode}/` : '');
      if (!reelUrl) continue;
      const key = `${analysis.id}:${reel.shortcode || reel.id}`;
      const row: EngagementRow = {
        key,
        reelUrl,
        username: username.replace(/^@+/, ''),
        publishedAt: reel.publishedAt,
        followers,
        views: reel.views,
        likes: reel.likes,
        comments: reel.comments,
        shares: reel.shares ?? null,
      };
      const previous = rows.get(key);
      rows.set(key, previous ? {
        ...previous,
        reelUrl: row.reelUrl || previous.reelUrl,
        username: row.username || previous.username,
        publishedAt: row.publishedAt ?? previous.publishedAt,
        followers: row.followers ?? previous.followers,
        views: row.views ?? previous.views,
        likes: row.likes ?? previous.likes,
        comments: row.comments ?? previous.comments,
        shares: row.shares ?? previous.shares,
      } : row);
    }
  }
  return [...rows.values()];
}

export function ExtractedEngagementPage() {
  const { user } = useAuth();
  const [rows, setRows] = useState<EngagementRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');

  const load = useCallback(async (signal?: AbortSignal) => {
    if (!user?.id) {
      setRows([]);
      setLoading(false);
      return;
    }
    setError(null);
    try {
      const results = await Promise.allSettled([
        fetchCompetitorAnalysisHistoryFromPlatform(200, { signal, expectedUserId: user.id }),
        fetchCompetitorAnalysisHistory(200, { signal, expectedUserId: user.id }),
      ]);
      if (signal?.aborted) return;
      const platform = results[0].status === 'fulfilled' ? results[0].value : [];
      const backend = results[1].status === 'fulfilled' ? results[1].value : [];
      const combined = [...platform, ...backend];
      if (combined.length === 0 && results.every((r) => r.status === 'rejected')) {
        const reason = results[0].status === 'rejected' ? results[0].reason : results[1].status === 'rejected' ? results[1].reason : null;
        throw reason instanceof Error ? reason : new Error('Unable to load saved Reel history.');
      }
      setRows(toRows(combined));
      if (combined.length === 0) setError('No saved Reel history was found yet.');
    } catch (err) {
      if (signal?.aborted) return;
      setError(err instanceof CompetitorAnalysisError ? err.message : err instanceof Error ? err.message : 'Unable to load engagement history.');
    }
  }, [user?.id]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    void load(controller.signal).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [load]);

  const handleRefresh = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  const filteredRows = useMemo(() => {
    const term = query.trim().toLowerCase().replace(/^@/, '');
    if (!term) return rows;
    return rows.filter((row) =>
      row.username.toLowerCase().includes(term) ||
      row.reelUrl.toLowerCase().includes(term)
    );
  }, [rows, query]);

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 dark:text-white">Extracted Engagement</h1>
          <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
            Engagement metrics from Reels collected in Reels Research and Reels Research Fast.
          </p>
        </div>
        <button type="button" onClick={handleRefresh} disabled={loading || refreshing}
          className="inline-flex items-center justify-center gap-2 rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-2 text-sm font-medium hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50">
          <RefreshCw className={`h-4 w-4 ${refreshing ? 'animate-spin' : ''}`} /> Refresh
        </button>
      </div>

      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="relative w-full sm:max-w-sm">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input value={query} onChange={(event) => setQuery(event.target.value)}
            placeholder="Search username or Reel URL"
            className="w-full rounded-lg border border-slate-200 bg-white py-2 pl-9 pr-3 text-sm outline-none focus:border-indigo-400 dark:border-slate-700 dark:bg-slate-900" />
        </div>
        <span className="text-sm text-slate-500 dark:text-slate-400">{filteredRows.length} Reels</span>
      </div>

      {error && (
        <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-200">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" /> {error}
        </div>
      )}

      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <div className="overflow-x-auto">
          <table className="min-w-[1040px] w-full table-fixed text-left text-sm">
            <colgroup>
              <col className="w-[190px]" />
              <col className="w-[130px]" />
              <col className="w-[150px]" />
              <col className="w-[120px]" />
              <col className="w-[110px]" />
              <col className="w-[110px]" />
              <col className="w-[120px]" />
              <col className="w-[110px]" />
            </colgroup>
            <thead className="bg-slate-50 text-xs uppercase tracking-wide text-slate-500 dark:bg-slate-800/70 dark:text-slate-400">
              <tr>
                <th className="px-4 py-3">Reel URL</th>
                <th className="px-4 py-3">Username</th>
                <th className="px-4 py-3 text-right">Published Date</th>
                <th className="px-4 py-3 text-right">Followers</th>
                <th className="px-4 py-3 text-right">Views</th>
                <th className="px-4 py-3 text-right">Likes</th>
                <th className="px-4 py-3 text-right">Comments</th>
                <th className="px-4 py-3 text-right">Shares</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {loading ? (
                <tr><td colSpan={8} className="px-4 py-12 text-center text-slate-500"><Loader2 className="mr-2 inline h-4 w-4 animate-spin" />Loading saved engagement…</td></tr>
              ) : filteredRows.length === 0 ? (
                <tr><td colSpan={8} className="px-4 py-12 text-center text-slate-500">No matching Reel records.</td></tr>
              ) : filteredRows.map((row) => (
                <tr key={row.key} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                  <td className="max-w-[250px] px-4 py-3">
                    <a href={row.reelUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 truncate font-medium text-indigo-600 hover:underline dark:text-indigo-400">
                      <span title={row.reelUrl}>instagram.com/...</span><ExternalLink className="h-3 w-3 shrink-0" />
                    </a>
                  </td>
                  <td className="px-4 py-3 whitespace-nowrap">@{row.username || '—'}</td>
                  <td className="px-4 py-3 text-right whitespace-nowrap">{displayDate(row.publishedAt)}</td>
                  <td className="px-4 py-3 text-right tabular-nums">{displayNumber(row.followers)}</td>
                  <td className="px-4 py-3 text-right tabular-nums">{displayNumber(row.views)}</td>
                  <td className="px-4 py-3 text-right tabular-nums">{displayNumber(row.likes)}</td>
                  <td className="px-4 py-3 text-right tabular-nums">{displayNumber(row.comments)}</td>
                  <td className="px-4 py-3 text-right tabular-nums">{displayNumber(row.shares)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      <p className="text-xs text-slate-500 dark:text-slate-400">Unavailable metrics are shown as —. Share counts appear only when present in the saved extraction data.</p>
    </div>
  );
}
