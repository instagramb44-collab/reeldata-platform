import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  BadgeCheck,
  BarChart3,
  CheckCircle2,
  Clock,
  Copy,
  ExternalLink,
  Eye,
  Film,
  Heart,
  History,
  Loader2,
  MessageCircle,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  TrendingUp,
  Users,
} from 'lucide-react';
import { StatusBadge } from '../components/StatusBadge';
import { useAuth } from '../context/AuthContext';
import {
  analyzeCompetitorProfile,
  CompetitorAnalysisError,
  fetchCompetitorAnalysisById,
  fetchCompetitorAnalysisHistory,
  getCompetitorStatusBadgeLabel,
  isTerminalCompetitorStatus,
  parseCompetitorTargetInput,
} from '../services/competitorAnalysisService';
import { formatCompactNumber, formatShortDate } from '../services/reelDataService';
import { validateInstagramProfileUrl } from '../services/reelProfileService';
import type {
  CompetitorAnalysisRecord,
  CompetitorAnalysisStatus,
  CompetitorReelItem,
  ToastMessage,
} from '../types/reeldata';

interface CompetitorAnalysisPageProps {
  onAddToast: (toast: Omit<ToastMessage, 'id'>) => void;
}

type HistoryFilter = 'all' | CompetitorAnalysisStatus;
type ReelSortKey = 'latest' | 'views' | 'likes' | 'comments';

const HISTORY_ERROR_FALLBACK =
  'Unable to load competitor analysis history. Please try again.';
const ANALYSIS_ERROR_FALLBACK =
  'Unable to analyze competitor profile. Please try again.';

function formatMetricNumber(value: number | null): string {
  if (value === null || Number.isNaN(value)) return '—';
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (value >= 10_000) {
    return `${(value / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
  }
  return formatCompactNumber(value);
}

function formatDuration(seconds: number | null): string | null {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) {
    return null;
  }
  const rounded = Math.round(seconds);
  const mins = Math.floor(rounded / 60);
  const secs = rounded % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function getInitials(nameOrUsername: string): string {
  const cleaned = nameOrUsername.replace(/^@+/, '').trim();
  if (!cleaned) return 'IG';
  const parts = cleaned.split(/[\s._-]+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  return cleaned.slice(0, 2).toUpperCase();
}

function ReelThumbnail({
  reel,
}: {
  reel: CompetitorReelItem;
}) {
  const [imgError, setImgError] = useState(false);
  const durationLabel = formatDuration(reel.durationSeconds);

  useEffect(() => {
    setImgError(false);
  }, [reel.thumbnailUrl]);

  return (
    <div className="relative aspect-[4/3] w-full overflow-hidden rounded-xl bg-slate-100 dark:bg-slate-800/80 border border-slate-200/70 dark:border-slate-700/60">
      {reel.thumbnailUrl && !imgError ? (
        <img
          src={reel.thumbnailUrl}
          alt={reel.caption ? `Reel ${reel.shortcode}: ${reel.caption.slice(0, 60)}` : `Instagram Reel ${reel.shortcode}`}
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setImgError(true)}
          className="w-full h-full object-cover transition-transform duration-300 group-hover:scale-[1.02]"
        />
      ) : (
        <div className="w-full h-full flex flex-col items-center justify-center gap-1.5 text-slate-400 dark:text-slate-500 bg-gradient-to-br from-slate-100 to-slate-200/70 dark:from-slate-800 dark:to-slate-900">
          <Film className="w-7 h-7" aria-hidden="true" />
          <span className="text-[11px] font-mono">No preview</span>
        </div>
      )}

      {durationLabel && (
        <span className="absolute bottom-2 right-2 px-1.5 py-0.5 rounded-md bg-slate-950/75 text-white font-mono text-[11px] font-medium tabular-nums backdrop-blur-xs">
          {durationLabel}
        </span>
      )}
    </div>
  );
}

export function CompetitorAnalysisPage({
  onAddToast,
}: CompetitorAnalysisPageProps) {
  const { isAuthenticated, user } = useAuth();
  const currentUserId = user?.id ?? null;

  const [targetInput, setTargetInput] = useState('');
  const [analyzing, setAnalyzing] = useState(false);
  const [analysisStatusMessage, setAnalysisStatusMessage] = useState<string | null>(
    null
  );
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  const [selectedAnalysis, setSelectedAnalysis] =
    useState<CompetitorAnalysisRecord | null>(null);
  const [loadingDetailId, setLoadingDetailId] = useState<string | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);

  const [historyItems, setHistoryItems] = useState<CompetitorAnalysisRecord[]>([]);
  const [historyLoading, setHistoryLoading] = useState<boolean>(true);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [historyFilter, setHistoryFilter] = useState<HistoryFilter>('all');
  const [historySearch, setHistorySearch] = useState('');

  const [reelSort, setReelSort] = useState<ReelSortKey>('latest');
  const [avatarError, setAvatarError] = useState(false);

  const currentUserIdRef = useRef<string | null>(currentUserId);
  const analyzeInFlightRef = useRef(false);
  const analyzeAbortRef = useRef<AbortController | null>(null);
  const historyAbortRef = useRef<AbortController | null>(null);
  const detailAbortRef = useRef<AbortController | null>(null);
  const resultsSectionRef = useRef<HTMLElement | null>(null);
  const prevUserIdRef = useRef<string | null>(currentUserId);

  currentUserIdRef.current = currentUserId;

  useEffect(() => {
    setAvatarError(false);
  }, [selectedAnalysis?.id, selectedAnalysis?.profile?.avatarUrl]);

  // Reset all state when authenticated user changes or signs out to prevent cross-user leakage
  useEffect(() => {
    if (prevUserIdRef.current !== currentUserId) {
      prevUserIdRef.current = currentUserId;
      analyzeAbortRef.current?.abort();
      historyAbortRef.current?.abort();
      detailAbortRef.current?.abort();
      analyzeInFlightRef.current = false;
      setTargetInput('');
      setAnalyzing(false);
      setAnalysisStatusMessage(null);
      setAnalysisError(null);
      setSelectedAnalysis(null);
      setLoadingDetailId(null);
      setDetailError(null);
      setHistoryItems([]);
      setHistoryError(null);
      setHistoryFilter('all');
      setHistorySearch('');
    }
  }, [currentUserId]);

  useEffect(() => {
    return () => {
      analyzeAbortRef.current?.abort();
      historyAbortRef.current?.abort();
      detailAbortRef.current?.abort();
      analyzeInFlightRef.current = false;
    };
  }, []);

  const parsedTargetPreview = useMemo(() => {
    if (!targetInput.trim()) return null;
    return parseCompetitorTargetInput(targetInput);
  }, [targetInput]);

  const loadHistory = useCallback(async () => {
    if (!isAuthenticated || !currentUserId) {
      setHistoryItems([]);
      setHistoryLoading(false);
      setHistoryError(null);
      return;
    }

    historyAbortRef.current?.abort();
    const controller = new AbortController();
    historyAbortRef.current = controller;

    setHistoryLoading(true);
    setHistoryError(null);

    try {
      const items = await fetchCompetitorAnalysisHistory(50, {
        signal: controller.signal,
        expectedUserId: currentUserId,
      });

      if (
        controller.signal.aborted ||
        currentUserIdRef.current !== currentUserId
      ) {
        return;
      }

      setHistoryItems(items);
      setSelectedAnalysis((prev) => {
        if (!prev) {
          return items.length > 0 ? items[0] : null;
        }
        const refreshedMatch = items.find((item) => item.id === prev.id);
        if (!refreshedMatch) {
          return prev;
        }
        // Keep richer reels array if list summary omitted reels
        if (refreshedMatch.reels.length === 0 && prev.reels.length > 0) {
          return {
            ...refreshedMatch,
            reels: prev.reels,
            profile: refreshedMatch.profile ?? prev.profile,
          };
        }
        return refreshedMatch;
      });
    } catch (err) {
      if (
        controller.signal.aborted ||
        (err instanceof Error && err.name === 'AbortError')
      ) {
        return;
      }

      const msg =
        err instanceof CompetitorAnalysisError
          ? err.message
          : HISTORY_ERROR_FALLBACK;
      setHistoryError(msg);
    } finally {
      if (historyAbortRef.current === controller) {
        historyAbortRef.current = null;
      }
      if (!controller.signal.aborted) {
        setHistoryLoading(false);
      }
    }
  }, [isAuthenticated, currentUserId]);

  useEffect(() => {
    void loadHistory();
    return () => {
      historyAbortRef.current?.abort();
      historyAbortRef.current = null;
    };
  }, [loadHistory]);

  const handleSelectHistoryItem = async (
    item: CompetitorAnalysisRecord,
    options?: { scrollToResults?: boolean; forceRefresh?: boolean }
  ) => {
    if (!isAuthenticated || !currentUserId) return;

    setSelectedAnalysis(item);
    setDetailError(null);
    setAnalysisError(null);

    if (options?.scrollToResults) {
      resultsSectionRef.current?.scrollIntoView({
        behavior: 'smooth',
        block: 'start',
      });
    }

    const shouldFetchDetails =
      options?.forceRefresh ||
      !isTerminalCompetitorStatus(item.status) ||
      (item.status !== 'failed' && item.reels.length === 0 && item.reelsCount > 0);

    if (!shouldFetchDetails) {
      return;
    }

    detailAbortRef.current?.abort();
    const controller = new AbortController();
    detailAbortRef.current = controller;
    setLoadingDetailId(item.id);

    try {
      const detailed = await fetchCompetitorAnalysisById(item.id, {
        signal: controller.signal,
        expectedUserId: currentUserId,
      });

      if (
        controller.signal.aborted ||
        currentUserIdRef.current !== currentUserId
      ) {
        return;
      }

      setSelectedAnalysis(detailed);
      setHistoryItems((prev) =>
        prev.map((entry) => (entry.id === detailed.id ? detailed : entry))
      );
    } catch (err) {
      if (
        controller.signal.aborted ||
        (err instanceof Error && err.name === 'AbortError')
      ) {
        return;
      }

      const msg =
        err instanceof CompetitorAnalysisError
          ? err.message
          : 'Unable to load full details for this analysis.';
      setDetailError(msg);
    } finally {
      if (detailAbortRef.current === controller) {
        detailAbortRef.current = null;
      }
      if (!controller.signal.aborted) {
        setLoadingDetailId(null);
      }
    }
  };

  const handleAnalyzeSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (analyzeInFlightRef.current || analyzing) {
      return;
    }

    if (!isAuthenticated || !currentUserId) {
      onAddToast({
        type: 'error',
        title: 'Authentication required',
        message: 'Sign in before running competitor analysis.',
      });
      return;
    }

    const parsed = parseCompetitorTargetInput(targetInput);
    if (!parsed.valid || !parsed.username || !parsed.profileUrl) {
      setAnalysisError(
        parsed.errorMessage ||
          'Please enter a valid Instagram username or profile URL.'
      );
      return;
    }

    analyzeInFlightRef.current = true;
    setAnalyzing(true);
    setAnalysisError(null);
    setDetailError(null);
    setAnalysisStatusMessage(`Submitting @${parsed.username} for analysis...`);

    const controller = new AbortController();
    analyzeAbortRef.current = controller;

    try {
      const result = await analyzeCompetitorProfile(targetInput, {
        signal: controller.signal,
        expectedUserId: currentUserId,
        onStatusChange: (statusText, intermediateRecord) => {
          if (controller.signal.aborted) return;
          setAnalysisStatusMessage(statusText);
          if (intermediateRecord) {
            setSelectedAnalysis(intermediateRecord);
            setHistoryItems((prev) => {
              const exists = prev.some((item) => item.id === intermediateRecord.id);
              return exists
                ? prev.map((item) =>
                    item.id === intermediateRecord.id ? intermediateRecord : item
                  )
                : [intermediateRecord, ...prev];
            });
          }
        },
      });

      if (
        controller.signal.aborted ||
        currentUserIdRef.current !== currentUserId
      ) {
        return;
      }

      setSelectedAnalysis(result);
      setHistoryItems((prev) => {
        const filtered = prev.filter((item) => item.id !== result.id);
        return [result, ...filtered];
      });

      if (result.status === 'completed') {
        onAddToast({
          type: 'success',
          title: `Analysis completed for @${result.targetUsername}`,
          message: `Loaded ${result.reels.length} ${
            result.reels.length === 1 ? 'Reel' : 'Reels'
          } and profile metrics.`,
        });
      } else if (result.status === 'partially_completed') {
        onAddToast({
          type: 'warning',
          title: `Partial results for @${result.targetUsername}`,
          message:
            result.warningMessage ||
            'Some Reels or profile metrics could not be extracted.',
        });
      } else if (result.status === 'failed') {
        onAddToast({
          type: 'error',
          title: `Analysis failed for @${result.targetUsername}`,
          message:
            result.errorMessage || 'Unable to extract competitor profile data.',
        });
      }

      // Sync authoritative history list in background
      void loadHistory();
    } catch (err) {
      if (
        controller.signal.aborted ||
        (err instanceof Error && err.name === 'AbortError')
      ) {
        return;
      }

      const message =
        err instanceof CompetitorAnalysisError
          ? err.message
          : ANALYSIS_ERROR_FALLBACK;
      setAnalysisError(message);

      if (err instanceof CompetitorAnalysisError && err.code === 'analysis_timeout') {
        void loadHistory();
      }

      onAddToast({
        type: 'error',
        title: 'Competitor analysis error',
        message,
      });
    } finally {
      if (analyzeAbortRef.current === controller) {
        analyzeAbortRef.current = null;
      }
      analyzeInFlightRef.current = false;
      setAnalyzing(false);
      setAnalysisStatusMessage(null);
    }
  };

  const handleClearInput = () => {
    if (analyzing) return;
    setTargetInput('');
    setAnalysisError(null);
  };

  const handleCopyText = async (value: string, label: string) => {
    try {
      await navigator.clipboard.writeText(value);
      onAddToast({
        type: 'info',
        title: `Copied ${label}`,
        message: value,
      });
    } catch {
      // Clipboard API fallback ignored safely
    }
  };

  const sortedReels = useMemo(() => {
    if (!selectedAnalysis) return [];
    const list = [...selectedAnalysis.reels];
    switch (reelSort) {
      case 'views':
        return list.sort((a, b) => (b.views ?? -1) - (a.views ?? -1));
      case 'likes':
        return list.sort((a, b) => (b.likes ?? -1) - (a.likes ?? -1));
      case 'comments':
        return list.sort((a, b) => (b.comments ?? -1) - (a.comments ?? -1));
      case 'latest':
      default:
        return list.sort((a, b) => {
          const tA = a.publishedAt ? Date.parse(a.publishedAt) || 0 : 0;
          const tB = b.publishedAt ? Date.parse(b.publishedAt) || 0 : 0;
          return tB - tA;
        });
    }
  }, [selectedAnalysis, reelSort]);

  const statusCounts = useMemo(() => {
    const counts: Record<HistoryFilter, number> = {
      all: historyItems.length,
      queued: 0,
      processing: 0,
      completed: 0,
      partially_completed: 0,
      failed: 0,
    };
    for (const item of historyItems) {
      counts[item.status] += 1;
    }
    return counts;
  }, [historyItems]);

  const filteredHistory = useMemo(() => {
    const q = historySearch.trim().toLowerCase();
    return historyItems.filter((item) => {
      const matchesStatus =
        historyFilter === 'all' || item.status === historyFilter;
      const matchesQuery =
        !q ||
        item.targetUsername.toLowerCase().includes(q) ||
        (item.profile?.fullName?.toLowerCase().includes(q) ?? false) ||
        item.targetProfileUrl.toLowerCase().includes(q);
      return matchesStatus && matchesQuery;
    });
  }, [historyItems, historyFilter, historySearch]);

  const activeProfile = selectedAnalysis?.profile ?? null;
  const safeSelectedProfileUrl = selectedAnalysis
    ? validateInstagramProfileUrl(
        activeProfile?.profileUrl || selectedAnalysis.targetProfileUrl
      )
    : null;

  const statCards = useMemo(() => {
    if (!selectedAnalysis) return [];
    const p = selectedAnalysis.profile;
    return [
      {
        label: 'Followers',
        value: formatMetricNumber(p?.followersCount ?? null),
        subtext:
          p?.followingCount !== null && p?.followingCount !== undefined
            ? `Following ${formatMetricNumber(p.followingCount)}`
            : 'Audience size',
        icon: Users,
        accent:
          'text-indigo-600 dark:text-indigo-400 bg-indigo-50 dark:bg-indigo-950/60',
      },
      {
        label: 'Reels Analyzed',
        value: formatCompactNumber(
          p?.reelsCount ?? selectedAnalysis.reels.length
        ),
        subtext:
          p?.postsCount !== null && p?.postsCount !== undefined
            ? `${formatMetricNumber(p.postsCount)} total profile posts`
            : 'Extracted Reels sample',
        icon: Film,
        accent:
          'text-violet-600 dark:text-violet-400 bg-violet-50 dark:bg-violet-950/60',
      },
      {
        label: 'Total / Avg Views',
        value: formatMetricNumber(p?.totalViews ?? null),
        subtext:
          p?.avgViews !== null && p?.avgViews !== undefined
            ? `Avg ${formatMetricNumber(p.avgViews)} views / Reel`
            : 'Across analyzed Reels',
        icon: Eye,
        accent:
          'text-emerald-600 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-950/60',
      },
      {
        label: 'Avg Engagement',
        value:
          p?.engagementRate !== null && p?.engagementRate !== undefined
            ? `${p.engagementRate}%`
            : formatMetricNumber(p?.avgLikes ?? null),
        subtext:
          p?.avgLikes !== null || p?.avgComments !== null
            ? `${formatMetricNumber(p?.avgLikes ?? null)} avg likes · ${formatMetricNumber(p?.avgComments ?? null)} avg comments`
            : 'Likes & comments per Reel',
        icon: TrendingUp,
        accent:
          'text-amber-600 dark:text-amber-400 bg-amber-50 dark:bg-amber-950/60',
      },
    ];
  }, [selectedAnalysis]);

  if (!isAuthenticated || !currentUserId) {
    return (
      <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200/90 dark:border-slate-800 p-8 text-center space-y-3">
        <div className="w-11 h-11 rounded-2xl bg-rose-50 dark:bg-rose-950/40 text-rose-600 dark:text-rose-400 flex items-center justify-center mx-auto">
          <AlertCircle className="w-5 h-5" />
        </div>
        <h2 className="font-display text-lg font-semibold text-slate-900 dark:text-white">
          Sign in required
        </h2>
        <p className="text-sm text-slate-500 dark:text-slate-400 max-w-md mx-auto">
          Your Competitor Analysis results and history are private to your authenticated ReelData account.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Competitor Input Card */}
      <section
        aria-labelledby="competitor-analysis-heading"
        className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200/90 dark:border-slate-800 p-5 sm:p-6 space-y-5"
      >
        <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
          <div className="space-y-1 max-w-2xl">
            <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
              <span className="font-medium text-indigo-600 dark:text-indigo-400">
                Competitor Intelligence
              </span>
              <span aria-hidden="true">·</span>
              <span>Profile metrics, Reels engagement & private analysis history</span>
            </div>
            <h2
              id="competitor-analysis-heading"
              className="font-display text-xl font-semibold text-slate-900 dark:text-white tracking-tight"
            >
              Competitor Analysis
            </h2>
            <p className="text-sm text-slate-500 dark:text-slate-400">
              Enter an Instagram competitor&apos;s username or profile URL to inspect their account statistics and recent Reels performance.
            </p>
          </div>
        </div>

        <form
          onSubmit={(e) => void handleAnalyzeSubmit(e)}
          className="space-y-3"
          noValidate
        >
          <div className="flex flex-col sm:flex-row gap-3">
            <div className="relative flex-1 min-w-0">
              <Search
                className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none"
                aria-hidden="true"
              />
              <input
                id="competitor-target-input"
                type="text"
                value={targetInput}
                onChange={(e) => {
                  setTargetInput(e.target.value);
                  if (analysisError) setAnalysisError(null);
                }}
                disabled={analyzing}
                placeholder="@competitor or https://www.instagram.com/competitor/"
                aria-label="Instagram username or profile URL"
                autoComplete="off"
                spellCheck={false}
                className="w-full h-11 pl-10 pr-10 text-sm rounded-xl bg-slate-50 dark:bg-slate-950/70 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500 disabled:opacity-60 transition-colors"
              />
              {targetInput && !analyzing && (
                <button
                  type="button"
                  onClick={handleClearInput}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-200/60 dark:hover:bg-slate-800 transition-colors"
                  aria-label="Clear competitor input"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            <button
              type="submit"
              disabled={analyzing || !targetInput.trim()}
              aria-busy={analyzing}
              className="inline-flex items-center justify-center gap-2 h-11 px-5 text-sm font-semibold rounded-xl bg-indigo-600 text-white hover:bg-indigo-700 shadow-sm shadow-indigo-600/20 disabled:opacity-50 disabled:cursor-not-allowed transition-colors whitespace-nowrap shrink-0"
            >
              {analyzing ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Analyzing...</span>
                </>
              ) : (
                <>
                  <BarChart3 className="w-4 h-4" />
                  <span>Analyze</span>
                </>
              )}
            </button>
          </div>

          {parsedTargetPreview && (
            <div className="text-xs flex flex-wrap items-center gap-2">
              {parsedTargetPreview.valid && parsedTargetPreview.username ? (
                <span className="inline-flex items-center gap-1.5 text-emerald-700 dark:text-emerald-400">
                  <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                  <span>
                    Target:{' '}
                    <span className="font-semibold">
                      @{parsedTargetPreview.username}
                    </span>{' '}
                    <span className="font-mono text-slate-500 dark:text-slate-400">
                      ({parsedTargetPreview.profileUrl})
                    </span>
                  </span>
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5 text-amber-700 dark:text-amber-400">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  <span>{parsedTargetPreview.errorMessage}</span>
                </span>
              )}
            </div>
          )}
        </form>

        {analyzing && (
          <div
            role="status"
            aria-live="polite"
            className="rounded-xl bg-indigo-50/70 dark:bg-indigo-950/30 border border-indigo-200/80 dark:border-indigo-900 p-3.5 flex items-center gap-2.5 text-xs font-medium text-indigo-700 dark:text-indigo-300"
          >
            <Loader2 className="w-4 h-4 animate-spin shrink-0 text-indigo-600 dark:text-indigo-400" />
            <span>
              {analysisStatusMessage || 'Running competitor analysis...'}
            </span>
          </div>
        )}

        {analysisError && (
          <div
            role="alert"
            className="rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 p-3.5 flex items-start gap-2.5 text-xs text-rose-700 dark:text-rose-300 leading-relaxed"
          >
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600 dark:text-rose-400" />
            <span>{analysisError}</span>
          </div>
        )}
      </section>

      {/* Selected Analysis Profile & Reels Section */}
      <section
        ref={resultsSectionRef}
        aria-labelledby="competitor-results-heading"
        className="space-y-6"
      >
        {!selectedAnalysis && !analyzing && !historyLoading && (
          <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200/90 dark:border-slate-800 px-6 py-12 text-center space-y-3">
            <div className="w-11 h-11 rounded-2xl bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-400 flex items-center justify-center mx-auto">
              <Sparkles className="w-5 h-5" />
            </div>
            <h3
              id="competitor-results-heading"
              className="font-display text-base font-semibold text-slate-900 dark:text-white"
            >
              No competitor analysis selected
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto leading-relaxed">
              Enter an Instagram username or profile URL above and click Analyze, or select a previous run from your Analysis History below.
            </p>
          </div>
        )}

        {selectedAnalysis && (
          <div className="space-y-6">
            {/* Profile Overview Card */}
            <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200/90 dark:border-slate-800 p-5 sm:p-6 space-y-5">
              <div className="flex flex-col lg:flex-row lg:items-start lg:justify-between gap-4">
                <div className="flex items-start gap-4 min-w-0">
                  {activeProfile?.avatarUrl && !avatarError ? (
                    <img
                      src={activeProfile.avatarUrl}
                      alt={`@${selectedAnalysis.targetUsername}`}
                      referrerPolicy="no-referrer"
                      onError={() => setAvatarError(true)}
                      className="w-14 h-14 sm:w-16 sm:h-16 rounded-2xl object-cover shrink-0 ring-1 ring-slate-200 dark:ring-slate-700 bg-slate-100 dark:bg-slate-800"
                    />
                  ) : (
                    <div
                      aria-hidden="true"
                      className="w-14 h-14 sm:w-16 sm:h-16 rounded-2xl bg-gradient-to-br from-indigo-600 to-violet-600 text-white font-display font-bold text-lg flex items-center justify-center shrink-0 shadow-sm shadow-indigo-600/20"
                    >
                      {getInitials(
                        activeProfile?.fullName || selectedAnalysis.targetUsername
                      )}
                    </div>
                  )}

                  <div className="min-w-0 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3
                        id="competitor-results-heading"
                        className="font-display text-lg sm:text-xl font-bold text-slate-900 dark:text-white truncate"
                      >
                        {activeProfile?.fullName ||
                          `@${selectedAnalysis.targetUsername}`}
                      </h3>
                      {activeProfile?.isVerified && (
                        <BadgeCheck
                          className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0"
                          aria-label="Verified profile"
                        />
                      )}
                      <StatusBadge
                        status={getCompetitorStatusBadgeLabel(
                          selectedAnalysis.status
                        )}
                      />
                    </div>

                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
                      <span className="font-medium text-slate-700 dark:text-slate-300">
                        @{selectedAnalysis.targetUsername}
                      </span>
                      <span className="inline-flex items-center gap-1 tabular-nums">
                        <Clock className="w-3.5 h-3.5 shrink-0" />
                        <span>
                          {formatShortDate(
                            selectedAnalysis.completedAt ||
                              selectedAnalysis.createdAt
                          )}
                        </span>
                      </span>
                    </div>

                    {activeProfile?.bio && (
                      <p className="text-xs sm:text-sm text-slate-600 dark:text-slate-300 leading-relaxed max-w-2xl pt-0.5">
                        {activeProfile.bio}
                      </p>
                    )}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() =>
                      void handleSelectHistoryItem(selectedAnalysis, {
                        forceRefresh: true,
                      })
                    }
                    disabled={loadingDetailId === selectedAnalysis.id}
                    className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 transition-colors whitespace-nowrap"
                  >
                    <RefreshCw
                      className={`w-3.5 h-3.5 ${
                        loadingDetailId === selectedAnalysis.id
                          ? 'animate-spin'
                          : ''
                      }`}
                    />
                    <span>Refresh Details</span>
                  </button>

                  {safeSelectedProfileUrl && (
                    <>
                      <button
                        type="button"
                        onClick={() =>
                          void handleCopyText(
                            safeSelectedProfileUrl,
                            'profile link'
                          )
                        }
                        className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors whitespace-nowrap"
                      >
                        <Copy className="w-3.5 h-3.5" />
                        <span>Copy Profile URL</span>
                      </button>

                      <a
                        href={safeSelectedProfileUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-xl bg-indigo-600 text-white hover:bg-indigo-700 transition-colors whitespace-nowrap"
                      >
                        <span>Open Profile</span>
                        <ExternalLink className="w-3.5 h-3.5" />
                      </a>
                    </>
                  )}
                </div>
              </div>

              {/* Status Feedback Banners for Selected Analysis */}
              {detailError && (
                <div
                  role="alert"
                  className="rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 p-3.5 flex items-start gap-2.5 text-xs text-rose-700 dark:text-rose-300"
                >
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600 dark:text-rose-400" />
                  <span>{detailError}</span>
                </div>
              )}

              {selectedAnalysis.status === 'completed' && (
                <div
                  role="status"
                  className="rounded-xl bg-emerald-50/70 dark:bg-emerald-950/25 border border-emerald-200/80 dark:border-emerald-800/60 p-3.5 flex items-center gap-2.5 text-xs font-medium text-emerald-800 dark:text-emerald-200"
                >
                  <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                  <span>
                    Analysis completed for @{selectedAnalysis.targetUsername} with{' '}
                    {selectedAnalysis.reels.length}{' '}
                    {selectedAnalysis.reels.length === 1 ? 'Reel' : 'Reels'} extracted.
                  </span>
                </div>
              )}

              {selectedAnalysis.status === 'partially_completed' && (
                <div
                  role="status"
                  className="rounded-xl bg-amber-50/80 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/70 p-3.5 flex items-start gap-2.5 text-xs text-amber-800 dark:text-amber-200 leading-relaxed"
                >
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
                  <span>
                    {selectedAnalysis.warningMessage ||
                      selectedAnalysis.errorMessage ||
                      'Analysis partially completed. Available profile metrics and Reels are shown below, though some items could not be retrieved.'}
                  </span>
                </div>
              )}

              {selectedAnalysis.status === 'failed' && (
                <div
                  role="alert"
                  className="rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 p-3.5 flex items-start gap-2.5 text-xs text-rose-700 dark:text-rose-300 leading-relaxed"
                >
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600 dark:text-rose-400" />
                  <span>
                    {selectedAnalysis.errorMessage ||
                      'Competitor analysis failed. Verify your Instagram connection or try analyzing this profile again.'}
                  </span>
                </div>
              )}

              {(selectedAnalysis.status === 'queued' ||
                selectedAnalysis.status === 'processing') && (
                <div
                  role="status"
                  className="rounded-xl bg-indigo-50/70 dark:bg-indigo-950/30 border border-indigo-200/80 dark:border-indigo-900 p-3.5 flex items-center justify-between gap-3 text-xs text-indigo-700 dark:text-indigo-300"
                >
                  <div className="flex items-center gap-2.5">
                    <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                    <span>
                      {selectedAnalysis.status === 'queued'
                        ? 'This analysis is queued and waiting for an available worker.'
                        : 'Extracting profile statistics and recent Reels...'}
                    </span>
                  </div>
                </div>
              )}

              {/* Profile Statistics Cards */}
              <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
                {statCards.map((card) => {
                  const Icon = card.icon;
                  return (
                    <div
                      key={card.label}
                      className="rounded-xl bg-slate-50/70 dark:bg-slate-950/50 border border-slate-200/80 dark:border-slate-800 p-4 flex flex-col justify-between gap-3"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
                          {card.label}
                        </span>
                        <span
                          className={`w-7 h-7 rounded-lg flex items-center justify-center shrink-0 ${card.accent}`}
                        >
                          <Icon className="w-3.5 h-3.5" aria-hidden="true" />
                        </span>
                      </div>
                      <div>
                        <div className="font-display text-xl sm:text-2xl font-bold text-slate-900 dark:text-white tabular-nums tracking-tight">
                          {card.value}
                        </div>
                        <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                          {card.subtext}
                        </p>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Reels List with Thumbnails & Engagement Metrics */}
            <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200/90 dark:border-slate-800 p-5 sm:p-6 space-y-5">
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2.5">
                  <h3 className="font-display text-lg font-semibold text-slate-900 dark:text-white">
                    Extracted Reels
                  </h3>
                  <span className="inline-flex items-center px-2.5 py-0.5 rounded-lg text-xs font-mono font-medium tabular-nums bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                    {selectedAnalysis.reels.length}{' '}
                    {selectedAnalysis.reels.length === 1 ? 'reel' : 'reels'}
                  </span>
                </div>

                {selectedAnalysis.reels.length > 1 && (
                  <div className="flex items-center gap-2">
                    <label
                      htmlFor="competitor-reel-sort"
                      className="text-xs text-slate-500 dark:text-slate-400"
                    >
                      Sort by
                    </label>
                    <select
                      id="competitor-reel-sort"
                      value={reelSort}
                      onChange={(e) => setReelSort(e.target.value as ReelSortKey)}
                      className="h-9 px-3 text-xs font-medium rounded-xl bg-slate-50 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 focus:outline-none focus:ring-2 focus:ring-indigo-500/30"
                    >
                      <option value="latest">Newest First</option>
                      <option value="views">Most Views</option>
                      <option value="likes">Most Likes</option>
                      <option value="comments">Most Comments</option>
                    </select>
                  </div>
                )}
              </div>

              {loadingDetailId === selectedAnalysis.id ? (
                <div
                  role="status"
                  className="rounded-xl bg-indigo-50/70 dark:bg-indigo-950/30 border border-indigo-200/80 dark:border-indigo-900 p-6 flex items-center justify-center gap-3 text-sm font-medium text-indigo-700 dark:text-indigo-300"
                >
                  <Loader2 className="w-5 h-5 animate-spin shrink-0" />
                  <span>Loading Reels details...</span>
                </div>
              ) : sortedReels.length === 0 ? (
                <div className="rounded-xl bg-slate-50/70 dark:bg-slate-950/40 border border-slate-200/80 dark:border-slate-800 px-6 py-10 text-center space-y-2">
                  <div className="w-10 h-10 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-400 flex items-center justify-center mx-auto">
                    <Film className="w-5 h-5" />
                  </div>
                  <p className="text-sm font-semibold text-slate-900 dark:text-white">
                    {selectedAnalysis.status === 'queued' ||
                    selectedAnalysis.status === 'processing'
                      ? 'Reels are still being extracted'
                      : 'No Reels available for this analysis'}
                  </p>
                  <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
                    {selectedAnalysis.status === 'queued' ||
                    selectedAnalysis.status === 'processing'
                      ? 'Click Refresh Details above once processing completes to view extracted Reels.'
                      : 'This competitor profile either had no public Reels in the analyzed window or extraction was incomplete.'}
                  </p>
                </div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-4">
                  {sortedReels.map((reel) => {
                    const safeReelHref = validateInstagramProfileUrl(
                      reel.reelUrl
                    );
                    return (
                      <article
                        key={reel.id}
                        className="group rounded-xl bg-slate-50/60 dark:bg-slate-950/40 border border-slate-200/80 dark:border-slate-800 p-3.5 flex flex-col justify-between gap-3 hover:border-indigo-300 dark:hover:border-indigo-700/70 transition-colors"
                      >
                        <div className="space-y-3">
                          <ReelThumbnail reel={reel} />

                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono text-xs font-semibold text-indigo-600 dark:text-indigo-400 truncate">
                              {reel.shortcode}
                            </span>
                            {reel.publishedAt && (
                              <span className="text-[11px] text-slate-400 dark:text-slate-500 tabular-nums shrink-0">
                                {formatShortDate(reel.publishedAt)}
                              </span>
                            )}
                          </div>

                          <p className="text-xs text-slate-600 dark:text-slate-300 line-clamp-2 leading-relaxed min-h-[2.25rem]">
                            {reel.caption || 'No caption available.'}
                          </p>
                        </div>

                        <div className="space-y-3 pt-2 border-t border-slate-200/70 dark:border-slate-800">
                          {/* Engagement Metrics */}
                          <div className="grid grid-cols-3 gap-2 text-xs">
                            <div className="rounded-lg bg-white dark:bg-slate-900 border border-slate-200/70 dark:border-slate-800 px-2.5 py-2">
                              <div className="flex items-center gap-1 text-[11px] text-slate-400 dark:text-slate-500">
                                <Eye className="w-3 h-3 shrink-0" />
                                <span>Views</span>
                              </div>
                              <div className="mt-0.5 font-mono font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                                {formatMetricNumber(reel.views)}
                              </div>
                            </div>

                            <div className="rounded-lg bg-white dark:bg-slate-900 border border-slate-200/70 dark:border-slate-800 px-2.5 py-2">
                              <div className="flex items-center gap-1 text-[11px] text-slate-400 dark:text-slate-500">
                                <Heart className="w-3 h-3 shrink-0" />
                                <span>Likes</span>
                              </div>
                              <div className="mt-0.5 font-mono font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                                {formatMetricNumber(reel.likes)}
                              </div>
                            </div>

                            <div className="rounded-lg bg-white dark:bg-slate-900 border border-slate-200/70 dark:border-slate-800 px-2.5 py-2">
                              <div className="flex items-center gap-1 text-[11px] text-slate-400 dark:text-slate-500">
                                <MessageCircle className="w-3 h-3 shrink-0" />
                                <span>Comments</span>
                              </div>
                              <div className="mt-0.5 font-mono font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                                {formatMetricNumber(reel.comments)}
                              </div>
                            </div>
                          </div>

                          {/* Reel Actions */}
                          <div className="flex items-center justify-between gap-2">
                            {safeReelHref ? (
                              <>
                                <button
                                  type="button"
                                  onClick={() =>
                                    void handleCopyText(safeReelHref, 'Reel URL')
                                  }
                                  className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-600 dark:text-slate-300 hover:text-indigo-600 dark:hover:text-indigo-400 transition-colors"
                                >
                                  <Copy className="w-3 h-3" />
                                  <span>Copy link</span>
                                </button>
                                <a
                                  href={safeReelHref}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="inline-flex items-center gap-1 text-[11px] font-semibold text-indigo-600 dark:text-indigo-400 hover:underline"
                                >
                                  <span>Watch Reel</span>
                                  <ExternalLink className="w-3 h-3" />
                                </a>
                              </>
                            ) : (
                              <span className="text-[11px] text-slate-400">
                                URL unavailable
                              </span>
                            )}
                          </div>
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}
      </section>

      {/* Analysis History Section */}
      <section
        aria-labelledby="competitor-history-heading"
        className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200/90 dark:border-slate-800 p-5 sm:p-6 space-y-5"
      >
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1 max-w-2xl">
            <div className="flex flex-wrap items-center gap-2.5">
              <h2
                id="competitor-history-heading"
                className="font-display text-lg sm:text-xl font-semibold text-slate-900 dark:text-white tracking-tight"
              >
                Analysis History
              </h2>
              {!historyLoading && !historyError && (
                <span className="inline-flex items-center px-2.5 py-0.5 rounded-lg text-xs font-mono font-medium tabular-nums bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                  {historyItems.length}{' '}
                  {historyItems.length === 1 ? 'analysis' : 'analyses'}
                </span>
              )}
            </div>
            <p className="text-sm text-slate-500 dark:text-slate-400">
              Your saved competitor analysis runs. Select any record to inspect its profile metrics and extracted Reels.
            </p>
          </div>

          <button
            type="button"
            onClick={() => void loadHistory()}
            disabled={historyLoading}
            className="inline-flex items-center gap-2 px-3.5 py-2 text-sm font-medium rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed transition-colors whitespace-nowrap shrink-0"
          >
            <RefreshCw
              className={`w-4 h-4 ${historyLoading ? 'animate-spin' : ''}`}
            />
            <span>Refresh</span>
          </button>
        </div>

        {/* History Filters & Search */}
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3 pt-2 border-t border-slate-100 dark:border-slate-800">
          <div className="flex items-center gap-1 p-1 rounded-xl bg-slate-100 dark:bg-slate-800/80 overflow-x-auto max-w-full">
            {(
              [
                { id: 'all', label: 'All' },
                { id: 'queued', label: 'Queued' },
                { id: 'processing', label: 'Processing' },
                { id: 'completed', label: 'Completed' },
                { id: 'partially_completed', label: 'Partially Completed' },
                { id: 'failed', label: 'Failed' },
              ] as const
            ).map((filterOption) => (
              <button
                key={filterOption.id}
                type="button"
                onClick={() => setHistoryFilter(filterOption.id)}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap tabular-nums shrink-0 ${
                  historyFilter === filterOption.id
                    ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                {filterOption.label} ({statusCounts[filterOption.id]})
              </button>
            ))}
          </div>

          <div className="relative w-full lg:w-64">
            <Search
              className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
              aria-hidden="true"
            />
            <input
              type="search"
              value={historySearch}
              onChange={(e) => setHistorySearch(e.target.value)}
              placeholder="Filter history by @username..."
              aria-label="Filter analysis history"
              className="w-full h-9 pl-9 pr-3 text-sm rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500"
            />
          </div>
        </div>

        {/* History States */}
        {historyLoading && (
          <div
            role="status"
            aria-live="polite"
            className="rounded-xl bg-indigo-50/70 dark:bg-indigo-950/30 border border-indigo-200/80 dark:border-indigo-900 p-6 flex items-center justify-center gap-3 text-sm font-medium text-indigo-700 dark:text-indigo-300"
          >
            <Loader2 className="w-5 h-5 animate-spin shrink-0 text-indigo-600 dark:text-indigo-400" />
            <span>Loading analysis history...</span>
          </div>
        )}

        {!historyLoading && historyError && (
          <div
            role="alert"
            className="rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 text-sm text-rose-700 dark:text-rose-300"
          >
            <div className="flex items-start gap-2.5">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600 dark:text-rose-400" />
              <span>{historyError}</span>
            </div>
            <button
              type="button"
              onClick={() => void loadHistory()}
              className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-rose-600 text-white hover:bg-rose-700 transition-colors whitespace-nowrap shrink-0 self-start sm:self-auto"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>Try Again</span>
            </button>
          </div>
        )}

        {!historyLoading && !historyError && historyItems.length === 0 && (
          <div className="rounded-xl bg-slate-50/70 dark:bg-slate-950/40 border border-slate-200/80 dark:border-slate-800 px-6 py-10 text-center space-y-2">
            <div className="w-10 h-10 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 flex items-center justify-center mx-auto">
              <History className="w-5 h-5" />
            </div>
            <p className="text-sm font-semibold text-slate-900 dark:text-white">
              No competitor analyses yet
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
              Run your first competitor analysis above to track follower counts, Reel views, and engagement trends over time.
            </p>
          </div>
        )}

        {!historyLoading &&
          !historyError &&
          historyItems.length > 0 &&
          filteredHistory.length === 0 && (
            <div className="rounded-xl bg-slate-50/70 dark:bg-slate-950/40 border border-slate-200/80 dark:border-slate-800 px-6 py-8 text-center space-y-2">
              <p className="text-sm font-semibold text-slate-900 dark:text-white">
                No matching analyses
              </p>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Try clearing the status filter or search query.
              </p>
              <button
                type="button"
                onClick={() => {
                  setHistoryFilter('all');
                  setHistorySearch('');
                }}
                className="px-3.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
              >
                Reset Filters
              </button>
            </div>
          )}

        {!historyLoading && !historyError && filteredHistory.length > 0 && (
          <div className="space-y-3">
            {filteredHistory.map((item) => {
              const isSelected = selectedAnalysis?.id === item.id;
              const badgeStatus = getCompetitorStatusBadgeLabel(item.status);
              const followersText =
                item.profile?.followersCount !== null &&
                item.profile?.followersCount !== undefined
                  ? `${formatMetricNumber(item.profile.followersCount)} followers`
                  : null;
              const reelsText =
                item.reelsCount > 0 || item.reels.length > 0
                  ? `${item.reels.length || item.reelsCount} ${
                      (item.reels.length || item.reelsCount) === 1
                        ? 'Reel'
                        : 'Reels'
                    }`
                  : null;
              const viewsText =
                item.profile?.totalViews !== null &&
                item.profile?.totalViews !== undefined
                  ? `${formatMetricNumber(item.profile.totalViews)} total views`
                  : null;

              const summaryLine = [followersText, reelsText, viewsText]
                .filter(Boolean)
                .join(' · ');

              return (
                <article
                  key={item.id}
                  className={`rounded-xl border p-4 transition-colors ${
                    isSelected
                      ? 'bg-indigo-50/50 dark:bg-indigo-950/25 border-indigo-300 dark:border-indigo-700 ring-1 ring-indigo-500/30'
                      : 'bg-slate-50/60 dark:bg-slate-950/40 border-slate-200/80 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700'
                  }`}
                >
                  <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                    <div className="min-w-0 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2.5">
                        <span className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                          @{item.targetUsername}
                        </span>
                        {item.profile?.fullName && (
                          <span className="text-xs text-slate-500 dark:text-slate-400 truncate">
                            {item.profile.fullName}
                          </span>
                        )}
                        <StatusBadge status={badgeStatus} />
                      </div>

                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
                        <span className="inline-flex items-center gap-1 tabular-nums">
                          <Clock className="w-3.5 h-3.5 shrink-0" />
                          <span>{formatShortDate(item.createdAt)}</span>
                        </span>
                        {summaryLine && (
                          <span className="font-mono text-[11px] text-slate-600 dark:text-slate-300 tabular-nums">
                            {summaryLine}
                          </span>
                        )}
                      </div>

                      {item.status === 'failed' && item.errorMessage && (
                        <p className="text-xs text-rose-600 dark:text-rose-400 leading-relaxed">
                          {item.errorMessage}
                        </p>
                      )}

                      {item.status === 'partially_completed' &&
                        (item.warningMessage || item.errorMessage) && (
                          <p className="text-xs text-amber-700 dark:text-amber-300 leading-relaxed">
                            {item.warningMessage || item.errorMessage}
                          </p>
                        )}
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() =>
                          void handleSelectHistoryItem(item, {
                            scrollToResults: true,
                          })
                        }
                        aria-pressed={isSelected}
                        className={`inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-xl transition-colors whitespace-nowrap ${
                          isSelected
                            ? 'bg-indigo-600 text-white hover:bg-indigo-700'
                            : 'border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800'
                        }`}
                      >
                        {isSelected ? 'Selected' : 'View Results'}
                      </button>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
