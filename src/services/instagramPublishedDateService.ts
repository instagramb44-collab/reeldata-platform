import {
  getAuthenticatedPlatformAccessToken,
  CompetitorAnalysisError,
} from './competitorAnalysisService';
import { getReelDataApiBaseUrl } from './reelProfileService';

export interface InstagramPublishedDateResult {
  success: boolean;
  reelUrl: string;
  shortcode: string;
  publishedDate: string | null;
  ageHours: number | null;
  status: 'completed' | 'unavailable' | 'unknown' | string;
}

function getErrorMessage(payload: unknown, fallback: string): string {
  if (payload && typeof payload === 'object') {
    const value = payload as Record<string, unknown>;
    if (typeof value.error === 'string' && value.error.trim()) {
      return value.error;
    }
    if (typeof value.message === 'string' && value.message.trim()) {
      return value.message;
    }
  }
  return fallback;
}

/**
 * Runs the isolated backend publication-date scraper for one Reel.
 * Uses the signed-in Platform Supabase session; never exposes credentials.
 */
export async function runInstagramPublishedDate(
  reelUrl: string,
  username: string,
  signal?: AbortSignal
): Promise<InstagramPublishedDateResult> {
  const accessToken = await getAuthenticatedPlatformAccessToken();
  const response = await fetch(
    `${getReelDataApiBaseUrl()}/api/instagram/reel/published-date`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ reelUrl, username }),
      cache: 'no-store',
      signal,
    }
  );

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new CompetitorAnalysisError(
      `[HTTP ${response.status}] Backend returned an invalid JSON response.`,
      response.status,
      'invalid_json_response'
    );
  }

  if (!response.ok) {
    throw new CompetitorAnalysisError(
      getErrorMessage(payload, `[HTTP ${response.status}] Published Date request failed.`),
      response.status,
      'published_date_request_failed'
    );
  }

  if (!payload || typeof payload !== 'object') {
    throw new CompetitorAnalysisError(
      'Backend returned an invalid Published Date result.',
      502,
      'invalid_response'
    );
  }

  const result = payload as Record<string, unknown>;
  return {
    success: result.success === true,
    reelUrl:
      typeof result.reelUrl === 'string' ? result.reelUrl : reelUrl,
    shortcode: typeof result.shortcode === 'string' ? result.shortcode : '',
    publishedDate:
      typeof result.publishedDate === 'string' && result.publishedDate.trim()
        ? result.publishedDate
        : null,
    ageHours:
      typeof result.ageHours === 'number' && Number.isFinite(result.ageHours)
        ? result.ageHours
        : null,
    status:
      typeof result.status === 'string' ? result.status : 'unknown',
  };
}
