import { supabase } from '../lib/supabaseClient';
import { getReelDataApiBaseUrl } from './instagramConnectionService';
import type { CompetitorAnalysisHistoryItem, CompetitorProfile } from '../types/competitorAnalysis';

export class CompetitorAnalysisApiError extends Error {
  status: number;
  code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'CompetitorAnalysisApiError';
    this.status = status;
    this.code = code;
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  if (!supabase) throw new CompetitorAnalysisApiError('Platform authentication is not configured.', 401);
  const { data, error } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (error || !token) throw new CompetitorAnalysisApiError('Your ReelData session has expired. Please sign in again.', 401);

  let response: Response;
  try {
    response = await fetch(getReelDataApiBaseUrl() + path, {
      ...init,
      headers: {
        Accept: 'application/json',
        Authorization: 'Bearer ' + token,
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...init.headers,
      },
    });
  } catch {
    throw new CompetitorAnalysisApiError('Unable to reach the ReelData API. Check your connection and try again.', 0);
  }

  const payload: unknown = await response.json().catch(() => ({}));
  if (!response.ok) {
    const record = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
    const message = typeof record.error === 'string'
      ? record.error
      : typeof record.message === 'string'
        ? record.message
        : 'Competitor Analysis request failed.';
    throw new CompetitorAnalysisApiError(message, response.status,
      typeof record.code === 'string' ? record.code : undefined);
  }
  return payload as T;
}

export async function analyzeCompetitor(input: string, signal?: AbortSignal): Promise<CompetitorProfile & { analysisId?: string }> {
  return request('/api/competitor-analysis', {
    method: 'POST',
    body: JSON.stringify({ username: input }),
    signal,
  });
}

export async function fetchCompetitorAnalysisHistory(
  limit = 50,
  signal?: AbortSignal
): Promise<CompetitorAnalysisHistoryItem[]> {
  const safeLimit = Math.min(100, Math.max(1, Math.floor(limit)));
  const result = await request<{ items?: CompetitorAnalysisHistoryItem[] }>(
    '/api/competitor-analysis/history?limit=' + safeLimit,
    { method: 'GET', signal }
  );
  return Array.isArray(result.items) ? result.items : [];
}
