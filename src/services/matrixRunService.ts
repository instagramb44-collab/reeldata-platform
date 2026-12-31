import { supabase } from '../lib/supabaseClient';
import { getAuthenticatedPlatformAccessToken } from './pubRunFastTaskService';
import { parseInstagramReelUrl } from './reelDataService';

const MATRIX_EDGE_URL =
  'https://idsvtzsravxgxpotkfzc.supabase.co/functions/v1/matrix-run';
const POLL_INTERVAL_MS = 2000;
const MAX_MATRIX_ITEMS = 100;

export type MatrixRunStatus =
  | 'Queued'
  | 'Processing'
  | 'Completed'
  | 'Partially Completed'
  | 'Failed'
  | 'Cancelled';

export interface MatrixRunSubmissionItem {
  reelUrl: string;
  username: string;
  shortcode: string;
  analysisId: string;
}

export interface MatrixRunTaskItem {
  id: string;
  reelUrl: string;
  shortcode: string;
  username: string | null;
  status: 'Pending' | 'Processing' | 'Completed' | 'Failed' | 'Skipped';
  likes: number | null;
  comments: number | null;
  shares: number | null;
  errorMessage: string | null;
}

export interface MatrixRunTaskRecord {
  id: string;
  userId: string | null;
  status: MatrixRunStatus;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  totalCount: number;
  completedCount: number;
  failedCount: number;
  pendingCount: number;
  processingCount: number;
  errorMessage: string | null;
  items: MatrixRunTaskItem[];
}

export class MatrixRunError extends Error {
  status: number;
  code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'MatrixRunError';
    this.status = status;
    this.code = code;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function readString(record: Record<string, unknown> | null, ...keys: string[]): string {
  if (!record) return '';
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function readCount(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

function normalizeTaskStatus(value: unknown): MatrixRunStatus {
  const status = typeof value === 'string' ? value.toLowerCase().replace(/[\s-]+/g, '_') : '';
  if (status === 'processing' || status === 'running') return 'Processing';
  if (status === 'completed' || status === 'complete' || status === 'success') return 'Completed';
  if (status === 'partially_completed' || status === 'partial') return 'Partially Completed';
  if (status === 'failed' || status === 'error') return 'Failed';
  if (status === 'cancelled' || status === 'canceled') return 'Cancelled';
  return 'Queued';
}

function normalizeItemStatus(value: unknown): MatrixRunTaskItem['status'] {
  const status = typeof value === 'string' ? value.toLowerCase() : '';
  if (status === 'completed' || status === 'success') return 'Completed';
  if (status === 'failed' || status === 'error') return 'Failed';
  if (status === 'processing' || status === 'running') return 'Processing';
  if (status === 'skipped') return 'Skipped';
  return 'Pending';
}

function parseTask(payload: unknown, expectedUserId?: string | null): MatrixRunTaskRecord {
  const root = asRecord(payload);
  const task = asRecord(root?.task) || asRecord(root?.job) || root;
  if (!task) throw new MatrixRunError('Backend returned an invalid Matrix Run task.', 502, 'invalid_task');

  const id = readString(task, 'id', 'taskId', 'task_id', 'jobId', 'job_id');
  if (!id) throw new MatrixRunError('Matrix Run task ID is missing.', 502, 'missing_task_id');

  const userId = readString(task, 'user_id', 'userId') || null;
  if (expectedUserId && userId && expectedUserId !== userId) {
    throw new MatrixRunError('You do not have permission to access this Matrix Run task.', 403, 'task_forbidden');
  }

  const requestMetadata = asRecord(task.request_metadata) || asRecord(task.requestMetadata);
  const itemMetadata = asRecord(requestMetadata?.item_metadata) || {};
  const rawItems = Array.isArray(task.items) ? task.items : [];
  const items: MatrixRunTaskItem[] = rawItems.map((entry, index) => {
    const item = asRecord(entry) || {};
    const result = asRecord(item.result);
    const metrics = asRecord(result?.metrics) || {};
    const extracted = asRecord(result?.extracted_data) || asRecord(result?.extractedData) || {};
    const url = readString(item, 'normalized_url', 'normalizedUrl', 'input_url', 'inputUrl');
    const meta = asRecord(itemMetadata[url]) || {};
    const shortcode = readString(meta, 'shortcode') || (parseInstagramReelUrl(url).shortcode || '');
    const username = readString(meta, 'username', 'creatorUsername') || null;
    return {
      id: readString(item, 'id', 'itemId', 'item_id') || id + '-' + index,
      reelUrl: url,
      shortcode,
      username,
      status: normalizeItemStatus(item.status),
      likes: readCount(metrics.likes ?? extracted.likes),
      comments: readCount(metrics.comments ?? extracted.comments),
      shares: readCount(metrics.shares ?? extracted.shares),
      errorMessage: readString(item, 'error_message', 'errorMessage', 'error') || null,
    };
  });

  const count = (key: string) => readCount(task[key]) ?? 0;
  const totalCount = count('total_items') || count('totalCount') || items.length;
  const completedCount = items.length
    ? items.filter((item) => item.status === 'Completed').length
    : count('completed_items');
  const failedCount = items.length
    ? items.filter((item) => item.status === 'Failed').length
    : count('failed_items');
  const processingCount = items.filter((item) => item.status === 'Processing').length;
  const pendingCount = items.length
    ? items.filter((item) => item.status === 'Pending').length
    : Math.max(0, totalCount - completedCount - failedCount - processingCount);

  return {
    id,
    userId,
    status: normalizeTaskStatus(task.status),
    createdAt: readString(task, 'created_at', 'createdAt') || new Date().toISOString(),
    startedAt: readString(task, 'started_at', 'startedAt') || null,
    completedAt: readString(task, 'completed_at', 'completedAt') || null,
    totalCount,
    completedCount,
    failedCount,
    pendingCount,
    processingCount,
    errorMessage: readString(task, 'error_message', 'errorMessage', 'error') || null,
    items,
  };
}

async function requestJson(
  url: string,
  init: RequestInit = {},
  signal?: AbortSignal
): Promise<unknown> {
  if (!supabase) throw new MatrixRunError('Supabase authentication is not configured.', 401, 'auth_not_configured');
  const token = await getAuthenticatedPlatformAccessToken();
  const headers = new Headers(init.headers);
  headers.set('Authorization', 'Bearer ' + token);
  headers.set('apikey', supabase.supabaseKey);
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');

  let response: Response;
  try {
    response = await fetch(url, { ...init, headers, signal, cache: 'no-store' });
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw error;
    throw new MatrixRunError(
      error instanceof Error ? 'Unable to reach Matrix Run backend: ' + error.message : 'Unable to reach Matrix Run backend.',
      0,
      'network_error'
    );
  }
  if (!response.ok) {
    let message = '';
    try {
      const body = await response.json() as Record<string, unknown>;
      message = readString(body, 'error', 'message');
    } catch {
      message = '';
    }
    throw new MatrixRunError(message || 'Matrix Run request failed (HTTP ' + response.status + ').', response.status);
  }
  try {
    return await response.json();
  } catch {
    throw new MatrixRunError('Matrix Run backend returned invalid JSON.', 502, 'invalid_json');
  }
}

export function isTerminalMatrixRunStatus(status: MatrixRunStatus): boolean {
  return status === 'Completed' || status === 'Partially Completed' ||
    status === 'Failed' || status === 'Cancelled';
}

export async function createMatrixRunTask(
  submittedItems: MatrixRunSubmissionItem[],
  options?: { signal?: AbortSignal; expectedUserId?: string | null }
): Promise<MatrixRunTaskRecord> {
  if (!submittedItems.length) throw new MatrixRunError('Select at least one Reel for Matrix Run.', 400, 'empty_items');
  if (submittedItems.length > MAX_MATRIX_ITEMS) {
    throw new MatrixRunError('Maximum ' + MAX_MATRIX_ITEMS + ' Reels are allowed per Matrix Run.', 400, 'too_many_items');
  }
  const validated = submittedItems.map((item) => {
    const parsed = parseInstagramReelUrl(item.reelUrl);
    const username = item.username.trim().replace(/^@+/, '');
    if (!parsed.valid || !parsed.normalizedUrl || parsed.shortcode !== item.shortcode ||
      !/^[A-Za-z0-9._]{1,30}$/.test(username) ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(item.analysisId)) {
      throw new MatrixRunError('One or more selected Reels have invalid URL or analysis details.', 400, 'invalid_item');
    }
    return { reelUrl: parsed.normalizedUrl, username, shortcode: parsed.shortcode, analysisId: item.analysisId };
  });
  const payload = await requestJson(MATRIX_EDGE_URL, {
    method: 'POST',
    body: JSON.stringify({ action: 'create', items: validated }),
  }, options?.signal);
  return parseTask(payload, options?.expectedUserId);
}

export async function fetchMatrixRunTaskById(
  taskId: string,
  options?: { signal?: AbortSignal; expectedUserId?: string | null }
): Promise<MatrixRunTaskRecord> {
  const payload = await requestJson(
    MATRIX_EDGE_URL + '?action=get&id=' + encodeURIComponent(taskId),
    { method: 'GET' },
    options?.signal
  );
  return parseTask(payload, options?.expectedUserId);
}

export async function fetchMatrixRunHistory(
  limit = 20,
  options?: { signal?: AbortSignal; expectedUserId?: string | null }
): Promise<MatrixRunTaskRecord[]> {
  const payload = await requestJson(
    MATRIX_EDGE_URL + '?action=list&limit=' + encodeURIComponent(String(Math.min(50, Math.max(1, limit)))),
    { method: 'GET' },
    options?.signal
  );
  const root = asRecord(payload);
  const list = Array.isArray(root?.items) ? root.items : [];
  return list.map((item) => parseTask(item, options?.expectedUserId))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
  return new Promise((resolve, reject) => {
    const finish = () => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    };
    const timer = window.setTimeout(finish, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function pollMatrixRunTaskUntilTerminal(
  taskId: string,
  options?: {
    signal?: AbortSignal;
    expectedUserId?: string | null;
    onProgress?: (task: MatrixRunTaskRecord) => void;
  }
): Promise<MatrixRunTaskRecord> {
  let delay = POLL_INTERVAL_MS;
  while (!options?.signal?.aborted) {
    let task: MatrixRunTaskRecord;
    try {
      task = await fetchMatrixRunTaskById(taskId, options);
      delay = POLL_INTERVAL_MS;
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw error;
      if (error instanceof MatrixRunError && [401, 403, 404].includes(error.status)) throw error;
      await wait(delay, options?.signal);
      delay = Math.min(delay * 2, 15000);
      continue;
    }
    options?.onProgress?.(task);
    if (isTerminalMatrixRunStatus(task.status)) return task;
    await wait(POLL_INTERVAL_MS, options?.signal);
  }
  throw new DOMException('Aborted', 'AbortError');
}
