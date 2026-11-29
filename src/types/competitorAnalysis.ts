export interface CompetitorReel {
  shortcode: string;
  url: string;
  viewCount: number | null;
  likeCount?: number | null;
  commentCount?: number | null;
  caption?: string | null;
  takenAt?: string | null;
  thumbnailUrl?: string | null;
}

export interface CompetitorProfile {
  username: string;
  fullName: string | null;
  biography?: string | null;
  profilePicUrl?: string | null;
  isPrivate?: boolean | null;
  isVerified?: boolean | null;
  followerCount: number | null;
  followingCount: number | null;
  mediaCount: number | null;
  profileUrl: string;
  analyzedAt?: string;
  reels: CompetitorReel[];
}

export interface CompetitorAnalysisHistoryItem {
  id: string;
  target_username: string;
  profile_url: string;
  status: 'queued' | 'processing' | 'completed' | 'partially_completed' | 'failed';
  profile_data: Omit<CompetitorProfile, 'reels'> | null;
  reels_data: CompetitorReel[];
  error_message: string | null;
  created_at: string;
  completed_at: string | null;
}
