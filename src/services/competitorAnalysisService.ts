import type { BadgeStatus } from '../components/StatusBadge';
import { supabase } from '../lib/supabaseClient';
import type {
  CompetitorAnalysisRecord,
  CompetitorAnalysisStatus,
  CompetitorProfileStats,
  CompetitorReelItem,
} from '../types/reeldata';
import {
  getReelDataApiBaseUrl,
  validateInstagramProfileUrl,
} from './reelProfileService';

const INSTAGRAM_USERNAME_REGEX = /^[A-Za-z0-9._]{1,30}$/;
const INSTAGRAM_HOSTS = new Set([
  'instagram.com',
  'www.instagram.com',
  'm.instagram.com',
  'instagr.am',
  'www.instagr.am',
]);
const RESERVED_INSTAGRAM_SEGMENTS = new Set([
  'reel',
  'reels',
  'p',
  'stories',
  'tv',
  'explore',
  'accounts',
  'direct',
  'audio',
  'tags',
  'locations',
  'about',
  'legal',
  'developer',
]);

const POLL_INTERVAL_MS = 2000;
const POLL_TIMEOUT_MS = 120_000;
const SENSITIVE_KEY_PATTERN =
  /password|token|secret|authorization|cookie|credential/i;

export class CompetitorAnalysisError extends Error {
  status: number;
  code?: string;
  analysisId?: string;

  constructor(
    message: string,
    status: number,
    code?: string,
    analysisId?: string
  ) {
    super(message);
    this.name = 'CompetitorAnalysisError';
    this.status = status;
    this.code = code;
    this.analysisId = analysisId;
  }
}

export interface ParsedCompetitorTarget {
  valid: boolean;
  username: string | null;
  profileUrl: string | null;
  errorMessage?: string;
}

export function parseCompetitorTargetInput(
  rawInput: string
): ParsedCompetitorTarget {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return {
      valid: false,
      username: null,
      profileUrl: null,
      errorMessage:
        'Please enter an Instagram username (e.g. @nike) or profile URL.',
    };
  }

  // Handle direct @username or plain username
  if (!trimmed.includes('/') && !trimmed.includes('://')) {
    const cleaned = trimmed.replace(/^@+/, '').trim();
    if (!cleaned || !INSTAGRAM_USERNAME_REGEX.test(cleaned)) {
      return {
        valid: false,
        username: null,
        profileUrl: null,
        errorMessage:
          'Invalid Instagram username. Use letters, numbers, periods, or underscores (max 30 characters).',
      };
    }
    if (RESERVED_INSTAGRAM_SEGMENTS.has(cleaned.toLowerCase())) {
      return {
        valid: false,
        username: null,
        profileUrl: null,
        errorMessage: `"${cleaned}" is a reserved Instagram path, not a profile username.`,
      };
    }
    const profileUrl = `https://www.instagram.com/${cleaned}/`;
    return {
      valid: true,
      username: cleaned,
      profileUrl,
    };
  }

  let candidate = trimmed;
  if (!/^https?:\/\//i.test(candidate)) {
    if (/^(www\.|m\.)?(instagram\.com|instagr\.am)\//i.test(candidate)) {
      candidate = `https://${candidate}`;
    } else {
      return {
        valid: false,
        username: null,
        profileUrl: null,
        errorMessage:
          'Please enter a valid Instagram username or profile URL (https://www.instagram.com/username/).',
      };
    }
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(candidate);
  } catch {
    return {
      valid: false,
      username: null,
      profileUrl: null,
      errorMessage: 'Malformed profile URL. Please check the URL format.',
    };
  }

  if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
    return {
      valid: false,
      username: null,
      profileUrl: null,
      errorMessage: 'Instagram profile URLs must use https://.',
    };
  }

  if (parsedUrl.username || parsedUrl.password) {
    return {
      valid: false,
      username: null,
      profileUrl: null,
      errorMessage: 'URL credentials are not allowed.',
    };
  }

  const hostname = parsedUrl.hostname.toLowerCase();
  if (!INSTAGRAM_HOSTS.has(hostname)) {
    return {
      valid: false,
      username: null,
      profileUrl: null,
      errorMessage: `Unsupported domain "${hostname}". Enter an instagram.com profile URL or @username.`,
    };
  }

  const segments = parsedUrl.pathname.split('/').filter(Boolean);
  if (segments.length === 0) {
    return {
      valid: false,
      username: null,
      profileUrl: null,
      errorMessage:
        'Missing profile username in URL (expected https://www.instagram.com/<username>/).',
    };
  }

  const firstLower = segments[0].toLowerCase();
  if (firstLower === 'reel' || firstLower === 'reels') {
    return {
      valid: false,
      username: null,
      profileUrl: null,
      errorMessage:
        'This looks like a Reel URL. Enter a competitor profile URL (https://www.instagram.com/<username>/) or @username instead.',
    };
  }
  if (firstLower === 'p') {
    return {
      valid: false,
      username: null,
      profileUrl: null,
      errorMessage:
        'This looks like a post URL (/p/). Enter a competitor profile URL or @username instead.',
    };
  }
  if (firstLower === 'stories') {
    return {
      valid: false,
      username: null,
      profileUrl: null,
      errorMessage:
        'Story URLs are not supported. Enter a competitor profile URL or @username.',
    };
  }
  if (RESERVED_INSTAGRAM_SEGMENTS.has(firstLower)) {
    return {
      valid: false,
      username: null,
      profileUrl: null,
      errorMessage:
        'Please enter a specific Instagram profile URL or @username.',
    };
  }

  if (
    segments.length > 1 &&
    segments[1].toLowerCase() !== 'reels' &&
    segments[1].toLowerCase() !== 'tagged'
  ) {
    return {
      valid: false,
      username: null,
      profileUrl: null,
      errorMessage:
        'Enter a profile URL like https://www.instagram.com/<username>/ rather than a nested post link.',
    };
  }

  const username = segments[0].replace(/^@+/, '').trim();
  if (!INSTAGRAM_USERNAME_REGEX.test(username)) {
    return {
      valid: false,
      username: null,
      profileUrl: null,
      errorMessage: `Invalid Instagram username "${username}".`,
    };
  }

  return {
    valid: true,
    username,
    profileUrl: `https://www.instagram.com/${username}/`,
  };
}

export function normalizeCompetitorStatus(
  rawStatus: unknown
): CompetitorAnalysisStatus {
  const normalized =
    typeof rawStatus === 'string'
      ? rawStatus.trim().toLowerCase().replace(/[\s-]+/g, '_')
      : '';

  if (
    normalized === 'queued' ||
    normalized === 'pending' ||
    normalized === 'waiting'
  ) {
    return 'queued';
  }
  if (
    normalized === 'processing' ||
    normalized === 'running' ||
    normalized === 'in_progress' ||
    normalized === 'analyzing'
  ) {
    return 'processing';
  }
  if (
    normalized === 'partially_completed' ||
    normalized === 'partial' ||
    normalized === 'partial_completed' ||
    normalized === 'partial_success' ||
    normalized === 'completed_with_errors'
  ) {
    return 'partially_completed';
  }
  if (
    normalized === 'failed' ||
    normalized === 'error' ||
    normalized === 'cancelled' ||
    normalized === 'canceled'
  ) {
    return 'failed';
  }
  if (
    normalized === 'completed' ||
    normalized === 'complete' ||
    normalized === 'done' ||
    normalized === 'succeeded' ||
    normalized === 'success'
  ) {
    return 'completed';
  }

  return 'queued';
}

export function getCompetitorStatusBadgeLabel(
  status: CompetitorAnalysisStatus
): BadgeStatus {
  switch (status) {
    case 'queued':
      return 'Queued';
    case 'processing':
      return 'Processing';
    case 'completed':
      return 'Completed';
    case 'partially_completed':
      return 'Partially Completed';
    case 'failed':
      return 'Failed';
  }
}

export function isTerminalCompetitorStatus(
  status: CompetitorAnalysisStatus
): boolean {
  return (
    status === 'completed' ||
    status === 'partially_completed' ||
    status === 'failed'
  );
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
      const val = src[key];
      if (typeof val === 'string' && val.trim()) {
        return val.trim();
      }
    }
  }
  return '';
}

function pickNullableNumber(
  sources: Array<Record<string, unknown> | null>,
  keys: string[]
): number | null {
  for (const src of sources) {
    if (!src) continue;
    for (const key of keys) {
      const val = src[key];
      if (typeof val === 'number' && Number.isFinite(val)) {
        return val;
      }
      if (typeof val === 'string' && val.trim()) {
        const cleaned = val.trim().replace(/,/g, '');
        const num = Number(cleaned);
        if (Number.isFinite(num)) {
          return num;
        }
      }
    }
  }
  return null;
}

function pickBoolean(
  sources: Array<Record<string, unknown> | null>,
  keys: string[]
): boolean {
  for (const src of sources) {
    if (!src) continue;
    for (const key of keys) {
      const val = src[key];
      if (typeof val === 'boolean') {
        return val;
      }
    }
  }
  return false;
}

export function validateSafeHttpsUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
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
    const contentType = (
      response.headers.get('content-type') || ''
    ).toLowerCase();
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
  if (status === 403) {
    return (
      detail ||
      'You do not have permission to access this competitor analysis.'
    );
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
    throw new CompetitorAnalysisError(
      'Platform authentication is not configured.',
      401,
      'auth_not_configured'
    );
  }

  const { data, error } = await supabase.auth.getSession();
  if (error || !data.session?.access_token) {
    throw new CompetitorAnalysisError(
      'Your session has expired. Please sign in again.',
      401,
      'unauthenticated'
    );
  }

  return data.session.access_token;
}

async function fetchJsonWithPlatformAuth(
  url: string,
  init: RequestInit,
  signal?: AbortSignal
): Promise<unknown> {
  const accessToken = await getAuthenticatedPlatformAccessToken();
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${accessToken}`);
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
      err instanceof Error && err.message
        ? err.message
        : 'Network or CORS error';
    throw new CompetitorAnalysisError(
      `Unable to reach ReelData backend API (${detail}).`,
      0,
      'network_error'
    );
  }

  if (response.status === 401) {
    const msg = await parseResponseErrorMessage(response);
    throw new CompetitorAnalysisError(msg, 401, 'unauthenticated');
  }

  if (response.status === 403) {
    const msg = await parseResponseErrorMessage(response);
    throw new CompetitorAnalysisError(msg, 403, 'forbidden');
  }

  if (!response.ok) {
    const msg = await parseResponseErrorMessage(response);
    throw new CompetitorAnalysisError(msg, response.status, 'request_failed');
  }

  try {
    return await response.json();
  } catch {
    throw new CompetitorAnalysisError(
      `[HTTP ${response.status}] Backend returned an invalid JSON response.`,
      502,
      'invalid_json_response'
    );
  }
}

async function fetchWithEndpointFallback(
  urls: string[],
  init: RequestInit,
  signal?: AbortSignal
): Promise<unknown> {
  let lastNotFoundError: CompetitorAnalysisError | null = null;

  for (const url of urls) {
    try {
      return await fetchJsonWithPlatformAuth(url, init, signal);
    } catch (err) {
      if (err instanceof CompetitorAnalysisError && err.status === 404) {
        lastNotFoundError = err;
        continue;
      }
      throw err;
    }
  }

  throw (
    lastNotFoundError ??
    new CompetitorAnalysisError(
      'Competitor analysis endpoint was not found on the backend.',
      404,
      'not_found'
    )
  );
}

function parseCompetitorReelItem(
  rawItem: unknown,
  index: number
): CompetitorReelItem | null {
  const item = asObjectRecord(rawItem);
  if (!item) return null;

  const rawShortcode = pickString(
    [item],
    ['shortcode', 'code', 'reel_shortcode', 'reelShortcode']
  );
  const rawReelUrl = pickString(
    [item],
    ['reelUrl', 'reel_url', 'url', 'permalink']
  );

  const safeReelUrl =
    validateInstagramProfileUrl(rawReelUrl) ??
    (rawShortcode
      ? validateInstagramProfileUrl(
          `https://www.instagram.com/reel/${encodeURIComponent(rawShortcode)}/`
        )
      : null) ??
    'https://www.instagram.com/';

  let derivedShortcode = rawShortcode;
  if (!derivedShortcode && safeReelUrl) {
    const match = safeReelUrl.match(/\/reels?\/([A-Za-z0-9_-]+)/i);
    if (match?.[1]) {
      derivedShortcode = match[1];
    }
  }

  const id =
    pickString([item], ['id', 'reelId', 'reel_id']) ||
    derivedShortcode ||
    `reel-${index}`;

  const rawThumbnail = pickString(
    [item],
    [
      'thumbnailUrl',
      'thumbnail_url',
      'displayUrl',
      'display_url',
      'coverUrl',
      'cover_url',
      'imageUrl',
      'image_url',
      'thumbnail',
    ]
  );

  const caption =
    pickString([item], ['caption', 'text', 'title', 'description']) || null;

  const views = pickNullableNumber(
    [item],
    ['views', 'viewCount', 'view_count', 'playCount', 'play_count', 'plays']
  );
  const likes = pickNullableNumber(
    [item],
    ['likes', 'likeCount', 'like_count']
  );
  const comments = pickNullableNumber(
    [item],
    ['comments', 'commentCount', 'comment_count']
  );
  const shares = pickNullableNumber(
    [item],
    ['shares', 'shareCount', 'share_count', 'reshare_count']
  );
  const durationSeconds = pickNullableNumber(
    [item],
    ['durationSeconds', 'duration_seconds', 'duration', 'videoDuration']
  );
  const publishedAt =
    pickString(
      [item],
      ['publishedAt', 'published_at', 'takenAt', 'taken_at', 'timestamp', 'createdAt', 'created_at']
    ) || null;

  return {
    id,
    shortcode: derivedShortcode || id,
    reelUrl: safeReelUrl,
    thumbnailUrl: validateSafeHttpsUrl(rawThumbnail),
    caption,
    views,
    likes,
    comments,
    shares,
    publishedAt,
    publishedAtStatus:
      item.publishedAtStatus === 'waiting' ||
      item.publishedAtStatus === 'processing' ||
      item.publishedAtStatus === 'completed' ||
      item.publishedAtStatus === 'failed' ||
      item.publishedAtStatus === 'unavailable'
        ? item.publishedAtStatus
        : null,
    publishedAtError:
      typeof item.publishedAtError === 'string' ? item.publishedAtError : null,
    publishedAtMethod:
      item.publishedAtMethod === 'fast' || item.publishedAtMethod === 'slow'
        ? item.publishedAtMethod
        : null,
    durationSeconds,
  };
}

function computeAggregateMetrics(
  reels: CompetitorReelItem[],
  followersCount: number | null
): {
  totalViews: number | null;
  totalLikes: number | null;
  totalComments: number | null;
  avgViews: number | null;
  avgLikes: number | null;
  avgComments: number | null;
  engagementRate: number | null;
} {
  const viewVals = reels
    .map((r) => r.views)
    .filter((v): v is number => v !== null);
  const likeVals = reels
    .map((r) => r.likes)
    .filter((v): v is number => v !== null);
  const commentVals = reels
    .map((r) => r.comments)
    .filter((v): v is number => v !== null);

  const totalViews =
    viewVals.length > 0 ? viewVals.reduce((sum, n) => sum + n, 0) : null;
  const totalLikes =
    likeVals.length > 0 ? likeVals.reduce((sum, n) => sum + n, 0) : null;
  const totalComments =
    commentVals.length > 0 ? commentVals.reduce((sum, n) => sum + n, 0) : null;

  const avgViews =
    totalViews !== null ? Math.round(totalViews / viewVals.length) : null;
  const avgLikes =
    totalLikes !== null ? Math.round(totalLikes / likeVals.length) : null;
  const avgComments =
    totalComments !== null
      ? Math.round(totalComments / commentVals.length)
      : null;

  let engagementRate: number | null = null;
  if (
    followersCount &&
    followersCount > 0 &&
    (avgLikes !== null || avgComments !== null)
  ) {
    const avgInteractions = (avgLikes ?? 0) + (avgComments ?? 0);
    engagementRate = Number(((avgInteractions / followersCount) * 100).toFixed(2));
  }

  return {
    totalViews,
    totalLikes,
    totalComments,
    avgViews,
    avgLikes,
    avgComments,
    engagementRate,
  };
}

export function parseCompetitorAnalysisRecord(
  rawPayload: unknown
): CompetitorAnalysisRecord {
  const root = asObjectRecord(rawPayload);
  const dataRec = root ? asObjectRecord(root.data) : null;
  const analysisRec =
    (root && asObjectRecord(root.analysis)) ||
    (dataRec && asObjectRecord(dataRec.analysis)) ||
    dataRec ||
    root;

  if (!analysisRec) {
    throw new CompetitorAnalysisError(
      'Backend returned an invalid competitor analysis payload.',
      502,
      'invalid_analysis_payload'
    );
  }

  // Supabase history rows store the extracted profile in profile_data.
  // Keep the API response aliases for live analysis and older records.
  const profileRec =
    asObjectRecord(analysisRec.profile) ||
    asObjectRecord(analysisRec.profile_data) ||
    asObjectRecord(analysisRec.profileData) ||
    asObjectRecord(analysisRec.account) ||
    asObjectRecord(analysisRec.creator) ||
    asObjectRecord(analysisRec.competitor) ||
    asObjectRecord(analysisRec.stats) ||
    (root
      ? asObjectRecord(root.profile) || asObjectRecord(root.profile_data)
      : null);

  const summaryRec =
    asObjectRecord(analysisRec.summary) ||
    asObjectRecord(analysisRec.metrics) ||
    asObjectRecord(analysisRec.statistics);

  const sources = [analysisRec, profileRec, summaryRec, root];

  const id =
    pickString(sources, ['id', 'analysisId', 'analysis_id', 'jobId', 'job_id']) ||
    `analysis-${Date.now()}`;

  const userId =
    pickString(sources, ['userId', 'user_id', 'ownerId', 'owner_id']) || null;

  const rawUsername = pickString(
    [profileRec, analysisRec, root],
    [
      'targetUsername',
      'target_username',
      'competitorUsername',
      'competitor_username',
      'username',
      'handle',
    ]
  ).replace(/^@+/, '');

  const rawProfileUrl = pickString(
    [profileRec, analysisRec, root],
    [
      'targetProfileUrl',
      'target_profile_url',
      'profileUrl',
      'profile_url',
      'instagramProfileUrl',
      'url',
    ]
  );

  let resolvedUsername = rawUsername;
  if (!resolvedUsername && rawProfileUrl) {
    const parsedFromUrl = parseCompetitorTargetInput(rawProfileUrl);
    if (parsedFromUrl.valid && parsedFromUrl.username) {
      resolvedUsername = parsedFromUrl.username;
    }
  }

  const targetProfileUrl =
    validateInstagramProfileUrl(rawProfileUrl) ??
    (resolvedUsername
      ? `https://www.instagram.com/${resolvedUsername}/`
      : 'https://www.instagram.com/');

  // Supabase history rows store extracted Reel items in reels_data.
  // Prefer the canonical reels field when present, then fall back to the
  // persisted JSONB field and the legacy response shapes.
  const rawReels =
    (Array.isArray(analysisRec.reels) && analysisRec.reels) ||
    (Array.isArray(analysisRec.reels_data) && analysisRec.reels_data) ||
    (Array.isArray(analysisRec.reelsData) && analysisRec.reelsData) ||
    (Array.isArray(analysisRec.items) && analysisRec.items) ||
    (Array.isArray(analysisRec.videos) && analysisRec.videos) ||
    (Array.isArray(analysisRec.results) && analysisRec.results) ||
    (profileRec && Array.isArray(profileRec.reels) && profileRec.reels) ||
    (root &&
      (Array.isArray(root.reels) && root.reels) ||
      (Array.isArray(root.reels_data) && root.reels_data)) ||
    [];

  const reels = rawReels
    .map((entry, idx) => parseCompetitorReelItem(entry, idx))
    .filter((item): item is CompetitorReelItem => item !== null);

  const rawStatus = pickString(sources, ['status', 'state']);
  const status = normalizeCompetitorStatus(
    rawStatus || (reels.length > 0 ? 'completed' : 'queued')
  );

  const followersCount = pickNullableNumber(
    [profileRec, summaryRec, analysisRec],
    ['followersCount', 'followerCount', 'followers_count', 'follower_count', 'followers']
  );
  const followingCount = pickNullableNumber(
    [profileRec, summaryRec, analysisRec],
    ['followingCount', 'following_count', 'following']
  );
  const postsCount = pickNullableNumber(
    [profileRec, summaryRec, analysisRec],
    ['postsCount', 'posts_count', 'mediaCount', 'media_count', 'posts']
  );
  const explicitReelsCount = pickNullableNumber(
    [profileRec, summaryRec, analysisRec],
    ['reelsCount', 'reels_count', 'analyzedReelsCount', 'analyzed_reels_count']
  );

  const computed = computeAggregateMetrics(reels, followersCount);

  const totalViews =
    pickNullableNumber(
      [summaryRec, profileRec, analysisRec],
      ['totalViews', 'total_views', 'totalPlays', 'total_plays']
    ) ?? computed.totalViews;
  const totalLikes =
    pickNullableNumber(
      [summaryRec, profileRec, analysisRec],
      ['totalLikes', 'total_likes']
    ) ?? computed.totalLikes;
  const totalComments =
    pickNullableNumber(
      [summaryRec, profileRec, analysisRec],
      ['totalComments', 'total_comments']
    ) ?? computed.totalComments;

  const avgViews =
    pickNullableNumber(
      [summaryRec, profileRec, analysisRec],
      ['avgViews', 'avg_views', 'averageViews', 'average_views']
    ) ?? computed.avgViews;
  const avgLikes =
    pickNullableNumber(
      [summaryRec, profileRec, analysisRec],
      ['avgLikes', 'avg_likes', 'averageLikes', 'average_likes']
    ) ?? computed.avgLikes;
  const avgComments =
    pickNullableNumber(
      [summaryRec, profileRec, analysisRec],
      ['avgComments', 'avg_comments', 'averageComments', 'average_comments']
    ) ?? computed.avgComments;
  const engagementRate =
    pickNullableNumber(
      [summaryRec, profileRec, analysisRec],
      ['engagementRate', 'engagement_rate']
    ) ?? computed.engagementRate;

  const fullName =
    pickString(
      [profileRec, analysisRec],
      ['fullName', 'full_name', 'profileName', 'profile_name', 'displayName']
    ) || null;
  const avatarUrl = validateSafeHttpsUrl(
    pickString(
      [profileRec, analysisRec],
      ['avatarUrl', 'avatar_url', 'profilePicUrl', 'profile_pic_url', 'avatar']
    )
  );
  const bio =
    pickString([profileRec, analysisRec], ['bio', 'biography', 'description']) ||
    null;
  const isVerified = pickBoolean(
    [profileRec, analysisRec],
    ['isVerified', 'is_verified', 'verified']
  );

  const hasAnyProfileData = Boolean(
    profileRec ||
      fullName ||
      avatarUrl ||
      bio ||
      followersCount !== null ||
      followingCount !== null ||
      postsCount !== null ||
      totalViews !== null ||
      avgViews !== null ||
      reels.length > 0
  );

  const profile: CompetitorProfileStats | null = hasAnyProfileData
    ? {
        username: resolvedUsername || 'unknown',
        fullName,
        profileUrl: targetProfileUrl,
        avatarUrl,
        bio,
        isVerified,
        followersCount,
        followingCount,
        postsCount,
        reelsCount: explicitReelsCount ?? (reels.length > 0 ? reels.length : null),
        totalViews,
        totalLikes,
        totalComments,
        avgViews,
        avgLikes,
        avgComments,
        engagementRate,
      }
    : null;

  const createdAt =
    pickString(sources, ['createdAt', 'created_at', 'startedAt', 'started_at']) ||
    new Date().toISOString();
  const updatedAt =
    pickString(sources, ['updatedAt', 'updated_at']) || null;
  const completedAt =
    pickString(sources, ['completedAt', 'completed_at', 'finishedAt', 'finished_at']) ||
    null;

  const errorMessage =
    pickString(sources, ['errorMessage', 'error_message', 'error', 'failureReason']) ||
    null;
  const warningMessage =
    pickString(sources, ['warningMessage', 'warning_message', 'warning', 'partialReason']) ||
    null;

  return {
    id,
    userId,
    targetUsername: resolvedUsername || 'unknown',
    targetProfileUrl,
    status,
    createdAt,
    updatedAt,
    completedAt,
    errorMessage,
    warningMessage,
    profile,
    reels,
    reelsCount: explicitReelsCount ?? reels.length,
  };
}

export function parseCompetitorAnalysisHistoryResponse(
  rawPayload: unknown,
  expectedUserId?: string | null
): CompetitorAnalysisRecord[] {
  let rawItems: unknown[] | null = null;

  if (Array.isArray(rawPayload)) {
    rawItems = rawPayload;
  } else {
    const rec = asObjectRecord(rawPayload);
    if (rec) {
      if (Array.isArray(rec.items)) rawItems = rec.items;
      else if (Array.isArray(rec.analyses)) rawItems = rec.analyses;
      else if (Array.isArray(rec.history)) rawItems = rec.history;
      else if (Array.isArray(rec.results)) rawItems = rec.results;
      else if (Array.isArray(rec.data)) rawItems = rec.data;
      else {
        const dataRec = asObjectRecord(rec.data);
        if (dataRec) {
          if (Array.isArray(dataRec.items)) rawItems = dataRec.items;
          else if (Array.isArray(dataRec.analyses)) rawItems = dataRec.analyses;
          else if (Array.isArray(dataRec.history)) rawItems = dataRec.history;
        }
      }
    }
  }

  if (!rawItems) {
    throw new CompetitorAnalysisError(
      'Backend returned an invalid competitor analysis history response.',
      502,
      'invalid_history_response'
    );
  }

  const parsed = rawItems.map((entry) => parseCompetitorAnalysisRecord(entry));

  // Defense-in-depth user isolation: only keep analyses belonging to the signed-in user
  const userScoped = expectedUserId
    ? parsed.filter((item) => !item.userId || item.userId === expectedUserId)
    : parsed;

  return userScoped.sort((a, b) => {
    const timeA = Date.parse(a.createdAt) || 0;
    const timeB = Date.parse(b.createdAt) || 0;
    return timeB - timeA;
  });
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

/**
 * Fast page only: load the shared Competitor Analysis history directly from
 * the Platform Supabase project. This avoids routing the Fast page's source
 * dataset read through the Render API/Cloudflare edge. RLS and an explicit
 * user_id filter keep the query scoped to the signed-in account.
 */
export async function fetchCompetitorAnalysisHistoryFromPlatform(
  limit = 50,
  options?: { signal?: AbortSignal; expectedUserId?: string | null }
): Promise<CompetitorAnalysisRecord[]> {
  if (!supabase) {
    throw new CompetitorAnalysisError(
      'Platform Supabase is not configured.',
      500,
      'supabase_not_configured'
    );
  }
  const userId = options?.expectedUserId;
  if (!userId) {
    throw new CompetitorAnalysisError(
      'A signed-in user is required to load Reels history.',
      401,
      'unauthenticated'
    );
  }

  const safeLimit =
    Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 200) : 50;
  const { data, error } = await supabase
    .from('competitor_analysis_history')
    .select('*')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(safeLimit)
    .abortSignal(options?.signal ?? new AbortController().signal);

  if (error) {
    if (isAbortError(error)) throw error;
    throw new CompetitorAnalysisError(
      `Unable to load shared Reels history from Platform Supabase (${error.message}).`,
      0,
      'supabase_history_read_failed'
    );
  }

  return parseCompetitorAnalysisHistoryResponse(data ?? [], userId);
}

export async function fetchCompetitorAnalysisHistory(
  limit = 50,
  options?: { signal?: AbortSignal; expectedUserId?: string | null }
): Promise<CompetitorAnalysisRecord[]> {
  const safeLimit =
    Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 200) : 50;
  const baseUrl = getReelDataApiBaseUrl();
  const query = `limit=${encodeURIComponent(String(safeLimit))}`;

  const rawPayload = await fetchWithEndpointFallback(
    [
      `${baseUrl}/api/competitor-analysis/history?${query}`,
      `${baseUrl}/api/competitor-analyses?${query}`,
      `${baseUrl}/api/competitor-analyses/history?${query}`,
    ],
    {
      method: 'GET',
      cache: 'no-store',
    },
    options?.signal
  );

  return parseCompetitorAnalysisHistoryResponse(
    rawPayload,
    options?.expectedUserId
  );
}

/** Read a single saved analysis from Platform Supabase for the history UI only.
 * Live analysis polling continues to use the Render-backed fetchCompetitorAnalysisById.
 */
export async function fetchCompetitorAnalysisHistoryDetailFromPlatform(
  analysisId: string,
  options?: { signal?: AbortSignal; expectedUserId?: string | null }
): Promise<CompetitorAnalysisRecord> {
  if (!supabase) {
    throw new CompetitorAnalysisError(
      'Platform Supabase is not configured.',
      500,
      'supabase_not_configured'
    );
  }
  const userId = options?.expectedUserId;
  if (!userId) {
    throw new CompetitorAnalysisError(
      'A signed-in user is required to view this analysis.',
      401,
      'unauthenticated'
    );
  }

  const { data, error } = await supabase
    .from('competitor_analysis_history')
    .select('*')
    .eq('id', analysisId)
    .eq('user_id', userId)
    .maybeSingle()
    .abortSignal(options?.signal ?? new AbortController().signal);

  if (error) {
    if (isAbortError(error)) throw error;
    throw new CompetitorAnalysisError(
      `Unable to load analysis details from Platform Supabase (${error.message}).`,
      0,
      'supabase_history_detail_read_failed'
    );
  }
  if (!data) {
    throw new CompetitorAnalysisError(
      'This competitor analysis was not found in your history.',
      404,
      'analysis_not_found'
    );
  }

  return parseCompetitorAnalysisRecord(data);
}

export async function fetchCompetitorAnalysisById(
  analysisId: string,
  options?: { signal?: AbortSignal; expectedUserId?: string | null }
): Promise<CompetitorAnalysisRecord> {
  const encodedId = encodeURIComponent(analysisId);
  const baseUrl = getReelDataApiBaseUrl();

  const rawPayload = await fetchWithEndpointFallback(
    [
      `${baseUrl}/api/competitor-analysis/${encodedId}`,
      `${baseUrl}/api/competitor-analyses/${encodedId}`,
    ],
    {
      method: 'GET',
      cache: 'no-store',
    },
    options?.signal
  );

  const record = parseCompetitorAnalysisRecord(rawPayload);
  if (
    options?.expectedUserId &&
    record.userId &&
    record.userId !== options.expectedUserId
  ) {
    throw new CompetitorAnalysisError(
      'You do not have permission to view this competitor analysis.',
      403,
      'forbidden'
    );
  }

  return record;
}

export async function saveCompetitorReelPublishedDate(
  analysisId: string,
  shortcode: string,
  publishedAt: string
): Promise<void> {
  const baseUrl = getReelDataApiBaseUrl();
  await fetchJsonWithPlatformAuth(
    `${baseUrl}/api/competitor-analysis/${encodeURIComponent(analysisId)}/reels/${encodeURIComponent(shortcode)}/published-date`,
    {
      method: 'PATCH',
      body: JSON.stringify({ publishedAt }),
      cache: 'no-store',
    }
  );
}

export async function analyzeCompetitorProfile(
  rawInput: string,
  options?: {
    signal?: AbortSignal;
    expectedUserId?: string | null;
    onStatusChange?: (statusMessage: string, record?: CompetitorAnalysisRecord) => void;
  }
): Promise<CompetitorAnalysisRecord> {
  const parsedTarget = parseCompetitorTargetInput(rawInput);
  if (!parsedTarget.valid || !parsedTarget.username || !parsedTarget.profileUrl) {
    throw new CompetitorAnalysisError(
      parsedTarget.errorMessage ||
        'Please enter a valid Instagram username or profile URL.',
      400,
      'invalid_competitor_target'
    );
  }

  const baseUrl = getReelDataApiBaseUrl();
  options?.onStatusChange?.(`Submitting @${parsedTarget.username} for analysis...`);

  const rawPayload = await fetchWithEndpointFallback(
    [
      `${baseUrl}/api/competitor-analysis`,
      `${baseUrl}/api/competitor-analyses`,
    ],
    {
      method: 'POST',
      body: JSON.stringify({
        username: parsedTarget.username,
        profileUrl: parsedTarget.profileUrl,
        target: parsedTarget.profileUrl,
      }),
    },
    options?.signal
  );

  let record = parseCompetitorAnalysisRecord(rawPayload);
  if (
    options?.expectedUserId &&
    record.userId &&
    record.userId !== options.expectedUserId
  ) {
    throw new CompetitorAnalysisError(
      'Received an analysis record owned by another account.',
      403,
      'forbidden'
    );
  }

  if (isTerminalCompetitorStatus(record.status)) {
    return record;
  }

  options?.onStatusChange?.(
    record.status === 'queued'
      ? `Analysis queued for @${parsedTarget.username}...`
      : `Analyzing @${parsedTarget.username} profile and Reels...`,
    record
  );

  const startedAt = Date.now();
  while (Date.now() - startedAt < POLL_TIMEOUT_MS) {
    await sleepWithSignal(POLL_INTERVAL_MS, options?.signal);

    record = await fetchCompetitorAnalysisById(record.id, {
      signal: options?.signal,
      expectedUserId: options?.expectedUserId,
    });

    if (isTerminalCompetitorStatus(record.status)) {
      return record;
    }

    options?.onStatusChange?.(
      record.status === 'queued'
        ? `Waiting in queue for @${record.targetUsername}...`
        : `Extracting profile stats and Reels for @${record.targetUsername}...`,
      record
    );
  }

  throw new CompetitorAnalysisError(
    'Competitor analysis is still processing in the background. Use Refresh in Analysis History to check the latest result.',
    504,
    'analysis_timeout',
    record.id
  );
}

/**
 * Permanently removes selected Instagram Reels from the signed-in user's
 * shared history. The database function removes each shortcode from every
 * saved analysis record, keeping Reels Research and Extracted Engagement in sync.
 */
export async function deleteSharedReelsFromDataset(shortcodes: string[]): Promise<number> {
  if (!supabase) {
    throw new CompetitorAnalysisError('Platform Supabase is not configured.', 500, 'supabase_not_configured');
  }
  const uniqueShortcodes = Array.from(new Set(
    shortcodes
      .filter((value): value is string => typeof value === 'string')
      .map((value) => value.trim())
      .filter((value) => /^[A-Za-z0-9_-]{5,20}$/.test(value))
  ));
  if (uniqueShortcodes.length < 1 || uniqueShortcodes.length > 100) {
    throw new CompetitorAnalysisError('Select between 1 and 100 valid Reels before deleting.', 400, 'invalid_delete_selection');
  }

  const { data, error } = await supabase.rpc('reeldata_delete_shared_reels', {
    p_shortcodes: uniqueShortcodes,
  });
  if (error) {
    throw new CompetitorAnalysisError(
      `Unable to delete selected Reels from the shared dataset (${error.message}).`,
      0,
      'supabase_history_delete_failed'
    );
  }
  const deletedCount = Number(data);
  return Number.isFinite(deletedCount) && deletedCount > 0 ? Math.floor(deletedCount) : 0;
}

