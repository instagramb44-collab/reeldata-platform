export type PubRunTaskStatus =
  | 'Queued'
  | 'Processing'
  | 'Completed'
  | 'Partially Completed'
  | 'Failed'
  | 'Cancelled';

export type PubRunItemStatus =
  | 'Pending'
  | 'Processing'
  | 'Completed'
  | 'Failed'
  | 'Skipped';

export type PubRunExtractionMethod = 'FAST' | 'SLOW_FALLBACK';

export type PubRunItemType = 'published_date_fast' | 'published_date';

export interface PubRunFastSubmissionItem {
  reelUrl: string;
  username: string;
  shortcode: string;
  analysisId: string;
}

export interface EligibleFastReelRecord {
  key: string;
  analysisId: string;
  reelUrl: string;
  displayUrl: string;
  username: string;
  shortcode: string;
  followersCount: number | null;
  views: number | null;
  existingPublishedAt: string | null;
  publishedAtStatus: 'waiting' | 'processing' | 'completed' | 'failed' | 'unavailable' | null;
  publishedAtError: string | null;
  publishedAtMethod: 'fast' | 'slow' | null;
  analysisCreatedAt: string;
}

export interface PubRunFastResultItem {
  id: string;
  taskId: string;
  reelUrl: string;
  shortcode: string;
  username: string | null;
  analysisId: string | null;
  itemType: PubRunItemType;
  publishedAt: string | null;
  ageHours: number | null;
  status: PubRunItemStatus;
  extractionMethod: PubRunExtractionMethod;
  errorMessage: string | null;
  attemptCount: number;
  processedAt: string | null;
}

export interface PubRunFastTaskRecord {
  id: string;
  userId: string | null;
  type: 'pub_run_fast' | 'pub_run';
  status: PubRunTaskStatus;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  totalCount: number;
  pendingCount: number;
  processingCount: number;
  completedCount: number;
  failedCount: number;
  errorMessage: string | null;
  items: PubRunFastResultItem[];
}

export interface PubRunFastSlowFallbackResult {
  converted: number;
  task: PubRunFastTaskRecord;
}
