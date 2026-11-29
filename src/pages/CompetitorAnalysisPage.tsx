import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle, BadgeCheck, CalendarClock, Clock3, ExternalLink,
  Eye, Heart, MessageCircle, RefreshCw, Search, ShieldAlert, Users, Video,
} from 'lucide-react';
import { formatShortDate } from '../services/reelDataService';
import {
  analyzeCompetitor,
  CompetitorAnalysisApiError,
  fetchCompetitorAnalysisHistory,
} from '../services/competitorAnalysisService';
import type { CompetitorAnalysisHistoryItem, CompetitorProfile } from '../types/competitorAnalysis';

interface CompetitorAnalysisPageProps {
  onAddToast: (toast: { type: 'success' | 'error' | 'info' | 'warning'; title: string; message?: string }) => void;
}

function compact(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(value);
}

function validInstagramUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && ['instagram.com', 'www.instagram.com'].includes(url.hostname)
      ? url.toString()
      : null;
  } catch {
    return null;
  }
}

function validInstagramMediaUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    const allowed = host === 'cdninstagram.com' || host.endsWith('.cdninstagram.com') ||
      host === 'fbcdn.net' || host.endsWith('.fbcdn.net');
    return url.protocol === 'https:' && allowed ? url.toString() : null;
  } catch {
    return null;
  }
}

function StatusPill({ status }: { status: string }) {
  const styles: Record<string, string> = {
    completed: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300',
    processing: 'bg-indigo-50 text-indigo-700 dark:bg-indigo-950/40 dark:text-indigo-300',
    queued: 'bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300',
    failed: 'bg-rose-50 text-rose-700 dark:bg-rose-950/40 dark:text-rose-300',
    partially_completed: 'bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300',
  };
  return <span className={\`inline-flex items-center rounded-full px-2.5 py-1 text-[11px] font-semibold capitalize \${styles[status] || 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'}\`}>{status.replaceAll('_', ' ')}</span>;
}

function MetricCard({ label, value, icon: Icon }: { label: string; value: string; icon: typeof Users }) {
  return (
    <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 min-w-0">
      <div className="flex items-center gap-2 text-xs font-medium text-slate-500 dark:text-slate-400">
        <Icon className="w-4 h-4 text-indigo-500" /> {label}
      </div>
      <div className="mt-2 text-2xl font-semibold tracking-tight text-slate-900 dark:text-white tabular-nums">{value}</div>
    </div>
  );
}

export function CompetitorAnalysisPage({ onAddToast }: CompetitorAnalysisPageProps) {
  const [input, setInput] = useState('');
  const [profile, setProfile] = useState<CompetitorProfile | null>(null);
  const [history, setHistory] = useState<CompetitorAnalysisHistoryItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const [activeHistoryId, setActiveHistoryId] = useState<string | null>(null);

  const loadHistory = useCallback(async (signal?: AbortSignal) => {
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      const items = await fetchCompetitorAnalysisHistory(50, signal);
      if (!signal?.aborted) setHistory(items);
    } catch (err) {
      if (signal?.aborted) return;
      setHistoryError(err instanceof Error ? err.message : 'Unable to load analysis history.');
    } finally {
      if (!signal?.aborted) setHistoryLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadHistory(controller.signal);
    return () => controller.abort();
  }, [loadHistory]);

  const runAnalysis = async (value = input) => {
    const trimmed = value.trim();
    if (!trimmed) {
      setError('Enter an Instagram username or profile URL.');
      return;
    }
    setLoading(true);
    setError(null);
    setProfile(null);
    setActiveHistoryId(null);
    try {
      const result = await analyzeCompetitor(trimmed);
      setProfile(result);
      setInput(result.username);
      setActiveHistoryId(result.analysisId || null);
      onAddToast({ type: 'success', title: 'Competitor analysis complete', message: \`Loaded @\${result.username}.\` });
    } catch (err) {
      const message = err instanceof CompetitorAnalysisApiError
        ? err.message
        : err instanceof Error ? err.message : 'Unable to analyze this Instagram profile.';
      setError(message);
      onAddToast({ type: 'error', title: 'Analysis failed', message });
    } finally {
      setLoading(false);
      void loadHistory();
    }
  };

  const showHistoryItem = (item: CompetitorAnalysisHistoryItem) => {
    setActiveHistoryId(item.id);
    if (item.status === 'completed' && item.profile_data) {
      setProfile({ ...item.profile_data, reels: item.reels_data || [] } as CompetitorProfile);
      setInput(item.target_username);
      setError(null);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } else if (item.status === 'failed') {
      setError(item.error_message || 'This analysis failed. Run it again to retry.');
      setProfile(null);
    } else {
      setInput(item.target_username);
    }
  };

  const filteredHistory = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return q ? history.filter(item => item.target_username.toLowerCase().includes(q) || item.status.includes(q)) : history;
  }, [history, filter]);

  return (
    <div className="space-y-6">
      <section className="rounded-2xl border border-slate-200/90 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 sm:p-6 space-y-5">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <h2 className="font-display text-xl font-semibold tracking-tight text-slate-900 dark:text-white">Competitor Analysis</h2>
            <span className="rounded-lg bg-indigo-50 dark:bg-indigo-950/50 px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-indigo-700 dark:text-indigo-300">Beta</span>
          </div>
          <p className="text-sm text-slate-500 dark:text-slate-400 max-w-3xl">
            Analyze a public Instagram creator profile and review its latest available Reels metrics. Your connected Instagram session is used for data access.
          </p>
        </div>

        <form className="flex flex-col sm:flex-row gap-3" onSubmit={event => { event.preventDefault(); void runAnalysis(); }}>
          <label className="flex-1 min-w-0">
            <span className="sr-only">Instagram username or profile URL</span>
            <div className="relative">
              <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
              <input
                value={input}
                onChange={event => setInput(event.target.value)}
                placeholder="@username or https://www.instagram.com/username/"
                disabled={loading}
                autoComplete="off"
                spellCheck={false}
                className="w-full h-12 pl-10 pr-4 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500 disabled:opacity-60"
              />
            </div>
          </label>
          <button type="submit" disabled={loading || !input.trim()} className="inline-flex h-12 items-center justify-center gap-2 rounded-xl bg-indigo-600 px-5 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors whitespace-nowrap">
            {loading ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Search className="w-4 h-4" />}
            {loading ? 'Analyzing...' : 'Analyze Competitor'}
          </button>
        </form>

        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-slate-500 dark:text-slate-400">
          <span className="inline-flex items-center gap-1.5"><ShieldAlert className="w-3.5 h-3.5" /> Instagram must be connected</span>
          <span className="inline-flex items-center gap-1.5"><Video className="w-3.5 h-3.5" /> Up to 2 latest Reels</span>
          <span className="inline-flex items-center gap-1.5"><CalendarClock className="w-3.5 h-3.5" /> Results saved to your history</span>
        </div>

        {loading && (
          <div role="status" aria-live="polite" className="rounded-xl border border-indigo-200 dark:border-indigo-900 bg-indigo-50/70 dark:bg-indigo-950/30 p-4 flex items-center gap-3 text-sm text-indigo-700 dark:text-indigo-300">
            <RefreshCw className="w-4 h-4 animate-spin shrink-0" />
            <span>Opening the connected Instagram session and collecting profile data. This may take a little while.</span>
          </div>
        )}
        {error && !loading && (
          <div role="alert" className="rounded-xl border border-rose-200 dark:border-rose-900 bg-rose-50 dark:bg-rose-950/30 p-4 flex items-start gap-2.5 text-sm text-rose-700 dark:text-rose-300">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" /><span>{error}</span>
          </div>
        )}
      </section>

      {profile && (
        <section className="rounded-2xl border border-slate-200/90 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 sm:p-6 space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4">
            <div className="flex items-center gap-3 min-w-0">
              {validInstagramMediaUrl(profile.profilePicUrl) ? (
                <img src={profile.profilePicUrl!} alt="" referrerPolicy="no-referrer" className="w-14 h-14 rounded-full object-cover bg-slate-100 dark:bg-slate-800" />
              ) : (
                <div className="w-14 h-14 rounded-full bg-indigo-100 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300 flex items-center justify-center text-lg font-bold">{profile.username.slice(0,1).toUpperCase()}</div>
              )}
              <div className="min-w-0">
                <div className="flex items-center flex-wrap gap-2">
                  <h3 className="text-lg font-semibold text-slate-900 dark:text-white truncate">{profile.fullName || \`@\${profile.username}\`}</h3>
                  {profile.isVerified && <BadgeCheck className="w-4 h-4 text-sky-500" />}
                  {profile.isPrivate && <span className="text-[10px] rounded bg-amber-100 text-amber-800 px-2 py-0.5">Private</span>}
                </div>
                <p className="text-sm text-slate-500 dark:text-slate-400">@{profile.username}</p>
                {validInstagramUrl(profile.profileUrl) && <a href={profile.profileUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 mt-1 text-xs text-indigo-600 dark:text-indigo-400 hover:underline">Open Instagram profile <ExternalLink className="w-3 h-3" /></a>}
              </div>
            </div>
            <div className="text-xs text-slate-400 shrink-0">Analyzed {profile.analyzedAt ? formatShortDate(profile.analyzedAt) : 'previously saved'}</div>
          </div>
          {profile.biography && <p className="text-sm text-slate-600 dark:text-slate-300 whitespace-pre-wrap break-words">{profile.biography}</p>}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <MetricCard label="Followers" value={compact(profile.followerCount)} icon={Users} />
            <MetricCard label="Following" value={compact(profile.followingCount)} icon={Users} />
            <MetricCard label="Posts" value={compact(profile.mediaCount)} icon={Video} />
          </div>

          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h4 className="text-sm font-semibold text-slate-900 dark:text-white">Latest Reels</h4>
              <span className="text-xs text-slate-500 dark:text-slate-400">{profile.reels.length} found</span>
            </div>
            {profile.reels.length === 0 ? (
              <div className="rounded-xl border border-dashed border-slate-300 dark:border-slate-700 p-6 text-center text-sm text-slate-500 dark:text-slate-400">No Reel records were returned by Instagram for this profile.</div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {profile.reels.map(reel => (
                  <article key={reel.shortcode} className="rounded-xl border border-slate-200 dark:border-slate-800 overflow-hidden">
                    {validInstagramMediaUrl(reel.thumbnailUrl) && <img src={reel.thumbnailUrl!} alt="" referrerPolicy="no-referrer" loading="lazy" className="w-full aspect-video object-cover bg-slate-100 dark:bg-slate-800" />}
                    <div className="p-4 space-y-3">
                      <a href={validInstagramUrl(reel.url) || undefined} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-xs font-semibold text-indigo-600 dark:text-indigo-400 hover:underline">Open Reel <ExternalLink className="w-3 h-3" /></a>
                      {reel.caption && <p className="text-xs text-slate-600 dark:text-slate-300 line-clamp-3">{reel.caption}</p>}
                      <div className="grid grid-cols-3 gap-2 text-xs">
                        <div className="flex items-center gap-1.5 text-slate-600 dark:text-slate-300"><Eye className="w-3.5 h-3.5 text-slate-400" />{compact(reel.viewCount)}</div>
                        <div className="flex items-center gap-1.5 text-slate-600 dark:text-slate-300"><Heart className="w-3.5 h-3.5 text-rose-400" />{compact(reel.likeCount)}</div>
                        <div className="flex items-center gap-1.5 text-slate-600 dark:text-slate-300"><MessageCircle className="w-3.5 h-3.5 text-slate-400" />{compact(reel.commentCount)}</div>
                      </div>
                      <div className="text-[11px] text-slate-400">{reel.takenAt ? formatShortDate(reel.takenAt) : 'Date unavailable'}</div>
                    </div>
                  </article>
                ))}
              </div>
            )}
          </div>
        </section>
      )}

      <section className="rounded-2xl border border-slate-200/90 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 sm:p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h3 className="text-base font-semibold text-slate-900 dark:text-white">Analysis History</h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">Only your own saved competitor analyses are shown.</p>
          </div>
          <div className="flex gap-2">
            <div className="relative">
              <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
              <input value={filter} onChange={event => setFilter(event.target.value)} placeholder="Filter username..." className="h-9 w-44 pl-8 pr-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-indigo-500/30" />
            </div>
            <button type="button" onClick={() => void loadHistory()} disabled={historyLoading} className="h-9 w-9 rounded-lg border border-slate-200 dark:border-slate-700 flex items-center justify-center text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50" aria-label="Refresh analysis history"><RefreshCw className={\`w-4 h-4 \${historyLoading ? 'animate-spin' : ''}\`} /></button>
          </div>
        </div>

        {historyLoading && <div className="py-8 text-center text-sm text-slate-500 dark:text-slate-400"><RefreshCw className="inline w-4 h-4 animate-spin mr-2" />Loading your history...</div>}
        {!historyLoading && historyError && <div role="alert" className="rounded-lg bg-rose-50 dark:bg-rose-950/30 p-3 text-sm text-rose-700 dark:text-rose-300">{historyError}</div>}
        {!historyLoading && !historyError && filteredHistory.length === 0 && (
          <div className="rounded-xl border border-dashed border-slate-300 dark:border-slate-700 p-8 text-center">
            <Clock3 className="w-6 h-6 mx-auto text-slate-400" />
            <p className="mt-2 text-sm font-medium text-slate-800 dark:text-slate-200">{history.length ? 'No matching analyses' : 'No analysis history yet'}</p>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">Your completed and failed competitor checks will appear here.</p>
          </div>
        )}
        {!historyLoading && !historyError && filteredHistory.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[620px] text-left text-xs">
              <thead><tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400"><th className="py-3 pr-3 font-medium">Username</th><th className="py-3 pr-3 font-medium">Status</th><th className="py-3 pr-3 font-medium">Date</th><th className="py-3 pr-3 font-medium">Result</th></tr></thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {filteredHistory.map(item => (
                  <tr key={item.id} className={\`cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/50 \${activeHistoryId === item.id ? 'bg-indigo-50/60 dark:bg-indigo-950/20' : ''}\`} onClick={() => showHistoryItem(item)}>
                    <td className="py-3 pr-3 font-semibold text-slate-800 dark:text-slate-200">@{item.target_username}</td>
                    <td className="py-3 pr-3"><StatusPill status={item.status} /></td>
                    <td className="py-3 pr-3 text-slate-500 dark:text-slate-400 whitespace-nowrap">{formatShortDate(item.created_at)}</td>
                    <td className="py-3 pr-3 text-indigo-600 dark:text-indigo-400">{item.status === 'completed' ? 'View result' : item.status === 'failed' ? 'View error' : 'In progress'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
