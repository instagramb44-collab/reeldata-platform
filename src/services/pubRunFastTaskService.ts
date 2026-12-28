import { supabase } from '../lib/supabaseClient';
import type {
  EligibleFastReelRecord,
  PubRunExtractionMethod,
  PubRunFastResultItem,
  PubRunFastSlowFallbackResult,
  PubRunFastSubmissionItem,
  PubRunFastTaskRecord,
  PubRunItemStatus,
  PubRunItemType,
  PubRunTaskStatus,
} from '../types/pubRunFast';
import type { CompetitorAnalysisRecord } from '../types/reeldata';
import { parseInstagramReelUrl } from './reelDataService';
import {
  getReelDataApiBaseUrl,
  validateInstagramProfileUrl,
} from './reelProfileService';

const INSTAGRAM_USERNAME_REGEX = /^[A-Za-z0-9._]{1,30}$/;
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_FAST_TASK_ITEMS = 100;
const FAST_EDGE_URL = 'https://idsvtzsravxgxpotkfzc.supabase.co/functions/v1/pub-run-fast';
const POLL_INTERVAL_MS = 2000;
const SENSITIVE_KEY_PATTERN =
  /password|token|secret|authorization|cookie|credential/i;

export { MAX_FAST_TASK_ITEMS };

export class PubRunFastTaskError extends Error {
  status: number;
  code?: string;
  taskId?: string;

  constructor(
    message: string,
    status: number,
    code?: string,
    taskId?: string
  ) {
    super(message);
    this.name = 'PubRunFastTaskError';
    this.status = status;
    this.code = code;
    this.taskId = taskId;
  }
}

export function isValidUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value.trim());
}

export function isValidInstagramUsername(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const cleaned = value.trim().replace(/^@+/, '');
  return Boolean(cleaned && INSTAGRAM_USERNAME_REGEX.test(cleaned));
}

/**
 * Extracts eligible Fast Pub Run Reels from existing Competitor Analysis history.
 * Requires a valid UUID analysisId, valid Instagram username, and valid Reel URL.
 * The shortcode is always derived from the validated URL; never fabricate IDs or usernames.
 */
export function extractEligibleFastReels(
  analyses: CompetitorAnalysisRecord[]
): {
  eligibleReels: EligibleFastReelRecord[];
  skippedIncompleteCount: number;
} {
  const eligibleReels: EligibleFastReelRecord[] = [];
  const seenKeys = new Set<string>();
  let skippedIncompleteCount = 0;

  for (const analysis of analyses) {
    if (!analysis.reels || analysis.reels.length === 0) {
      continue;
    }

    const analysisId = typeof analysis.id === 'string' ? analysis.id.trim() : '';
    const rawUsername = (
      analysis.profile?.username ||
      analysis.targetUsername ||
      ''
    )
      .trim()
      .replace(/^@+/, '');

    const hasValidAnalysisContext =
      isValidUuid(analysisId) && isValidInstagramUsername(rawUsername);

    if (!hasValidAnalysisContext) {
      skippedIncompleteCount += analysis.reels.length;
      continue;
    }

    const rawFollowers = analysis.profile?.followersCount;
    const followersCount =
      rawFollowers !== undefined &&
      rawFollowers !== null &&
      Number.isFinite(rawFollowers)
        ? rawFollowers
        : null;

    const analysisCreatedAt = analysis.completedAt || analysis.createdAt;

    for (const reel of analysis.reels) {
      const rawUrl = typeof reel.reelUrl === 'string' ? reel.reelUrl.trim() : '';
      const rawShortcode =
        typeof reel.shortcode === 'string' ? reel.shortcode.trim() : '';
      const isSyntheticShortcode = /^reel-\d+$/i.test(rawShortcode);

      let parsed = rawUrl ? parseInstagramReelUrl(rawUrl) : null;
      if ((!parsed || !parsed.valid) && rawShortcode && !isSyntheticShortcode) {
        parsed = parseInstagramReelUrl(
          `https://www.instagram.com/reel/${encodeURIComponent(rawShortcode)}/`
        );
      }

      if (!parsed || !parsed.valid || !parsed.normalizedUrl || !parsed.shortcode) {
        skippedIncompleteCount++;
        continue;
      }

      // The Reel URL is canonical. Older history rows can contain truncated
      // shortcode values (for example "g" or "f"); trust the shortcode parsed
      // from a valid Reel URL instead of excluding an otherwise valid record.
      const key = `${analysisId}::${parsed.shortcode}`;
      if (seenKeys.has(key)) {
        continue;
      }
      seenKeys.add(key);

      const displayUrl = parsed.normalizedUrl
        .replace(/^https?:\/\/(www\.)?/i, '')
        .replace(/\/+$/, '');

      const views =
        reel.views !== undefined &&
        reel.views !== null &&
        Number.isFinite(reel.views)
          ? reel.views
          : null;

      const existingPublishedAt =
        typeof reel.publishedAt === 'string' && reel.publishedAt.trim()
          ? parseTimestampValue(reel.publishedAt.trim())
          : null;

      eligibleReels.push({
        key,
        analysisId,
        reelUrl: parsed.normalizedUrl,
        displayUrl,
        username: rawUsername,
        shortcode: parsed.shortcode,
        followersCount,
        views,
        existingPublishedAt,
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
        publishedAtMethod:
          reel.publishedAtMethod === 'fast' || reel.publishedAtMethod === 'slow'
            ? reel.publishedAtMethod
            : null,
        analysisCreatedAt,
      });
    }
  }

  return {
    eligibleReels,
    skippedIncompleteCount,
  };
}

function asObjectRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function pickString(
  sources: Array<Record<string, unknown> | null>,
  keys: string[]
): string {
  for (const src of sources) {
    if (!src) continue;
    for (const key of keys) {
      const value = src[key];
      if (typeof value === 'string' && value.trim()) {
        return value.trim();
      }
    }
  }
  return '';
}

function pickNullableNonNegativeInt(
  sources: Array<Record<string, unknown> | null>,
  keys: string[]
): number | null {
  for (const src of sources) {
    if (!src) continue;
    for (const key of keys) {
      const value = src[key];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        return Math.floor(value);
      }
      if (typeof value === 'string' && value.trim()) {
        const parsed = Number(value.trim());
        if (Number.isFinite(parsed) && parsed >= 0) {
          return Math.floor(parsed);
        }
      }
    }
  }
  return null;
}

function parseTimestampValue(rawValue: unknown): string | null {
  if (rawValue === null || rawValue === undefined) {
    return null;
  }

  if (typeof rawValue === 'number') {
    if (!Number.isFinite(rawValue) || rawValue <= 0) {
      return null;
    }
    const ms = rawValue < 1e12 ? rawValue * 1000 : rawValue;
    const date = new Date(ms);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }

  if (typeof rawValue === 'string') {
    const trimmed = rawValue.trim();
    if (!trimmed) return null;

    const lower = trimmed.toLowerCase();
    if (
      lower === 'unavailable' ||
      lower === 'null' ||
      lower === 'undefined' ||
      lower === 'n/a' ||
      lower === 'na' ||
      lower === '-'
    ) {
      return null;
    }

    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const numeric = Number(trimmed);
      if (!Number.isFinite(numeric) || numeric <= 0) return null;
      const ms = numeric < 1e12 ? numeric * 1000 : numeric;
      const date = new Date(ms);
      return Number.isFinite(date.getTime()) ? date.toISOString() : null;
    }

    const parsed = new Date(trimmed);
    return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
  }

  return null;
}

export function normalizePubRunTaskStatus(
  rawStatus: unknown
): PubRunTaskStatus {
  const value =
    typeof rawStatus === 'string' ? rawStatus.trim().toLowerCase() : '';

  if (
    value === 'partially_completed' ||
    value === 'partially completed' ||
    value === 'partial_completed' ||
    value === 'partial'
  ) {
    return 'Partially Completed';
  }
  if (
    value === 'completed' ||
    value === 'complete' ||
    value === 'done' ||
    value === 'succeeded' ||
    value === 'success'
  ) {
    return 'Completed';
  }
  if (
    value === 'processing' ||
    value === 'running' ||
    value === 'in_progress' ||
    value === 'in progress' ||
    value === 'active'
  ) {
    return 'Processing';
  }
  if (value === 'cancelled' || value === 'canceled') {
    return 'Cancelled';
  }
  if (
    value === 'failed' ||
    value === 'error' ||
    value === 'timed_out' ||
    value === 'timeout'
  ) {
    return 'Failed';
  }
  return 'Queued';
}

export function normalizePubRunItemStatus(
  rawStatus: unknown
): PubRunItemStatus {
  const value =
    typeof rawStatus === 'string' ? rawStatus.trim().toLowerCase() : '';

  if (
    value === 'completed' ||
    value === 'complete' ||
    value === 'done' ||
    value === 'succeeded' ||
    value === 'success'
  ) {
    return 'Completed';
  }
  if (
    value === 'failed' ||
    value === 'error' ||
    value === 'unavailable' ||
    value === 'timeout'
  ) {
    return 'Failed';
  }
  if (value === 'skipped') {
    return 'Skipped';
  }
  if (
    value === 'processing' ||
    value === 'running' ||
    value === 'in_progress' ||
    value === 'in progress' ||
    value === 'active'
  ) {
    return 'Processing';
  }
  return 'Pending';
}

export function normalizePubRunExtractionMethod(
  rawMethod: unknown,
  itemType: PubRunItemType
): PubRunExtractionMethod {
  if (typeof rawMethod === 'string' && rawMethod.trim()) {
    const normalized = rawMethod.trim().toUpperCase().replace(/[\s-]+/g, '_');
    if (
      normalized === 'SLOW_FALLBACK' ||
      normalized === 'SLOW' ||
      normalized === 'FALLBACK' ||
      normalized === 'PUB_RUN'
    ) {
      return 'SLOW_FALLBACK';
    }
    if (normalized === 'FAST' || normalized === 'PUB_RUN_FAST') {
      return 'FAST';
    }
  }
  return itemType === 'published_date' ? 'SLOW_FALLBACK' : 'FAST';
}

export function isTerminalPubRunTaskStatus(status: PubRunTaskStatus): boolean {
  return (
    status === 'Completed' ||
    status === 'Partially Completed' ||
    status === 'Failed' ||
    status === 'Cancelled'
  );
}

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof Error && err.name === 'AbortError') ||
    (typeof DOMException !== 'undefined' &&
      err instanceof DOMException &&
      err.name === 'AbortError')
  );
}

function isHtmlBody(contentType: string, text: string): boolean {
  if (
    contentType.includes('text/html') ||
    contentType.includes('application/xhtml+xml')
  ) {
    return true;
  }
  const normalized = text.trim().toLowerCase();
  return (
    normalized.startsWith('<!doctype') ||
    normalized.startsWith('<html') ||
    normalized.startsWith('<head') ||
    normalized.startsWith('<body')
  );
}

function extractBackendErrorString(value: unknown, depth = 0): string {
  if (depth > 3 || value === null || value === undefined) {
    return '';
  }
  if (typeof value === 'string') {
    return value.trim();
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (Array.isArray(value)) {
    return value
      .map((item) => extractBackendErrorString(item, depth + 1))
      .filter(Boolean)
      .join('; ');
  }
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    for (const key of ['error', 'message', 'detail', 'details', 'reason']) {
      if (key in rec && !SENSITIVE_KEY_PATTERN.test(key)) {
        const extracted = extractBackendErrorString(rec[key], depth + 1);
        if (extracted) {
          return extracted;
        }
      }
    }
  }
  return '';
}

async function parseResponseErrorMessage(response: Response): Promise<string> {
  const status = response.status;
  let detail = '';

  try {
    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    if (contentType.includes('application/json')) {
      const jsonBody: unknown = await response.json();
      detail = extractBackendErrorString(jsonBody).slice(0, 300);
    } else {
      const text = await response.text();
      if (text.trim() && !isHtmlBody(contentType, text)) {
        detail = text.trim().slice(0, 300);
      }
    }
  } catch {
    // Fall back to HTTP status text below
  }

  if (status === 401) {
    return detail || 'Your session has expired. Please sign in again.';
  }

  if (!detail) {
    detail = response.statusText
      ? `Backend request failed (${response.statusText}).`
      : 'Backend request failed.';
  }

  const prefix = `[HTTP ${status}]`;
  return detail.startsWith(prefix) ? detail : `${prefix} ${detail}`;
}

export async function getAuthenticatedPlatformAccessToken(): Promise<string> {
  if (!supabase) {
    throw new PubRunFastTaskError(
      'Supabase authentication is not configured.',
      401,
      'auth_not_configured'
    );
  }

  const { data, error } = await supabase.auth.getSession();
  if (error || !data.session?.access_token) {
    throw new PubRunFastTaskError(
      'Your session has expired. Please sign in again.',
      401,
      'unauthenticated'
    );
  }

  return data.session.access_token;
}

async function fetchJsonWithAuth(
  url: string,
  init: RequestInit,
  signal?: AbortSignal
): Promise<unknown> {
  const accessToken = await getAuthenticatedPlatformAccessToken();
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${accessToken}`);
  if (supabase) headers.set('apikey', supabase.supabaseKey);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      headers,
      signal,
    });
  } catch (err) {
    if (isAbortError(err)) {
      throw err;
    }
    const detail =
      err instanceof Error && err.message ? err.message : 'Network or CORS error';
    throw new PubRunFastTaskError(
      `Unable to reach ReelData backend API (${detail}).`,
      0,
      'network_error'
    );
  }

  if (response.status === 401) {
    const msg = await parseResponseErrorMessage(response);
    throw new PubRunFastTaskError(msg, 401, 'unauthenticated');
  }

  if (!response.ok) {
    let errorCode: string | undefined;
    try {
      const cloned = response.clone();
      const ct = (cloned.headers.get('content-type') || '').toLowerCase();
      if (ct.includes('application/json')) {
        const body = (await cloned.json()) as Record<string, unknown> | null;
        if (body && typeof body.code === 'string' && body.code.trim()) {
          errorCode = body.code.trim();
        }
      }
    } catch {
      // Ignore secondary clone errors
    }

    const msg = await parseResponseErrorMessage(response);
    throw new PubRunFastTaskError(msg, response.status, errorCode || 'request_failed');
  }

  try {
    return await response.json();
  } catch {
    throw new PubRunFastTaskError(
      `[HTTP ${response.status}] Backend returned an invalid JSON response.`,
      502,
      'invalid_json_response'
    );
  }
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      resolve();
    }, ms);

    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function parseItemMetadataEntry(
  itemMetadataMap: Record<string, unknown> | null,
  normalizedUrl: string,
  inputUrl: string
): Record<string, unknown> | null {
  if (!itemMetadataMap) return null;

  const direct =
    (normalizedUrl && asObjectRecord(itemMetadataMap[normalizedUrl])) ||
    (inputUrl && asObjectRecord(itemMetadataMap[inputUrl]));
  if (direct) return direct;

  // Fallback match by parsed normalized Reel URL
  const targetParsed = parseInstagramReelUrl(normalizedUrl || inputUrl);
  if (!targetParsed.valid || !targetParsed.normalizedUrl) return null;

  return asObjectRecord(itemMetadataMap[targetParsed.normalizedUrl]);
}

export function parsePubRunFastItem(
  rawEntry: unknown,
  taskId: string,
  index: number,
  itemMetadataMap: Record<string, unknown> | null = null
): PubRunFastResultItem | null {
  const item = asObjectRecord(rawEntry);
  if (!item) return null;

  const resultRec = asObjectRecord(item.result);
  const extractedData = resultRec
    ? asObjectRecord(resultRec.extracted_data) ||
      asObjectRecord(resultRec.extractedData)
    : null;

  const rawNormalizedUrl = pickString(
    [item, resultRec],
    ['normalized_url', 'normalizedUrl', 'canonical_url', 'canonicalUrl', 'reelUrl', 'reel_url']
  );
  const rawInputUrl = pickString(
    [item, resultRec],
    ['input_url', 'inputUrl', 'source_url', 'sourceUrl', 'url']
  );

  const metaRec = parseItemMetadataEntry(
    itemMetadataMap,
    rawNormalizedUrl,
    rawInputUrl
  );

  const parsedUrl = parseInstagramReelUrl(rawNormalizedUrl || rawInputUrl);
  const rawShortcode = pickString(
    [extractedData, resultRec, metaRec, item],
    ['shortcode', 'platform_content_id', 'platformContentId', 'code']
  );

  const shortcode =
    (parsedUrl.valid && parsedUrl.shortcode ? parsedUrl.shortcode : rawShortcode) ||
    'Unavailable';

  const safeReelUrl =
    (parsedUrl.valid && parsedUrl.normalizedUrl
      ? validateInstagramProfileUrl(parsedUrl.normalizedUrl)
      : null) ??
    validateInstagramProfileUrl(rawNormalizedUrl || rawInputUrl) ??
    (shortcode !== 'Unavailable'
      ? `https://www.instagram.com/reel/${encodeURIComponent(shortcode)}/`
      : '');

  if (!safeReelUrl && shortcode === 'Unavailable') {
    return null;
  }

  const id = pickString([item], ['id', 'itemId', 'item_id']) || `${taskId}-${index}`;

  const rawUsername = pickString(
    [resultRec, metaRec, item],
    ['username', 'creatorUsername', 'creator_username']
  ).replace(/^@+/, '');

  const username =
    rawUsername && INSTAGRAM_USERNAME_REGEX.test(rawUsername)
      ? rawUsername
      : null;

  const rawAnalysisId = pickString([metaRec, item], ['analysisId', 'analysis_id']);
  const analysisId = isValidUuid(rawAnalysisId) ? rawAnalysisId.trim() : null;

  const rawItemType = pickString([item], ['item_type', 'itemType']).toLowerCase();
  const itemType: PubRunItemType =
    rawItemType === 'published_date' ? 'published_date' : 'published_date_fast';

  // Read genuine Reel publication date ONLY from scraper_results.published_at or extracted_data.publishedDate.
  // Never fall back to scraper_job_items.created_at, processed_at, or scraped_at.
  const publishedAt =
    parseTimestampValue(resultRec?.published_at) ??
    parseTimestampValue(resultRec?.publishedAt) ??
    parseTimestampValue(extractedData?.publishedDate) ??
    parseTimestampValue(extractedData?.published_date) ??
    null;

  const rawAgeHours = extractedData?.ageHours ?? extractedData?.age_hours;
  const ageHours =
    typeof rawAgeHours === 'number' && Number.isFinite(rawAgeHours)
      ? rawAgeHours
      : null;

  const status = normalizePubRunItemStatus(
    pickString([item], ['status', 'state'])
  );

  const rawExtractionSource = pickString(
    [extractedData, metaRec, item],
    ['extractionSource', 'extraction_source', 'extractionMethod', 'extraction_method']
  );

  const extractionMethod = normalizePubRunExtractionMethod(
    rawExtractionSource,
    itemType
  );

  const errorMessage =
    pickString([item], ['error_message', 'errorMessage', 'error']) || null;

  const attemptCount =
    pickNullableNonNegativeInt([item], ['attempt_count', 'attemptCount']) ?? 0;

  const processedAt = parseTimestampValue(
    item.processed_at ?? item.processedAt
  );

  return {
    id,
    taskId,
    reelUrl: safeReelUrl,
    shortcode,
    username,
    analysisId,
    itemType,
    publishedAt,
    ageHours,
    status,
    extractionMethod,
    errorMessage,
    attemptCount,
    processedAt,
  };
}

export function parsePubRunFastTaskRecord(
  rawPayload: unknown,
  options?: {
    expectedUserId?: string | null;
  }
): PubRunFastTaskRecord {
  const root = asObjectRecord(rawPayload);
  const taskRec =
    (root && asObjectRecord(root.task)) ||
    (root && asObjectRecord(root.job)) ||
    root;

  if (!taskRec) {
    throw new PubRunFastTaskError(
      'Backend returned an invalid Fast Pub Run task payload.',
      502,
      'invalid_task_payload'
    );
  }

  const id = pickString([taskRec], ['id', 'taskId', 'task_id', 'jobId', 'job_id']);
  if (!id) {
    throw new PubRunFastTaskError(
      'Backend task payload is missing a task ID.',
      502,
      'missing_task_id'
    );
  }

  const userId = pickString([taskRec], ['user_id', 'userId']) || null;
  if (
    options?.expectedUserId &&
    userId &&
    userId !== options.expectedUserId
  ) {
    throw new PubRunFastTaskError(
      'You do not have permission to access this task.',
      403,
      'task_forbidden',
      id
    );
  }

  const rawJobType = pickString([taskRec], ['job_type', 'jobType', 'type']).toLowerCase();
  const type: 'pub_run_fast' | 'pub_run' =
    rawJobType === 'pub_run' ? 'pub_run' : 'pub_run_fast';

  const requestMetadata =
    asObjectRecord(taskRec.request_metadata) ||
    asObjectRecord(taskRec.requestMetadata);
  const itemMetadataMap = requestMetadata
    ? asObjectRecord(requestMetadata.item_metadata) ||
      asObjectRecord(requestMetadata.itemMetadata)
    : null;

  const rawItems = Array.isArray(taskRec.items) ? taskRec.items : [];
  const parsedItems: PubRunFastResultItem[] = [];
  const seenItemIds = new Set<string>();

  rawItems.forEach((rawEntry, index) => {
    const parsed = parsePubRunFastItem(rawEntry, id, index, itemMetadataMap);
    if (!parsed) return;
    if (seenItemIds.has(parsed.id)) return;
    seenItemIds.add(parsed.id);
    parsedItems.push(parsed);
  });

  const itemCounts = {
    total: parsedItems.length,
    pending: parsedItems.filter((i) => i.status === 'Pending').length,
    processing: parsedItems.filter((i) => i.status === 'Processing').length,
    completed: parsedItems.filter((i) => i.status === 'Completed').length,
    failed: parsedItems.filter((i) => i.status === 'Failed').length,
  };

  const explicitTotal = pickNullableNonNegativeInt([taskRec], [
    'total_items',
    'totalItems',
    'totalCount',
    'total_count',
  ]);
  const explicitCompleted = pickNullableNonNegativeInt([taskRec], [
    'completed_items',
    'completedItems',
    'completedCount',
    'completed_count',
  ]);
  const explicitFailed = pickNullableNonNegativeInt([taskRec], [
    'failed_items',
    'failedItems',
    'failedCount',
    'failed_count',
  ]);

  const totalCount = explicitTotal ?? itemCounts.total;
  const completedCount =
    itemCounts.total > 0 ? itemCounts.completed : (explicitCompleted ?? 0);
  const failedCount =
    itemCounts.total > 0 ? itemCounts.failed : (explicitFailed ?? 0);
  const processingCount = itemCounts.processing;
  const pendingCount =
    itemCounts.total > 0
      ? itemCounts.pending
      : Math.max(0, totalCount - completedCount - failedCount - processingCount);

  const status = normalizePubRunTaskStatus(
    pickString([taskRec], ['status', 'state'])
  );

  const createdAt =
    parseTimestampValue(taskRec.created_at ?? taskRec.createdAt) ||
    new Date().toISOString();
  const startedAt = parseTimestampValue(taskRec.started_at ?? taskRec.startedAt);
  const completedAt = parseTimestampValue(
    taskRec.completed_at ?? taskRec.completedAt
  );
  const errorMessage =
    pickString([taskRec], ['error_message', 'errorMessage', 'error']) || null;

  return {
    id,
    userId,
    type,
    status,
    createdAt,
    startedAt,
    completedAt,
    totalCount,
    pendingCount,
    processingCount,
    completedCount,
    failedCount,
    errorMessage,
    items: parsedItems,
  };
}

export function parsePubRunFastHistoryResponse(
  rawPayload: unknown,
  options?: { expectedUserId?: string | null; limit?: number }
): PubRunFastTaskRecord[] {
  const root = asObjectRecord(rawPayload);
  const rawList =
    root && Array.isArray(root.items)
      ? root.items
      : Array.isArray(rawPayload)
        ? rawPayload
        : null;

  if (!rawList) {
    throw new PubRunFastTaskError(
      'Backend returned an invalid Reels Research task history response.',
      502,
      'invalid_history_response'
    );
  }

  const seenIds = new Set<string>();
  const tasks: PubRunFastTaskRecord[] = [];

  for (const entry of rawList) {
    if (!entry) continue;
    try {
      const task = parsePubRunFastTaskRecord(entry, {
        expectedUserId: options?.expectedUserId,
      });
      if (task.type !== 'pub_run_fast' && task.type !== 'pub_run') continue;
      if (seenIds.has(task.id)) continue;
      seenIds.add(task.id);
      tasks.push(task);
    } catch {
      // Skip malformed or unauthorized records defensively
    }
  }

  tasks.sort(
    (a, b) =>
      (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0)
  );

  const safeLimit =
    options?.limit && Number.isFinite(options.limit) && options.limit > 0
      ? Math.min(Math.floor(options.limit), 50)
      : 20;

  return tasks.slice(0, safeLimit);
}

export async function createPubRunFastTask(
  submittedItems: PubRunFastSubmissionItem[],
  options?: {
    signal?: AbortSignal;
    expectedUserId?: string | null;
  }
): Promise<PubRunFastTaskRecord> {
  if (!Array.isArray(submittedItems) || submittedItems.length === 0) {
    throw new PubRunFastTaskError(
      'Select at least one eligible Reel to run Fast Pub Run.',
      400,
      'empty_items'
    );
  }

  if (submittedItems.length > MAX_FAST_TASK_ITEMS) {
    throw new PubRunFastTaskError(
      `Maximum ${MAX_FAST_TASK_ITEMS} Reels allowed per Fast Pub Run task.`,
      400,
      'too_many_items'
    );
  }

  const validatedItems: PubRunFastSubmissionItem[] = [];
  for (const item of submittedItems) {
    const parsedUrl = parseInstagramReelUrl(item.reelUrl);
    const cleanedUsername = item.username.trim().replace(/^@+/, '');
    const cleanedShortcode = item.shortcode.trim();
    const cleanedAnalysisId = item.analysisId.trim();

    if (
      !parsedUrl.valid ||
      !parsedUrl.normalizedUrl ||
      !isValidInstagramUsername(cleanedUsername) ||
      cleanedShortcode !== parsedUrl.shortcode ||
      !isValidUuid(cleanedAnalysisId)
    ) {
      throw new PubRunFastTaskError(
        'One or more selected Reels have invalid URL, username, shortcode, or analysisId.',
        400,
        'INVALID_PUB_RUN_FAST_ITEM'
      );
    }

    validatedItems.push({
      reelUrl: parsedUrl.normalizedUrl,
      username: cleanedUsername,
      shortcode: cleanedShortcode,
      analysisId: cleanedAnalysisId,
    });
  }

  const payload = await fetchJsonWithAuth(
    `${FAST_EDGE_URL}`,
    {
      method: 'POST',
      body: JSON.stringify({ action: 'create', items: validatedItems }),
    },
    options?.signal
  );

  return parsePubRunFastTaskRecord(payload, {
    expectedUserId: options?.expectedUserId,
  });
}

export interface FastHelperPairingCode {
  code: string;
  expiresAt: string;
}

export async function createFastHelperPairingCode(): Promise<FastHelperPairingCode> {
  const payload = await fetchJsonWithAuth(
    FAST_EDGE_URL,
    { method: 'POST', body: JSON.stringify({ action: 'create_pairing' }) }
  );
  const record = asObjectRecord(payload);
  const code = typeof record?.code === 'string' ? record.code : '';
  const expiresAt = typeof record?.expiresAt === 'string' ? record.expiresAt : '';
  if (!/^[A-Z0-9-]{8,24}$/.test(code) || !expiresAt) {
    throw new PubRunFastTaskError(
      'Supabase returned an invalid Local Helper pairing code.',
      502,
      'invalid_pairing_response'
    );
  }
  return { code, expiresAt };
}

export async function fetchPubRunFastTaskById(
  taskId: string,
  options?: {
    signal?: AbortSignal;
    expectedUserId?: string | null;
  }
): Promise<PubRunFastTaskRecord> {
  const trimmedId = taskId.trim();
  if (!trimmedId) {
    throw new PubRunFastTaskError('Task ID is required.', 400, 'invalid_task_id');
  }

  const payload = await fetchJsonWithAuth(
    `${FAST_EDGE_URL}?action=get&id=${encodeURIComponent(trimmedId)}`,
    {
      method: 'GET',
      cache: 'no-store',
    },
    options?.signal
  );

  return parsePubRunFastTaskRecord(payload, {
    expectedUserId: options?.expectedUserId,
  });
}

export async function pollPubRunFastTaskUntilTerminal(
  taskId: string,
  options?: {
    signal?: AbortSignal;
    expectedUserId?: string | null;
    onProgress?: (task: PubRunFastTaskRecord) => void;
    pollIntervalMs?: number;
    timeoutMs?: number;
  }
): Promise<PubRunFastTaskRecord> {
  const startedAt = Date.now();
  const interval = options?.pollIntervalMs ?? POLL_INTERVAL_MS;
  // No default timeout: longer multi-Reel runs must keep updating until the
  // backend reports a terminal status. timeoutMs remains available for tests
  // and callers that explicitly need a bounded poll.
  const timeout = options?.timeoutMs ?? Number.POSITIVE_INFINITY;
  let transientErrorDelay = interval;

  while (Date.now() - startedAt < timeout) {
    let task: PubRunFastTaskRecord;
    try {
      task = await fetchPubRunFastTaskById(taskId, {
        signal: options?.signal,
        expectedUserId: options?.expectedUserId,
      });
      transientErrorDelay = interval;
    } catch (err) {
      if (isAbortError(err)) throw err;
      if (
        err instanceof PubRunFastTaskError &&
        (err.status === 401 || err.status === 403 || err.status === 404)
      ) {
        throw err;
      }
      // A temporary network/API failure should not stop live task updates.
      // Back off gradually, then resume the normal polling interval.
      await sleepWithSignal(transientErrorDelay, options?.signal);
      transientErrorDelay = Math.min(transientErrorDelay * 2, 15_000);
      continue;
    }

    options?.onProgress?.(task);

    if (isTerminalPubRunTaskStatus(task.status)) {
      return task;
    }

    await sleepWithSignal(interval, options?.signal);
  }

  throw new PubRunFastTaskError(
    'Task polling reached its explicitly configured timeout.',
    504,
    'task_timeout',
    taskId
  );
}

export async function fetchPubRunFastHistory(
  limit = 20,
  options?: {
    signal?: AbortSignal;
    expectedUserId?: string | null;
  }
): Promise<PubRunFastTaskRecord[]> {
  const safeLimit =
    Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 50) : 20;
  const payload = await fetchJsonWithAuth(
    `${FAST_EDGE_URL}?action=list&limit=${encodeURIComponent(String(safeLimit))}`,
    {
      method: 'GET',
      cache: 'no-store',
    },
    options?.signal
  );

  return parsePubRunFastHistoryResponse(payload, {
    expectedUserId: options?.expectedUserId,
    limit: safeLimit,
  });
}

/**
 * Triggers Slow fallback for failed Fast items on an existing Fast task via:
 * POST /api/tasks/pub-run-fast/:taskId/run-failed-using-slow
 *
 * Handles HTTP 200 ({ converted, task }), HTTP 404 (not found), and
 * HTTP 409 (task still running or no failed Fast items available), then
 * refreshes task details from GET /api/tasks/:taskId.
 */
export async function runFailedFastReelsUsingSlow(
  taskId: string,
  options?: {
    signal?: AbortSignal;
    expectedUserId?: string | null;
  }
): Promise<PubRunFastSlowFallbackResult> {
  const trimmedId = taskId.trim();
  if (!trimmedId) {
    throw new PubRunFastTaskError('Task ID is required.', 400, 'invalid_task_id');
  }

  const baseUrl = getReelDataApiBaseUrl();
  const endpoint = `${baseUrl}/api/tasks/pub-run-fast/${encodeURIComponent(
    trimmedId
  )}/run-failed-using-slow`;

  let payload: unknown;
  try {
    payload = await fetchJsonWithAuth(
      endpoint,
      { method: 'POST' },
      options?.signal
    );
  } catch (err) {
    if (err instanceof PubRunFastTaskError) {
      if (err.status === 404) {
        throw new PubRunFastTaskError(
          'Fast Pub Run task not found.',
          404,
          'task_not_found',
          trimmedId
        );
      }
      if (err.status === 409) {
        throw new PubRunFastTaskError(
          err.message.replace(/^\[HTTP 409\]\s*/i, '') ||
            'Fast task is still running or has no failed Reels available for Slow fallback.',
          409,
          'fallback_conflict',
          trimmedId
        );
      }
    }
    throw err;
  }

  const record = asObjectRecord(payload);
  if (!record || !record.task) {
    throw new PubRunFastTaskError(
      'Backend returned an invalid Slow fallback response.',
      502,
      'invalid_fallback_response',
      trimmedId
    );
  }

  const converted =
    typeof record.converted === 'number' && Number.isFinite(record.converted)
      ? Math.max(0, Math.floor(record.converted))
      : 0;

  const parsedFallbackTask = parsePubRunFastTaskRecord(record.task, {
    expectedUserId: options?.expectedUserId,
  });

  // Refresh task details from GET /api/tasks/:taskId right after fallback starts.
  let refreshedTask = parsedFallbackTask;
  try {
    refreshedTask = await fetchPubRunFastTaskById(trimmedId, {
      signal: options?.signal,
      expectedUserId: options?.expectedUserId,
    });
  } catch (refreshErr) {
    if (isAbortError(refreshErr)) {
      throw refreshErr;
    }
    if (
      refreshErr instanceof PubRunFastTaskError &&
      (refreshErr.status === 401 || refreshErr.status === 403)
    ) {
      throw refreshErr;
    }
    // Keep the task object returned by the 200 fallback response if immediate refresh transiently fails.
  }

  return {
    converted,
    task: refreshedTask,
  };
}

export function formatLocalPublishedDate(publishedAt: string | null): string {
  if (!publishedAt) return 'Unavailable';
  const parsed = new Date(publishedAt);
  if (!Number.isFinite(parsed.getTime())) {
    return 'Unavailable';
  }
  return new Intl.DateTimeFormat(undefined, {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(parsed);
}

export function formatLocalPublishedTime(publishedAt: string | null): string {
  if (!publishedAt) return 'Unavailable';
  const parsed = new Date(publishedAt);
  if (!Number.isFinite(parsed.getTime())) {
    return 'Unavailable';
  }
  return new Intl.DateTimeFormat(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).format(parsed);
}

export function formatTaskTimestamp(isoString: string | null): string {
  if (!isoString) return 'Unavailable';
  const parsed = new Date(isoString);
  if (!Number.isFinite(parsed.getTime())) {
    return 'Unavailable';
  }
  return new Intl.DateTimeFormat(undefined, {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(parsed);
}
