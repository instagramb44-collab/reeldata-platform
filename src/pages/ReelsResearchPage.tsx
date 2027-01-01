import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  BarChart3,
  ExternalLink,
  Film,
  Loader2,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import {
  CompetitorAnalysisError,
  fetchCompetitorAnalysisHistory,
} from '../services/competitorAnalysisService';
import {
  formatCompactNumber,
  parseInstagramReelUrl,
} from '../services/reelDataService';
import { validateInstagramProfileUrl } from '../services/reelProfileService';
import {
  createPubRunTask,
  fetchPubRunTasks,
  type PubRunTask,
} from '../services/pubRunTaskService';
import {
  createMatrixRunTask,
  fetchMatrixRunTasks,
  type MatrixRunTask,
} from '../services/matrixRunTaskService';
import { fetchMatrixRunHistory, type MatrixRunTaskRecord as LocalMatrixRunTaskRecord } from '../services/matrixRunService';
import type {
  CompetitorAnalysisRecord,
  NavPage,
} from '../types/reeldata';

interface ReelsResearchPageProps {
  onNavigate?: (page: NavPage) => void;
}

interface ReelsResearchRow {
  id: string;
  analysisId: string;
  username: string;
  followersCount: number | null;
  shortcode: string;
  reelUrl: string | null;
  displayUrl: string | null;
  views: number | null;
  publishedAt: string | null;
  publishedAtStatus: 'waiting' | 'processing' | 'completed' | 'failed' | 'unavailable' | null;
  publishedAtError: string | null;
  viewsToFollowersRatio: number | null;
  sortTimestamp: number;
}

type SortKey = 'default' | 'username' | 'followers' | 'views';
type SortDirection = 'asc' | 'desc';
type RankingFilter =
  | 'all'
  | 'lowest-views'
  | 'highest-views'
  | 'views-to-followers-ratio';

const RANKING_FILTER_OPTIONS: ReadonlyArray<{
  id: RankingFilter;
  label: string;
}> = [
  { id: 'all', label: 'Show All' },
  { id: 'lowest-views', label: 'Lowest Views' },
  { id: 'highest-views', label: 'Highest Views' },
  { id: 'views-to-followers-ratio', label: 'Views-to-Followers Ratio' },
];

const HISTORY_ERROR_FALLBACK =
  'Unable to load Competitor Analysis results. Please try again.';

function formatMetricNumber(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return 'Unavailable';
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (value >= 10_000) {
    return `${(value / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
  }
  return formatCompactNumber(value);
}

function formatPublishedDate(value: string | null): string {
  if (!value) return 'Unavailable';
  const trimmed = value.trim();
  if (!trimmed) return 'Unavailable';

  const parsed = new Date(trimmed);
  if (!Number.isFinite(parsed.getTime())) {
    return 'Unavailable';
  }

  return new Intl.DateTimeFormat('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(parsed);
}

function compareNullableNumbers(
  a: number | null,
  b: number | null,
  dir: SortDirection
): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return dir === 'asc' ? a - b : b - a;
}

function flattenCompetitorReels(
  analyses: CompetitorAnalysisRecord[]
): ReelsResearchRow[] {
  const rows: ReelsResearchRow[] = [];

  for (const analysis of analyses) {
    if (!analysis.reels || analysis.reels.length === 0) {
      continue;
    }

    const rawUsername = (
      analysis.profile?.username ||
      analysis.targetUsername ||
      ''
    )
      .replace(/^@+/, '')
      .trim();
    const username = rawUsername || 'unknown';

    const rawFollowers = analysis.profile?.followersCount;
    const followersCount =
      rawFollowers !== undefined &&
      rawFollowers !== null &&
      Number.isFinite(rawFollowers)
        ? rawFollowers
        : null;

    const analysisTs =
      Date.parse(analysis.completedAt || analysis.createdAt) || 0;

    analysis.reels.forEach((reel, index) => {
      const parsedFromUrl = reel.reelUrl
        ? parseInstagramReelUrl(reel.reelUrl)
        : null;
      const urlShortcode =
        parsedFromUrl?.valid && parsedFromUrl.shortcode
          ? parsedFromUrl.shortcode
          : '';

      const rawShortcode = reel.shortcode?.trim() || '';
      const isSyntheticId = /^reel-\d+$/i.test(rawShortcode);
      const shortcode =
        urlShortcode || (!isSyntheticId ? rawShortcode : '') || '';

      // Always send the canonical Reel path expected by the backend validator.
      // Do not use the profile-URL validator here: a Reel URL is not a profile URL.
      const safeReelUrl = shortcode
        ? `https://www.instagram.com/reel/${encodeURIComponent(shortcode)}/`
        : null;

      const displayUrl = safeReelUrl
        ? safeReelUrl
            .replace(/^https?:\/\/(www\.)?/i, '')
            .replace(/\/+$/, '')
        : null;

      const views =
        reel.views !== undefined &&
        reel.views !== null &&
        Number.isFinite(reel.views)
          ? reel.views
          : null;

      const publishedAt =
        typeof reel.publishedAt === 'string' && reel.publishedAt.trim()
          ? reel.publishedAt.trim()
          : null;

      const viewsToFollowersRatio =
        views !== null &&
        followersCount !== null &&
        followersCount > 0
          ? (views / followersCount) * 100
          : null;

      rows.push({
        id: `${analysis.id}::${reel.id || shortcode || index}::${index}`,
        analysisId: analysis.id,
        username,
        followersCount,
        shortcode,
        reelUrl: safeReelUrl,
        displayUrl,
        views,
        publishedAt,
        publishedAtStatus:
          reel.publishedAtStatus === 'waiting' ||
          reel.publishedAtStatus === 'processing' ||
          reel.publishedAtStatus === 'completed' ||
          reel.publishedAtStatus === 'failed' ||
          reel.publishedAtStatus === 'unavailable'
            ? reel.publishedAtStatus
            : null,
        publishedAtError:
          typeof reel.publishedAtError === 'string' ? reel.publishedAtError : null,
        viewsToFollowersRatio,
        sortTimestamp: analysisTs,
      });
    });
  }

  return rows;
}

export function ReelsResearchPage({ onNavigate }: ReelsResearchPageProps) {
  const { isAuthenticated, user } = useAuth();
  const currentUserId = user?.id ?? null;

  const [historyItems, setHistoryItems] = useState<CompetitorAnalysisRecord[]>(
    []
  );
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [rankingFilter, setRankingFilter] = useState<RankingFilter>('all');
  const [sortKey, setSortKey] = useState<SortKey>('default');
  const [sortDir, setSortDir] = useState<SortDirection>('desc');
  const [selectedRowIds, setSelectedRowIds] = useState<Set<string>>(() => new Set());
  const [pubRunTasks, setPubRunTasks] = useState<PubRunTask[]>([]);
  const [queueSubmitting, setQueueSubmitting] = useState(false);
  const [matrixRunTasks, setMatrixRunTasks] = useState<MatrixRunTask[]>([]);
  const [localMatrixRunTasks, setLocalMatrixRunTasks] = useState<LocalMatrixRunTaskRecord[]>([]);
  const [matrixQueueSubmitting, setMatrixQueueSubmitting] = useState(false);
  const queueRunning = pubRunTasks.some((task) => task.status === 'queued' || task.status === 'processing');
  const matrixQueueRunning = matrixRunTasks.some((task) => task.status === 'queued' || task.status === 'processing');
  const anyQueueRunning = queueRunning || matrixQueueRunning;
  const queueProgress = useMemo(() => {
    const activeTasks = pubRunTasks.filter(
      (task) => task.status === 'queued' || task.status === 'processing'
    );
    return activeTasks.reduce(
      (progress, task) => ({
        completed: progress.completed + (Number(task.completed_items) || 0),
        total: progress.total + (Number(task.total_items) || 0),
      }),
      { completed: 0, total: 0 }
    );
  }, [pubRunTasks]);

  const currentUserIdRef = useRef<string | null>(currentUserId);
  const abortRef = useRef<AbortController | null>(null);
  const prevUserIdRef = useRef<string | null>(currentUserId);

  currentUserIdRef.current = currentUserId;

  const enqueuePubRunTask = async (rows: ReelsResearchRow[]) => {
    if (rows.length === 0) return;
    setQueueSubmitting(true);
    try {
      const task = await createPubRunTask(rows.map((row) => ({
        analysisId: row.analysisId,
        shortcode: row.shortcode,
        reelUrl: row.reelUrl || '',
        username: row.username,
      })));
      setPubRunTasks((previous) => [
        task,
        ...previous.filter((existing) => existing.id !== task.id),
      ]);
      setSelectedRowIds(new Set());
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Unable to start the Pub Run task. Please try again.'
      );
    } finally {
      setQueueSubmitting(false);
    }
  };

  const handlePubRun = async (row: ReelsResearchRow) => {
    if (!row.reelUrl || queueRunning || queueSubmitting) return;
    await enqueuePubRunTask([row]);
  };

  const handleBulkPubRun = async () => {
    const rowsToRun = allRows.filter(
      (row) => selectedRowIds.has(row.id) && row.reelUrl
    );
    if (queueRunning || queueSubmitting || rowsToRun.length === 0) return;
    await enqueuePubRunTask(rowsToRun);
  };

  const handleBulkMatrixRun = async () => {
    const rowsToRun = allRows.filter(
      (row) => selectedRowIds.has(row.id) && row.reelUrl
    );
    if (anyQueueRunning || queueSubmitting || matrixQueueSubmitting || rowsToRun.length === 0) return;
    setMatrixQueueSubmitting(true);
    try {
      const task = await createMatrixRunTask(rowsToRun.map((row) => ({
        analysisId: row.analysisId,
        shortcode: row.shortcode,
        reelUrl: row.reelUrl || '',
        username: row.username,
      })));
      setMatrixRunTasks((previous) => [
        task,
        ...previous.filter((existing) => existing.id !== task.id),
      ]);
      setSelectedRowIds(new Set());
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Unable to start Matrix Run. Please try again.'
      );
    } finally {
      setMatrixQueueSubmitting(false);
    }
  };

  const toggleRowSelection = (rowId: string, checked: boolean) => {
    setSelectedRowIds((previous) => {
      const next = new Set(previous);
      if (checked) next.add(rowId);
      else next.delete(rowId);
      return next;
    });
  };

  const handleSelectVisible = (checked: boolean) => {
    setSelectedRowIds((previous) => {
      const next = new Set(previous);
      filteredAndSortedRows.forEach((row) => {
        if (row.reelUrl && checked) next.add(row.id);
        else next.delete(row.id);
      });
      return next;
    });
  };

  useEffect(() => {
    if (prevUserIdRef.current !== currentUserId) {
      prevUserIdRef.current = currentUserId;
      abortRef.current?.abort();
      abortRef.current = null;
      setHistoryItems([]);
      setError(null);
      setSearchQuery('');
      setRankingFilter('all');
      setSortKey('default');
      setSortDir('desc');
      setSelectedRowIds(new Set());
      setPubRunTasks([]);
      setQueueSubmitting(false);
      setMatrixRunTasks([]);
      setLocalMatrixRunTasks([]);
      setMatrixQueueSubmitting(false);
    }
  }, [currentUserId]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  const loadHistory = useCallback(async () => {
    if (!isAuthenticated || !currentUserId) {
      setHistoryItems([]);
      setLoading(false);
      setError(null);
      return;
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setLoading(true);
    setError(null);

    try {
      const items = await fetchCompetitorAnalysisHistory(200, {
        signal: controller.signal,
        expectedUserId: currentUserId,
      });

      if (
        controller.signal.aborted ||
        currentUserIdRef.current !== currentUserId
      ) {
        return;
      }

      // Render the saved history immediately. Missing publication dates are
      // handled by the explicit Pub Run workflow; they must not trigger one
      // detail request per historical analysis or block the Reels table.
      setHistoryItems(items);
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
      setError(msg);
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      if (!controller.signal.aborted) {
        setLoading(false);
      }
    }
  }, [isAuthenticated, currentUserId]);

  useEffect(() => {
    void loadHistory();
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [loadHistory]);

  // Task state is restored from the server whenever this page is opened again.
  useEffect(() => {
    if (!isAuthenticated || !currentUserId) {
      setPubRunTasks([]);
      return;
    }

    let cancelled = false;
    fetchPubRunTasks(20)
      .then((tasks) => {
        if (!cancelled && currentUserIdRef.current === currentUserId) {
          setPubRunTasks(tasks);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          console.warn('[Pub Run] Unable to restore task history:', err);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [isAuthenticated, currentUserId]);

  // Restore Matrix Run task history independently from the publication-date queue.
  useEffect(() => {
    if (!isAuthenticated || !currentUserId) {
      setMatrixRunTasks([]);
      return;
    }
    let cancelled = false;
    fetchMatrixRunTasks(20)
      .then((tasks) => {
        if (!cancelled && currentUserIdRef.current === currentUserId) {
          setMatrixRunTasks(tasks);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          console.warn('[Matrix Run] Unable to restore task history:', err);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [isAuthenticated, currentUserId]);

  // Render performs the Matrix extraction. Poll its durable task state while active.
  useEffect(() => {
    if (!isAuthenticated || !currentUserId || !matrixQueueRunning) return;
    let cancelled = false;
    const pollTasks = async () => {
      try {
        const tasks = await fetchMatrixRunTasks(20);
        if (!cancelled && currentUserIdRef.current === currentUserId) {
          setMatrixRunTasks(tasks);
        }
      } catch (err) {
        if (!cancelled) {
          console.warn('[Matrix Run] Task status refresh failed:', err);
        }
      }
    };
    const timer = window.setInterval(() => void pollTasks(), 2500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [isAuthenticated, currentUserId, matrixQueueRunning]);

  // Restore Local Helper Matrix history so runs started on Reels Research Fast appear here.
  useEffect(() => {
    if (!isAuthenticated || !currentUserId) {
      setLocalMatrixRunTasks([]);
      return;
    }
    let cancelled = false;
    fetchMatrixRunHistory(20, { expectedUserId: currentUserId }).then((tasks) => {
      if (!cancelled && currentUserIdRef.current === currentUserId) setLocalMatrixRunTasks(tasks);
    }).catch((err) => {
      if (!cancelled) console.warn('[Matrix Run] Unable to restore Local Helper history:', err);
    });
    return () => { cancelled = true; };
  }, [isAuthenticated, currentUserId]);

  // Refresh shared dates and both Matrix task histories when returning from another page/tab.
  useEffect(() => {
    if (!isAuthenticated || !currentUserId) return;
    let cancelled = false;
    const refreshSharedState = async () => {
      if (document.visibilityState !== 'visible') return;
      void loadHistory();
      try {
        const [renderTasks, localTasks] = await Promise.all([
          fetchMatrixRunTasks(20),
          fetchMatrixRunHistory(20, { expectedUserId: currentUserId }),
        ]);
        if (!cancelled && currentUserIdRef.current === currentUserId) {
          setMatrixRunTasks(renderTasks);
          setLocalMatrixRunTasks(localTasks);
        }
      } catch (err) {
        if (!cancelled) console.warn('[Reels Research] Unable to refresh shared Matrix state:', err);
      }
    };
    window.addEventListener('focus', refreshSharedState);
    document.addEventListener('visibilitychange', refreshSharedState);
    return () => {
      cancelled = true;
      window.removeEventListener('focus', refreshSharedState);
      document.removeEventListener('visibilitychange', refreshSharedState);
    };
  }, [isAuthenticated, currentUserId, loadHistory]);

  const localMatrixQueueRunning = localMatrixRunTasks.some((task) =>
    task.status === 'Queued' || task.status === 'Processing'
  );

  // Poll the Local Helper queue only while a Local Helper Matrix task is active.
  useEffect(() => {
    if (!isAuthenticated || !currentUserId || !localMatrixQueueRunning) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const tasks = await fetchMatrixRunHistory(20, { expectedUserId: currentUserId });
        if (!cancelled && currentUserIdRef.current === currentUserId) setLocalMatrixRunTasks(tasks);
      } catch (err) {
        if (!cancelled) console.warn('[Matrix Run] Local Helper task status refresh failed:', err);
      }
    };
    const timer = window.setInterval(() => void poll(), 2500);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [isAuthenticated, currentUserId, localMatrixQueueRunning]);

  // Poll only while this page is mounted. The actual scraper loop runs on the
  // backend, so navigating away or closing this tab does not cancel the task.
  useEffect(() => {
    if (!isAuthenticated || !currentUserId || !queueRunning) return;

    let cancelled = false;
    const pollTasks = async () => {
      try {
        const tasks = await fetchPubRunTasks(20);
        if (!cancelled && currentUserIdRef.current === currentUserId) {
          setPubRunTasks(tasks);
        }
      } catch (err) {
        if (!cancelled) {
          console.warn('[Pub Run] Task status refresh failed:', err);
        }
      }
    };

    const timer = window.setInterval(() => void pollTasks(), 2500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [isAuthenticated, currentUserId, queueRunning]);

  const previousQueueRunningRef = useRef(queueRunning);
  useEffect(() => {
    if (previousQueueRunningRef.current && !queueRunning) {
      void loadHistory();
    }
    previousQueueRunningRef.current = queueRunning;
  }, [queueRunning, loadHistory]);

  const allRows = useMemo(
    () => flattenCompetitorReels(historyItems),
    [historyItems]
  );

  const pubRunTaskStates = useMemo(() => {
    const states: Record<string, {
      status: 'waiting' | 'processing' | 'completed' | 'unavailable' | 'failed';
      publishedDate: string | null;
      error: string | null;
    }> = {};

    // Tasks are returned newest first. Keep the newest status for each Reel.
    for (const task of pubRunTasks) {
      for (const item of task.items || []) {
        const metadata = task.request_metadata?.item_metadata?.[item.normalized_url];
        if (!metadata) continue;

        const targets = metadata.analysisTargets?.length
          ? metadata.analysisTargets
          : [{ analysisId: metadata.analysisId, shortcode: metadata.shortcode }];

        const extracted = item.result?.extracted_data;
        const status =
          item.status === 'pending' ? 'waiting' :
          item.status === 'processing' ? 'processing' :
          item.status === 'completed'
            ? (extracted?.status === 'unavailable' ? 'unavailable' : 'completed')
            : 'failed';

        for (const target of targets) {
          const key = `${target.analysisId}::${target.shortcode}`;
          if (states[key]) continue;
          states[key] = {
            status,
            publishedDate:
              typeof extracted?.publishedDate === 'string'
                ? extracted.publishedDate
                : null,
            error: item.error_message || null,
          };
        }
      }
    }
    return states;
  }, [pubRunTasks]);

  const matrixTaskStates = useMemo(() => {
    const states: Record<string, {
      status: 'waiting' | 'processing' | 'completed' | 'failed' | 'skipped';
      error: string | null;
      createdAt: string;
    }> = {};
    const saveLatest = (key: string, status: 'waiting' | 'processing' | 'completed' | 'failed' | 'skipped', error: string | null, createdAt: string) => {
      const previous = states[key];
      if (!previous || (Date.parse(createdAt) || 0) >= (Date.parse(previous.createdAt) || 0)) {
        states[key] = { status, error, createdAt };
      }
    };
    for (const task of matrixRunTasks) {
      for (const item of task.items || []) {
        const metadata = task.request_metadata?.item_metadata?.[item.normalized_url];
        if (!metadata) continue;
        const targets = metadata.analysisTargets?.length
          ? metadata.analysisTargets
          : [{ analysisId: metadata.analysisId, shortcode: metadata.shortcode }];
        const status = item.status === 'pending' ? 'waiting'
          : item.status === 'processing' ? 'processing'
          : item.status === 'completed' ? 'completed'
          : item.status === 'skipped' ? 'skipped' : 'failed';
        for (const target of targets) {
          saveLatest(`${target.analysisId}::${target.shortcode}`, status, item.error_message || null, task.created_at || '');
        }
      }
    }
    for (const task of localMatrixRunTasks) {
      for (const item of task.items || []) {
        const status = item.status === 'Pending' ? 'waiting'
          : item.status === 'Processing' ? 'processing'
          : item.status === 'Completed' ? 'completed'
          : item.status === 'Skipped' ? 'skipped' : 'failed';
        // The shared Reel shortcode is the stable cross-page identity for Local Helper tasks.
        for (const row of allRows) {
          if (row.shortcode === item.shortcode) {
            saveLatest(`${row.analysisId}::${row.shortcode}`, status, item.errorMessage, task.createdAt);
          }
        }
      }
    }
    return states;
  }, [matrixRunTasks, localMatrixRunTasks, allRows]);

  const { filteredAndSortedRows, excludedUnavailableCount } = useMemo(() => {
    const rawQ = searchQuery.trim().toLowerCase();
    const normalizedUsernameQ = rawQ.replace(/^@+/, '');

    const baseFiltered = allRows.filter((row) => {
      return (
        !rawQ ||
        row.username.toLowerCase().includes(normalizedUsernameQ) ||
        row.shortcode.toLowerCase().includes(rawQ) ||
        (row.reelUrl?.toLowerCase().includes(rawQ) ?? false)
      );
    });

    const rankingEligible = baseFiltered.filter((row) => {
      if (rankingFilter === 'lowest-views' || rankingFilter === 'highest-views') {
        return row.views !== null && Number.isFinite(row.views);
      }
      if (rankingFilter === 'views-to-followers-ratio') {
        return (
          row.viewsToFollowersRatio !== null &&
          Number.isFinite(row.viewsToFollowersRatio)
        );
      }
      return true;
    });

    const excludedCount = baseFiltered.length - rankingEligible.length;

    if (sortKey !== 'default') {
      const manuallySorted = [...rankingEligible].sort((a, b) => {
        if (sortKey === 'username') {
          const cmp = a.username.localeCompare(b.username, undefined, {
            sensitivity: 'base',
          });
          return sortDir === 'asc' ? cmp : -cmp;
        }
        if (sortKey === 'followers') {
          return compareNullableNumbers(
            a.followersCount,
            b.followersCount,
            sortDir
          );
        }
        if (sortKey === 'views') {
          return compareNullableNumbers(a.views, b.views, sortDir);
        }
        return 0;
      });
      return {
        filteredAndSortedRows: manuallySorted,
        excludedUnavailableCount: excludedCount,
      };
    }

    if (rankingFilter === 'lowest-views') {
      return {
        filteredAndSortedRows: [...rankingEligible].sort((a, b) =>
          compareNullableNumbers(a.views, b.views, 'asc')
        ),
        excludedUnavailableCount: excludedCount,
      };
    }

    if (rankingFilter === 'highest-views') {
      return {
        filteredAndSortedRows: [...rankingEligible].sort((a, b) =>
          compareNullableNumbers(a.views, b.views, 'desc')
        ),
        excludedUnavailableCount: excludedCount,
      };
    }

    if (rankingFilter === 'views-to-followers-ratio') {
      return {
        filteredAndSortedRows: [...rankingEligible].sort((a, b) =>
          compareNullableNumbers(
            a.viewsToFollowersRatio,
            b.viewsToFollowersRatio,
            'desc'
          )
        ),
        excludedUnavailableCount: excludedCount,
      };
    }

    return {
      filteredAndSortedRows: rankingEligible,
      excludedUnavailableCount: 0,
    };
  }, [allRows, searchQuery, rankingFilter, sortKey, sortDir]);

  const allVisibleSelected = filteredAndSortedRows.length > 0 &&
    filteredAndSortedRows.every((row) => selectedRowIds.has(row.id));

  const handleSort = (key: Exclude<SortKey, 'default'>) => {
    if (sortKey === key) {
      setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortKey(key);
      setSortDir(key === 'username' ? 'asc' : 'desc');
    }
  };

  const renderSortIcon = (key: Exclude<SortKey, 'default'>) => {
    if (sortKey !== key) {
      return (
        <ArrowUpDown className="w-3 h-3 text-slate-400" aria-hidden="true" />
      );
    }
    return sortDir === 'asc' ? (
      <ArrowUp
        className="w-3 h-3 text-indigo-600 dark:text-indigo-400"
        aria-hidden="true"
      />
    ) : (
      <ArrowDown
        className="w-3 h-3 text-indigo-600 dark:text-indigo-400"
        aria-hidden="true"
      />
    );
  };

  const getAriaSort = (
    key: Exclude<SortKey, 'default'>
  ): 'ascending' | 'descending' | 'none' => {
    if (sortKey !== key) return 'none';
    return sortDir === 'asc' ? 'ascending' : 'descending';
  };

  const handleRankingFilterChange = (nextFilter: RankingFilter) => {
    setRankingFilter(nextFilter);
    setSortKey('default');
  };

  const handleResetAllFilters = () => {
    setSearchQuery('');
    setRankingFilter('all');
    setSortKey('default');
  };

  const hasActiveFilters =
    Boolean(searchQuery.trim()) || rankingFilter !== 'all';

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
          Your Reels Research records are private to your authenticated ReelData account.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header & Controls Card */}
      <section
        aria-labelledby="reels-research-heading"
        className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200/90 dark:border-slate-800 p-5 sm:p-6 space-y-4"
      >
        <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4">
          <div className="space-y-1 max-w-2xl">
            <div className="flex flex-wrap items-center gap-2.5">
              <h2
                id="reels-research-heading"
                className="font-display text-xl font-semibold text-slate-900 dark:text-white tracking-tight"
              >
                Reels Research
              </h2>
              {!loading && !error && (
                <span className="inline-flex items-center px-2.5 py-0.5 rounded-lg text-xs font-mono font-medium tabular-nums bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                  {allRows.length} {allRows.length === 1 ? 'reel' : 'reels'}
                </span>
              )}
            </div>
            <p className="text-sm text-slate-500 dark:text-slate-400">
              Research Instagram Reels collected from your Competitor Analysis history.
            </p>
          </div>

          <button
            type="button"
            onClick={() => void loadHistory()}
            disabled={loading}
            className="inline-flex items-center justify-center gap-2 px-3.5 py-2 text-sm font-medium rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed transition-colors whitespace-nowrap shrink-0 self-start sm:self-auto"
          >
            <RefreshCw
              className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            <span>Refresh</span>
          </button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-indigo-50/70 dark:bg-indigo-950/20 border border-indigo-100 dark:border-indigo-900/60 px-3.5 py-3">
          <div className="text-xs text-slate-600 dark:text-slate-300">
            {queueRunning ? (
              <span className="font-semibold text-indigo-700 dark:text-indigo-300">Pub Run queue: {queueProgress.completed} of {queueProgress.total} processed. Working sequentially...</span>
            ) : matrixQueueRunning ? (
              <span className="font-semibold text-indigo-700 dark:text-indigo-300">Matrix Run: {matrixRunTasks.filter((task) => task.status === 'processing' || task.status === 'queued').reduce((sum, task) => sum + (Number(task.completed_items) || 0), 0)} of {matrixRunTasks.filter((task) => task.status === 'processing' || task.status === 'queued').reduce((sum, task) => sum + (Number(task.total_items) || 0), 0)} Reels processed on Render...</span>
            ) : (
              <span>{selectedRowIds.size} Reels selected. Choose Pub Dates or Matrix Run for the selected Reels.</span>
            )}
          </div>
          <div className="flex items-center gap-2">
            {selectedRowIds.size > 0 && !anyQueueRunning && (
              <button type="button" onClick={() => setSelectedRowIds(new Set())} className="px-3 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-white dark:hover:bg-slate-800">Clear selection</button>
            )}
            <button type="button" onClick={() => void handleBulkPubRun()} disabled={anyQueueRunning || queueSubmitting || matrixQueueSubmitting || selectedRowIds.size === 0} className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-semibold rounded-lg bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50 disabled:cursor-not-allowed">
              {queueRunning || queueSubmitting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
              {queueSubmitting ? 'Queueing task...' : queueRunning ? 'Running on server...' : `Run Pub Dates (${selectedRowIds.size})`}
            </button>
            <button type="button" onClick={() => void handleBulkMatrixRun()} disabled={anyQueueRunning || queueSubmitting || matrixQueueSubmitting || selectedRowIds.size === 0} className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-semibold rounded-lg bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-50 disabled:cursor-not-allowed">
              {matrixQueueSubmitting || matrixQueueRunning ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
              {matrixQueueSubmitting ? 'Queueing Matrix Run...' : matrixQueueRunning ? 'Running on Render...' : `Matrix Run (${selectedRowIds.size})`}
            </button>
          </div>
        </div>

        {/* Search & Ranking Filter Bar */}
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pt-3 border-t border-slate-100 dark:border-slate-800">
          <div className="relative flex-1 min-w-0 sm:max-w-sm">
            <Search
              className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
              aria-hidden="true"
            />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search username or Reel shortcode..."
              aria-label="Search username or Reel shortcode"
              autoComplete="off"
              spellCheck={false}
              className="w-full h-9 pl-9 pr-8 text-sm rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-500"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded-md text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                aria-label="Clear search"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <select
              value={rankingFilter}
              onChange={(e) =>
                handleRankingFilterChange(e.target.value as RankingFilter)
              }
              aria-label="Filter Reels"
              className="h-9 px-3 text-xs font-medium rounded-xl bg-slate-50 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 focus:outline-none focus:ring-2 focus:ring-indigo-500/30"
            >
              {RANKING_FILTER_OPTIONS.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.label}
                </option>
              ))}
            </select>

            {hasActiveFilters && (
              <button
                type="button"
                onClick={handleResetAllFilters}
                className="h-9 px-3 text-xs font-medium rounded-xl border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors whitespace-nowrap"
              >
                Reset Filters
              </button>
            )}
          </div>
        </div>
      </section>

      {/* Main Content Card */}
      <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200/90 dark:border-slate-800 overflow-hidden">
        {loading && (
          <div
            role="status"
            aria-live="polite"
            className="p-6 space-y-4"
          >
            <div className="flex items-center gap-2.5 text-sm font-medium text-indigo-700 dark:text-indigo-300">
              <Loader2 className="w-4 h-4 animate-spin shrink-0 text-indigo-600 dark:text-indigo-400" />
              <span>Loading collected Reels from Competitor Analysis history...</span>
            </div>
            <div className="space-y-2.5 animate-pulse" aria-hidden="true">
              {Array.from({ length: 4 }).map((_, idx) => (
                <div
                  key={idx}
                  className="h-11 rounded-xl bg-slate-100 dark:bg-slate-800/70"
                />
              ))}
            </div>
          </div>
        )}

        {!loading && error && (
          <div className="p-6">
            <div
              role="alert"
              className="rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 text-sm text-rose-700 dark:text-rose-300"
            >
              <div className="flex items-start gap-2.5">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600 dark:text-rose-400" />
                <span>{error}</span>
              </div>
              <button
                type="button"
                onClick={() => void loadHistory()}
                className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-lg bg-rose-600 text-white hover:bg-rose-700 transition-colors whitespace-nowrap shrink-0 self-start sm:self-auto"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Try Again</span>
              </button>
            </div>
          </div>
        )}

        {!loading && !error && allRows.length === 0 && (
          <div className="py-16 px-6 text-center space-y-3">
            <div className="w-11 h-11 rounded-2xl bg-slate-100 dark:bg-slate-800 text-slate-400 flex items-center justify-center mx-auto">
              <Film className="w-5 h-5" />
            </div>
            <h3 className="font-display text-base font-semibold text-slate-900 dark:text-white">
              No Reels collected yet
            </h3>
            <p className="text-sm text-slate-500 dark:text-slate-400 max-w-md mx-auto leading-relaxed">
              No Competitor Analysis results found yet. Run an analysis from the Competitor Analysis page to see your Reels here.
            </p>
            {onNavigate && (
              <div className="pt-1">
                <button
                  type="button"
                  onClick={() => onNavigate('competitor-analysis')}
                  className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold rounded-xl bg-indigo-600 text-white hover:bg-indigo-700 transition-colors"
                >
                  <BarChart3 className="w-3.5 h-3.5" />
                  <span>Go to Competitor Analysis</span>
                </button>
              </div>
            )}
          </div>
        )}

        {!loading &&
          !error &&
          allRows.length > 0 &&
          filteredAndSortedRows.length === 0 && (
            <div className="py-14 px-6 text-center space-y-3">
              <div className="w-11 h-11 rounded-2xl bg-slate-100 dark:bg-slate-800 text-slate-400 flex items-center justify-center mx-auto">
                <Search className="w-5 h-5" />
              </div>
              <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
                No matching Reels found
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 max-w-sm mx-auto">
                {excludedUnavailableCount > 0 && rankingFilter !== 'all'
                  ? 'Matching Reels do not have the required numeric views or follower counts for this ranking filter.'
                  : 'No Reels matched your current search or filter.'}
              </p>
              <button
                type="button"
                onClick={handleResetAllFilters}
                className="px-3.5 py-2 text-xs font-medium rounded-xl border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors"
              >
                Reset Filters
              </button>
            </div>
          )}

        {!loading && !error && filteredAndSortedRows.length > 0 && (
          <>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200/80 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                    <th scope="col" className="py-3.5 px-3 w-10">
                      <input type="checkbox" aria-label="Select all visible Reels" checked={allVisibleSelected} onChange={(event) => handleSelectVisible(event.target.checked)} disabled={anyQueueRunning || filteredAndSortedRows.every((row) => !row.reelUrl)} className="h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500 disabled:opacity-50" />
                    </th>
                    <th scope="col" className="py-3.5 px-5 min-w-[230px]">
                      Reel URL
                    </th>
                    <th
                      scope="col"
                      aria-sort={getAriaSort('username')}
                      className="py-3.5 px-4 whitespace-nowrap"
                    >
                      <button
                        type="button"
                        onClick={() => handleSort('username')}
                        className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-slate-200 transition-colors"
                      >
                        <span>Username</span>
                        {renderSortIcon('username')}
                      </button>
                    </th>
                    <th
                      scope="col"
                      aria-sort={getAriaSort('followers')}
                      className="py-3.5 px-4 text-right whitespace-nowrap"
                    >
                      <button
                        type="button"
                        onClick={() => handleSort('followers')}
                        className="inline-flex items-center justify-end gap-1 hover:text-slate-900 dark:hover:text-slate-200 ml-auto transition-colors"
                      >
                        <span>Followers</span>
                        {renderSortIcon('followers')}
                      </button>
                    </th>
                    <th scope="col" className="py-3.5 px-4 whitespace-nowrap">
                      Shortcode
                    </th>
                    <th
                      scope="col"
                      aria-sort={getAriaSort('views')}
                      className="py-3.5 px-4 text-right whitespace-nowrap"
                    >
                      <button
                        type="button"
                        onClick={() => handleSort('views')}
                        className="inline-flex items-center justify-end gap-1 hover:text-slate-900 dark:hover:text-slate-200 ml-auto transition-colors"
                      >
                        <span>Views</span>
                        {renderSortIcon('views')}
                      </button>
                    </th>
                    <th scope="col" className="py-3.5 px-5 whitespace-nowrap">
                      Published Date
                    </th>
                    <th scope="col" className="py-3.5 px-5 whitespace-nowrap">
                      Matrix Status
                    </th>
                    {rankingFilter === 'views-to-followers-ratio' && (
                      <th
                        scope="col"
                        aria-sort={sortKey === 'default' ? 'descending' : 'none'}
                        className="py-3.5 px-5 text-right whitespace-nowrap"
                      >
                        Views / Followers
                      </th>
                    )}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800 text-sm">
                  {filteredAndSortedRows.map((row) => {
                    const pubRunState = pubRunTaskStates[`${row.analysisId}::${row.shortcode}`] ??
                      (row.publishedAtStatus
                        ? {
                            status: row.publishedAtStatus,
                            publishedDate: row.publishedAt,
                            error: row.publishedAtError,
                          }
                        : undefined);
                    const pubRunBusy = pubRunState?.status === 'waiting' || pubRunState?.status === 'processing';
                    const matrixRunState = matrixTaskStates[`${row.analysisId}::${row.shortcode}`];
                    return (
                      <tr
                        key={row.id}
                        className="hover:bg-slate-50/80 dark:hover:bg-slate-800/40 transition-colors"
                      >
                        <td className="py-3.5 px-3">
                          <input type="checkbox" aria-label={`Select Reel ${row.shortcode || row.username}`} checked={selectedRowIds.has(row.id)} onChange={(event) => toggleRowSelection(row.id, event.target.checked)} disabled={!row.reelUrl || anyQueueRunning} className="h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500 disabled:opacity-50" />
                        </td>
                        <td className="py-3.5 px-5 whitespace-nowrap">
                          {row.reelUrl && row.displayUrl ? (
                            <a
                              href={row.reelUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1.5 font-mono text-xs text-indigo-600 dark:text-indigo-400 hover:text-indigo-700 dark:hover:text-indigo-300 hover:underline max-w-[280px]"
                              title={row.reelUrl}
                            >
                              <span className="truncate">{row.displayUrl}</span>
                              <ExternalLink
                                className="w-3.5 h-3.5 shrink-0"
                                aria-hidden="true"
                              />
                            </a>
                          ) : (
                            <span className="text-xs text-slate-400 dark:text-slate-500">
                              Unavailable
                            </span>
                          )}
                        </td>

                        <td className="py-3.5 px-4 text-xs font-medium text-slate-800 dark:text-slate-200 whitespace-nowrap">
                          @{row.username}
                        </td>

                        <td className="py-3.5 px-4 text-right font-mono text-xs text-slate-700 dark:text-slate-300 tabular-nums whitespace-nowrap">
                          {row.followersCount === null ? (
                            <span className="font-sans text-slate-400 dark:text-slate-500">
                              Unavailable
                            </span>
                          ) : (
                            <span title={formatCompactNumber(row.followersCount)}>
                              {formatMetricNumber(row.followersCount)}
                            </span>
                          )}
                        </td>

                        <td className="py-3.5 px-4 font-mono text-xs font-semibold text-indigo-600 dark:text-indigo-400 whitespace-nowrap">
                          {row.shortcode || (
                            <span className="font-sans font-normal text-slate-400 dark:text-slate-500">
                              Unavailable
                            </span>
                          )}
                        </td>

                        <td className="py-3.5 px-4 text-right font-mono text-xs text-slate-700 dark:text-slate-300 tabular-nums whitespace-nowrap">
                          {row.views === null ? (
                            <span className="font-sans text-slate-400 dark:text-slate-500">
                              Unavailable
                            </span>
                          ) : (
                            <span title={formatCompactNumber(row.views)}>
                              {formatMetricNumber(row.views)}
                            </span>
                          )}
                        </td>

                        <td className="py-3.5 px-5 text-xs text-slate-700 dark:text-slate-300 whitespace-nowrap">
                          <div className="flex items-center gap-2">
                            <span
                              className="font-mono tabular-nums"
                              title={pubRunState?.publishedDate ?? row.publishedAt ?? undefined}
                            >
                              {formatPublishedDate(
                                pubRunState?.publishedDate ?? row.publishedAt
                              )}
                            </span>
                            <button
                              type="button"
                              onClick={() => void handlePubRun(row)}
                              disabled={!row.reelUrl || pubRunBusy || anyQueueRunning || queueSubmitting || matrixQueueSubmitting}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 dark:border-indigo-800 px-2 py-1 text-[11px] font-semibold text-indigo-700 dark:text-indigo-300 hover:bg-indigo-50 dark:hover:bg-indigo-950/40 disabled:opacity-50 disabled:cursor-not-allowed"
                              title="Extract the actual Instagram Reel publication date"
                            >
                              {pubRunBusy ? (
                                <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                              ) : (
                                <RefreshCw className="w-3 h-3" aria-hidden="true" />
                              )}
                              Pub Run
                            </button>
                            {pubRunState && (
                              <span className={`text-[10px] font-semibold ${pubRunState.status === 'completed' ? 'text-emerald-600 dark:text-emerald-400' : pubRunState.status === 'failed' ? 'text-rose-600 dark:text-rose-400' : pubRunState.status === 'unavailable' ? 'text-amber-600 dark:text-amber-400' : 'text-indigo-600 dark:text-indigo-400'}`}>
                                {pubRunState.status === 'processing' ? 'Processing' : pubRunState.status === 'waiting' ? 'Waiting' : pubRunState.status.charAt(0).toUpperCase() + pubRunState.status.slice(1)}
                              </span>
                            )}
                          </div>
                          {pubRunState?.error && pubRunState.status === 'failed' && (
                            <p className="mt-1 max-w-[260px] whitespace-normal text-[11px] text-rose-600 dark:text-rose-400">
                              {pubRunState.error}
                            </p>
                          )}
                        </td>

                        <td className="py-3.5 px-5 text-xs whitespace-nowrap">
                          {matrixRunState ? (
                            <div className="space-y-1">
                              <span className={`font-semibold ${matrixRunState.status === 'completed' ? 'text-emerald-600 dark:text-emerald-400' : matrixRunState.status === 'failed' ? 'text-rose-600 dark:text-rose-400' : matrixRunState.status === 'skipped' ? 'text-slate-500 dark:text-slate-400' : 'text-indigo-600 dark:text-indigo-400'}`}>
                                {matrixRunState.status === 'waiting' ? 'Pending' : matrixRunState.status.charAt(0).toUpperCase() + matrixRunState.status.slice(1)}
                              </span>
                              {matrixRunState.error && matrixRunState.status === 'failed' && (
                                <p className="max-w-[220px] whitespace-normal text-[10px] text-rose-600 dark:text-rose-400">{matrixRunState.error}</p>
                              )}
                            </div>
                          ) : (
                            <span className="text-slate-400 dark:text-slate-500">Not started</span>
                          )}
                        </td>

                        {rankingFilter === 'views-to-followers-ratio' && (
                          <td className="py-3.5 px-5 text-right font-mono text-xs font-semibold text-indigo-600 dark:text-indigo-400 tabular-nums whitespace-nowrap">
                            {row.viewsToFollowersRatio === null ? (
                              <span className="font-sans font-normal text-slate-400 dark:text-slate-500">
                                Unavailable
                              </span>
                            ) : (
                              `${row.viewsToFollowersRatio.toFixed(2)}%`
                            )}
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="px-5 py-3 border-t border-slate-100 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
              <span>
                Showing {filteredAndSortedRows.length} of {allRows.length}{' '}
                {allRows.length === 1 ? 'Reel' : 'Reels'}
                {excludedUnavailableCount > 0 &&
                  ` (${excludedUnavailableCount} excluded with unavailable metrics)`}
              </span>
              {sortKey !== 'default' && (
                <button
                  type="button"
                  onClick={() => setSortKey('default')}
                  className="text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:underline"
                >
                  Reset sort order
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
