import {
  getAuthenticatedPlatformAccessToken,
  CompetitorAnalysisError,
} from './competitorAnalysisService';
import { getReelDataApiBaseUrl } from './reelProfileService';

export interface MatrixRunTaskInput {
  analysisId: string;
  shortcode: string;
  reelUrl: string;
  username: string;
}

export type MatrixRunTaskStatus =
  | 'queued'
  | 'processing'
  | 'completed'
  | 'partially_completed'
  | 'failed'
  | 'cancelled';

export interface MatrixRunTaskItem {
  id: string;
  normalized_url: string;
  status: 'pending' | 'processing' | 'completed' | 'failed' | 'skipped';
  error_message: string | null;
}

export interface MatrixRunTask {
  id: string;
  created_at?: string;
  job_type?: 'matrix_run';
  status: MatrixRunTaskStatus;
  total_items: number;
  completed_items: number;
  failed_items: number;
  request_metadata?: {
    item_metadata?: Record<string, {
      username: string;
      shortcode: string;
      analysisId: string;
      analysisTargets?: Array<{ analysisId: string; shortcode: string }>;
    }>;
  };
  items: MatrixRunTaskItem[];
}

async function taskRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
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
    });
  } catch {
    throw new CompetitorAnalysisError(
      'Unable to connect to the ReelData Matrix Run service.',
      503,
      'matrix_service_unavailable'
    );
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new CompetitorAnalysisError(
      `[HTTP ${response.status}] Matrix Run service returned an invalid response.`,
      response.status,
      'invalid_matrix_response'
    );
  }
  if (!response.ok) {
    const message =
      payload && typeof payload === 'object' &&
      typeof (payload as Record<string, unknown>).error === 'string'
        ? String((payload as Record<string, unknown>).error)
        : `[HTTP ${response.status}] Matrix Run request failed.`;
    throw new CompetitorAnalysisError(message, response.status, 'matrix_request_failed');
  }
  return payload as T;
}

export async function createMatrixRunTask(items: MatrixRunTaskInput[]): Promise<MatrixRunTask> {
  return taskRequest<MatrixRunTask>('/api/tasks/matrix-run', {
    method: 'POST',
    body: JSON.stringify({ items }),
  });
}

export async function fetchMatrixRunTasks(limit = 20): Promise<MatrixRunTask[]> {
  const payload = await taskRequest<{ items?: MatrixRunTask[] }>(
    `/api/tasks?type=matrix_run&limit=${encodeURIComponent(String(limit))}`,
    { method: 'GET' }
  );
  return Array.isArray(payload.items) ? payload.items : [];
}
