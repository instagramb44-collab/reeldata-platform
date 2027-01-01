import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  BarChart3,
  CheckCircle2,
  CheckSquare,
  Clock,
  ExternalLink,
  Film,
  History,
  Info,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  Square,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import { StatusBadge } from '../components/StatusBadge';
import { useAuth } from '../context/AuthContext';
import {
  CompetitorAnalysisError,
  deleteSharedReelsFromDataset,
  fetchCompetitorAnalysisHistoryFromPlatform,
} from '../services/competitorAnalysisService';
import {
  createFastHelperPairingCode,
  createPubRunFastTask,
  extractEligibleFastReels,
  fetchPubRunFastHistory,
  fetchPubRunFastTaskById,
  formatLocalPublishedDate,
  formatLocalPublishedTime,
  formatTaskTimestamp,
  isTerminalPubRunTaskStatus,
  MAX_FAST_TASK_ITEMS,
  pollPubRunFastTaskUntilTerminal,
  PubRunFastTaskError,
  runFailedFastReelsUsingSlow,
} from '../services/pubRunFastTaskService';
import {
  createMatrixRunTask,
  fetchMatrixRunHistory,
  isTerminalMatrixRunStatus,
  MatrixRunError,
  pollMatrixRunTaskUntilTerminal,
} from '../services/matrixRunService';
import type { MatrixRunTaskItem, MatrixRunTaskRecord } from '../services/matrixRunService';
import { fetchMatrixRunTasks, type MatrixRunTask } from '../services/matrixRunTaskService';
import type {
  EligibleFastReelRecord,
  PubRunFastTaskRecord,
  PubRunItemStatus,
  PubRunTaskStatus,
} from '../types/pubRunFast';
import type {
  CompetitorAnalysisRecord,
  NavPage,
  ToastMessage,
} from '../types/reeldata';

interface ReelsResearchFastPageProps {
  onNavigate?: (page: NavPage) => void;
  onAddToast?: (toast: Omit<ToastMessage, 'id'>) => void;
}

type EligibleDateFilter = 'all' | 'missing-date' | 'has-date';

const SELECTED_TASK_STORAGE_PREFIX = 'reeldata_pub_run_fast_selected_task_v1_';
const HISTORY_LIMIT = 20;

function getSelectedTaskStorageKey(userId: string): string {
  return `${SELECTED_TASK_STORAGE_PREFIX}${userId}`;
}

function readStoredSelectedTaskId(userId: string | null): string | null {
  if (!userId) return null;
  try {
    const val = sessionStorage.getItem(getSelectedTaskStorageKey(userId));
    return val && val.trim() ? val.trim() : null;
  } catch {
    return null;
  }
}

function writeStoredSelectedTaskId(
  userId: string | null,
  taskId: string | null
): void {
  if (!userId) return;
  try {
    const key = getSelectedTaskStorageKey(userId);
    if (taskId) {
      sessionStorage.setItem(key, taskId);
    } else {
      sessionStorage.removeItem(key);
    }
  } catch {
    // Ignore storage errors
  }
}

function calculateSuccessPercentage(
  completedCount: number,
  totalCount: number
): string {
  if (totalCount <= 0) return '0%';
  const raw = (completedCount / totalCount) * 100;
  const clamped = Math.max(0, Math.min(100, raw));
  return `${Number.isInteger(clamped) ? clamped : clamped.toFixed(1)}%`;
}

function upsertHistoryTask(
  prev: PubRunFastTaskRecord[],
  updated: PubRunFastTaskRecord
): PubRunFastTaskRecord[] {
  if (!updated.id || (updated.type !== 'pub_run_fast' && updated.type !== 'pub_run')) {
    return prev;
  }
  const withoutExisting = prev.filter((item) => item.id !== updated.id);
  const next = [updated, ...withoutExisting].sort(
    (a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0)
  );
  return next.slice(0, HISTORY_LIMIT);
}

function upsertMatrixHistoryTask(
  prev: MatrixRunTaskRecord[],
  updated: MatrixRunTaskRecord
): MatrixRunTaskRecord[] {
  if (!updated.id) return prev;
  return [updated, ...prev.filter((item) => item.id !== updated.id)]
    .sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0))
    .slice(0, HISTORY_LIMIT);
}

function preserveExistingTaskDates(
  prev: PubRunFastTaskRecord | null,
  next: PubRunFastTaskRecord
): PubRunFastTaskRecord {
  if (!prev || prev.id !== next.id || prev.items.length === 0) {
    return next;
  }
  const prevById = new Map(prev.items.map((item) => [item.id, item]));
  const mergedItems = next.items.map((item) => {
    const existing = prevById.get(item.id);
    if (!existing) return item;
    if (!item.publishedAt && existing.publishedAt) {
      return {
        ...item,
        publishedAt: existing.publishedAt,
        ageHours: item.ageHours ?? existing.ageHours,
      };
    }
    return item;
  });
  return {
    ...next,
    items: mergedItems,
  };
}

function renderTaskStatusBadge(
  status: PubRunTaskStatus,
  size: 'sm' | 'md' = 'sm'
) {
  if (status === 'Cancelled') {
    const padding = size === 'sm' ? 'px-2.5 py-0.5 text-xs' : 'px-3 py-1 text-xs';
    return (
      <span
        className={`inline-flex items-center gap-1.5 font-medium rounded-md border whitespace-nowrap shrink-0 bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700 ${padding}`}
      >
        Cancelled
      </span>
    );
  }
  return <StatusBadge status={status} size={size} />;
}

function renderItemStatusBadge(status: PubRunItemStatus) {
  if (status === 'Skipped') {
    return (
      <span className="inline-flex items-center gap-1.5 font-medium rounded-md border whitespace-nowrap shrink-0 px-2.5 py-0.5 text-xs bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700">
        Skipped
      </span>
    );
  }
  return <StatusBadge status={status} />;
}

export function ReelsResearchFastPage({
  onNavigate,
  onAddToast,
}: ReelsResearchFastPageProps) {
  const { isAuthenticated, user } = useAuth();
  const currentUserId = user?.id ?? null;

  // Competitor Analysis source Reels state
  const [analyses, setAnalyses] = useState<CompetitorAnalysisRecord[]>([]);
  const [eligibleLoading, setEligibleLoading] = useState(true);
  const [eligibleError, setEligibleError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [usernameFilter, setUsernameFilter] = useState<string>('all');
  const [dateFilter, setDateFilter] = useState<EligibleDateFilter>('all');
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const [isDeletingSelected, setIsDeletingSelected] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  // Fast task submission & polling state
  const [isStartingFast, setIsStartingFast] = useState(false);
  const [isCreatingHelperPairing, setIsCreatingHelperPairing] = useState(false);
  const [helperPairingCode, setHelperPairingCode] = useState<string | null>(null);
  const [helperPairingExpiresAt, setHelperPairingExpiresAt] = useState<string | null>(null);
  const [fastError, setFastError] = useState<string | null>(null);
  const [activeTask, setActiveTask] = useState<PubRunFastTaskRecord | null>(null);
  const [isLoadingTaskDetail, setIsLoadingTaskDetail] = useState(false);
  const [isStartingMatrix, setIsStartingMatrix] = useState(false);
  const [matrixError, setMatrixError] = useState<string | null>(null);
  const [activeMatrixTask, setActiveMatrixTask] = useState<MatrixRunTaskRecord | null>(null);
  const [matrixHistoryTasks, setMatrixHistoryTasks] = useState<MatrixRunTaskRecord[]>([]);
  const [renderMatrixTasks, setRenderMatrixTasks] = useState<MatrixRunTask[]>([]);

  // Slow fallback state (via POST /api/tasks/pub-run-fast/:taskId/run-failed-using-slow)
  const [isStartingSlow, setIsStartingSlow] = useState(false);
  const [slowError, setSlowError] = useState<string | null>(null);
  const [slowFallbackNotice, setSlowFallbackNotice] = useState<{
    taskId: string;
    converted: number;
  } | null>(null);

  // Latest 20 Fast tasks history state
  const [historyTasks, setHistoryTasks] = useState<PubRunFastTaskRecord[]>([]);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [historyError, setHistoryError] = useState<string | null>(null);

  const currentUserIdRef = useRef<string | null>(currentUserId);
  const prevUserIdRef = useRef<string | null>(currentUserId);
  const eligibleAbortRef = useRef<AbortController | null>(null);
  const fastAbortRef = useRef<AbortController | null>(null);
  const slowAbortRef = useRef<AbortController | null>(null);
  const historyAbortRef = useRef<AbortController | null>(null);
  const detailAbortRef = useRef<AbortController | null>(null);
  const matrixAbortRef = useRef<AbortController | null>(null);
  const matrixHistoryAbortRef = useRef<AbortController | null>(null);
  const eligibleRefreshTimersRef = useRef<number[]>([]);

  currentUserIdRef.current = currentUserId;

  const abortAllRequests = useCallback(() => {
    eligibleRefreshTimersRef.current.forEach((timerId) => window.clearTimeout(timerId));
    eligibleRefreshTimersRef.current = [];
    eligibleAbortRef.current?.abort();
    eligibleAbortRef.current = null;
    fastAbortRef.current?.abort();
    fastAbortRef.current = null;
    slowAbortRef.current?.abort();
    slowAbortRef.current = null;
    historyAbortRef.current?.abort();
    historyAbortRef.current = null;
    detailAbortRef.current?.abort();
    detailAbortRef.current = null;
    matrixAbortRef.current?.abort();
    matrixAbortRef.current = null;
    matrixHistoryAbortRef.current?.abort();
    matrixHistoryAbortRef.current = null;
  }, []);

  useEffect(() => {
    if (prevUserIdRef.current !== currentUserId) {
      if (prevUserIdRef.current) {
        writeStoredSelectedTaskId(prevUserIdRef.current, null);
      }
      prevUserIdRef.current = currentUserId;
      abortAllRequests();
      setAnalyses([]);
      setEligibleError(null);
      setSearchQuery('');
      setUsernameFilter('all');
      setDateFilter('all');
      setSelectedKeys(new Set());
      setIsDeletingSelected(false);
      setDeleteError(null);
      setIsStartingFast(false);
      setIsCreatingHelperPairing(false);
      setHelperPairingCode(null);
      setHelperPairingExpiresAt(null);
      setFastError(null);
      setActiveTask(null);
      setIsLoadingTaskDetail(false);
      setIsStartingMatrix(false);
      setMatrixError(null);
      setActiveMatrixTask(null);
      setMatrixHistoryTasks([]);
      setRenderMatrixTasks([]);
      setIsStartingSlow(false);
      setSlowError(null);
      setSlowFallbackNotice(null);
      setHistoryTasks([]);
      setHistoryError(null);
    }
  }, [currentUserId, abortAllRequests]);

  useEffect(() => {
    return () => {
      abortAllRequests();
    };
  }, [abortAllRequests]);

  // Load Competitor Analysis history using the same data source and ownership checks as ReelsResearchPage
  const loadEligibleReels = useCallback(async () => {
    if (!isAuthenticated || !currentUserId) {
      setAnalyses([]);
      setEligibleLoading(false);
      setEligibleError(null);
      return;
    }

    const userIdSnapshot = currentUserId;
    eligibleAbortRef.current?.abort();
    const controller = new AbortController();
    eligibleAbortRef.current = controller;

    setEligibleLoading(true);
    setEligibleError(null);

    try {
      const items = await fetchCompetitorAnalysisHistoryFromPlatform(200, {
        signal: controller.signal,
        expectedUserId: userIdSnapshot,
      });

      if (
        controller.signal.aborted ||
        currentUserIdRef.current !== userIdSnapshot
      ) {
        return;
      }

      setAnalyses(items);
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
          : 'Unable to load Competitor Analysis history.';
      setEligibleError(message);
    } finally {
      if (eligibleAbortRef.current === controller) {
        eligibleAbortRef.current = null;
      }
      if (!controller.signal.aborted) {
        setEligibleLoading(false);
      }
    }
  }, [isAuthenticated, currentUserId]);

  // A Fast task can become terminal just before its saved dates are visible in
  // the shared history read. Retry that read briefly so the page catches up
  // without requiring a full browser refresh.
  const refreshEligibleReelsAfterTask = useCallback(() => {
    void loadEligibleReels();
    eligibleRefreshTimersRef.current.forEach((timerId) => window.clearTimeout(timerId));
    eligibleRefreshTimersRef.current = [
      window.setTimeout(() => void loadEligibleReels(), 1500),
      window.setTimeout(() => void loadEligibleReels(), 4000),
    ];
  }, [loadEligibleReels]);

  useEffect(() => {
    void loadEligibleReels();
    return () => {
      eligibleAbortRef.current?.abort();
      eligibleAbortRef.current = null;
    };
  }, [loadEligibleReels]);

  // Refresh saved dates when the user returns to this page/tab (for example,
  // after opening an Instagram Reel link in another tab).
  useEffect(() => {
    let lastRefreshAt = 0;
    const refreshOnReturn = () => {
      if (document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - lastRefreshAt < 1500) return;
      lastRefreshAt = now;
      void loadEligibleReels();
    };

    window.addEventListener('focus', refreshOnReturn);
    document.addEventListener('visibilitychange', refreshOnReturn);
    return () => {
      window.removeEventListener('focus', refreshOnReturn);
      document.removeEventListener('visibilitychange', refreshOnReturn);
    };
  }, [loadEligibleReels]);

  const { eligibleReels, skippedIncompleteCount } = useMemo(
    () => extractEligibleFastReels(analyses),
    [analyses]
  );

  // Keep selectedKeys scoped to currently available eligible Reels
  useEffect(() => {
    const validKeySet = new Set(eligibleReels.map((r) => r.key));
    setSelectedKeys((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const k of prev) {
        if (validKeySet.has(k)) {
          next.add(k);
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [eligibleReels]);

  const availableUsernames = useMemo(() => {
    const unique = new Set(eligibleReels.map((r) => r.username));
    return Array.from(unique).sort((a, b) =>
      a.localeCompare(b, undefined, { sensitivity: 'base' })
    );
  }, [eligibleReels]);

  const filteredEligibleReels = useMemo(() => {
    const rawQ = searchQuery.trim().toLowerCase();
    const normalizedUsernameQ = rawQ.replace(/^@+/, '');

    return eligibleReels.filter((reel) => {
      if (usernameFilter !== 'all' && reel.username !== usernameFilter) {
        return false;
      }
      if (dateFilter === 'missing-date' && reel.existingPublishedAt !== null) {
        return false;
      }
      if (dateFilter === 'has-date' && reel.existingPublishedAt === null) {
        return false;
      }
      if (!rawQ) return true;
      return (
        reel.username.toLowerCase().includes(normalizedUsernameQ) ||
        reel.shortcode.toLowerCase().includes(rawQ) ||
        reel.reelUrl.toLowerCase().includes(rawQ) ||
        reel.analysisId.toLowerCase().includes(rawQ)
      );
    });
  }, [eligibleReels, usernameFilter, dateFilter, searchQuery]);

  const selectedEligibleReels = useMemo(
    () => eligibleReels.filter((r) => selectedKeys.has(r.key)),
    [eligibleReels, selectedKeys]
  );

  const toggleSelectReel = (reel: EligibleFastReelRecord) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(reel.key)) {
        next.delete(reel.key);
      } else {
        if (next.size >= MAX_FAST_TASK_ITEMS) {
          onAddToast?.({
            type: 'warning',
            title: 'Selection limit reached',
            message: `Maximum ${MAX_FAST_TASK_ITEMS} Reels can be submitted per Fast Pub Run task.`,
          });
          return prev;
        }
        next.add(reel.key);
      }
      return next;
    });
  };

  const handleSelectVisibleUpToLimit = () => {
    const next = new Set<string>();
    for (const reel of filteredEligibleReels) {
      if (next.size >= MAX_FAST_TASK_ITEMS) break;
      next.add(reel.key);
    }
    setSelectedKeys(next);
  };

  const handleSelectMissingDateReels = () => {
    const next = new Set<string>();
    for (const reel of filteredEligibleReels) {
      if (reel.existingPublishedAt !== null) continue;
      if (next.size >= MAX_FAST_TASK_ITEMS) break;
      next.add(reel.key);
    }
    setSelectedKeys(next);
  };

  const handleClearSelection = () => {
    setSelectedKeys(new Set());
  };

  const handleDeleteSelectedReels = async () => {
    const shortcodes = Array.from(new Set(
      selectedEligibleReels.map((reel) => reel.shortcode).filter(Boolean)
    ));
    if (isDeletingSelected || shortcodes.length === 0) return;

    const confirmed = window.confirm(
      `Permanently delete ${shortcodes.length} selected Reel${shortcodes.length === 1 ? '' : 's'} from your shared dataset?\n\nThis removes them from Reels Research and Extracted Engagement, including saved published dates and engagement metrics. This action cannot be undone.`
    );
    if (!confirmed) return;

    const userIdSnapshot = currentUserId;
    setIsDeletingSelected(true);
    setDeleteError(null);
    try {
      const deletedCount = await deleteSharedReelsFromDataset(shortcodes);
      if (currentUserIdRef.current !== userIdSnapshot) return;
      if (deletedCount === 0) {
        setDeleteError('No matching saved Reels were found. Refresh the page and try again.');
        await loadEligibleReels();
        return;
      }
      setSelectedKeys(new Set());
      await loadEligibleReels();
      onAddToast?.({
        type: 'success',
        title: 'Selected Reels deleted',
        message: `Deleted ${shortcodes.length} selected Reel${shortcodes.length === 1 ? '' : 's'} from the shared dataset. They are removed from Reels Research and Extracted Engagement.`,
      });
    } catch (err) {
      if (currentUserIdRef.current !== userIdSnapshot) return;
      const message = err instanceof CompetitorAnalysisError
        ? err.message
        : 'Unable to delete the selected Reels. Please try again.';
      setDeleteError(message);
      onAddToast?.({ type: 'error', title: 'Unable to delete Reels', message });
    } finally {
      if (currentUserIdRef.current === userIdSnapshot) setIsDeletingSelected(false);
    }
  };

  const visibleAllSelected =
    filteredEligibleReels.length > 0 &&
    filteredEligibleReels
      .slice(0, MAX_FAST_TASK_ITEMS)
      .every((reel) => selectedKeys.has(reel.key));

  const startFastPolling = useCallback(
    async (taskId: string, userIdSnapshot: string) => {
      fastAbortRef.current?.abort();
      const controller = new AbortController();
      fastAbortRef.current = controller;

      try {
        const finalTask = await pollPubRunFastTaskUntilTerminal(taskId, {
          signal: controller.signal,
          expectedUserId: userIdSnapshot,
          onProgress: (updatedTask) => {
            if (
              controller.signal.aborted ||
              currentUserIdRef.current !== userIdSnapshot
            ) {
              return;
            }
            setActiveTask((prev) => preserveExistingTaskDates(prev, updatedTask));
            setHistoryTasks((prev) => upsertHistoryTask(prev, updatedTask));
          },
        });

        if (
          controller.signal.aborted ||
          currentUserIdRef.current !== userIdSnapshot
        ) {
          return;
        }

        setActiveTask((prev) => preserveExistingTaskDates(prev, finalTask));
        setHistoryTasks((prev) => upsertHistoryTask(prev, finalTask));

        // Refresh now and retry briefly so newly persisted dates appear without a browser reload.
        refreshEligibleReelsAfterTask();

        if (finalTask.status === 'Completed') {
          onAddToast?.({
            type: 'success',
            title: 'Pub Run task completed',
            message: `Processed ${finalTask.completedCount} of ${finalTask.totalCount} Reels.`,
          });
        } else if (finalTask.status === 'Partially Completed') {
          onAddToast?.({
            type: 'warning',
            title: 'Task partially completed',
            message: `${finalTask.completedCount} completed, ${finalTask.failedCount} failed.`,
          });
        } else if (finalTask.status === 'Failed') {
          onAddToast?.({
            type: 'error',
            title: 'Task failed',
            message:
              finalTask.errorMessage ||
              'Extraction failed for the submitted Reels.',
          });
        }
      } catch (err) {
        if (
          controller.signal.aborted ||
          (err instanceof Error && err.name === 'AbortError')
        ) {
          return;
        }
        // Best-effort final refresh before surfacing a polling error. This
        // prevents the task panel and Recent Tasks list from staying on an
        // older snapshot if polling was interrupted after the backend finished.
        try {
          const refreshedTask = await fetchPubRunFastTaskById(taskId, {
            expectedUserId: userIdSnapshot,
          });
          if (
            currentUserIdRef.current === userIdSnapshot &&
            !controller.signal.aborted
          ) {
            setActiveTask((prev) =>
              preserveExistingTaskDates(prev, refreshedTask)
            );
            setHistoryTasks((prev) => upsertHistoryTask(prev, refreshedTask));
            if (isTerminalPubRunTaskStatus(refreshedTask.status)) {
              refreshEligibleReelsAfterTask();
            }
          }
        } catch {
          // Preserve the original polling error; the user can still use Refresh Task.
        }

        const message =
          err instanceof PubRunFastTaskError
            ? err.message
            : 'Unable to poll task status.';
        setFastError(message);
      } finally {
        if (fastAbortRef.current === controller) {
          fastAbortRef.current = null;
        }
      }
    },
    [onAddToast, loadEligibleReels, refreshEligibleReelsAfterTask]
  );

  const startMatrixPolling = useCallback(
    async (taskId: string, userIdSnapshot: string) => {
      matrixAbortRef.current?.abort();
      const controller = new AbortController();
      matrixAbortRef.current = controller;
      try {
        const finalTask = await pollMatrixRunTaskUntilTerminal(taskId, {
          signal: controller.signal,
          expectedUserId: userIdSnapshot,
          onProgress: (updatedTask) => {
            if (controller.signal.aborted || currentUserIdRef.current !== userIdSnapshot) return;
            setActiveMatrixTask(updatedTask);
            setMatrixHistoryTasks((prev) => upsertMatrixHistoryTask(prev, updatedTask));
          },
        });
        if (controller.signal.aborted || currentUserIdRef.current !== userIdSnapshot) return;
        setActiveMatrixTask(finalTask);
        setMatrixHistoryTasks((prev) => upsertMatrixHistoryTask(prev, finalTask));
        refreshEligibleReelsAfterTask();
        if (finalTask.status === 'Completed') {
          onAddToast?.({
            type: 'success',
            title: 'Matrix Run completed',
            message: `Extracted engagement metrics for ${finalTask.completedCount} of ${finalTask.totalCount} Reels.`,
          });
        } else if (finalTask.status === 'Partially Completed') {
          onAddToast?.({
            type: 'warning',
            title: 'Matrix Run partially completed',
            message: `${finalTask.completedCount} completed, ${finalTask.failedCount} unavailable or failed.`,
          });
        } else if (finalTask.status === 'Failed') {
          onAddToast?.({
            type: 'error',
            title: 'Matrix Run failed',
            message: finalTask.errorMessage || 'Unable to extract engagement metrics.',
          });
        }
      } catch (error) {
        if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) return;
        setMatrixError(error instanceof MatrixRunError ? error.message : 'Unable to poll Matrix Run task.');
      } finally {
        if (matrixAbortRef.current === controller) matrixAbortRef.current = null;
      }
    },
    [onAddToast, refreshEligibleReelsAfterTask]
  );

  const loadTaskById = useCallback(
    async (
      taskId: string,
      userIdSnapshot: string,
      options?: { silentError?: boolean; preserveNotice?: boolean }
    ) => {
      detailAbortRef.current?.abort();
      const controller = new AbortController();
      detailAbortRef.current = controller;

      setIsLoadingTaskDetail(true);
      setFastError(null);
      setSlowError(null);
      if (!options?.preserveNotice) {
        setSlowFallbackNotice(null);
      }

      try {
        const task = await fetchPubRunFastTaskById(taskId, {
          signal: controller.signal,
          expectedUserId: userIdSnapshot,
        });

        if (
          controller.signal.aborted ||
          currentUserIdRef.current !== userIdSnapshot
        ) {
          return;
        }

        setActiveTask(task);
        writeStoredSelectedTaskId(userIdSnapshot, task.id);
        setHistoryTasks((prev) => upsertHistoryTask(prev, task));

        if (!isTerminalPubRunTaskStatus(task.status)) {
          void startFastPolling(task.id, userIdSnapshot);
        }
      } catch (err) {
        if (
          controller.signal.aborted ||
          (err instanceof Error && err.name === 'AbortError')
        ) {
          return;
        }
        if (!options?.silentError) {
          const message =
            err instanceof PubRunFastTaskError
              ? err.message
              : 'Unable to load task details.';
          setFastError(message);
        }
      } finally {
        if (detailAbortRef.current === controller) {
          detailAbortRef.current = null;
        }
        if (!controller.signal.aborted) {
          setIsLoadingTaskDetail(false);
        }
      }
    },
    [startFastPolling]
  );

  const loadHistory = useCallback(
    async (options?: { restoreSelection?: boolean }) => {
      if (!isAuthenticated || !currentUserId) {
        setHistoryTasks([]);
        setHistoryLoading(false);
        setHistoryError(null);
        return;
      }

      const userIdSnapshot = currentUserId;
      historyAbortRef.current?.abort();
      const controller = new AbortController();
      historyAbortRef.current = controller;

      setHistoryLoading(true);
      setHistoryError(null);

      try {
        const tasks = await fetchPubRunFastHistory(HISTORY_LIMIT, {
          signal: controller.signal,
          expectedUserId: userIdSnapshot,
        });

        if (
          controller.signal.aborted ||
          currentUserIdRef.current !== userIdSnapshot
        ) {
          return;
        }

        setHistoryTasks(tasks);

        if (options?.restoreSelection && tasks.length > 0) {
          const storedTaskId = readStoredSelectedTaskId(userIdSnapshot);
          const candidateTask =
            (storedTaskId && tasks.find((t) => t.id === storedTaskId)) ||
            tasks[0];

          if (candidateTask) {
            await loadTaskById(candidateTask.id, userIdSnapshot, {
              silentError: true,
            });
          }
        }
      } catch (err) {
        if (
          controller.signal.aborted ||
          (err instanceof Error && err.name === 'AbortError')
        ) {
          return;
        }
        const message =
          err instanceof PubRunFastTaskError
            ? err.message
            : 'Unable to load Fast Pub Run task history.';
        setHistoryError(message);
      } finally {
        if (historyAbortRef.current === controller) {
          historyAbortRef.current = null;
        }
        if (!controller.signal.aborted) {
          setHistoryLoading(false);
        }
      }
    },
    [isAuthenticated, currentUserId, loadTaskById]
  );

  useEffect(() => {
    void loadHistory({ restoreSelection: true });
    return () => {
      historyAbortRef.current?.abort();
      historyAbortRef.current = null;
    };
  }, [loadHistory]);

  useEffect(() => {
    if (!isAuthenticated || !currentUserId) {
      setActiveMatrixTask(null);
      setMatrixHistoryTasks([]);
      return;
    }
    const userIdSnapshot = currentUserId;
    matrixHistoryAbortRef.current?.abort();
    const controller = new AbortController();
    matrixHistoryAbortRef.current = controller;
    void fetchMatrixRunHistory(HISTORY_LIMIT, {
      signal: controller.signal,
      expectedUserId: userIdSnapshot,
    }).then((tasks) => {
      if (controller.signal.aborted || currentUserIdRef.current !== userIdSnapshot) return;
      setMatrixHistoryTasks(tasks);
      setActiveMatrixTask(tasks[0] || null);
      const running = tasks.find((task) => !isTerminalMatrixRunStatus(task.status));
      if (running) void startMatrixPolling(running.id, userIdSnapshot);
    }).catch((error) => {
      if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) return;
      setMatrixError(error instanceof MatrixRunError ? error.message : 'Unable to load Matrix Run history.');
    }).finally(() => {
      if (matrixHistoryAbortRef.current === controller) matrixHistoryAbortRef.current = null;
    });
    return () => controller.abort();
  }, [isAuthenticated, currentUserId, startMatrixPolling]);

  // Restore Render Matrix history once when this page opens.
  useEffect(() => {
    if (!isAuthenticated || !currentUserId) {
      setRenderMatrixTasks([]);
      return;
    }
    let cancelled = false;
    fetchMatrixRunTasks(HISTORY_LIMIT).then((tasks) => {
      if (!cancelled && currentUserIdRef.current === currentUserId) setRenderMatrixTasks(tasks);
    }).catch((error) => {
      if (!cancelled) console.warn('[Matrix Run] Unable to restore Render task history:', error);
    });
    return () => { cancelled = true; };
  }, [isAuthenticated, currentUserId]);

  // Refresh shared Matrix task history when returning to this page from another tab/page.
  useEffect(() => {
    if (!isAuthenticated || !currentUserId) return;
    let cancelled = false;
    const refresh = async () => {
      if (document.visibilityState !== 'visible') return;
      try {
        const tasks = await fetchMatrixRunTasks(HISTORY_LIMIT);
        if (!cancelled && currentUserIdRef.current === currentUserId) setRenderMatrixTasks(tasks);
      } catch (error) {
        if (!cancelled) console.warn('[Matrix Run] Unable to refresh shared Render status:', error);
      }
    };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      cancelled = true;
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [isAuthenticated, currentUserId]);

  const renderMatrixQueueRunning = renderMatrixTasks.some((task) =>
    task.status === 'queued' || task.status === 'processing'
  );

  // Poll Render task history only while a Render Matrix task is active.
  useEffect(() => {
    if (!isAuthenticated || !currentUserId || !renderMatrixQueueRunning) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const tasks = await fetchMatrixRunTasks(HISTORY_LIMIT);
        if (!cancelled && currentUserIdRef.current === currentUserId) setRenderMatrixTasks(tasks);
      } catch (error) {
        if (!cancelled) console.warn('[Matrix Run] Render task status refresh failed:', error);
      }
    };
    const timer = window.setInterval(() => void poll(), 2500);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [isAuthenticated, currentUserId, renderMatrixQueueRunning]);

  const handleCreateHelperPairing = async () => {
    if (!isAuthenticated || !currentUserId || isCreatingHelperPairing) return;
    setIsCreatingHelperPairing(true);
    setHelperPairingCode(null);
    setHelperPairingExpiresAt(null);
    try {
      const pairing = await createFastHelperPairingCode();
      setHelperPairingCode(pairing.code);
      setHelperPairingExpiresAt(pairing.expiresAt);
      onAddToast?.({
        type: 'success',
        title: 'Local Helper pairing code created',
        message: 'Enter this one-time code in the Local Helper pairing command on your Windows laptop. The paired worker handles Fast Pub Run and Matrix Run.',
      });
    } catch (err) {
      const message = err instanceof PubRunFastTaskError
        ? err.message
        : 'Unable to create a Fast Helper pairing code.';
      onAddToast?.({ type: 'error', title: 'Pairing failed', message });
    } finally {
      setIsCreatingHelperPairing(false);
    }
  };

  const handleCopyHelperPairingCode = async () => {
    if (!helperPairingCode) return;
    try {
      await navigator.clipboard.writeText(helperPairingCode);
      onAddToast?.({ type: 'success', title: 'Copied', message: 'Fast Helper pairing code copied.' });
    } catch {
      onAddToast?.({ type: 'warning', title: 'Copy unavailable', message: 'Select and copy the pairing code manually.' });
    }
  };

  const handleStartFastRun = async () => {
    if (!isAuthenticated || !currentUserId) return;

    if (selectedEligibleReels.length === 0) {
      setFastError('Select at least one eligible Reel to start Fast Pub Run.');
      return;
    }

    if (selectedEligibleReels.length > MAX_FAST_TASK_ITEMS) {
      setFastError(
        `Maximum ${MAX_FAST_TASK_ITEMS} Reels allowed per Fast Pub Run task.`
      );
      return;
    }

    const userIdSnapshot = currentUserId;
    fastAbortRef.current?.abort();
    detailAbortRef.current?.abort();
    slowAbortRef.current?.abort();

    const controller = new AbortController();
    fastAbortRef.current = controller;

    setIsStartingFast(true);
    setFastError(null);
    setSlowError(null);
    setSlowFallbackNotice(null);

    try {
      const submissionItems = selectedEligibleReels.map((reel) => ({
        reelUrl: reel.reelUrl,
        username: reel.username,
        shortcode: reel.shortcode,
        analysisId: reel.analysisId,
      }));

      const createdTask = await createPubRunFastTask(submissionItems, {
        signal: controller.signal,
        expectedUserId: userIdSnapshot,
      });

      if (
        controller.signal.aborted ||
        currentUserIdRef.current !== userIdSnapshot
      ) {
        return;
      }

      setActiveTask(createdTask);
      writeStoredSelectedTaskId(userIdSnapshot, createdTask.id);
      setHistoryTasks((prev) => upsertHistoryTask(prev, createdTask));
      setSelectedKeys(new Set());

      onAddToast?.({
        type: 'info',
        title: 'Fast Pub Run started',
        message: `Queued ${createdTask.totalCount} ${
          createdTask.totalCount === 1 ? 'Reel' : 'Reels'
        } for fast extraction.`,
      });

      if (!isTerminalPubRunTaskStatus(createdTask.status) && createdTask.id) {
        void startFastPolling(createdTask.id, userIdSnapshot);
      }
    } catch (err) {
      if (
        controller.signal.aborted ||
        (err instanceof Error && err.name === 'AbortError')
      ) {
        return;
      }
      const message =
        err instanceof PubRunFastTaskError
          ? err.message
          : 'Unable to start Fast Pub Run.';
      setFastError(message);
      onAddToast?.({
        type: 'error',
        title: 'Fast Pub Run error',
        message,
      });
    } finally {
      if (fastAbortRef.current === controller) {
        fastAbortRef.current = null;
      }
      // Starting is only the submission phase. startFastPolling replaces and
      // aborts this controller after the task is created, so do not let that
      // expected abort leave the button stuck in its loading state.
      if (currentUserIdRef.current === userIdSnapshot) {
        setIsStartingFast(false);
      }
    }
  };

  const handleStartMatrixRun = async () => {
    if (!isAuthenticated || !currentUserId) return;
    if (selectedEligibleReels.length === 0) {
      setMatrixError('Select at least one Reel to start Matrix Run.');
      return;
    }
    if (selectedEligibleReels.length > MAX_FAST_TASK_ITEMS) {
      setMatrixError(`Maximum ${MAX_FAST_TASK_ITEMS} Reels allowed per Matrix Run task.`);
      return;
    }
    const userIdSnapshot = currentUserId;
    setIsStartingMatrix(true);
    setMatrixError(null);
    try {
      const task = await createMatrixRunTask(
        selectedEligibleReels.map((reel) => ({
          reelUrl: reel.reelUrl,
          username: reel.username,
          shortcode: reel.shortcode,
          analysisId: reel.analysisId,
        })),
        { expectedUserId: userIdSnapshot }
      );
      if (currentUserIdRef.current !== userIdSnapshot) return;
      setActiveMatrixTask(task);
      setMatrixHistoryTasks((prev) => upsertMatrixHistoryTask(prev, task));
      setSelectedKeys(new Set());
      onAddToast?.({
        type: 'info',
        title: 'Matrix Run started',
        message: `Queued ${task.totalCount} ${task.totalCount === 1 ? 'Reel' : 'Reels'} for local engagement extraction.`,
      });
      if (!isTerminalMatrixRunStatus(task.status)) void startMatrixPolling(task.id, userIdSnapshot);
    } catch (error) {
      const message = error instanceof MatrixRunError ? error.message : 'Unable to start Matrix Run.';
      setMatrixError(message);
      onAddToast?.({ type: 'error', title: 'Matrix Run error', message });
    } finally {
      setIsStartingMatrix(false);
    }
  };

  // Matrix Status is shared across the Local Helper and Render workers.
  // Prefer the newest task for a Reel, regardless of which page started it.
  const matrixStatusByShortcode = useMemo(() => {
    const statusByShortcode = new Map<string, { status: string; createdAt: string }>();
    const saveLatest = (shortcode: string, status: string, createdAt: string) => {
      const normalized = shortcode.trim();
      if (!normalized) return;
      const previous = statusByShortcode.get(normalized);
      const nextTime = Date.parse(createdAt) || 0;
      const previousTime = previous ? Date.parse(previous.createdAt) || 0 : -1;
      if (!previous || nextTime >= previousTime) {
        statusByShortcode.set(normalized, { status, createdAt });
      }
    };
    for (const task of matrixHistoryTasks) {
      for (const item of task.items) {
        saveLatest(item.shortcode, item.status, task.createdAt);
      }
    }
    for (const task of renderMatrixTasks) {
      for (const item of task.items || []) {
        const metadata = task.request_metadata?.item_metadata?.[item.normalized_url];
        const targets = metadata?.analysisTargets?.length
          ? metadata.analysisTargets
          : [{ shortcode: metadata?.shortcode || '' }];
        const status = item.status === 'pending' ? 'Pending'
          : item.status === 'processing' ? 'Processing'
          : item.status === 'completed' ? 'Completed'
          : item.status === 'skipped' ? 'Skipped' : 'Failed';
        for (const target of targets) {
          saveLatest(target.shortcode, status, task.created_at || '');
        }
      }
    }
    return statusByShortcode;
  }, [matrixHistoryTasks, renderMatrixTasks]);

  const failedFastItems = useMemo(
    () =>
      (activeTask?.items ?? []).filter(
        (item) =>
          item.status === 'Failed' && item.itemType === 'published_date_fast'
      ),
    [activeTask?.items]
  );

  const slowFallbackItems = useMemo(
    () =>
      (activeTask?.items ?? []).filter(
        (item) =>
          item.extractionMethod === 'SLOW_FALLBACK' ||
          item.itemType === 'published_date'
      ),
    [activeTask?.items]
  );

  const handleRunFailedUsingSlow = async () => {
    if (!isAuthenticated || !currentUserId || !activeTask || activeTask.type !== 'pub_run_fast') return;

    const userIdSnapshot = currentUserId;
    const taskId = activeTask.id;

    slowAbortRef.current?.abort();
    const controller = new AbortController();
    slowAbortRef.current = controller;

    setIsStartingSlow(true);
    setSlowError(null);

    try {
      const { converted, task: updatedTask } =
        await runFailedFastReelsUsingSlow(taskId, {
          signal: controller.signal,
          expectedUserId: userIdSnapshot,
        });

      if (
        controller.signal.aborted ||
        currentUserIdRef.current !== userIdSnapshot
      ) {
        return;
      }

      setActiveTask((prev) => preserveExistingTaskDates(prev, updatedTask));
      setHistoryTasks((prev) => upsertHistoryTask(prev, updatedTask));
      setSlowFallbackNotice({
        taskId: updatedTask.id,
        converted,
      });

      onAddToast?.({
        type: 'info',
        title: 'Slow fallback started',
        message: `Converted ${converted} failed Fast ${
          converted === 1 ? 'Reel' : 'Reels'
        } to Slow fallback.`,
      });

      if (!isTerminalPubRunTaskStatus(updatedTask.status)) {
        void startFastPolling(updatedTask.id, userIdSnapshot);
      }
    } catch (err) {
      if (
        controller.signal.aborted ||
        (err instanceof Error && err.name === 'AbortError')
      ) {
        return;
      }
      const message =
        err instanceof PubRunFastTaskError
          ? err.message
          : 'Unable to start Slow fallback for failed Reels.';
      setSlowError(message);
      onAddToast?.({
        type: 'error',
        title: 'Slow fallback error',
        message,
      });
    } finally {
      if (slowAbortRef.current === controller) {
        slowAbortRef.current = null;
      }
      if (!controller.signal.aborted) {
        setIsStartingSlow(false);
      }
    }
  };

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
          Your Reels Research Fast tasks are private to your authenticated ReelData account.
        </p>
      </div>
    );
  }

  const isTaskActive =
    activeTask !== null && !isTerminalPubRunTaskStatus(activeTask.status);
  const activeSuccessPct = activeTask
    ? calculateSuccessPercentage(activeTask.completedCount, activeTask.totalCount)
    : '0%';
  const activeProgressPct =
    activeTask && activeTask.totalCount > 0
      ? Math.min(
          100,
          Math.round(
            ((activeTask.completedCount + activeTask.failedCount) /
              activeTask.totalCount) *
              100
          )
        )
      : 0;

  const hasActiveFilters =
    Boolean(searchQuery.trim()) ||
    usernameFilter !== 'all' ||
    dateFilter !== 'all';

  return (
    <div className="space-y-6">
      {/* Header & Eligible Reels Selection Card */}
      <section
        aria-labelledby="reels-research-fast-heading"
        className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200/90 dark:border-slate-800 overflow-hidden"
      >
        <div className="p-5 sm:p-6 border-b border-slate-200/80 dark:border-slate-800 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4">
            <div className="space-y-1 max-w-2xl">
              <div className="flex flex-wrap items-center gap-2.5">
                <div className="w-8 h-8 rounded-xl bg-indigo-50 dark:bg-indigo-950/50 text-indigo-600 dark:text-indigo-400 flex items-center justify-center">
                  <Zap className="w-4 h-4" aria-hidden="true" />
                </div>
                <h2
                  id="reels-research-fast-heading"
                  className="font-display text-xl font-semibold text-slate-900 dark:text-white tracking-tight"
                >
                  Reels Research Fast
                </h2>
                {!eligibleLoading && !eligibleError && (
                  <span className="inline-flex items-center px-2.5 py-0.5 rounded-lg text-xs font-mono font-medium tabular-nums bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                    {eligibleReels.length} shared{' '}
                    {eligibleReels.length === 1 ? 'reel' : 'reels'}
                  </span>
                )}
              </div>
              <p className="text-sm text-slate-500 dark:text-slate-400">
                Choose Fast extraction for any Reel in the same shared dataset used by Reels Research. If Fast fails, you can optionally retry only those failed Reels with Slow.
              </p>
            </div>

            <button
              type="button"
              onClick={() => void loadEligibleReels()}
              disabled={eligibleLoading || isDeletingSelected}
              className="inline-flex items-center justify-center gap-2 px-3.5 py-2 text-sm font-medium rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed transition-colors whitespace-nowrap shrink-0 self-start sm:self-auto"
            >
              <RefreshCw
                className={`w-4 h-4 ${eligibleLoading ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>Refresh Reels</span>
            </button>
          </div>

          {/* Search & Filters Bar */}
          <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3 pt-3 border-t border-slate-100 dark:border-slate-800">
            <div className="flex flex-col sm:flex-row sm:items-center gap-2.5 flex-1 min-w-0">
              <div className="relative flex-1 min-w-0 sm:max-w-xs">
                <Search
                  className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                  aria-hidden="true"
                />
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search @username, shortcode, analysis..."
                  aria-label="Search username, shortcode, or analysis ID"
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

              <select
                value={usernameFilter}
                onChange={(e) => setUsernameFilter(e.target.value)}
                aria-label="Filter by username"
                className="h-9 px-3 text-xs font-medium rounded-xl bg-slate-50 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 focus:outline-none focus:ring-2 focus:ring-indigo-500/30"
              >
                <option value="all">
                  All Usernames ({availableUsernames.length})
                </option>
                {availableUsernames.map((uname) => (
                  <option key={uname} value={uname}>
                    @{uname}
                  </option>
                ))}
              </select>

              <select
                value={dateFilter}
                onChange={(e) =>
                  setDateFilter(e.target.value as EligibleDateFilter)
                }
                aria-label="Filter by publication date availability"
                className="h-9 px-3 text-xs font-medium rounded-xl bg-slate-50 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 focus:outline-none focus:ring-2 focus:ring-indigo-500/30"
              >
                <option value="all">All Reels</option>
                <option value="missing-date">Missing Published Date</option>
                <option value="has-date">Has Published Date</option>
              </select>

              {hasActiveFilters && (
                <button
                  type="button"
                  onClick={() => {
                    setSearchQuery('');
                    setUsernameFilter('all');
                    setDateFilter('all');
                  }}
                  className="h-9 px-3 text-xs font-medium rounded-xl border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors whitespace-nowrap"
                >
                  Reset Filters
                </button>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center px-2.5 py-1 rounded-lg text-xs font-mono font-medium tabular-nums bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
                Selected: {selectedEligibleReels.length} / {MAX_FAST_TASK_ITEMS}
              </span>

              <button
                type="button"
                onClick={handleStartFastRun}
                disabled={
                  isStartingFast ||
                  isStartingSlow ||
                  isDeletingSelected ||
                  selectedEligibleReels.length === 0 ||
                  selectedEligibleReels.length > MAX_FAST_TASK_ITEMS
                }
                className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:bg-indigo-600/50 text-white text-xs sm:text-sm font-medium shadow-xs transition-colors disabled:cursor-not-allowed"
              >
                {isStartingFast ? (
                  <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Play className="w-4 h-4" aria-hidden="true" />
                )}
                <span>
                  {isStartingFast
                    ? 'Starting Fast Pub Run...'
                    : 'Start Fast Pub Run'}
                </span>
              </button>
              <button
                type="button"
                onClick={handleStartMatrixRun}
                disabled={
                  isStartingMatrix ||
                  (activeMatrixTask !== null && !isTerminalMatrixRunStatus(activeMatrixTask.status)) ||
                  isStartingFast ||
                  isStartingSlow ||
                  isDeletingSelected ||
                  selectedEligibleReels.length === 0 ||
                  selectedEligibleReels.length > MAX_FAST_TASK_ITEMS
                }
                className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:bg-emerald-600/50 text-white text-xs sm:text-sm font-medium shadow-xs transition-colors disabled:cursor-not-allowed"
              >
                {isStartingMatrix ? (
                  <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                ) : (
                  <BarChart3 className="w-4 h-4" aria-hidden="true" />
                )}
                <span>{
                  isStartingMatrix
                    ? 'Starting Matrix Run...'
                    : activeMatrixTask && !isTerminalMatrixRunStatus(activeMatrixTask.status)
                      ? 'Matrix Run in progress'
                      : 'Matrix Run'
                }</span>
              </button>
              <button
                type="button"
                onClick={() => void handleDeleteSelectedReels()}
                disabled={isDeletingSelected || selectedEligibleReels.length === 0}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 disabled:bg-rose-600/50 text-white text-xs sm:text-sm font-medium shadow-xs transition-colors disabled:cursor-not-allowed"
              >
                {isDeletingSelected ? (
                  <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Trash2 className="w-4 h-4" aria-hidden="true" />
                )}
                <span>{isDeletingSelected ? 'Deleting Selected...' : 'Delete Selected'}</span>
              </button>
            </div>
          </div>

          {deleteError && (
            <div role="alert" className="rounded-xl border border-rose-200 dark:border-rose-800/60 bg-rose-50 dark:bg-rose-950/40 px-3.5 py-2.5 flex items-start gap-2 text-xs text-rose-700 dark:text-rose-300">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
              <span>{deleteError}</span>
            </div>
          )}

          {matrixError && (
            <div role="alert" className="rounded-xl border border-rose-200 dark:border-rose-800/60 bg-rose-50 dark:bg-rose-950/40 px-3.5 py-2.5 flex items-start gap-2 text-xs text-rose-700 dark:text-rose-300">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
              <span>{matrixError}</span>
            </div>
          )}

          {fastError && (
            <div
              role="alert"
              className="rounded-xl border border-rose-200 dark:border-rose-800/60 bg-rose-50 dark:bg-rose-950/40 px-3.5 py-2.5 flex items-start gap-2.5 text-xs text-rose-700 dark:text-rose-300"
            >
              <AlertCircle
                className="w-4 h-4 shrink-0 mt-0.5"
                aria-hidden="true"
              />
              <span>{fastError}</span>
            </div>
          )}

          {skippedIncompleteCount > 0 && (
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-950/50 px-3.5 py-2 flex items-center gap-2 text-xs text-slate-600 dark:text-slate-400">
              <Info className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>
                Excluded {skippedIncompleteCount} history{' '}
                {skippedIncompleteCount === 1 ? 'record' : 'records'} missing a valid UUID analysis ID, username, or Reel shortcode.
              </span>
            </div>
          )}
        </div>

        {/* Bulk Selection Bar */}
        {!eligibleLoading && !eligibleError && eligibleReels.length > 0 && (
          <div className="px-5 sm:px-6 py-2.5 bg-slate-50/70 dark:bg-slate-950/40 border-b border-slate-200/80 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-2.5 text-slate-600 dark:text-slate-300">
              <button
                type="button"
                onClick={handleSelectVisibleUpToLimit}
                disabled={filteredEligibleReels.length === 0}
                className="font-medium text-indigo-600 dark:text-indigo-400 hover:underline disabled:opacity-50"
              >
                Select visible (up to {MAX_FAST_TASK_ITEMS})
              </button>
              <span className="text-slate-400">•</span>
              <button
                type="button"
                onClick={handleSelectMissingDateReels}
                disabled={
                  !filteredEligibleReels.some(
                    (r) => r.existingPublishedAt === null
                  )
                }
                className="font-medium text-indigo-600 dark:text-indigo-400 hover:underline disabled:opacity-50 disabled:no-underline"
              >
                Select missing dates
              </button>
              {selectedKeys.size > 0 && (
                <>
                  <span className="text-slate-400">•</span>
                  <button
                    type="button"
                    onClick={handleClearSelection}
                    className="font-medium text-slate-500 dark:text-slate-400 hover:underline"
                  >
                    Clear selection
                  </button>
                </>
              )}
            </div>
            <span className="font-mono text-slate-500 dark:text-slate-400 tabular-nums">
              Showing {filteredEligibleReels.length} of {eligibleReels.length}{' '}
              Reels
            </span>
          </div>
        )}

        {/* Eligible Reels Table / States */}
        {eligibleLoading ? (
          <div className="p-8 flex flex-col items-center justify-center gap-2.5">
            <Loader2
              className="w-6 h-6 animate-spin text-indigo-600 dark:text-indigo-400"
              aria-hidden="true"
            />
            <p className="text-sm text-slate-500 dark:text-slate-400">
              Loading shared Reels Research records...
            </p>
          </div>
        ) : eligibleError ? (
          <div className="p-6">
            <div
              role="alert"
              className="rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 text-sm text-rose-700 dark:text-rose-300"
            >
              <div className="flex items-start gap-2.5">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{eligibleError}</span>
              </div>
              <button
                type="button"
                onClick={() => void loadEligibleReels()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-lg bg-rose-600 text-white hover:bg-rose-700 transition-colors self-start sm:self-auto"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Try Again</span>
              </button>
            </div>
          </div>
        ) : eligibleReels.length === 0 ? (
          <div className="py-12 px-6 text-center space-y-3">
            <div className="w-11 h-11 rounded-2xl bg-slate-100 dark:bg-slate-800 text-slate-400 flex items-center justify-center mx-auto">
              <Film className="w-5 h-5" />
            </div>
            <h3 className="font-display text-base font-semibold text-slate-900 dark:text-white">
              No Reels found
            </h3>
            <p className="text-sm text-slate-500 dark:text-slate-400 max-w-md mx-auto leading-relaxed">
              Run a Competitor Analysis first to add Reels to the shared Reels Research dataset.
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
        ) : filteredEligibleReels.length === 0 ? (
          <div className="py-10 px-6 text-center space-y-2.5">
            <p className="text-sm font-medium text-slate-700 dark:text-slate-200">
              No eligible Reels match your current filters
            </p>
            <button
              type="button"
              onClick={() => {
                setSearchQuery('');
                setUsernameFilter('all');
                setDateFilter('all');
              }}
              className="px-3.5 py-1.5 text-xs font-medium rounded-xl border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
            >
              Reset Filters
            </button>
          </div>
        ) : (
          <div className="overflow-x-auto max-h-[360px] overflow-y-auto">
            <table className="w-full min-w-[820px] text-left border-collapse">
              <thead className="sticky top-0 z-10">
                <tr className="border-b border-slate-200/80 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  <th className="py-3 pl-5 pr-2 w-10">
                    <button
                      type="button"
                      onClick={() => {
                        if (visibleAllSelected) {
                          handleClearSelection();
                        } else {
                          handleSelectVisibleUpToLimit();
                        }
                      }}
                      aria-label={
                        visibleAllSelected
                          ? 'Clear selected Reels'
                          : 'Select visible Reels'
                      }
                      className="inline-flex items-center justify-center text-slate-500 hover:text-indigo-600 dark:text-slate-400 dark:hover:text-indigo-400"
                    >
                      {visibleAllSelected ? (
                        <CheckSquare className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                      ) : (
                        <Square className="w-4 h-4" />
                      )}
                    </button>
                  </th>
                  <th className="py-3 px-3">Reel URL</th>
                  <th className="py-3 px-3">Username</th>
                  <th className="py-3 px-3">Shortcode</th>
                  <th className="py-3 px-3">Analysis ID</th>
                  <th className="py-3 px-3">Shared Status</th>
                  <th className="py-3 px-3">Published Date</th>
                  <th className="py-3 pl-3 pr-5">Matrix Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/70 dark:divide-slate-800/80 text-sm">
                {filteredEligibleReels.map((reel) => {
                  const isChecked = selectedKeys.has(reel.key);
                  const savedDate = formatLocalPublishedDate(
                    reel.existingPublishedAt
                  );
                  return (
                    <tr
                      key={reel.key}
                      className={`transition-colors ${
                        isChecked
                          ? 'bg-indigo-50/60 dark:bg-indigo-950/25'
                          : 'hover:bg-slate-50/80 dark:hover:bg-slate-800/40'
                      }`}
                    >
                      <td className="py-2.5 pl-5 pr-2 align-middle">
                        <input
                          type="checkbox"
                          checked={isChecked}
                          onChange={() => toggleSelectReel(reel)}
                          aria-label={`Select Reel ${reel.shortcode} from @${reel.username}`}
                          className="w-4 h-4 rounded border-slate-300 dark:border-slate-600 text-indigo-600 focus:ring-indigo-500 cursor-pointer"
                        />
                      </td>
                      <td className="py-2.5 px-3 align-middle max-w-[260px]">
                        <a
                          href={reel.reelUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1.5 font-mono text-xs text-indigo-600 dark:text-indigo-400 hover:underline max-w-full"
                          title={reel.reelUrl}
                        >
                          <span className="truncate">{reel.displayUrl}</span>
                          <ExternalLink
                            className="w-3.5 h-3.5 shrink-0"
                            aria-hidden="true"
                          />
                        </a>
                      </td>
                      <td className="py-2.5 px-3 align-middle whitespace-nowrap text-xs font-medium text-slate-800 dark:text-slate-100">
                        @{reel.username}
                      </td>
                      <td className="py-2.5 px-3 align-middle whitespace-nowrap font-mono text-xs font-semibold text-indigo-600 dark:text-indigo-400">
                        {reel.shortcode}
                      </td>
                      <td
                        className="py-2.5 px-3 align-middle whitespace-nowrap font-mono text-xs text-slate-500 dark:text-slate-400"
                        title={reel.analysisId}
                      >
                        {reel.analysisId.slice(0, 8)}…{reel.analysisId.slice(-4)}
                      </td>
                      <td className="py-2.5 px-3 align-middle whitespace-nowrap text-xs">
                        {reel.publishedAtStatus ? (
                          <span className={`font-semibold ${
                            reel.publishedAtStatus === 'completed'
                              ? 'text-emerald-600 dark:text-emerald-400'
                              : reel.publishedAtStatus === 'failed'
                                ? 'text-rose-600 dark:text-rose-400'
                                : reel.publishedAtStatus === 'unavailable'
                                  ? 'text-amber-600 dark:text-amber-400'
                                  : 'text-indigo-600 dark:text-indigo-400'
                          }`}>
                            {reel.publishedAtStatus === 'waiting'
                              ? 'Waiting'
                              : reel.publishedAtStatus.charAt(0).toUpperCase() + reel.publishedAtStatus.slice(1)}
                          </span>
                        ) : (
                          <span className="text-slate-400">Not started</span>
                        )}
                        {reel.publishedAtError && (
                          <p className="max-w-[180px] truncate text-[10px] text-rose-600" title={reel.publishedAtError}>
                            {reel.publishedAtError}
                          </p>
                        )}
                      </td>
                      <td className="py-2.5 px-3 align-middle whitespace-nowrap font-mono text-xs tabular-nums">
                        {savedDate === 'Unavailable' ? (
                          <span className="font-sans text-slate-400 dark:text-slate-500">
                            Unavailable
                          </span>
                        ) : (
                          <span className="text-slate-800 dark:text-slate-200">
                            {savedDate}
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 pl-3 pr-5 align-middle whitespace-nowrap text-xs">
                        {(() => {
                          const matrixStatus = matrixStatusByShortcode.get(reel.shortcode)?.status;
                          if (!matrixStatus) {
                            return <span className="text-slate-400 dark:text-slate-500">Not started</span>;
                          }
                          const colorClass =
                            matrixStatus === 'Completed'
                              ? 'text-emerald-600 dark:text-emerald-400'
                              : matrixStatus === 'Failed'
                                ? 'text-rose-600 dark:text-rose-400'
                                : matrixStatus === 'Processing'
                                  ? 'text-indigo-600 dark:text-indigo-400'
                                  : matrixStatus === 'Skipped'
                                    ? 'text-amber-600 dark:text-amber-400'
                                    : 'text-slate-600 dark:text-slate-400';
                          return <span className={`font-semibold ${colorClass}`}>{matrixStatus}</span>;
                        })()}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Fast-only Local Helper pairing. This does not touch Instagram Connection. */}
      <section
        aria-labelledby="fast-helper-pairing-heading"
        className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200/90 dark:border-slate-800 p-5 sm:p-6 space-y-3"
      >
        <div>
          <h2 id="fast-helper-pairing-heading" className="text-base font-semibold text-slate-900 dark:text-white">
            Local Helper — Fast Pub Run and Matrix Run
          </h2>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
            Pair this laptop once to process Fast Pub Run and Matrix Run using its existing Chrome Instagram session. Keep the Local Helper worker running while either task is queued. This is separate from Instagram Connection and does not transfer cookies or session data.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={() => void handleCreateHelperPairing()}
            disabled={isCreatingHelperPairing}
            className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-60"
          >
            {isCreatingHelperPairing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Zap className="h-4 w-4" />}
            {isCreatingHelperPairing ? 'Generating code...' : 'Pair Local Helper'}
          </button>
          {helperPairingCode && (
            <button
              type="button"
              onClick={() => void handleCopyHelperPairingCode()}
              className="inline-flex items-center gap-2 rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-2.5 text-sm font-medium text-slate-700 dark:text-slate-200"
            >
              Copy code
            </button>
          )}
        </div>
        {helperPairingCode && (
          <div className="rounded-xl border border-indigo-200 dark:border-indigo-900 bg-indigo-50/60 dark:bg-indigo-950/20 p-4">
            <p className="text-xs font-medium uppercase tracking-wide text-indigo-700 dark:text-indigo-300">One-time Local Helper pairing code</p>
            <p className="mt-1 font-mono text-2xl font-bold tracking-[0.18em] text-slate-900 dark:text-white">{helperPairingCode}</p>
            <p className="mt-2 text-xs text-slate-600 dark:text-slate-400">
              Expires {new Date(helperPairingExpiresAt || '').toLocaleTimeString()} — enter it only in the Local Helper CMD window. Do not share it.
            </p>
          </div>
        )}
      </section>

      {activeMatrixTask && (
        <section aria-labelledby="matrix-processing-heading" className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200/90 dark:border-slate-800 p-5 sm:p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="flex items-center gap-2">
                <h3 id="matrix-processing-heading" className="font-display text-base font-semibold text-slate-900 dark:text-white">Matrix Run — Engagement Extraction</h3>
                <span className={`rounded-md border px-2.5 py-1 text-xs font-medium ${
                  activeMatrixTask.status === 'Completed'
                    ? 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-900 dark:bg-emerald-950/30 dark:text-emerald-300'
                    : activeMatrixTask.status === 'Failed' || activeMatrixTask.status === 'Partially Completed'
                      ? 'border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-300'
                      : 'border-indigo-200 bg-indigo-50 text-indigo-700 dark:border-indigo-900 dark:bg-indigo-950/30 dark:text-indigo-300'
                }`}>{activeMatrixTask.status}</span>
              </div>
              <p className="mt-1 text-xs font-mono text-slate-500 dark:text-slate-400">Task ID: {activeMatrixTask.id}</p>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400">Local Chrome • batches of 5</p>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {[
              ['Total', activeMatrixTask.totalCount],
              ['Pending', activeMatrixTask.pendingCount],
              ['Processing', activeMatrixTask.processingCount],
              ['Completed', activeMatrixTask.completedCount],
              ['Failed', activeMatrixTask.failedCount],
            ].map(([label, value]) => (
              <div key={label} className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50 px-3 py-2">
                <p className="text-[11px] uppercase tracking-wide text-slate-500 dark:text-slate-400">{label}</p>
                <p className="mt-1 text-lg font-mono font-semibold text-slate-900 dark:text-white">{value}</p>
              </div>
            ))}
          </div>
          <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
            <div className="h-full rounded-full bg-emerald-600 transition-all" style={{ width: `${activeMatrixTask.totalCount ? Math.round(((activeMatrixTask.completedCount + activeMatrixTask.failedCount) / activeMatrixTask.totalCount) * 100) : 0}%` }} />
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400">Extracting Likes, Comments and Shares. Missing Instagram metrics remain blank; existing saved values are preserved.</p>
          {activeMatrixTask.items.length > 0 && (
            <div className="max-h-[320px] overflow-auto rounded-xl border border-slate-200 dark:border-slate-800">
              <table className="w-full min-w-[650px] text-left text-xs">
                <thead className="sticky top-0 bg-slate-50 dark:bg-slate-950 text-[10px] uppercase tracking-wide text-slate-500 dark:text-slate-400">
                  <tr>
                    <th className="px-3 py-2">Reel</th>
                    <th className="px-3 py-2">Username</th>
                    <th className="px-3 py-2 text-right">Likes</th>
                    <th className="px-3 py-2 text-right">Comments</th>
                    <th className="px-3 py-2 text-right">Shares</th>
                    <th className="px-3 py-2">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200/70 dark:divide-slate-800">
                  {activeMatrixTask.items.map((item) => (
                    <tr key={item.id}>
                      <td className="px-3 py-2">
                        <a href={item.reelUrl} target="_blank" rel="noopener noreferrer" className="font-mono text-indigo-600 dark:text-indigo-400 hover:underline" title={item.reelUrl}>{item.shortcode || 'Open Reel'}</a>
                      </td>
                      <td className="px-3 py-2 whitespace-nowrap">{item.username ? '@' + item.username : '—'}</td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums">{item.likes ?? '—'}</td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums">{item.comments ?? '—'}</td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums">{item.shares ?? '—'}</td>
                      <td className="px-3 py-2 whitespace-nowrap">{item.status}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {activeMatrixTask.errorMessage && <p className="text-xs text-rose-600 dark:text-rose-400">{activeMatrixTask.errorMessage}</p>}
        </section>
      )}

      {/* Processing & Results Section */}
      {isLoadingTaskDetail && !activeTask && (
        <section className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200/90 dark:border-slate-800 p-8 flex flex-col items-center justify-center gap-2.5">
          <Loader2
            className="w-6 h-6 animate-spin text-indigo-600 dark:text-indigo-400"
            aria-hidden="true"
          />
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Restoring Fast Pub Run task details...
          </p>
        </section>
      )}

      {activeTask && (
        <section
          aria-labelledby="fast-processing-heading"
          className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200/90 dark:border-slate-800 overflow-hidden"
        >
          <div className="p-5 sm:p-6 border-b border-slate-200/80 dark:border-slate-800 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div className="space-y-0.5">
                <div className="flex flex-wrap items-center gap-2.5">
                  <h3
                    id="fast-processing-heading"
                    className="font-display text-base font-semibold text-slate-900 dark:text-white"
                  >
                    Live Task Processing
                  </h3>
                  {renderTaskStatusBadge(activeTask.status, 'md')}
                  {isTaskActive && (
                    <span className="inline-flex items-center gap-1.5 text-xs text-indigo-600 dark:text-indigo-400">
                      <Loader2
                        className="w-3.5 h-3.5 animate-spin"
                        aria-hidden="true"
                      />
                      Updating live...
                    </span>
                  )}
                </div>
                <p className="text-xs font-mono text-slate-500 dark:text-slate-400">
                  Task ID: {activeTask.id} • Created{' '}
                  {formatTaskTimestamp(activeTask.createdAt)}
                </p>
              </div>

              <button
                type="button"
                onClick={() => {
                  if (currentUserId && activeTask.id) {
                    void loadTaskById(activeTask.id, currentUserId, {
                      preserveNotice: true,
                    });
                  }
                }}
                disabled={isLoadingTaskDetail}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700/70 transition-colors self-start disabled:opacity-60"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${isLoadingTaskDetail ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
                Refresh Task
              </button>
            </div>

            {/* 6 Core Processing Metrics */}
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
              <div className="rounded-xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50 px-3.5 py-2.5">
                <p className="text-[11px] font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  Total Reels
                </p>
                <p className="mt-1 text-lg font-mono font-semibold tabular-nums text-slate-900 dark:text-white">
                  {activeTask.totalCount}
                </p>
              </div>

              <div className="rounded-xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50 px-3.5 py-2.5">
                <p className="text-[11px] font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  Pending Reels
                </p>
                <p className="mt-1 text-lg font-mono font-semibold tabular-nums text-amber-600 dark:text-amber-400">
                  {activeTask.pendingCount}
                </p>
              </div>

              <div className="rounded-xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50 px-3.5 py-2.5">
                <p className="text-[11px] font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  Processing Reels
                </p>
                <p className="mt-1 text-lg font-mono font-semibold tabular-nums text-indigo-600 dark:text-indigo-400">
                  {activeTask.processingCount}
                </p>
              </div>

              <div className="rounded-xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50 px-3.5 py-2.5">
                <p className="text-[11px] font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  Completed Reels
                </p>
                <p className="mt-1 text-lg font-mono font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                  {activeTask.completedCount}
                </p>
              </div>

              <div className="rounded-xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50 px-3.5 py-2.5">
                <p className="text-[11px] font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  Failed Reels
                </p>
                <p className="mt-1 text-lg font-mono font-semibold tabular-nums text-rose-600 dark:text-rose-400">
                  {activeTask.failedCount}
                </p>
              </div>

              <div className="rounded-xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50 px-3.5 py-2.5">
                <p className="text-[11px] font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  Success Rate
                </p>
                <p className="mt-1 text-lg font-mono font-semibold tabular-nums text-slate-900 dark:text-white">
                  {activeSuccessPct}
                </p>
              </div>
            </div>

            {activeTask.totalCount > 0 && (
              <div className="h-2 w-full rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                <div
                  className="h-full bg-indigo-600 dark:bg-indigo-500 transition-all duration-300"
                  style={{ width: `${activeProgressPct}%` }}
                />
              </div>
            )}

            {activeTask.errorMessage && (
              <div className="rounded-xl border border-rose-200 dark:border-rose-800/60 bg-rose-50 dark:bg-rose-950/40 px-3.5 py-2.5 flex items-start gap-2 text-xs text-rose-700 dark:text-rose-300">
                <AlertCircle
                  className="w-4 h-4 shrink-0 mt-0.5"
                  aria-hidden="true"
                />
                <span>{activeTask.errorMessage}</span>
              </div>
            )}
          </div>

          {/* Slow Fallback Action Bar */}
          {activeTask.type === 'pub_run_fast' && (
          <div className="px-5 sm:px-6 py-3.5 bg-slate-50/70 dark:bg-slate-950/40 border-b border-slate-200/80 dark:border-slate-800 space-y-2.5">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div className="text-xs text-slate-600 dark:text-slate-300">
                {isTaskActive ? (
                  <span>
                    Wait for Fast extraction to finish before retrying any failed Fast Reels with Slow fallback.
                  </span>
                ) : failedFastItems.length > 0 ? (
                  <span className="font-medium">
                    {failedFastItems.length} failed Fast{' '}
                    {failedFastItems.length === 1 ? 'Reel' : 'Reels'} eligible
                    for Slow fallback. Successful Fast items are never rerun.
                  </span>
                ) : (
                  <span className="text-slate-500 dark:text-slate-400">
                    No failed Fast Reels available for Slow fallback on this task.
                  </span>
                )}
              </div>

              <button
                type="button"
                onClick={handleRunFailedUsingSlow}
                disabled={
                  isTaskActive ||
                  failedFastItems.length === 0 ||
                  isStartingSlow ||
                  isStartingFast
                }
                className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl border border-indigo-200 dark:border-indigo-800/70 bg-indigo-50 dark:bg-indigo-950/50 hover:bg-indigo-100 dark:hover:bg-indigo-900/60 text-indigo-700 dark:text-indigo-300 text-xs font-semibold transition-colors disabled:opacity-50 disabled:cursor-not-allowed self-start sm:self-auto"
              >
                {isStartingSlow ? (
                  <Loader2
                    className="w-3.5 h-3.5 animate-spin"
                    aria-hidden="true"
                  />
                ) : (
                  <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                <span>
                  {isStartingSlow
                    ? 'Starting Slow Fallback...'
                    : `Run Failed Reels Using Slow${
                        failedFastItems.length > 0
                          ? ` (${failedFastItems.length})`
                          : ''
                      }`}
                </span>
              </button>
            </div>

            {slowError && (
              <div
                role="alert"
                className="rounded-xl border border-rose-200 dark:border-rose-800/60 bg-rose-50 dark:bg-rose-950/40 px-3.5 py-2.5 flex items-start gap-2 text-xs text-rose-700 dark:text-rose-300"
              >
                <AlertCircle
                  className="w-4 h-4 shrink-0 mt-0.5"
                  aria-hidden="true"
                />
                <span>{slowError}</span>
              </div>
            )}

            {(slowFallbackNotice?.taskId === activeTask.id ||
              slowFallbackItems.length > 0) && (
              <div className="rounded-xl border border-amber-200/80 dark:border-amber-800/60 bg-amber-50/70 dark:bg-amber-950/30 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-900 dark:text-amber-200">
                <div className="flex items-center gap-2">
                  <CheckCircle2
                    className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0"
                    aria-hidden="true"
                  />
                  <span>
                    {slowFallbackNotice?.taskId === activeTask.id
                      ? `Slow fallback queued ${slowFallbackNotice.converted} failed Fast ${
                          slowFallbackNotice.converted === 1 ? 'Reel' : 'Reels'
                        } in-place on this task.`
                      : `Slow fallback active on ${slowFallbackItems.length} converted ${
                          slowFallbackItems.length === 1 ? 'Reel' : 'Reels'
                        }.`}
                  </span>
                </div>
                {slowFallbackItems.length > 0 && (
                  <span className="font-mono text-[11px] tabular-nums">
                    Slow items: {slowFallbackItems.filter((i) => i.status === 'Completed').length}{' '}
                    completed,{' '}
                    {
                      slowFallbackItems.filter(
                        (i) =>
                          i.status === 'Pending' || i.status === 'Processing'
                      ).length
                    }{' '}
                    in queue,{' '}
                    {slowFallbackItems.filter((i) => i.status === 'Failed').length}{' '}
                    failed
                  </span>
                )}
              </div>
            )}
          </div>
          )}

          {/* Results Table */}
          {activeTask.items.length === 0 ? (
            <div className="p-10 text-center space-y-2">
              <Clock
                className="w-6 h-6 text-slate-400 mx-auto"
                aria-hidden="true"
              />
              <p className="text-sm font-medium text-slate-700 dark:text-slate-200">
                {isTaskActive
                  ? 'Waiting for Reel extraction results...'
                  : 'No Reel items returned for this task.'}
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[880px] text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200/80 dark:border-slate-800 bg-slate-50/90 dark:bg-slate-950/60 text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    <th className="py-3 pl-5 pr-3">Reel URL</th>
                    <th className="py-3 px-3">Username</th>
                    <th className="py-3 px-3">Shortcode</th>
                    <th className="py-3 px-3">Published Date</th>
                    <th className="py-3 px-3">Published Time</th>
                    <th className="py-3 px-3">Status</th>
                    <th className="py-3 pl-3 pr-5">Extraction Method</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200/70 dark:divide-slate-800/80 text-sm">
                  {activeTask.items.map((item) => {
                    const displayUrl = item.reelUrl
                      .replace(/^https?:\/\/(www\.)?/i, '')
                      .replace(/\/+$/, '');
                    const pubDateText = formatLocalPublishedDate(item.publishedAt);
                    const pubTimeText = formatLocalPublishedTime(item.publishedAt);

                    return (
                      <tr
                        key={item.id}
                        className="hover:bg-slate-50/80 dark:hover:bg-slate-800/40 transition-colors"
                      >
                        <td className="py-3 pl-5 pr-3 align-middle max-w-[260px]">
                          {item.reelUrl ? (
                            <a
                              href={item.reelUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1.5 font-mono text-xs text-indigo-600 dark:text-indigo-400 hover:underline max-w-full"
                              title={item.reelUrl}
                            >
                              <span className="truncate">{displayUrl}</span>
                              <ExternalLink
                                className="w-3.5 h-3.5 shrink-0"
                                aria-hidden="true"
                              />
                            </a>
                          ) : (
                            <span className="text-xs text-slate-400">
                              Unavailable
                            </span>
                          )}
                        </td>

                        <td className="py-3 px-3 align-middle whitespace-nowrap">
                          {item.username ? (
                            <span className="font-medium text-slate-800 dark:text-slate-100">
                              @{item.username}
                            </span>
                          ) : (
                            <span className="text-xs text-slate-400 dark:text-slate-500">
                              Unavailable
                            </span>
                          )}
                        </td>

                        <td className="py-3 px-3 align-middle whitespace-nowrap">
                          <span className="font-mono text-xs text-slate-700 dark:text-slate-300">
                            {item.shortcode || 'Unavailable'}
                          </span>
                        </td>

                        <td className="py-3 px-3 align-middle whitespace-nowrap font-mono text-xs tabular-nums">
                          {pubDateText === 'Unavailable' ? (
                            <span className="text-slate-400 dark:text-slate-500 font-sans">
                              Unavailable
                            </span>
                          ) : (
                            <span className="text-slate-800 dark:text-slate-200">
                              {pubDateText}
                            </span>
                          )}
                        </td>

                        <td className="py-3 px-3 align-middle whitespace-nowrap font-mono text-xs tabular-nums">
                          {pubTimeText === 'Unavailable' ? (
                            <span className="text-slate-400 dark:text-slate-500 font-sans">
                              Unavailable
                            </span>
                          ) : (
                            <span className="text-slate-800 dark:text-slate-200">
                              {pubTimeText}
                            </span>
                          )}
                        </td>

                        <td className="py-3 px-3 align-middle">
                          <div className="space-y-1">
                            {renderItemStatusBadge(item.status)}
                            {item.status === 'Failed' && item.errorMessage && (
                              <p
                                className="text-[11px] text-rose-600 dark:text-rose-400 max-w-[220px] truncate"
                                title={item.errorMessage}
                              >
                                {item.errorMessage}
                              </p>
                            )}
                          </div>
                        </td>

                        <td className="py-3 pl-3 pr-5 align-middle whitespace-nowrap">
                          <span
                            className={`inline-flex items-center px-2 py-0.5 rounded-md border font-mono text-[11px] font-medium ${
                              item.extractionMethod === 'SLOW_FALLBACK'
                                ? 'bg-amber-50 text-amber-700 border-amber-200/80 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-800/60'
                                : 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700'
                            }`}
                          >
                            {item.extractionMethod}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {/* Shared Fast and Slow Task History (Latest 20) */}
      <section
        aria-labelledby="fast-history-heading"
        className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200/90 dark:border-slate-800 overflow-hidden"
      >
        <div className="p-5 sm:p-6 border-b border-slate-200/80 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <History
              className="w-4 h-4 text-slate-500 dark:text-slate-400"
              aria-hidden="true"
            />
            <div>
              <h3
                id="fast-history-heading"
                className="font-display text-base font-semibold text-slate-900 dark:text-white"
              >
                Recent Reels Research Tasks
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Latest {HISTORY_LIMIT} private Fast and Slow runs for your account. Select any task to view its results.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => void loadHistory()}
            disabled={historyLoading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700/70 transition-colors self-start disabled:opacity-60"
          >
            <RefreshCw
              className={`w-3.5 h-3.5 ${historyLoading ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            Refresh History
          </button>
        </div>

        {historyLoading && historyTasks.length === 0 ? (
          <div className="p-10 flex flex-col items-center justify-center gap-2.5">
            <Loader2
              className="w-6 h-6 animate-spin text-indigo-600 dark:text-indigo-400"
              aria-hidden="true"
            />
            <p className="text-sm text-slate-500 dark:text-slate-400">
              Loading shared Reels Research history...
            </p>
          </div>
        ) : historyError ? (
          <div className="p-8 text-center space-y-3">
            <div className="w-10 h-10 rounded-xl bg-rose-50 dark:bg-rose-950/40 text-rose-600 dark:text-rose-400 flex items-center justify-center mx-auto">
              <AlertCircle className="w-5 h-5" aria-hidden="true" />
            </div>
            <p className="text-sm text-rose-600 dark:text-rose-400">
              {historyError}
            </p>
            <button
              type="button"
              onClick={() => void loadHistory()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
            >
              <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
              Retry
            </button>
          </div>
        ) : historyTasks.length === 0 ? (
          <div className="p-10 text-center space-y-1.5">
            <p className="text-sm font-medium text-slate-700 dark:text-slate-200">
              No Reels Research tasks yet
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Select eligible Reels above and click Start Fast Pub Run.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[720px] text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200/80 dark:border-slate-800 bg-slate-50/90 dark:bg-slate-950/60 text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  <th className="py-3 pl-5 pr-3">Task ID</th>
                  <th className="py-3 px-3">Created</th>
                  <th className="py-3 px-3">Method</th>
                  <th className="py-3 px-3">Status</th>
                  <th className="py-3 px-3">Reels</th>
                  <th className="py-3 px-3">Completed / Failed</th>
                  <th className="py-3 px-3">Success %</th>
                  <th className="py-3 pl-3 pr-5 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/70 dark:divide-slate-800/80 text-sm">
                {historyTasks.map((task) => {
                  const isActive = activeTask?.id === task.id;
                  return (
                    <tr
                      key={task.id}
                      className={`transition-colors ${
                        isActive
                          ? 'bg-indigo-50/60 dark:bg-indigo-950/25'
                          : 'hover:bg-slate-50/80 dark:hover:bg-slate-800/40'
                      }`}
                    >
                      <td className="py-3 pl-5 pr-3 align-middle font-mono text-xs text-slate-800 dark:text-slate-200">
                        {task.id}
                      </td>
                      <td className="py-3 px-3 align-middle whitespace-nowrap text-xs text-slate-600 dark:text-slate-400 font-mono tabular-nums">
                        {formatTaskTimestamp(task.createdAt)}
                      </td>
                      <td className="py-3 px-3 align-middle">
                        <span className={`inline-flex items-center px-2 py-0.5 rounded-md border font-mono text-[11px] font-medium ${task.type === 'pub_run_fast' ? 'bg-indigo-50 text-indigo-700 border-indigo-200 dark:bg-indigo-950/40 dark:text-indigo-300 dark:border-indigo-800' : 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700'}`}>
                          {task.type === 'pub_run_fast' ? 'FAST' : 'SLOW'}
                        </span>
                      </td>
                      <td className="py-3 px-3 align-middle">
                        {renderTaskStatusBadge(task.status)}
                      </td>
                      <td className="py-3 px-3 align-middle font-mono text-xs tabular-nums text-slate-700 dark:text-slate-300">
                        {task.totalCount}
                      </td>
                      <td className="py-3 px-3 align-middle font-mono text-xs tabular-nums">
                        <span className="text-emerald-600 dark:text-emerald-400">
                          {task.completedCount}
                        </span>
                        <span className="text-slate-400 mx-1">/</span>
                        <span className="text-rose-600 dark:text-rose-400">
                          {task.failedCount}
                        </span>
                      </td>
                      <td className="py-3 px-3 align-middle font-mono text-xs tabular-nums text-slate-800 dark:text-slate-200">
                        {calculateSuccessPercentage(
                          task.completedCount,
                          task.totalCount
                        )}
                      </td>
                      <td className="py-3 pl-3 pr-5 align-middle text-right">
                        <button
                          type="button"
                          onClick={() => {
                            if (currentUserId) {
                              void loadTaskById(task.id, currentUserId);
                            }
                          }}
                          disabled={isLoadingTaskDetail && isActive}
                          className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors ${
                            isActive
                              ? 'bg-indigo-600 text-white'
                              : 'border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
                          }`}
                        >
                          {isActive ? 'Viewing' : 'View Results'}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
