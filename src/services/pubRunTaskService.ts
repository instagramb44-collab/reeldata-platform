import {
  getAuthenticatedPlatformAccessToken,
  CompetitorAnalysisError,
} from './competitorAnalysisService';
import { getReelDataApiBaseUrl } from './reelProfileService';

export interface PubRunTaskInput {
  analysisId: string;
  shortcode: string;
  reelUrl: string;
  username: string;
}

export type PubRunTaskStatus =
  | 'queued'
  | 'processing'
  | 'completed'
  | 'partially_completed'
  | 'failed'
  | 'cancelled';

export interface PubRunTaskItem {
  id: string;
  normalized_url: string;
  status: 'pending' | 'processing' | 'completed' | 'failed' | 'skipped';
  error_message: string | null;
  result?: {
    extracted_data?: {
      status?: string;
      publishedDate?: string | null;
    };
  } | null;
}

export interface PubRunTask {
  id: string;
  job_type?: 'pub_run' | 'pub_run_fast';
  status: PubRunTaskStatus;
  total_items: number;
  completed_items: number;
  failed_items: number;
  request_metadata?: {
    item_metadata?: Record<string, {
      username: string;
      shortcode: string;
      analysisId: string;
      analysisTargets?: Array<{
        analysisId: string;
        shortcode: string;
      }>;
    }>;
  };
  items: PubRunTaskItem[];
}

async function taskRequest<T>(
  path: string,
  init: RequestInit = {},
  signal?: AbortSignal
): Promise<T> {
  const accessToken = await getAuthenticatedPlatformAccessToken();
  let response: Response;
  try {
    response = await fetch(`${getReelDataApiBaseUrl()}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        ...(init.headers || {}),
      },
      cache: 'no-store',
      signal,
    });
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw error;
    throw new CompetitorAnalysisError(
      'Unable to connect to the ReelData task service.',
      503,
      'task_service_unavailable'
    );
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new CompetitorAnalysisError(
      `[HTTP ${response.status}] Task service returned an invalid response.`,
      response.status,
      'invalid_task_response'
    );
  }

  if (!response.ok) {
    const message =
      payload && typeof payload === 'object' &&
      typeof (payload as Record<string, unknown>).error === 'string'
        ? String((payload as Record<string, unknown>).error)
        : `[HTTP ${response.status}] Task request failed.`;
    throw new CompetitorAnalysisError(message, response.status, 'task_request_failed');
  }

  return payload as T;
}

export async function createPubRunTask(items: PubRunTaskInput): Promise<PubRunTask>;
export async function createPubRunTask(items: PubRunTaskInput[]): Promise<PubRunTask>;
export async function createPubRunTask(
  items: PubRunTaskInput | PubRunTaskInput[]
): Promise<PubRunTask> {
  const result = await taskRequest<PubRunTask>('/api/tasks/pub-run', {
    method: 'POST',
    body: JSON.stringify({ items: Array.isArray(items) ? items : [items] }),
  });
  return result;
}

export async function fetchPubRunTasks(
  limit = 20,
  signal?: AbortSignal
): Promise<PubRunTask[]> {
  const payload = await taskRequest<{ items?: PubRunTask[] }>(
    `/api/tasks?type=pub_run_all&limit=${encodeURIComponent(String(limit))}`,
    { method: 'GET' },
    signal
  );
  return Array.isArray(payload.items) ? payload.items : [];
}

export async function fetchPubRunTask(
  taskId: string,
  signal?: AbortSignal
): Promise<PubRunTask> {
  return taskRequest<PubRunTask>(
    `/api/tasks/${encodeURIComponent(taskId)}`,
    { method: 'GET' },
    signal
  );
}

export async function cancelPubRunTask(taskId: string): Promise<PubRunTask> {
  return taskRequest<PubRunTask>(
    `/api/tasks/${encodeURIComponent(taskId)}`,
    { method: 'DELETE' }
  );
}
