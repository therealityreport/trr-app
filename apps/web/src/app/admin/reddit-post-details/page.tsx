"use client";

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Route } from "next";
import Image from "next/image";
import { useParams, usePathname, useRouter, useSearchParams } from "next/navigation";
import { fetchAdminWithAuth } from "@/lib/admin/client-auth";
import { canonicalizeOperationStatus, type CanonicalOperationStatus } from "@/lib/admin/async-handles";
import {
  getAutoResumableAdminOperationSession,
  markAdminOperationSessionStatus,
  upsertAdminOperationSession,
} from "@/lib/admin/operation-session";
import {
  getAutoResumableAdminRunSession,
  getOrCreateAdminRunFlowKey,
  markAdminRunSessionStatus,
  upsertAdminRunSession,
} from "@/lib/admin/run-session";
import { useAdminGuard } from "@/lib/admin/useAdminGuard";
import { useAdminOperationUnloadGuard } from "@/lib/admin/use-operation-unload-guard";
import {
  AdminCommentThread,
  type AdminCommentThreadItem,
} from "@/components/admin/comments/AdminCommentThread";
import RedditDiscussionAnalysis from "@/components/admin/RedditDiscussionAnalysis";
import RedditCapturePanel from "@/components/admin/RedditCapturePanel";
import RedditAdminShell from "@/components/admin/RedditAdminShell";
import { buildSeasonSocialBreadcrumb } from "@/lib/admin/admin-breadcrumbs";
import { parseRedditDetailSlug } from "@/lib/admin/reddit-detail-slug";
import type { SeasonAdminTab, SocialAnalyticsViewSlug } from "@/lib/admin/show-admin-routes";
import {
  buildAdminRedditCommunityUrl,
  buildAdminRedditCommunityWindowPostUrl,
  buildAdminRedditCommunityWindowUrl,
  buildSeasonAdminUrl,
  buildShowAdminUrl,
  buildShowRedditUrl,
} from "@/lib/admin/show-admin-routes";
import { canonicalizeHostedMediaUrl } from "@/lib/hosted-media";

interface RedditCommunityListItem {
  id: string;
  trr_show_id: string;
  trr_show_name: string;
  subreddit: string;
}

interface ShowSeasonOption {
  id: string;
  season_number: number;
}

interface RedditThread {
  id: string;
  source_kind: string;
  trr_season_id: string | null;
  reddit_post_id: string;
  title: string;
  url: string;
  author: string | null;
  score: number;
  num_comments: number;
  posted_at: string | null;
}

interface RedditPostMatchContext {
  period_key: string;
  period_start: string | null;
  period_end: string | null;
  is_show_match: boolean;
  passes_flair_filter: boolean;
  match_score: number;
  match_type: string | null;
  admin_approved: boolean | null;
  flair_mode: string | null;
  source_sorts: string[];
  matched_terms: string[];
  matched_cast_terms: string[];
  cross_show_terms: string[];
  link_flair_text: string | null;
  canonical_flair_key: string | null;
  created_at: string;
  updated_at: string;
}

interface RedditPostComment {
  reddit_comment_id: string;
  parent_comment_id: string | null;
  author: string | null;
  body: string;
  score: number;
  depth: number;
  created_at_utc: string | null;
  author_flair_text: string | null;
  is_submitter: boolean | null;
  controversiality: number | null;
  ups: number | null;
  downs: number | null;
}

interface RedditPostMedia {
  id: string;
  reddit_comment_id: string | null;
  source_url: string;
  media_type: string | null;
  hosted_url: string | null;
  status: string;
  content_type: string | null;
  size_bytes: number | null;
  error_message: string | null;
  created_at: string;
}

interface RedditPostDetailsPayload {
  reddit_post_id: string;
  subreddit: string;
  title: string;
  text: string | null;
  url: string;
  permalink: string | null;
  author: string | null;
  score: number;
  num_comments: number;
  posted_at: string | null;
  link_flair_text: string | null;
  canonical_flair_key: string | null;
  upvote_ratio: number | null;
  is_self: boolean | null;
  post_type: string | null;
  thumbnail: string | null;
  content_url: string | null;
  is_nsfw: boolean | null;
  is_spoiler: boolean | null;
  author_flair_text: string | null;
  detail_scraped_at: string | null;
  source_sorts: string[];
  matches: RedditPostMatchContext[];
  comments: RedditPostComment[];
  comment_summary: {
    total_comments: number;
    top_level_comments: number;
    reply_comments: number;
    earliest_comment_at: string | null;
    latest_comment_at: string | null;
  };
  media: RedditPostMedia[];
  media_summary: {
    total_media: number;
    mirrored_media: number;
    pending_media: number;
    failed_media: number;
  };
  assigned_threads: RedditThread[];
}

type RedditAdminCommentThreadItem = AdminCommentThreadItem & {
  replies: RedditAdminCommentThreadItem[];
};

const normalizeRedditCommentLookupKey = (value: string | null | undefined): string | null => {
  const normalized = String(value || "").trim();
  if (!normalized) return null;
  return normalized.replace(/^t1_/i, "");
};

const redditCommentLookupKeys = (comment: RedditPostComment): string[] => {
  const values = [
    String(comment.reddit_comment_id || "").trim(),
    normalizeRedditCommentLookupKey(comment.reddit_comment_id),
  ].filter((value): value is string => Boolean(value));
  return Array.from(new Set(values));
};

const buildRedditCommentThreadItems = (comments: RedditPostComment[]): AdminCommentThreadItem[] => {
  const nodes = comments.map((comment): RedditAdminCommentThreadItem => {
    const author = comment.author ? `u/${comment.author}` : "u/unknown";
    return {
      id: String(comment.reddit_comment_id || `${author}:${comment.created_at_utc ?? ""}:${comment.body}`),
      authorName: author,
      authorRole: comment.is_submitter ? "submitter" : null,
      body: comment.body || "(empty body)",
      timestamp: comment.created_at_utc,
      timestampLabel: fmtDateTime(comment.created_at_utc),
      likes: comment.score,
      replyCount: null,
      replies: [],
    };
  });
  const nodeByLookupKey = new Map<string, RedditAdminCommentThreadItem>();
  comments.forEach((comment, index) => {
    const node = nodes[index];
    if (!node) return;
    for (const key of redditCommentLookupKeys(comment)) {
      nodeByLookupKey.set(key, node);
    }
  });

  const roots: RedditAdminCommentThreadItem[] = [];
  comments.forEach((comment, index) => {
    const node = nodes[index];
    if (!node) return;
    const parentKey = normalizeRedditCommentLookupKey(comment.parent_comment_id);
    const parent = parentKey ? nodeByLookupKey.get(parentKey) : null;
    if (parent && parent !== node) {
      parent.replies.push(node);
      parent.replyCount = Math.max(Number(parent.replyCount ?? 0) || 0, parent.replies.length);
      return;
    }
    roots.push(node);
  });
  return roots;
};

interface PostContext {
  showId: string;
  communityId: string;
  seasonId: string;
  seasonNumber: number;
  showSlug: string;
  showName: string;
  communitySlug: string;
  subreddit: string;
  containerKey: string;
  postId: string;
  detailSlug: string;
}

type ResolverStage = "init" | "loading_communities" | "loading_seasons" | "finalizing";

type RefreshRunStatus = "queued" | "running" | "cancelling" | "completed" | "partial" | "failed" | "cancelled";
type PostHeroMetricTab = "score" | "comments" | "media";

interface RefreshRunPayload {
  run_id: string;
  operation_id?: string | null;
  execution_owner?: string | null;
  execution_mode_canonical?: string | null;
  status: RefreshRunStatus;
  error?: string | null;
  queue_position?: number | null;
  active_jobs?: number | null;
}

const SEASON_TABS: Array<{ tab: SeasonAdminTab; label: string }> = [
  { tab: "overview", label: "Home" },
  { tab: "episodes", label: "Episodes" },
  { tab: "assets", label: "Assets" },
  { tab: "news", label: "News" },
  { tab: "fandom", label: "Fandom" },
  { tab: "cast", label: "Cast" },
  { tab: "surveys", label: "Surveys" },
  { tab: "social", label: "Social Media" },
];

const SOCIAL_TABS: Array<{ view: SocialAnalyticsViewSlug; label: string }> = [
  { view: "official", label: "OFFICIAL ANALYSIS" },
  { view: "sentiment", label: "SENTIMENT ANALYSIS" },
  { view: "hashtags", label: "HASHTAGS ANALYSIS" },
  { view: "advanced", label: "ADVANCED ANALYTICS" },
  { view: "reddit", label: "REDDIT ANALYTICS" },
  { view: "cast-content", label: "CAST COMPARISON" },
];

const fmtNum = (value: number | null | undefined): string => {
  if (typeof value !== "number" || !Number.isFinite(value)) return "0";
  return new Intl.NumberFormat("en-US").format(value);
};

const fmtDateTime = (value: string | null | undefined): string => {
  if (!value) return "—";
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleString("en-US");
};

const fmtRatio = (value: number | null | undefined): string => {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return `${Math.round(value * 100)}%`;
};

const fmtBytes = (value: number | null | undefined): string => {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return "—";
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  return `${(value / (1024 * 1024 * 1024)).toFixed(1)} GB`;
};

const getMediaPreviewUrl = (item: RedditPostMedia): string | null => item.hosted_url ?? item.source_url ?? null;

const isVideoMedia = (item: RedditPostMedia): boolean => {
  const contentType = item.content_type?.toLowerCase() ?? "";
  const mediaType = item.media_type?.toLowerCase() ?? "";
  const previewUrl = getMediaPreviewUrl(item)?.toLowerCase() ?? "";
  return (
    contentType.startsWith("video/") ||
    mediaType.includes("video") ||
    previewUrl.endsWith(".mp4") ||
    previewUrl.endsWith(".webm") ||
    previewUrl.endsWith(".mov")
  );
};

const toInt = (value: string | null | undefined): number | null => {
  if (!value) return null;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return parsed;
};

const slugifyShowName = (value: string): string =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "show";

const normalizeCommunitySlug = (value: string | null | undefined): string | null => {
  if (!value) return null;
  const cleaned = value
    .trim()
    .replace(/^\/?r\//i, "")
    .replace(/^https?:\/\/(?:www\.)?reddit\.com\/r\//i, "")
    .replace(/^\/+|\/+$/g, "")
    .split(/[/?#]/, 1)[0];
  return cleaned || null;
};

const resolveContainerKeyFromWindowToken = (value: string | null | undefined): string | null => {
  if (!value) return null;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === "w0" || normalized === "period-preseason") return "period-preseason";
  if (normalized === "w-postseason" || normalized === "period-postseason") return "period-postseason";
  const episodeCanonical = normalized.match(/^e(\d+)$/);
  if (episodeCanonical) return `episode-${episodeCanonical[1]}`;
  const episodeLegacy = normalized.match(/^w(\d+)$/);
  if (episodeLegacy) return `episode-${episodeLegacy[1]}`;
  const episodeRaw = normalized.match(/^episode-(\d+)$/);
  if (episodeRaw) return `episode-${episodeRaw[1]}`;
  return null;
};

const toCanonicalWindowToken = (containerKey: string): string => {
  if (containerKey === "period-preseason") return "w0";
  if (containerKey === "period-postseason") return "w-postseason";
  const episode = containerKey.match(/^episode-(\d+)$/i);
  if (episode) return `e${episode[1]}`;
  return containerKey;
};

const parsePostRouteFromPathname = (
  pathname: string,
): {
  showId?: string | null;
  communitySlug?: string | null;
  communityId?: string | null;
  seasonNumber?: number | null;
  windowKey: string | null;
  postId: string | null;
  detailSlug: string | null;
} | null => {
  const adminSeasonWindow = pathname.match(
    /^\/admin\/social(?:-media)?\/reddit\/([^/]+)\/([^/]+)\/s(\d{1,3})\/([^/]+)\/post\/([^/]+)$/,
  );
  if (adminSeasonWindow) {
    const communitySlug = decodeURIComponent(adminSeasonWindow[1] ?? "");
    if (communitySlug.toLowerCase() !== "communities") {
      return {
        showId: decodeURIComponent(adminSeasonWindow[2] ?? ""),
        communitySlug,
        seasonNumber: Number.parseInt(adminSeasonWindow[3] ?? "", 10),
        windowKey: decodeURIComponent(adminSeasonWindow[4] ?? ""),
        postId: decodeURIComponent(adminSeasonWindow[5] ?? ""),
        detailSlug: null,
      };
    }
  }

  const adminSeasonWindowCanonical = pathname.match(
    /^\/admin\/social(?:-media)?\/reddit\/([^/]+)\/([^/]+)\/s(\d{1,3})\/([^/]+)\/([^/]+)$/,
  );
  if (adminSeasonWindowCanonical) {
    const communitySlug = decodeURIComponent(adminSeasonWindowCanonical[1] ?? "");
    if (communitySlug.toLowerCase() !== "communities") {
      return {
        showId: decodeURIComponent(adminSeasonWindowCanonical[2] ?? ""),
        communitySlug,
        seasonNumber: Number.parseInt(adminSeasonWindowCanonical[3] ?? "", 10),
        windowKey: decodeURIComponent(adminSeasonWindowCanonical[4] ?? ""),
        postId: null,
        detailSlug: decodeURIComponent(adminSeasonWindowCanonical[5] ?? ""),
      };
    }
  }

  const adminWindow = pathname.match(
    /^\/admin\/social(?:-media)?\/reddit\/([^/]+)\/([^/]+)\/([^/]+)\/post\/([^/]+)$/,
  );
  if (adminWindow) {
    const communitySlug = decodeURIComponent(adminWindow[1] ?? "");
    if (communitySlug.toLowerCase() !== "communities") {
      return {
        showId: decodeURIComponent(adminWindow[2] ?? ""),
        communitySlug,
        seasonNumber: null,
        windowKey: decodeURIComponent(adminWindow[3] ?? ""),
        postId: decodeURIComponent(adminWindow[4] ?? ""),
        detailSlug: null,
      };
    }
  }

  const adminWindowCanonical = pathname.match(
    /^\/admin\/social(?:-media)?\/reddit\/([^/]+)\/([^/]+)\/([^/]+)\/([^/]+)$/,
  );
  if (adminWindowCanonical) {
    const communitySlug = decodeURIComponent(adminWindowCanonical[1] ?? "");
    if (communitySlug.toLowerCase() !== "communities") {
      return {
        showId: decodeURIComponent(adminWindowCanonical[2] ?? ""),
        communitySlug,
        seasonNumber: null,
        windowKey: decodeURIComponent(adminWindowCanonical[3] ?? ""),
        postId: null,
        detailSlug: decodeURIComponent(adminWindowCanonical[4] ?? ""),
      };
    }
  }

  const showSeasonWindow = pathname.match(
    /^\/([^/]+)\/social\/reddit\/([^/]+)\/s(\d{1,3})\/([^/]+)\/post\/([^/]+)$/,
  );
  if (showSeasonWindow) {
    return {
      showId: decodeURIComponent(showSeasonWindow[1] ?? ""),
      communitySlug: decodeURIComponent(showSeasonWindow[2] ?? ""),
      seasonNumber: Number.parseInt(showSeasonWindow[3] ?? "", 10),
      windowKey: decodeURIComponent(showSeasonWindow[4] ?? ""),
      postId: decodeURIComponent(showSeasonWindow[5] ?? ""),
      detailSlug: null,
    };
  }

  const showSeasonWindowCanonical = pathname.match(
    /^\/([^/]+)\/social\/reddit\/([^/]+)\/s(\d{1,3})\/([^/]+)\/([^/]+)$/,
  );
  if (showSeasonWindowCanonical) {
    return {
      showId: decodeURIComponent(showSeasonWindowCanonical[1] ?? ""),
      communitySlug: decodeURIComponent(showSeasonWindowCanonical[2] ?? ""),
      seasonNumber: Number.parseInt(showSeasonWindowCanonical[3] ?? "", 10),
      windowKey: decodeURIComponent(showSeasonWindowCanonical[4] ?? ""),
      postId: null,
      detailSlug: decodeURIComponent(showSeasonWindowCanonical[5] ?? ""),
    };
  }

  const showWindow = pathname.match(/^\/([^/]+)\/social\/reddit\/([^/]+)\/([^/]+)\/post\/([^/]+)$/);
  if (showWindow) {
    return {
      showId: decodeURIComponent(showWindow[1] ?? ""),
      communitySlug: decodeURIComponent(showWindow[2] ?? ""),
      seasonNumber: null,
      windowKey: decodeURIComponent(showWindow[3] ?? ""),
      postId: decodeURIComponent(showWindow[4] ?? ""),
      detailSlug: null,
    };
  }

  const showSeasonPrefixWindow = pathname.match(
    /^\/([^/]+)\/s(\d{1,3})\/social\/reddit\/([^/]+)\/([^/]+)\/post\/([^/]+)$/,
  );
  if (showSeasonPrefixWindow) {
    return {
      showId: decodeURIComponent(showSeasonPrefixWindow[1] ?? ""),
      seasonNumber: Number.parseInt(showSeasonPrefixWindow[2] ?? "", 10),
      communitySlug: decodeURIComponent(showSeasonPrefixWindow[3] ?? ""),
      windowKey: decodeURIComponent(showSeasonPrefixWindow[4] ?? ""),
      postId: decodeURIComponent(showSeasonPrefixWindow[5] ?? ""),
      detailSlug: null,
    };
  }

  const showSeasonPrefixWindowCanonical = pathname.match(
    /^\/([^/]+)\/s(\d{1,3})\/social\/reddit\/([^/]+)\/([^/]+)\/([^/]+)$/,
  );
  if (showSeasonPrefixWindowCanonical) {
    return {
      showId: decodeURIComponent(showSeasonPrefixWindowCanonical[1] ?? ""),
      seasonNumber: Number.parseInt(showSeasonPrefixWindowCanonical[2] ?? "", 10),
      communitySlug: decodeURIComponent(showSeasonPrefixWindowCanonical[3] ?? ""),
      windowKey: decodeURIComponent(showSeasonPrefixWindowCanonical[4] ?? ""),
      postId: null,
      detailSlug: decodeURIComponent(showSeasonPrefixWindowCanonical[5] ?? ""),
    };
  }

  const adminCommunityWindow = pathname.match(
    /^\/admin\/social(?:-media)?\/reddit\/communities\/([^/]+)\/([^/]+)\/post\/([^/]+)$/,
  );
  if (adminCommunityWindow) {
    return {
      communityId: decodeURIComponent(adminCommunityWindow[1] ?? ""),
      windowKey: decodeURIComponent(adminCommunityWindow[2] ?? ""),
      postId: decodeURIComponent(adminCommunityWindow[3] ?? ""),
      seasonNumber: null,
      detailSlug: null,
    };
  }
  return null;
};

const isAbortLikeError = (error: unknown): boolean => {
  if (error instanceof DOMException && error.name === "AbortError") return true;
  if (error instanceof Error && error.name === "AbortError") return true;
  const message = error instanceof Error ? error.message : String(error ?? "");
  const normalized = message.toLowerCase();
  return (
    normalized.includes("request timed out") ||
    normalized.includes("request aborted") ||
    normalized.includes("operation was aborted") ||
    normalized.includes("signal is aborted")
  );
};

class RequestCancelledError extends Error {
  constructor() {
    super("Request cancelled.");
    this.name = "RequestCancelledError";
  }
}

class RequestTimeoutError extends Error {
  constructor() {
    super("Request timed out.");
    this.name = "RequestTimeoutError";
  }
}

const isRequestCancelledError = (error: unknown): boolean =>
  error instanceof RequestCancelledError ||
  (error instanceof Error && error.message.toLowerCase() === "request cancelled.");

const isRequestTimeoutError = (error: unknown): boolean =>
  error instanceof RequestTimeoutError ||
  (error instanceof Error && error.message.toLowerCase().includes("request timed out"));

const ACTIVE_REFRESH_RUN_STATUSES = new Set<RefreshRunStatus>(["queued", "running", "cancelling"]);
const TERMINAL_REFRESH_RUN_STATUSES = new Set<RefreshRunStatus>([
  "completed",
  "partial",
  "failed",
  "cancelled",
]);
const DETAIL_SYNC_POLL_INTERVAL_MS = 2_000;
const DETAIL_SYNC_POLL_MAX_ATTEMPTS = 75;

const sleep = async (ms: number): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, ms));
};

const isRefreshRunStatus = (value: unknown): value is RefreshRunStatus =>
  value === "queued" ||
  value === "running" ||
  value === "cancelling" ||
  value === "completed" ||
  value === "partial" ||
  value === "failed" ||
  value === "cancelled";

const parseRefreshRunPayload = (value: unknown): RefreshRunPayload | null => {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const runId = typeof record.run_id === "string" ? record.run_id.trim() : "";
  if (!runId) return null;
  if (!isRefreshRunStatus(record.status)) return null;
  return {
    run_id: runId,
    operation_id: typeof record.operation_id === "string" ? record.operation_id : null,
    execution_owner: typeof record.execution_owner === "string" ? record.execution_owner : null,
    execution_mode_canonical:
      typeof record.execution_mode_canonical === "string" ? record.execution_mode_canonical : null,
    status: record.status,
    error: typeof record.error === "string" ? record.error : null,
    queue_position: typeof record.queue_position === "number" ? record.queue_position : null,
    active_jobs: typeof record.active_jobs === "number" ? record.active_jobs : null,
  };
};

const parseRefreshRunListPayload = (value: unknown): RefreshRunPayload[] => {
  if (!value || typeof value !== "object") return [];
  const runsRaw = (value as { runs?: unknown }).runs;
  if (!Array.isArray(runsRaw)) return [];
  return runsRaw
    .map((entry) => parseRefreshRunPayload(entry))
    .filter((entry): entry is RefreshRunPayload => entry !== null);
};

const shortRunId = (runId: string): string => runId.slice(0, 8);

const buildExecutionSuffix = (run: RefreshRunPayload): string => {
  const parts: string[] = [];
  if (run.execution_owner) {
    parts.push(run.execution_owner === "remote_worker" ? "remote worker" : run.execution_owner);
  }
  if (run.execution_mode_canonical) {
    parts.push(`mode ${run.execution_mode_canonical}`);
  }
  if (run.operation_id) {
    parts.push(`op ${shortRunId(run.operation_id)}`);
  }
  return parts.length > 0 ? ` · ${parts.join(" · ")}` : "";
};

const containerLabelForDetails = (containerKey: string): string => {
  if (containerKey === "period-preseason") return "Pre-Season";
  if (containerKey === "period-postseason") return "Post-Season";
  const episodeMatch = containerKey.match(/^episode-(\d+)$/i);
  if (episodeMatch) return `Episode ${episodeMatch[1]}`;
  return containerKey;
};

const buildDetailRunMessage = (containerLabel: string, run: RefreshRunPayload): string => {
  const executionSuffix = buildExecutionSuffix(run);
  if (run.status === "queued") {
    const queuedAhead =
      typeof run.queue_position === "number" && Number.isFinite(run.queue_position)
        ? ` · queue +${run.queue_position}`
        : "";
    return `${containerLabel}: detail sync queued (run ${shortRunId(run.run_id)}${executionSuffix})${queuedAhead}; showing cached details while it updates.`;
  }
  if (run.status === "running") {
    const activeJobs =
      typeof run.active_jobs === "number" && Number.isFinite(run.active_jobs)
        ? ` · ${run.active_jobs} active jobs`
        : "";
    return `${containerLabel}: detail sync running in backend (run ${shortRunId(run.run_id)}${executionSuffix})${activeJobs}; showing cached details while it updates.`;
  }
  if (run.status === "cancelling") {
    return `${containerLabel}: detail sync cancelling (run ${shortRunId(run.run_id)}${executionSuffix}).`;
  }
  if (run.status === "partial") {
    return `${containerLabel}: detail sync completed with partial coverage (run ${shortRunId(run.run_id)}${executionSuffix}).`;
  }
  if (run.status === "completed") {
    return `${containerLabel}: detail sync completed (run ${shortRunId(run.run_id)}${executionSuffix}).`;
  }
  return `${containerLabel}: detail sync ${run.status} (run ${shortRunId(run.run_id)}${executionSuffix}).`;
};

async function fetchAdminJsonWithTimeout<T>({
  url,
  method = "GET",
  preferredUser,
  timeoutMs,
  signal,
  headers,
}: {
  url: string;
  method?: "GET" | "POST";
  preferredUser: unknown;
  timeoutMs: number;
  signal?: AbortSignal;
  headers?: HeadersInit;
}): Promise<{ ok: boolean; status: number; payload: T & { error?: string; detail?: string } }> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    controller.abort(new DOMException("Request timed out", "AbortError"));
  }, timeoutMs);
  const onAbort = () => {
    controller.abort(
      (signal as AbortSignal & { reason?: unknown })?.reason ??
        new DOMException("Request cancelled", "AbortError"),
    );
  };
  if (signal) {
    if (signal.aborted) {
      controller.abort(
        (signal as AbortSignal & { reason?: unknown })?.reason ??
          new DOMException("Request cancelled", "AbortError"),
      );
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  try {
    const response = await fetchAdminWithAuth(
      url,
      {
        method,
        headers,
        signal: controller.signal,
      },
      { preferredUser: preferredUser as never, allowDevAdminBypass: true },
    );
    const payload = (await response.json().catch(() => ({}))) as T & { error?: string; detail?: string };
    return { ok: response.ok, status: response.status, payload };
  } catch (error) {
    if (isAbortLikeError(error)) {
      if (signal?.aborted) throw new RequestCancelledError();
      throw new RequestTimeoutError();
    }
    throw error;
  } finally {
    clearTimeout(timeoutId);
    if (signal) signal.removeEventListener("abort", onAbort);
  }
}

const resolverStageMessage = (stage: ResolverStage): string => {
  switch (stage) {
    case "loading_communities":
      return "Resolving community…";
    case "loading_seasons":
      return "Resolving season…";
    case "finalizing":
      return "Finalizing post context…";
    case "init":
    default:
      return "Resolving post context…";
  }
};

function AdminRedditPostDetailsPageContent() {
  const { user, checking, hasAccess } = useAdminGuard();
  const params = useParams<{
    showId?: string;
    showSlug?: string;
    seasonNumber?: string;
    communitySlug?: string;
    communityId?: string;
    windowKey?: string;
    postId?: string;
    detailSlug?: string;
  }>();
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const detailRunFlowScope = useMemo(() => `reddit-post-details:${pathname}`, [pathname]);
  const detailOperationFlowScope = useMemo(
    () => `operation:${detailRunFlowScope}`,
    [detailRunFlowScope],
  );
  const detailRunFlowKey = useMemo(
    () => getOrCreateAdminRunFlowKey(detailRunFlowScope),
    [detailRunFlowScope],
  );
  const canonicalRedirectRef = useRef<string | null>(null);
  const activeResolveAbortRef = useRef<AbortController | null>(null);
  const activeLoadAbortRef = useRef<AbortController | null>(null);
  const activeDetailsPollAbortRef = useRef<AbortController | null>(null);
  const detailsPollTokenRef = useRef(0);
  const detailsResumeAttemptRef = useRef<string | null>(null);

  const [context, setContext] = useState<PostContext | null>(null);
  const [contextLoading, setContextLoading] = useState(false);
  const [resolverStage, setResolverStage] = useState<ResolverStage>("init");
  const [contextError, setContextError] = useState<string | null>(null);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [detailsSyncing, setDetailsSyncing] = useState(false);
  const [post, setPost] = useState<RedditPostDetailsPayload | null>(null);
  const [detailRunId, setDetailRunId] = useState<string | null>(null);
  const [detailResumeBanner, setDetailResumeBanner] = useState<string | null>(null);
  const [manualAttachRuns, setManualAttachRuns] = useState<RefreshRunPayload[]>([]);
  const [selectedManualAttachRunId, setSelectedManualAttachRunId] = useState("");
  const [activeHeroMetricTab, setActiveHeroMetricTab] = useState<PostHeroMetricTab>("comments");
  useAdminOperationUnloadGuard();
  const detailRunHeaders = useMemo(
    () => ({ "x-trr-flow-key": detailRunFlowKey }),
    [detailRunFlowKey],
  );

  const queryCommunityId = searchParams.get("community_id");
  const querySeasonId = searchParams.get("season_id");
  const querySeason = searchParams.get("season");
  const queryWindowKey = searchParams.get("windowKey") ?? searchParams.get("window_key");
  const queryShowSlug = searchParams.get("showSlug") ?? searchParams.get("show");
  const queryPostId = searchParams.get("post_id");
  const queryCommentsLimit = searchParams.get("comments_limit");

  const resolveWindowContext = useCallback(async () => {
    if (!user || !hasAccess) return;
    activeResolveAbortRef.current?.abort(new DOMException("Request cancelled", "AbortError"));
    const resolveController = new AbortController();
    activeResolveAbortRef.current = resolveController;

    setContextLoading(true);
    setResolverStage("loading_communities");
    setContextError(null);
    setWarning(null);

    try {
      const parsedFromPathname = parsePostRouteFromPathname(pathname);
      const routePostId = (params.postId ?? queryPostId ?? parsedFromPathname?.postId ?? "").trim();
      const routeDetailSlug = (
        params.detailSlug ??
        parsedFromPathname?.detailSlug ??
        searchParams.get("detail_slug") ??
        ""
      ).trim();

      const token = params.windowKey ?? queryWindowKey ?? parsedFromPathname?.windowKey;
      const containerKey = resolveContainerKeyFromWindowToken(token);
      if (!containerKey) throw new Error("Invalid or missing window key.");

      const pathCommunityId = params.communityId ? decodeURIComponent(params.communityId).trim() : null;
      const pathCommunitySlug = normalizeCommunitySlug(
        params.communitySlug ?? parsedFromPathname?.communitySlug ?? null,
      );
      const queryCommunitySlug = normalizeCommunitySlug(searchParams.get("community_slug"));
      const communitySlugCandidates = [pathCommunitySlug, queryCommunitySlug]
        .filter((value): value is string => Boolean(value))
        .map((value) => value.toLowerCase());

      const pathShowSlug =
        (params.showSlug ?? "").trim() || (params.showId ?? "").trim() || parsedFromPathname?.showId || null;
      let showSlug = pathShowSlug ?? (queryShowSlug?.trim() || null);
      let seasonNumber = toInt(params.seasonNumber ?? querySeason) ?? parsedFromPathname?.seasonNumber ?? null;

      const communitiesResponse = await fetchAdminJsonWithTimeout<{
        communities?: RedditCommunityListItem[];
        error?: string;
      }>({
        url: "/api/admin/reddit/communities?include_inactive=1&include_assigned_threads=0",
        timeoutMs: 30_000,
        preferredUser: user,
        signal: resolveController.signal,
      });
      if (!communitiesResponse.ok) {
        throw new Error(communitiesResponse.payload.error ?? "Failed to load reddit communities");
      }
      const communities = Array.isArray(communitiesResponse.payload.communities)
        ? communitiesResponse.payload.communities
        : [];

      const selectedCommunity =
        communities.find((community) => community.id === queryCommunityId) ??
        communities.find((community) => community.id === pathCommunityId) ??
        communities.find((community) => {
          const normalizedSubreddit = normalizeCommunitySlug(community.subreddit)?.toLowerCase() ?? "";
          return normalizedSubreddit.length > 0 && communitySlugCandidates.includes(normalizedSubreddit);
        }) ??
        null;
      if (!selectedCommunity) {
        throw new Error("Unable to resolve reddit community for this post.");
      }

      const communitySlug = normalizeCommunitySlug(selectedCommunity.subreddit) ?? selectedCommunity.subreddit;
      if (!showSlug) {
        showSlug = slugifyShowName(selectedCommunity.trr_show_name);
      }

      setResolverStage("loading_seasons");
      const seasonsResponse = await fetchAdminJsonWithTimeout<{
        seasons?: ShowSeasonOption[];
        error?: string;
      }>({
        url: `/api/admin/trr-api/shows/${selectedCommunity.trr_show_id}/seasons?limit=100&include_episode_signal=true`,
        timeoutMs: 30_000,
        preferredUser: user,
        signal: resolveController.signal,
      });
      if (!seasonsResponse.ok) {
        throw new Error(seasonsResponse.payload.error ?? "Failed to load show seasons");
      }
      const seasons = Array.isArray(seasonsResponse.payload.seasons) ? seasonsResponse.payload.seasons : [];
      if (seasons.length === 0) throw new Error("No seasons found for this show.");

      let resolvedSeason: ShowSeasonOption | null = null;
      if (querySeasonId) {
        resolvedSeason = seasons.find((season) => season.id === querySeasonId) ?? null;
      }
      if (!resolvedSeason && seasonNumber) {
        resolvedSeason = seasons.find((season) => season.season_number === seasonNumber) ?? null;
      }
      if (!resolvedSeason) {
        resolvedSeason = [...seasons].sort((a, b) => b.season_number - a.season_number)[0] ?? null;
      }
      if (!resolvedSeason?.id) throw new Error("Unable to resolve season context for this post.");
      seasonNumber = resolvedSeason.season_number;

      const parsedDetailSlug = parseRedditDetailSlug(routeDetailSlug);
      const resolveParams = new URLSearchParams({
        season_id: resolvedSeason.id,
        window_key: token ?? toCanonicalWindowToken(containerKey),
      });
      if (parsedDetailSlug?.titleSlug && parsedDetailSlug.authorSlug) {
        resolveParams.set("slug", parsedDetailSlug.titleSlug);
        resolveParams.set("author", parsedDetailSlug.authorSlug);
        if (parsedDetailSlug.postId) {
          resolveParams.set("post_id", parsedDetailSlug.postId);
        }
      } else if (routePostId) {
        resolveParams.set("post_id", routePostId);
      } else {
        throw new Error("Invalid or missing post identifier.");
      }

      const resolveResponse = await fetchAdminJsonWithTimeout<{
        reddit_post_id?: string;
        detail_slug?: string;
        error?: string;
      }>({
        url: `/api/admin/reddit/communities/${selectedCommunity.id}/posts/resolve?${resolveParams.toString()}`,
        timeoutMs: 10_000,
        preferredUser: user,
        signal: resolveController.signal,
      });
      if (!resolveResponse.ok) {
        throw new Error(resolveResponse.payload.error ?? "Failed to resolve reddit post details route");
      }
      const resolvedPostId = String(resolveResponse.payload.reddit_post_id ?? "").trim();
      const resolvedDetailSlug = String(resolveResponse.payload.detail_slug ?? "").trim();
      if (!resolvedPostId || !resolvedDetailSlug) {
        throw new Error("Failed to resolve reddit post details route");
      }

      setResolverStage("finalizing");
      setContext({
        showId: selectedCommunity.trr_show_id,
        communityId: selectedCommunity.id,
        seasonId: resolvedSeason.id,
        seasonNumber: resolvedSeason.season_number,
        showSlug,
        showName: selectedCommunity.trr_show_name,
        communitySlug,
        subreddit: selectedCommunity.subreddit,
        containerKey,
        postId: resolvedPostId,
        detailSlug: resolvedDetailSlug,
      });
    } catch (resolveError) {
      if (isRequestCancelledError(resolveError)) return;
      if (isRequestTimeoutError(resolveError)) {
        setContextError("Request timed out while resolving post context.");
      } else {
        setContextError(
          resolveError instanceof Error ? resolveError.message : "Failed to resolve post context.",
        );
      }
      setContext(null);
    } finally {
      if (activeResolveAbortRef.current === resolveController) {
        activeResolveAbortRef.current = null;
      }
      setContextLoading(false);
      setResolverStage("init");
    }
  }, [
    hasAccess,
    params.communityId,
    params.communitySlug,
    params.detailSlug,
    params.postId,
    params.seasonNumber,
    params.showId,
    params.showSlug,
    params.windowKey,
    pathname,
    queryCommunityId,
    queryPostId,
    querySeason,
    querySeasonId,
    queryShowSlug,
    queryWindowKey,
    searchParams,
    user,
  ]);

  const loadPostDetails = useCallback(async () => {
    if (!user || !hasAccess || !context) return;
    activeLoadAbortRef.current?.abort(new DOMException("Request cancelled", "AbortError"));
    const loadController = new AbortController();
    activeLoadAbortRef.current = loadController;
    setLoading(true);
    setError(null);
    try {
      const paramsObj = new URLSearchParams({
        season_id: context.seasonId,
      });
      const commentsLimit = toInt(queryCommentsLimit);
      if (commentsLimit || context.containerKey.startsWith("episode-")) {
        paramsObj.set("comments_limit", String(commentsLimit || 500));
      }
      const response = await fetchAdminJsonWithTimeout<{
        post?: RedditPostDetailsPayload;
        error?: string;
      }>({
        url: `/api/admin/reddit/communities/${context.communityId}/posts/${encodeURIComponent(
          context.postId,
        )}/details?${paramsObj.toString()}`,
        timeoutMs: 20_000,
        preferredUser: user,
        signal: loadController.signal,
      });
      if (!response.ok || !response.payload.post) {
        throw new Error(response.payload.error ?? "Failed to load post details");
      }
      setPost(response.payload.post);
    } catch (loadError) {
      if (isRequestCancelledError(loadError)) return;
      if (isRequestTimeoutError(loadError)) {
        setError("Request timed out while loading post details.");
      } else {
        setError(loadError instanceof Error ? loadError.message : "Failed to load post details");
      }
      setPost(null);
    } finally {
      if (activeLoadAbortRef.current === loadController) activeLoadAbortRef.current = null;
      setLoading(false);
    }
  }, [context, hasAccess, queryCommentsLimit, user]);

  const fetchRefreshRunStatus = useCallback(
    async (runId: string, signal?: AbortSignal): Promise<RefreshRunPayload> => {
      const response = await fetchAdminJsonWithTimeout<Record<string, unknown>>({
        url: `/api/admin/reddit/runs/${runId}`,
        timeoutMs: 20_000,
        preferredUser: user,
        signal,
        headers: detailRunHeaders,
      });
      if (!response.ok) {
        throw new Error(response.payload.error ?? "Failed to fetch reddit refresh run status");
      }
      const run = parseRefreshRunPayload(response.payload);
      if (!run) {
        throw new Error("Invalid reddit refresh run status payload.");
      }
      return run;
    },
    [detailRunHeaders, user],
  );

  const fetchOperationStatus = useCallback(
    async (
      operationId: string,
      signal?: AbortSignal,
    ): Promise<{ status: CanonicalOperationStatus; error: string | null }> => {
      const response = await fetchAdminJsonWithTimeout<Record<string, unknown>>({
        url: `/api/admin/trr-api/operations/${encodeURIComponent(operationId)}`,
        timeoutMs: 20_000,
        preferredUser: user,
        signal,
        headers: detailRunHeaders,
      });
      if (!response.ok) {
        throw new Error(response.payload.error ?? "Failed to fetch operation status");
      }
      const status = canonicalizeOperationStatus(response.payload.status, "running");
      return {
        status,
        error: typeof response.payload.error === "string" ? response.payload.error : null,
      };
    },
    [detailRunHeaders, user],
  );

  const fetchManualAttachRuns = useCallback(async () => {
    if (!context || !hasAccess || !user) {
      setManualAttachRuns([]);
      setSelectedManualAttachRunId("");
      return;
    }
    const params = new URLSearchParams({
      community_id: context.communityId,
      season_id: context.seasonId,
      period_key: context.containerKey,
      status: "queued,running,cancelling",
      limit: "25",
    });
    try {
      const response = await fetchAdminJsonWithTimeout<Record<string, unknown>>({
        url: `/api/admin/reddit/runs?${params.toString()}`,
        timeoutMs: 20_000,
        preferredUser: user,
        headers: detailRunHeaders,
      });
      if (!response.ok) {
        setManualAttachRuns([]);
        setSelectedManualAttachRunId("");
        return;
      }
      const runs = parseRefreshRunListPayload(response.payload).filter((run) => run.run_id !== detailRunId);
      setManualAttachRuns(runs);
      setSelectedManualAttachRunId((currentSelected) => {
        if (runs.length === 0) return "";
        if (runs.some((run) => run.run_id === currentSelected)) return currentSelected;
        return runs[0]?.run_id ?? "";
      });
    } catch {
      setManualAttachRuns([]);
      setSelectedManualAttachRunId("");
    }
  }, [context, detailRunHeaders, detailRunId, hasAccess, user]);

  const pollDetailSyncRun = useCallback(
    async (runId: string, containerLabel: string, operationId?: string | null) => {
      upsertAdminRunSession(detailRunFlowScope, {
        runId,
        flowKey: detailRunFlowKey,
        status: "active",
      });
      if (operationId) {
        upsertAdminOperationSession(detailOperationFlowScope, {
          flowKey: detailRunFlowKey,
          input: "/api/admin/reddit/communities/[communityId]/discover",
          method: "GET",
          operationId,
          runId,
          status: "active",
        });
      }
      setDetailRunId(runId);
      setManualAttachRuns((current) => current.filter((run) => run.run_id !== runId));
      setSelectedManualAttachRunId("");
      detailsPollTokenRef.current += 1;
      const token = detailsPollTokenRef.current;
      activeDetailsPollAbortRef.current?.abort(new DOMException("Request cancelled", "AbortError"));
      const pollController = new AbortController();
      activeDetailsPollAbortRef.current = pollController;

      try {
        for (let attempt = 0; attempt < DETAIL_SYNC_POLL_MAX_ATTEMPTS; attempt += 1) {
          if (detailsPollTokenRef.current !== token) return;
          if (operationId) {
            try {
              const operation = await fetchOperationStatus(operationId, pollController.signal);
              if (detailsPollTokenRef.current !== token) return;
              if (operation.status === "queued" || operation.status === "running" || operation.status === "cancelling") {
                setWarning(`${containerLabel}: detail sync ${operation.status} (operation ${operationId.slice(0, 8)}).`);
                await sleep(DETAIL_SYNC_POLL_INTERVAL_MS);
                continue;
              }
              if (operation.status === "failed" || operation.status === "cancelled") {
                markAdminOperationSessionStatus(detailOperationFlowScope, operation.status === "failed" ? "failed" : "cancelled");
                markAdminRunSessionStatus(
                  detailRunFlowScope,
                  operation.status === "cancelled" ? "cancelled" : "failed",
                );
                setDetailRunId(null);
                throw new Error(operation.error || `Detail sync ${operation.status}.`);
              }
              markAdminOperationSessionStatus(detailOperationFlowScope, "completed");
              markAdminRunSessionStatus(detailRunFlowScope, "completed");
              setDetailRunId(null);
              await loadPostDetails();
              await fetchManualAttachRuns();
              setWarning(`${containerLabel}: detail sync completed (operation ${operationId.slice(0, 8)}).`);
              return;
            } catch (operationError) {
              if (isRequestCancelledError(operationError)) return;
            }
          }
          const run = await fetchRefreshRunStatus(runId, pollController.signal);
          if (detailsPollTokenRef.current !== token) return;
          setWarning(buildDetailRunMessage(containerLabel, run));

          if (!TERMINAL_REFRESH_RUN_STATUSES.has(run.status)) {
            await sleep(DETAIL_SYNC_POLL_INTERVAL_MS);
            continue;
          }

          if (run.status === "failed" || run.status === "cancelled") {
            if (operationId) {
              markAdminOperationSessionStatus(
                detailOperationFlowScope,
                run.status === "cancelled" ? "cancelled" : "failed",
              );
            }
            markAdminRunSessionStatus(
              detailRunFlowScope,
              run.status === "cancelled" ? "cancelled" : "failed",
            );
            setDetailRunId(null);
            throw new Error(run.error || `Detail sync ${run.status}.`);
          }

          if (operationId) {
            markAdminOperationSessionStatus(detailOperationFlowScope, "completed");
          }
          markAdminRunSessionStatus(detailRunFlowScope, "completed");
          setDetailRunId(null);
          await loadPostDetails();
          await fetchManualAttachRuns();
          setWarning(buildDetailRunMessage(containerLabel, run));
          return;
        }

        throw new Error(
          `${containerLabel}: detail sync is still running. Keep this page open or check again shortly.`,
        );
      } catch (pollError) {
        if (isRequestCancelledError(pollError)) return;
        if (operationId) {
          markAdminOperationSessionStatus(detailOperationFlowScope, "failed");
        }
        markAdminRunSessionStatus(detailRunFlowScope, "failed");
        setDetailRunId(null);
        setError(
          pollError instanceof Error
            ? pollError.message
            : `Failed to monitor detail sync for ${containerLabel}.`,
        );
      } finally {
        if (activeDetailsPollAbortRef.current === pollController) {
          activeDetailsPollAbortRef.current = null;
        }
      }
    },
    [
      detailOperationFlowScope,
      detailRunFlowKey,
      detailRunFlowScope,
      fetchOperationStatus,
      fetchManualAttachRuns,
      fetchRefreshRunStatus,
      loadPostDetails,
    ],
  );

  const syncPostDetails = useCallback(async () => {
    if (!user || !hasAccess || !context) return;
    setDetailsSyncing(true);
    setError(null);
    setDetailResumeBanner(null);
    try {
      const paramsObj = new URLSearchParams({
        season_id: context.seasonId,
        container_key: context.containerKey,
        period_label: containerLabelForDetails(context.containerKey),
        refresh: "true",
        wait: "false",
        mode: "sync_details",
      });
      const response = await fetchAdminJsonWithTimeout<{
        warning?: string;
        run?: Record<string, unknown>;
      }>({
        url: `/api/admin/reddit/communities/${context.communityId}/discover?${paramsObj.toString()}`,
        timeoutMs: 12_000,
        preferredUser: user,
        headers: detailRunHeaders,
      });
      if (!response.ok) {
        throw new Error(response.payload.error ?? "Failed to sync details");
      }
      const run = parseRefreshRunPayload(response.payload.run);
      if (response.payload.warning) {
        setWarning(response.payload.warning);
      }
      const containerLabel = containerLabelForDetails(context.containerKey);
      if (run) {
        setWarning(buildDetailRunMessage(containerLabel, run));
        if (ACTIVE_REFRESH_RUN_STATUSES.has(run.status)) {
          upsertAdminRunSession(detailRunFlowScope, {
            runId: run.run_id,
            flowKey: detailRunFlowKey,
            status: "active",
          });
          if (run.operation_id) {
            upsertAdminOperationSession(detailOperationFlowScope, {
              flowKey: detailRunFlowKey,
              input: "/api/admin/reddit/communities/[communityId]/discover",
              method: "GET",
              operationId: run.operation_id,
              runId: run.run_id,
              status: "active",
            });
          }
          setDetailRunId(run.run_id);
          await fetchManualAttachRuns();
          void pollDetailSyncRun(run.run_id, containerLabel, run.operation_id);
          return;
        }
        if (run.status === "failed" || run.status === "cancelled") {
          if (run.operation_id) {
            markAdminOperationSessionStatus(
              detailOperationFlowScope,
              run.status === "cancelled" ? "cancelled" : "failed",
            );
          }
          markAdminRunSessionStatus(
            detailRunFlowScope,
            run.status === "cancelled" ? "cancelled" : "failed",
          );
          setDetailRunId(null);
          throw new Error(run.error || `Detail sync ${run.status}.`);
        }
        if (run.operation_id) {
          markAdminOperationSessionStatus(detailOperationFlowScope, "completed");
        }
        markAdminRunSessionStatus(detailRunFlowScope, "completed");
        setDetailRunId(null);
        await loadPostDetails();
        await fetchManualAttachRuns();
        return;
      }
      await loadPostDetails();
    } catch (syncError) {
      if (isRequestCancelledError(syncError)) return;
      markAdminOperationSessionStatus(detailOperationFlowScope, "failed");
      markAdminRunSessionStatus(detailRunFlowScope, "failed");
      setError(syncError instanceof Error ? syncError.message : "Failed to sync details.");
    } finally {
      setDetailsSyncing(false);
    }
  }, [
    context,
    detailOperationFlowScope,
    detailRunFlowKey,
    detailRunFlowScope,
    detailRunHeaders,
    fetchManualAttachRuns,
    hasAccess,
    loadPostDetails,
    pollDetailSyncRun,
    user,
  ]);

  const handleManualAttachRun = useCallback(async () => {
    const runId = selectedManualAttachRunId.trim();
    if (!runId || !context) return;
    const selectedRun = manualAttachRuns.find((run) => run.run_id === runId) ?? null;
    setError(null);
    setDetailResumeBanner(`Attached to run ${runId.slice(0, 8)}.`);
    await pollDetailSyncRun(runId, containerLabelForDetails(context.containerKey), selectedRun?.operation_id ?? undefined);
  }, [context, manualAttachRuns, pollDetailSyncRun, selectedManualAttachRunId]);

  useEffect(() => {
    if (!context || !hasAccess || !user) return;
    void fetchManualAttachRuns();
  }, [context, fetchManualAttachRuns, hasAccess, user]);

  useEffect(() => {
    if (!context || !hasAccess || !user) return;
    if (detailsResumeAttemptRef.current === detailRunFlowScope) return;
    detailsResumeAttemptRef.current = detailRunFlowScope;
    const resumableRun = getAutoResumableAdminRunSession(detailRunFlowScope);
    const resumableOperation = getAutoResumableAdminOperationSession(detailOperationFlowScope);
    const resumedRunId = resumableRun?.runId ?? resumableOperation?.runId ?? null;
    if (!resumedRunId) return;
    const containerLabel = containerLabelForDetails(context.containerKey);
    setDetailResumeBanner(`Resumed same-tab run ${resumedRunId.slice(0, 8)}.`);
    setWarning(`${containerLabel}: reconnecting to run ${resumedRunId.slice(0, 8)}.`);
    void pollDetailSyncRun(resumedRunId, containerLabel, resumableOperation?.operationId ?? undefined);
  }, [context, detailOperationFlowScope, detailRunFlowScope, hasAccess, pollDetailSyncRun, user]);

  useEffect(() => {
    if (checking || !user || !hasAccess) return;
    void resolveWindowContext();
  }, [checking, hasAccess, resolveWindowContext, user]);

  useEffect(() => {
    detailsResumeAttemptRef.current = null;
    setDetailRunId(null);
    setDetailResumeBanner(null);
    setManualAttachRuns([]);
    setSelectedManualAttachRunId("");
  }, [detailRunFlowScope]);

  useEffect(
    () => () => {
      activeResolveAbortRef.current?.abort(new DOMException("Request cancelled", "AbortError"));
      activeResolveAbortRef.current = null;
      activeLoadAbortRef.current?.abort(new DOMException("Request cancelled", "AbortError"));
      activeLoadAbortRef.current = null;
      activeDetailsPollAbortRef.current?.abort(new DOMException("Request cancelled", "AbortError"));
      activeDetailsPollAbortRef.current = null;
      detailsPollTokenRef.current += 1;
    },
    [],
  );

  useEffect(() => {
    setActiveHeroMetricTab("comments");
  }, [post?.reddit_post_id]);

  useEffect(() => {
    if (!context || !hasAccess || !user) return;
    const canonicalPath = buildAdminRedditCommunityWindowPostUrl({
      communitySlug: context.communitySlug,
      showSlug: context.showSlug,
      seasonNumber: context.seasonNumber,
      windowKey: toCanonicalWindowToken(context.containerKey),
      postId: context.postId,
      detailSlug: context.detailSlug,
    });
    if (pathname !== canonicalPath && canonicalRedirectRef.current !== canonicalPath) {
      canonicalRedirectRef.current = canonicalPath;
      router.replace(canonicalPath as Route);
    }
    void loadPostDetails();
  }, [context, hasAccess, loadPostDetails, pathname, router, user]);

  const showHref = context ? buildShowAdminUrl({ showSlug: context.showSlug }) : "/shows";
  const seasonHref = context
    ? buildSeasonAdminUrl({
        showSlug: context.showSlug,
        seasonNumber: context.seasonNumber,
      })
    : showHref;
  const redditHref = context
    ? buildShowRedditUrl({
        showSlug: context.showSlug,
        seasonNumber: context.seasonNumber,
      })
    : "/admin/social";
  const communityHref = context
    ? buildAdminRedditCommunityUrl({
        communitySlug: context.communitySlug,
        showSlug: context.showSlug,
        seasonNumber: context.seasonNumber,
      })
    : redditHref;
  const windowHref = context
    ? buildAdminRedditCommunityWindowUrl({
        communitySlug: context.communitySlug,
        showSlug: context.showSlug,
        seasonNumber: context.seasonNumber,
        windowKey: toCanonicalWindowToken(context.containerKey),
      })
    : communityHref;

  const breadcrumbs = useMemo(
    () =>
      buildSeasonSocialBreadcrumb(context?.showName ?? "Show", context?.seasonNumber ?? "", {
        showHref,
        seasonHref,
        socialHref: redditHref,
        subTabLabel: "Reddit Analytics",
        subTabHref: communityHref,
      }),
    [communityHref, context?.seasonNumber, context?.showName, redditHref, seasonHref, showHref],
  );
  const savedComments = post?.comment_summary.total_comments ?? 0;
  const redditComments = post?.num_comments ?? 0;
  const redditCommentThreadItems = useMemo(() => buildRedditCommentThreadItems(post?.comments ?? []), [post?.comments]);
  const commentCoveragePercent =
    redditComments > 0 ? Math.min(100, Math.round((savedComments / redditComments) * 100)) : savedComments > 0 ? 100 : 0;
  const remainingComments = Math.max(redditComments - savedComments, 0);
  const mediaCoveragePercent =
    (post?.media_summary.total_media ?? 0) > 0
      ? Math.min(
          100,
          Math.round(((post?.media_summary.mirrored_media ?? 0) / Math.max(post?.media_summary.total_media ?? 0, 1)) * 100),
        )
      : 0;
  const heroMetricTabs: Array<{ key: PostHeroMetricTab; label: string; value: string }> = [
    { key: "score", label: "Score", value: fmtNum(post?.score) },
    { key: "comments", label: "Comments", value: fmtNum(post?.num_comments) },
    { key: "media", label: "Mirrored Media", value: fmtNum(post?.media_summary?.mirrored_media) },
  ];
  const activeMetricSummary = (() => {
    switch (activeHeroMetricTab) {
      case "score":
        return {
          title: "Engagement snapshot",
          body:
            post == null
              ? "Load the post to inspect Reddit score, ratio, and scrape timing."
              : `Reddit score is ${fmtNum(post.score)} with an upvote ratio of ${fmtRatio(post.upvote_ratio)}. Last detail scrape ran ${fmtDateTime(post.detail_scraped_at)}.`,
        };
      case "media":
        return {
          title: "Media mirror status",
          body:
            post == null
              ? "Load the post to inspect mirrored media coverage."
              : `${fmtNum(post.media_summary.mirrored_media)} of ${fmtNum(post.media_summary.total_media)} media rows are mirrored to hosted storage (${mediaCoveragePercent}% coverage).`,
        };
      case "comments":
      default:
        return {
          title: "Comment sync coverage",
          body:
            post == null
              ? "Load the post to compare Reddit comment count with Supabase saved comments."
              : redditComments === 0
                ? `Supabase has ${fmtNum(savedComments)} saved comments and Reddit currently reports no comments on the post.`
                : `${commentCoveragePercent}% saved to Supabase: ${fmtNum(savedComments)} of ${fmtNum(redditComments)} Reddit comments are stored.${remainingComments > 0 ? ` ${fmtNum(remainingComments)} comments are still missing.` : " Supabase is up to date with Reddit."}`,
        };
    }
  })();
  const seasonLinks = SEASON_TABS.map((tab) => ({
    key: tab.tab,
    label: tab.label,
    href: context
      ? buildSeasonAdminUrl({
          showSlug: context.showSlug,
          seasonNumber: context.seasonNumber,
          tab: tab.tab,
        })
      : null,
    isActive: tab.tab === "social",
  }));
  const socialLinks = SOCIAL_TABS.map((tab) => ({
    key: tab.view,
    label: tab.label,
    href:
      context && tab.view === "reddit"
        ? buildShowRedditUrl({
            showSlug: context.showSlug,
            seasonNumber: context.seasonNumber,
          })
        : context
          ? buildSeasonAdminUrl({
              showSlug: context.showSlug,
              seasonNumber: context.seasonNumber,
              tab: "social",
              socialView: tab.view,
            })
          : null,
    isActive: tab.view === "reddit",
  }));

  if (checking) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-zinc-50">
        <p className="text-sm text-zinc-600">Loading admin access…</p>
      </div>
    );
  }

  if (!user || !hasAccess) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-zinc-50 px-6">
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
          Admin access is required to view post details.
        </div>
      </div>
    );
  }

  return (
    <RedditAdminShell
      breadcrumbs={breadcrumbs}
      title={context ? `r/${context.subreddit}` : "Reddit Post Details"}
      backHref={showHref}
      seasonLinks={seasonLinks}
      socialLinks={socialLinks}
      hero={
        context ? (
          <section className="rounded-[28px] border border-zinc-200 bg-white p-6 shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="space-y-2">
                <p className="text-xs font-semibold uppercase tracking-[0.24em] text-indigo-700">Post Detail</p>
                <h2 className="text-2xl font-semibold text-zinc-950">Discussion thread intelligence</h2>
                {post?.title ? <p className="text-sm font-medium text-zinc-900">Thread title: {post.title}</p> : null}
                <p className="max-w-3xl text-sm text-zinc-600">
                  Inspect match context, mirrored media, assignments, and deep-scraped comments for this discussion thread.
                </p>
                <div
                  aria-label="Post summary metrics"
                  className="rounded-2xl border border-zinc-200 bg-zinc-50 px-4 py-3 text-sm text-zinc-700"
                  role="tabpanel"
                >
                  <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-zinc-500">
                    {activeMetricSummary.title}
                  </p>
                  <p className="mt-2 text-sm text-zinc-700">{activeMetricSummary.body}</p>
                </div>
              </div>
              <div aria-label="Post metric tabs" className="grid min-w-[280px] gap-3 sm:grid-cols-3" role="tablist">
                {heroMetricTabs.map((tab) => {
                  const isActive = activeHeroMetricTab === tab.key;
                  return (
                    <button
                      key={tab.key}
                      aria-selected={isActive}
                      className={`rounded-2xl border p-4 text-left transition ${
                        isActive
                          ? "border-zinc-900 bg-zinc-900 text-white"
                          : "border-zinc-200 bg-zinc-50 text-zinc-900 hover:bg-white"
                      }`}
                      onClick={() => setActiveHeroMetricTab(tab.key)}
                      role="tab"
                      type="button"
                    >
                      <p
                        className={`text-[11px] font-semibold uppercase tracking-[0.18em] ${
                          isActive ? "text-zinc-300" : "text-zinc-500"
                        }`}
                      >
                        {tab.label}
                      </p>
                      <p className="mt-2 text-2xl font-semibold">{tab.value}</p>
                    </button>
                  );
                })}
              </div>
            </div>
          </section>
        ) : null
      }
    >
        {contextLoading && (
          <div className="rounded-lg border border-zinc-200 bg-white px-4 py-3 text-sm text-zinc-600 shadow-sm">
            {resolverStageMessage(resolverStage)}
          </div>
        )}
        {contextError && (
          <div className="flex items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 shadow-sm">
            <span>{contextError}</span>
            <button
              type="button"
              onClick={() => void resolveWindowContext()}
              className="rounded border border-red-300 bg-white px-2 py-1 text-xs font-semibold text-red-700 hover:bg-red-100"
            >
              Retry
            </button>
          </div>
        )}

        {context && post && user && hasAccess && !loading && !contextLoading &&
          context.containerKey.startsWith("episode-") &&
          context.postId.replace(/^t3_/i, "") === post.reddit_post_id.replace(/^t3_/i, "") && (
            <RedditDiscussionAnalysis
              key={`${context.communityId}:${context.seasonId}:${context.containerKey}:${context.postId}`}
              context={context}
              post={post}
              user={user}
            />
          )}

        {context && (
          <section className="rounded-2xl border border-zinc-200 bg-white p-5 shadow-sm">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-xl font-bold text-zinc-900">Post Details</h2>
                <p className="text-sm text-zinc-600">
                  {context.postId} · {context.containerKey}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void loadPostDetails()}
                  disabled={loading || detailsSyncing}
                  className="rounded-lg border border-zinc-300 bg-white px-3 py-2 text-xs font-semibold text-zinc-700 hover:bg-zinc-50 disabled:opacity-60"
                >
                  {loading ? "Refreshing…" : "Refresh"}
                </button>
                <button
                  type="button"
                  onClick={() => void syncPostDetails()}
                  disabled={loading || detailsSyncing}
                  aria-label="Sync Details"
                  title="Deep-scrape comment trees, media, and post details for this window"
                  className="rounded-lg border border-indigo-300 bg-white px-3 py-2 text-xs font-semibold text-indigo-700 hover:bg-indigo-50 disabled:opacity-60"
                >
                  {detailsSyncing ? "Starting…" : "Sync Details 🕷️"}
                </button>
                <a
                  href={windowHref}
                  className="rounded-lg border border-zinc-300 bg-white px-3 py-2 text-xs font-semibold text-zinc-700 hover:bg-zinc-50"
                >
                  Back to Window
                </a>
              </div>
            </div>

            {warning && (
              <div className="mb-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                {warning}
              </div>
            )}
            {error && (
              <div className="mb-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                {error}
              </div>
            )}
            {detailResumeBanner && (
              <div className="mb-3 rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-800">
                {detailResumeBanner}
              </div>
            )}
            {detailRunId && (
              <div className="mb-3 rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs text-zinc-700">
                Active detail sync run: <span className="font-semibold">{detailRunId.slice(0, 8)}</span>
              </div>
            )}
            <div className="mb-3 rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs text-zinc-700">
              <p className="font-semibold text-zinc-800">Manual attach to existing run</p>
              <p className="mt-1 text-zinc-600">
                Auto-resume is limited to this tab. Active runs from other tabs are listed here for explicit attach.
              </p>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <select
                  value={selectedManualAttachRunId}
                  onChange={(event) => setSelectedManualAttachRunId(event.target.value)}
                  className="min-w-[220px] rounded border border-zinc-300 bg-white px-2 py-1 text-xs text-zinc-800"
                >
                  {manualAttachRuns.length === 0 ? (
                    <option value="">No active runs found</option>
                  ) : (
                    manualAttachRuns.map((run) => (
                      <option key={run.run_id} value={run.run_id}>
                        {run.run_id.slice(0, 8)} · {run.status}
                      </option>
                    ))
                  )}
                </select>
                <button
                  type="button"
                  onClick={() => {
                    void fetchManualAttachRuns();
                  }}
                  disabled={detailsSyncing}
                  className="rounded border border-zinc-300 bg-white px-2 py-1 text-xs font-semibold text-zinc-700 hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  Refresh runs
                </button>
                <button
                  type="button"
                  onClick={() => {
                    void handleManualAttachRun();
                  }}
                  disabled={!selectedManualAttachRunId.trim() || detailsSyncing}
                  className="rounded border border-zinc-300 bg-white px-2 py-1 text-xs font-semibold text-zinc-700 hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  Attach
                </button>
              </div>
            </div>
            {loading && !post ? (
              <p className="text-sm text-zinc-500">Loading post details…</p>
            ) : post ? (
              <div className="space-y-4">
                <article className="rounded-lg border border-zinc-200 bg-zinc-50 p-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <h3 className="text-base font-semibold text-zinc-900">{post.title}</h3>
                      <p className="mt-1 text-xs text-zinc-600">
                        {fmtDateTime(post.posted_at)} · u/{post.author ?? "unknown"} · flair {post.link_flair_text ?? "—"}
                      </p>
                      <p className="mt-1 text-xs text-zinc-600">
                        Score {fmtNum(post.score)} · Comments {fmtNum(post.num_comments)} · Upvoted {fmtRatio(post.upvote_ratio)}
                        {post.post_type ? ` · ${post.post_type}` : ""}
                        {post.is_nsfw ? " · NSFW" : ""}
                        {post.is_spoiler ? " · Spoiler" : ""}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <a
                        href={post.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="rounded border border-zinc-300 bg-white px-2.5 py-1 text-xs font-semibold text-zinc-700 hover:bg-zinc-100"
                      >
                        Open on Reddit
                      </a>
                    </div>
                  </div>
                  {post.text && <p className="mt-3 whitespace-pre-wrap text-sm text-zinc-700">{post.text}</p>}
                </article>

                <section className="grid gap-4 xl:grid-cols-[minmax(0,2fr)_minmax(280px,1fr)]">
                  <article className="rounded-lg border border-zinc-200 bg-zinc-50 p-4">
                    <h4 className="mb-2 text-sm font-semibold text-zinc-900">Media Gallery</h4>
                    <p className="mb-2 text-xs text-zinc-600">
                      Total {fmtNum(post.media_summary.total_media)} · Mirrored {fmtNum(post.media_summary.mirrored_media)} · Pending{" "}
                      {fmtNum(post.media_summary.pending_media)} · Failed {fmtNum(post.media_summary.failed_media)}
                    </p>
                    {post.media.length === 0 ? (
                      <p className="text-sm text-zinc-500">No media rows.</p>
                    ) : (
                      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
                        {post.media.map((item) => (
                          <article key={item.id} className="overflow-hidden rounded-xl border border-zinc-200 bg-white text-xs shadow-sm">
                            <div className="relative aspect-[4/3] bg-zinc-100">
                              {(() => {
                                const previewUrl = getMediaPreviewUrl(item);
                                if (!previewUrl) {
                                  return (
                                    <div className="flex h-full items-center justify-center text-zinc-500">
                                      No preview
                                    </div>
                                  );
                                }
                                if (isVideoMedia(item)) {
                                  return (
                                    <video
                                      className="h-full w-full object-cover"
                                      controls
                                      muted
                                      playsInline
                                      src={previewUrl}
                                      preload="metadata"
                                    />
                                  );
                                }
                                return (
                                  <Image
                                    alt={item.media_type ?? "Reddit media preview"}
                                    className="h-full w-full object-cover"
                                    fill
                                    loading="lazy"
                                    sizes="(max-width: 768px) 100vw, 240px"
                                    src={previewUrl}
                                    unoptimized={Boolean(item.hosted_url)}
                                  />
                                );
                              })()}
                            </div>
                            <div className="space-y-2 px-3 py-3">
                              <div className="flex items-center justify-between gap-2">
                                <span className="font-semibold text-zinc-900">{item.media_type ?? "media"}</span>
                                <span className="rounded bg-zinc-100 px-2 py-0.5 text-[11px] uppercase tracking-[0.06em] text-zinc-700">
                                  {item.status}
                                </span>
                              </div>
                              <p className="text-zinc-600">
                                type {item.content_type ?? "—"} · size {fmtBytes(item.size_bytes)} · created {fmtDateTime(item.created_at)}
                              </p>
                              <div className="flex flex-wrap gap-2">
                                <a
                                  className="rounded border border-zinc-300 px-2 py-1 font-semibold text-zinc-700 hover:bg-zinc-50"
                                  href={item.source_url}
                                  target="_blank"
                                  rel="noreferrer"
                                >
                                  Source
                                </a>
                                {item.hosted_url ? (
                                  <a
                                    className="rounded border border-zinc-300 px-2 py-1 font-semibold text-zinc-700 hover:bg-zinc-50"
                                    href={canonicalizeHostedMediaUrl(item.hosted_url) ?? item.hosted_url}
                                    target="_blank"
                                    rel="noreferrer"
                                  >
                                    Hosted
                                  </a>
                                ) : null}
                              </div>
                              {item.error_message ? <p className="text-red-700">{item.error_message}</p> : null}
                            </div>
                          </article>
                        ))}
                      </div>
                    )}
                  </article>

                  <article className="rounded-lg border border-zinc-200 bg-zinc-50 p-4">
                    <h4 className="mb-2 text-sm font-semibold text-zinc-900">Scrape Status</h4>
                    <div className="space-y-1 text-xs text-zinc-700">
                      <p>detail_scraped_at {fmtDateTime(post.detail_scraped_at)}</p>
                      <p>source_sorts {post.source_sorts.length > 0 ? post.source_sorts.join(", ") : "—"}</p>
                      <p>canonical_flair_key {post.canonical_flair_key ?? "—"}</p>
                      <p>author_flair {post.author_flair_text ?? "—"}</p>
                    </div>
                  </article>
                </section>

                <article className="rounded-lg border border-zinc-200 bg-zinc-50 p-4">
                  <h4 className="mb-2 text-sm font-semibold text-zinc-900">Comments</h4>
                  <p className="mb-2 text-xs text-zinc-600">
                    Loaded {fmtNum(post.comments.length)} comments · total {fmtNum(post.comment_summary.total_comments)} · top-level{" "}
                    {fmtNum(post.comment_summary.top_level_comments)} · replies {fmtNum(post.comment_summary.reply_comments)}
                  </p>
                  {post.comments.length === 0 ? (
                    <AdminCommentThread items={[]} emptyLabel="No comments loaded." />
                  ) : (
                    <AdminCommentThread items={redditCommentThreadItems} defaultExpandedDepth={2} />
                  )}
                </article>
              </div>
            ) : (
              <p className="text-sm text-zinc-500">No post details loaded.</p>
            )}
          </section>
        )}
      {context && <RedditCapturePanel key={`${context.communityId}:${context.seasonId}:${context.postId}`} communityId={context.communityId} seasonId={context.seasonId} postId={context.postId} containerKey={context.containerKey} />}
    </RedditAdminShell>
  );
}

export default function AdminRedditPostDetailsPage() {
  return (
    <Suspense fallback={<div className="py-12 text-center text-sm text-zinc-500">Loading...</div>}>
      <AdminRedditPostDetailsPageContent />
    </Suspense>
  );
}
