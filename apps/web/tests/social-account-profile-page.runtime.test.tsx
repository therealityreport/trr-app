import React from "react";
import { instagramCounts, instagramCountSummary } from "./fixtures/instagram-counts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { readDetailTargetProgress } from "@/lib/admin/social-account-catalog-progress";
import type { SocialAccountCatalogRunProgressSnapshot } from "@/lib/admin/social-account-profile";

describe("Post Details durable outcome presentation", () => {
  const progress = (overrides: Record<string, unknown> = {}, status = "completed") => ({
    run_id: "detail-run", run_status: status, detail_contract_version: 1,
    detail_outcomes: { total: 10, committed: 5, cached_satisfied: 3, source_unavailable: 2,
      unresolved: 0, failed: 0, retry_wait: 0, resumable: 0, attempted: 12, requests: 16, ...overrides },
  } as SocialAccountCatalogRunProgressSnapshot);

  it("keeps cache and unavailable outcomes separate from refreshed targets", () => {
    const result = readDetailTargetProgress(progress());
    expect(result.label).toBe("Post Details completed with unavailable posts");
    expect(result.counts?.committed).toBe(5);
    expect(result.counts?.attempted).toBe(12);
    expect(result.percent).toBe(100);
  });
  it("does not trust completed jobs with unresolved, missing, or unbalanced outcomes", () => {
    expect(readDetailTargetProgress(progress({ committed: 3, unresolved: 2, failed: 2 })).label).toBe("Post Details incomplete");
    expect(readDetailTargetProgress(progress({ total: 11 })).counts).toBeNull();
    expect(readDetailTargetProgress({ run_id: "legacy", run_status: "completed" }).percent).toBeNull();
    expect(readDetailTargetProgress(progress({ committed: undefined })).counts).toBeNull();
  });
  it("preserves cancelled and cooldown states and does not infer owner completion", () => {
    expect(readDetailTargetProgress(progress({}, "cancelled")).label).toBe("Post Details cancelled");
    expect(readDetailTargetProgress(progress({ committed: 3, unresolved: 2, retry_wait: 2 }, "running")).label).toBe("Post Details waiting to retry");
    expect(readDetailTargetProgress(progress({}, "running")).label).toContain("awaiting completion confirmation");
    expect(readDetailTargetProgress(progress({}, "failed")).label).toBe("Post Details failed");
  });
  it("distinguishes empty scope from a missing manifest report", () => {
    expect(readDetailTargetProgress(progress({ total: 0, committed: 0, cached_satisfied: 0, source_unavailable: 0 })).label).toBe("Post Details complete: no targets");
  });
});

const mocks = vi.hoisted(() => ({
  fetchAdminWithAuth: vi.fn(),
  routerReplace: vi.fn(),
  useAdminGuard: vi.fn(),
}));

vi.mock("next/link", () => ({
  default: ({
    children,
    href,
    prefetch,
    ...props
  }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string; prefetch?: boolean }) => {
    void prefetch;
    return (
      <a href={href} {...props}>
        {children}
      </a>
    );
  },
}));

vi.mock("next/navigation", () => ({
  usePathname: () => window.location.pathname,
  useRouter: () => ({ replace: mocks.routerReplace }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

vi.mock("@/lib/admin/client-auth", () => ({
  fetchAdminWithAuth: (...args: unknown[]) => (mocks.fetchAdminWithAuth as (...inner: unknown[]) => unknown)(...args),
}));

vi.mock("@/lib/admin/useAdminGuard", () => ({
  useAdminGuard: (...args: unknown[]) => (mocks.useAdminGuard as (...inner: unknown[]) => unknown)(...args),
}));

vi.mock("@/components/ClientOnly", () => ({
  default: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("@/components/admin/AdminBreadcrumbs", () => ({
  default: () => <div data-testid="breadcrumbs" />,
}));

vi.mock("@/components/admin/AdminGlobalHeader", () => ({
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock("@/lib/admin/admin-breadcrumbs", () => ({
  buildAdminSectionBreadcrumb: () => [],
}));

vi.mock("@/lib/admin/show-admin-routes", async () => {
  const actual = await vi.importActual<typeof import("@/lib/admin/show-admin-routes")>(
    "@/lib/admin/show-admin-routes",
  );
  return {
    ...actual,
    buildSocialAccountProfileUrl: ({
      platform,
      handle,
      tab,
    }: {
      platform: string;
      handle: string;
      tab?: string;
    }) => `/social/${platform}/${handle}${tab && tab !== "stats" ? `/${tab}` : ""}`,
  };
});

import SocialAccountProfilePage, {
  __resetSocialProfileRequestInflightForTests,
  buildCatalogProgressDiagnosticRows,
  getCatalogRepairAuthEndpointSegment,
  waitForCatalogRetry,
} from "@/components/admin/SocialAccountProfilePage";
import { __resetSharedLiveResourceRegistryForTests } from "@/lib/admin/shared-live-resource";
import * as devAdminBypass from "@/lib/admin/dev-admin-bypass";

const expectInstagramIngestionAccepted = () => {
  const pageText = document.body.textContent?.replace(/\s+/g, " ").trim() ?? "";
  expect(pageText).toContain("Instagram ingestion accepted.");
  expect(mocks.fetchAdminWithAuth.mock.calls.some(([input, init]) => String(input).includes("/catalog/backfill") && init?.method === "POST")).toBe(false);
};

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const boundedIngestionRead = (url: string): Response | null => {
  if (!url.includes("/instagram-ingestion/")) return null;
  const account = url.split("/instagram-ingestion/")[1].split("/")[0];
  if (url.endsWith("/capabilities")) return jsonResponse({ enabled: true, account, supported_actions: ["backfill", "sync_newer", "sync_recent"], replay_apply_enabled: false });
  if (url.includes("/runs/recent")) return jsonResponse({ runs: [] });
  if (url.endsWith("/runs")) return null;
  const runId = url.split("/runs/")[1]?.split(/[/?]/)[0];
  if (url.includes("/diagnostics")) return jsonResponse({ run_id: runId, account, targets: [], evidence: [], targets_truncated: false, evidence_truncated: false });
  return jsonResponse({ run_id: runId, account, state: "completed", stages: [], complete: true, allowed_actions: [], generation: 1, engine: "dbos", workflow_version: "v1", last_committed_at: null });
};

const profileSnapshotResponse = (summary: Record<string, unknown>): Response =>
  jsonResponse({
    data: {
      summary,
      catalog_run_progress: null,
      dashboard_freshness: {
        status: "fresh",
        source: "live",
        generated_at: "2026-03-20T14:00:00.000Z",
        age_seconds: 0,
      },
    },
    generated_at: "2026-03-20T14:00:00.000Z",
  });

const deferredResponse = () => {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((innerResolve) => {
    resolve = innerResolve;
  });
  return { promise, resolve };
};

const setWindowLocation = (url: string): void => {
  const parsed = new URL(url, window.location.origin);
  window.history.replaceState({}, "", `${parsed.pathname}${parsed.search}${parsed.hash}`);
};

const formatLocalDateTime = (value: string): string => new Date(value).toLocaleString();

const installClipboardMock = () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  return writeText;
};

const baseSummary = {
  comment_counts: instagramCountSummary({ instagram_saved_count: 41, post_reported_known_subtotal: 429, post_minus_saved_difference_known_subtotal: 388 }),
  summary_detail: "full" as const,
  platform: "instagram",
  account_handle: "bravotv",
  profile_url: "https://www.instagram.com/bravotv/",
  total_posts: 12,
  total_engagement: 1200,
  total_views: 5000,
  last_post_at: "2026-03-17T14:00:00.000Z",
  catalog_total_posts: 12,
  catalog_assigned_posts: 6,
  catalog_unassigned_posts: 2,
  catalog_pending_review_posts: 2,
  last_catalog_run_at: "2026-03-17T12:00:00.000Z",
  last_catalog_run_status: "completed",
  catalog_recent_runs: [],
  comments_saved_summary: {
    saved_comments: 41,
    retrieved_comments: 429,
    saved_comment_posts: 8,
    retrieved_comment_posts: 12,
    saved_comment_media_files: 7,
  },
  media_coverage: {
    saved_files: 1289,
    total_files: 1400,
    saved_post_media_files: 1200,
    total_post_media_files: 1300,
    saved_comment_media_files: 60,
    total_comment_media_files: 75,
    saved_avatar_files: 55,
    saved_reel_still_files: 29,
    total_reel_still_files: 29,
  },
  comments_coverage: {
    available_posts: 12,
    eligible_posts: 12,
    missing_posts: 3,
    stale_posts: 2,
    last_comments_run_at: "2026-03-17T11:00:00.000Z",
    last_comments_run_status: "completed",
  },
  per_show_counts: [
    {
      show_id: "show-rhoslc",
      show_name: "The Real Housewives of Salt Lake City",
      show_slug: "rhoslc",
      post_count: 4,
      engagement: 300,
    },
  ],
  per_season_counts: [
    {
      season_id: "season-rhoslc-6",
      season_number: 6,
      show_id: "show-rhoslc",
      show_name: "The Real Housewives of Salt Lake City",
      show_slug: "rhoslc",
      post_count: 4,
      engagement: 300,
    },
  ],
  top_hashtags: [],
  top_collaborators: [],
  top_tags: [],
  source_status: [],
};

const baseSocialBladeResponse = {
  username: "bravotv",
  account_handle: "bravotv",
  platform: "instagram",
  scraped_at: "2026-04-08T12:00:00Z",
  freshness_status: "fresh" as const,
  profile_stats_labels: {
    followers: "Followers",
    following: "Following",
    media_count: "Posts",
    engagement_rate: "Engagement",
    average_likes: "Avg Likes",
    average_comments: "Avg Comments",
    chart_metric_label: "Followers",
  },
  profile_stats: {
    followers: 1000,
    following: 200,
    media_count: 50,
    engagement_rate: "2.1%",
    average_likes: 110,
    average_comments: 12,
  },
  rankings: {
    sb_rank: "10th",
    followers_rank: "20th",
    engagement_rate_rank: "30th",
    grade: "A-",
  },
  daily_channel_metrics_60day: {
    period: "Last 2 Days",
    row_count: 2,
    headers: ["Date", "Followers Total"],
    data: [
      { Date: "2026-04-07", "Followers Total": "990" },
      { Date: "2026-04-08", "Followers Total": "1000" },
    ],
  },
  daily_total_followers_chart: {
    frequency: "daily",
    metric: "total_followers",
    total_data_points: 2,
    date_range: { from: "2026-04-07", to: "2026-04-08" },
    data: [
      { date: "2026-04-07", followers: 990 },
      { date: "2026-04-08", followers: 1000 },
    ],
  },
};

const healthyCookieHealth = (platform: string) => ({
  platform,
  required: true,
  healthy: true,
  reason: null,
  refresh_supported: true,
  refresh_available: true,
  refresh_action: platform === "instagram" ? "instagram_auth_repair" : "cookie_refresh",
  refresh_label: platform === "instagram" ? "Manual Instagram Auth" : "Refresh Cookies",
  source_kind: "default_file",
});

const INSTAGRAM_BACKFILL_DEFAULT_TASKS = ["post_details", "comments", "media"] as const;
const TIKTOK_BACKFILL_DEFAULT_TASKS = ["post_details", "media"] as const;

const createStorageMock = (): Storage => {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key: string) => values.get(key) ?? null,
    key: (index: number) => Array.from(values.keys())[index] ?? null,
    removeItem: (key: string) => {
      values.delete(key);
    },
    setItem: (key: string, value: string) => {
      values.set(key, String(value));
    },
  };
};

const ensureStorageForTest = (key: "localStorage" | "sessionStorage"): Storage => {
  const storage = window[key];
  if (
    storage &&
    typeof storage.clear === "function" &&
    typeof storage.getItem === "function" &&
    typeof storage.setItem === "function" &&
    typeof storage.removeItem === "function"
  ) {
    return storage;
  }
  const mock = createStorageMock();
  Object.defineProperty(window, key, {
    configurable: true,
    value: mock,
  });
  return mock;
};

const clearStorageForTest = (storage: Storage): void => {
  try {
    storage.clear();
  } catch {
    // jsdom can expose partial storage when the localstorage-file flag is invalid.
  }
};

describe("SocialAccountProfilePage", () => {
  beforeEach(() => {
    // Shared live-resource coordinators are cached on `window`, so tests leak state
    // (pending timers, in-flight polls, cached snapshots) into each other unless the
    // registry is explicitly cleared between cases.
    __resetSharedLiveResourceRegistryForTests();
    __resetSocialProfileRequestInflightForTests();
    mocks.fetchAdminWithAuth.mockReset();
    mocks.routerReplace.mockReset();
    mocks.routerReplace.mockImplementation((href: string) => {
      window.history.replaceState({}, "", href);
    });
    mocks.useAdminGuard.mockReset();
    mocks.useAdminGuard.mockReturnValue({
      user: { uid: "admin-1" },
      checking: false,
      hasAccess: true,
    });
    clearStorageForTest(ensureStorageForTest("localStorage"));
    clearStorageForTest(ensureStorageForTest("sessionStorage"));
    setWindowLocation("https://admin.therealityreport.com/social");
  });

  afterEach(() => {
    __resetSharedLiveResourceRegistryForTests();
    __resetSocialProfileRequestInflightForTests();
    vi.useRealTimers();
  });

  it("routes enabled durable ingestion launches without legacy launch or progress transfer", async () => {
    const newRunId = "11111111-1111-4111-8111-111111111111";
    let newRunState = "running";
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: true, account: "bravotv", supported_actions: ["backfill", "sync_recent", "sync_newer"], replay_apply_enabled: false });
      if (url.includes("/instagram-ingestion/") && url.includes("/runs/recent")) return jsonResponse({ runs: [] });
      if (url.includes("/instagram-ingestion/") && url.endsWith("/runs") && init?.method === "POST") return jsonResponse({ run_id: newRunId, state: "running", engine: "dbos", workflow_version: "v1", generation: 1 }, 202);
      if (url.includes("/instagram-ingestion/") && url.includes("/diagnostics")) return jsonResponse({ run_id: newRunId, account: "bravotv", targets: [], evidence: [], targets_truncated: false, evidence_truncated: false });
      if (url.includes("/instagram-ingestion/") && url.endsWith(newRunId)) return jsonResponse({ run_id: newRunId, account: "bravotv", state: newRunState, stages: [], complete: newRunState === "completed", allowed_actions: newRunState === "running" ? ["cancel"] : [], last_committed_at: null, engine: "dbos", workflow_version: "v1", generation: 1 });
      if (url.includes("/catalog/capacity")) return jsonResponse({ available: true, blocked: false, safe_combined_worker_limit: 16, remaining_workers: 16, raw_requested_workers: 16, backend_effective_requested_workers: 16, effective_details_worker_count: 8, effective_comments_worker_count: 8, active_db_jobs: 0, dispatched_unclaimed_jobs: 0, nonterminal_remote_call_ids: [] });
      if (url.includes("/cookies/health")) return jsonResponse(healthyCookieHealth("instagram"));
      if (url.includes("/snapshot")) return jsonResponse({ summary: baseSummary, catalog_run_progress: null, generated_at: "2026-10-16T12:00:00Z" });
      if (url.includes("/summary")) return jsonResponse(baseSummary);
      if (url.includes("/catalog/posts")) return jsonResponse({ items: [], pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 } });
      return jsonResponse({});
    });
    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);
    await screen.findByRole("region", { name: "Durable Instagram ingestion" });
    fireEvent.click(screen.getByRole("button", { name: "Backfill Posts" }));
    expect(screen.getByText(/refresh fields available from individual public posts/i)).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: /Post Details/ })).not.toBeChecked();
    fireEvent.input(screen.getByLabelText("Instagram backfill start month"), { target: { value: "2026-01" } });
    fireEvent.input(screen.getByLabelText("Instagram backfill end month"), { target: { value: "2026-12" } });
    fireEvent.click(screen.getByRole("button", { name: "Start Backfill" }));
    await waitFor(() => expect(mocks.fetchAdminWithAuth.mock.calls.some(([input, init]) => String(input).endsWith("/instagram-ingestion/bravotv/runs") && init?.method === "POST")).toBe(true));
    const launch = mocks.fetchAdminWithAuth.mock.calls.find(([input, init]) => String(input).endsWith("/instagram-ingestion/bravotv/runs") && init?.method === "POST");
    // Logged-out v2 runs skip Post Details by default and run on Modal unless This Mac is chosen.
    expect(JSON.parse(launch![1].body)).toMatchObject({ action: "backfill", source_scope: "network", backfill_scope: "bounded_window", date_start: "2026-01-01T00:00:00.000Z", date_end: "2027-01-01T00:00:00.000Z", selected_tasks: ["comments", "media"], comments_worker_count: 8, execution_placement: "modal" });
    expect(new Headers(launch![1].headers).get("Idempotency-Key")).toBeTruthy();
    await waitFor(() => expect(screen.getByText("Run 11111111 · Run status: Running")).toBeInTheDocument());
    expect(mocks.fetchAdminWithAuth.mock.calls.some(([input]) => String(input).includes("/catalog/backfill"))).toBe(false);
    expect(mocks.fetchAdminWithAuth.mock.calls.some(([input]) => String(input).includes(`/catalog/runs/${newRunId}`))).toBe(false);
    const snapshotsBeforeCompletion = mocks.fetchAdminWithAuth.mock.calls.filter(([input]) => String(input).includes("/snapshot")).length;
    newRunState = "completed";
    fireEvent.click(within(screen.getByRole("region", { name: "Durable Instagram ingestion" })).getByRole("button", { name: "Refresh", exact: true }));
    await waitFor(() => expect(screen.getByText("Run 11111111 · Run status: Finished")).toBeInTheDocument());
    await waitFor(() => expect(mocks.fetchAdminWithAuth.mock.calls.filter(([input]) => String(input).includes("/snapshot")).length).toBeGreaterThan(snapshotsBeforeCompletion));
    expect(mocks.fetchAdminWithAuth.mock.calls.some(([input]) => String(input).includes("/snapshot") && String(input).includes(newRunId))).toBe(false);
  });

  it("opens bounded ingestion from Instagram comments without launching legacy work", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: true, account: "bravotv", supported_actions: ["backfill"], replay_apply_enabled: false });
      if (url.includes("/runs/recent")) return jsonResponse({ runs: [] });
      if (url.includes("/snapshot")) return profileSnapshotResponse(baseSummary);
      if (url.includes("/summary")) return jsonResponse(baseSummary);
      if (url.includes("/posts?")) return jsonResponse({ items: [], pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 } });
      if (url.includes("/catalog/capacity")) return jsonResponse({ available: true, blocked: false });
      return jsonResponse({});
    });
    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="comments" />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Choose Bounded Backfill" })).toBeEnabled());
    expect(screen.queryByRole("button", { name: "Sync Comments", exact: true })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Count-difference targets", exact: true })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Queue Checkpoint Targets" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Choose Bounded Backfill" }));
    expect(await screen.findByText("Choose what this backfill should run")).toBeInTheDocument();
    expect(screen.getByLabelText("Instagram backfill start month")).toBeInTheDocument();
    expect(screen.getByLabelText("Instagram backfill end month")).toBeInTheDocument();
    expect(mocks.fetchAdminWithAuth.mock.calls.some(([input, init]) => init?.method === "POST" && /comments\/scrape|catalog\/backfill|audit-cursor-retries/.test(String(input)))).toBe(false);
  });

  it("prevents legacy catalog launch while capabilities load or fail", async () => {
    const capabilityResponse = deferredResponse();
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return capabilityResponse.promise;
      if (url.includes("/snapshot")) return profileSnapshotResponse(baseSummary);
      if (url.includes("/summary")) return jsonResponse(baseSummary);
      return jsonResponse({});
    });
    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);
    expect(await screen.findByRole("button", { name: "Backfill Posts" })).toBeDisabled();
    expect(screen.getByRole("region", { name: "Durable Instagram ingestion" })).toBeInTheDocument();
    await act(async () => { capabilityResponse.resolve(jsonResponse({ detail: { code: "CAPABILITIES_UNAVAILABLE", message: "Try again later." } }, 503)); });
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("capabilities could not be loaded"));
    expect(screen.getByRole("button", { name: "Backfill Posts" })).toBeDisabled();
    expect(mocks.fetchAdminWithAuth.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  });

  it("fails closed for disabled Instagram capabilities and displays the disabled reason", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", disabled_reason: "operator_maintenance", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/runs/recent")) return jsonResponse({ runs: [] });
      if (url.includes("/snapshot")) return profileSnapshotResponse(baseSummary);
      if (url.includes("/summary")) return jsonResponse(baseSummary);
      return jsonResponse({});
    });
    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);
    await screen.findByText(/New ingestion launches are disabled.*operator_maintenance/);
    expect(screen.getByRole("button", { name: "Backfill Posts" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Backfill Posts" }));
    expect(screen.queryByText("Choose what this backfill should run")).not.toBeInTheDocument();
    expect(mocks.fetchAdminWithAuth.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  });

  it("shows the combined Instagram DB worker budget in catalog diagnostics", () => {
    const progress = {
      db_session_capacity: {
        safe_combined_worker_limit: 10,
        active_workers: 4,
        remaining_workers: 6,
      },
    } as Parameters<typeof buildCatalogProgressDiagnosticRows>[0];
    const rows = buildCatalogProgressDiagnosticRows(progress);

    expect(rows).toContainEqual({
      key: "db-session-worker-capacity",
      label: "DB-safe Combined Workers",
      value: "10 max · 4 active · 6 remaining",
      detail: "This combined limit covers Instagram detail, shared-post, comments, and recovery workers.",
    });
  });

  it("settles and clears a cancelled catalog retry wait", async () => {
    vi.useFakeTimers();
    const abortController = new AbortController();
    const retryWait = waitForCatalogRetry(60_000, abortController.signal);

    abortController.abort();

    await expect(retryWait).resolves.toBe("cancelled");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not leave catalog loading stuck when a retry is cancelled by a filter change", async () => {
    const catalogRequests: string[] = [];
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          catalog_recent_runs: [],
        });
      }
      if (url.includes("/catalog/posts")) {
        catalogRequests.push(url);
        if (url.includes("assignment_status=assigned")) {
          return jsonResponse({
            items: [],
            pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
          });
        }
        return jsonResponse(
          {
            error: "TRR-Backend request timed out.",
            code: "UPSTREAM_TIMEOUT",
            retryable: true,
            retry_after_seconds: 60,
            upstream_status: 504,
          },
          504,
        );
      }
      if (url.includes("/catalog/review-queue")) return jsonResponse({ items: [] });
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => expect(catalogRequests).toHaveLength(1));
    expect(screen.getByText("Loading catalog posts…")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^assigned$/i }));

    await waitFor(() => {
      expect(catalogRequests.some((url) => url.includes("assignment_status=assigned"))).toBe(true);
      expect(screen.getByText("No catalog posts found for this filter.")).toBeInTheDocument();
    });
    expect(screen.queryByText("Loading catalog posts…")).not.toBeInTheDocument();
  });

  it("refreshes Instagram capacity when the dialog opens and immediately before Start", async () => {
    let capacityCalls = 0;
    let backfillCalls = 0;
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      const ingestionRead = boundedIngestionRead(url);
      if (ingestionRead) return ingestionRead;
      if (url.includes("/catalog/capacity")) {
        capacityCalls += 1;
        return jsonResponse({
          available: true,
          blocked: false,
          safe_combined_worker_limit: 10,
          remaining_workers: 6,
          raw_requested_workers: 16,
          backend_effective_requested_workers: 4,
          effective_details_worker_count: 2,
          effective_comments_worker_count: 2,
          active_db_jobs: 0,
          dispatched_unclaimed_jobs: 0,
          nonterminal_remote_call_ids: [],
        });
      }
      if (url.endsWith("/instagram-ingestion/bravotv/runs")) {
        backfillCalls += 1;
        return jsonResponse({ run_id: "catalog-capacity-run", status: "queued" });
      }
      if (url.includes("/cookies/health")) return jsonResponse(healthyCookieHealth("instagram"));
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: baseSummary,
          catalog_run_progress: null,
          generated_at: "2026-07-10T12:00:00.000Z",
        });
      }
      if (url.includes("/summary")) return jsonResponse(baseSummary);
      if (url.includes("/catalog/posts")) {
        return jsonResponse({ items: [], pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 } });
      }
      if (url.includes("/catalog/review-queue")) return jsonResponse({ items: [] });
      return jsonResponse({});
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Backfill Posts" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Backfill Posts" }));

    await waitFor(() => {
      expect(screen.getAllByText(/2 backend-effective · 8 requested/).length).toBeGreaterThan(0);
      expect(capacityCalls).toBeGreaterThanOrEqual(1);
    });
    fireEvent.click(screen.getByRole("button", { name: "Start Backfill" }));

    await waitFor(() => {
      expect(capacityCalls).toBeGreaterThanOrEqual(2);
      expect(backfillCalls).toBe(1);
    });
  });

  it("renders the catalog page without a backgroundCatalogRunId initialization error", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({ ...baseSummary, network_name: "Bravo" });
      }
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: baseSummary,
          catalog_run_progress: null,
          generated_at: "2026-04-09T03:00:00.000Z",
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    expect(() => {
      render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);
    }).not.toThrow();

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Backfill Posts" })).toBeInTheDocument();
    });
  });

  it("does not let a stale persisted catalog run id block another profile backfill", async () => {
    window.sessionStorage.setItem("trr-social-catalog-progress-run:tiktok:bravotv", "stale-run-id");
    const tiktokSummary = {
      ...baseSummary,
      platform: "tiktok",
      profile_url: "https://www.tiktok.com/@bravotv",
      catalog_recent_runs: [],
      comments_coverage: null,
    };

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse(tiktokSummary);
      }
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: tiktokSummary,
          catalog_run_progress: null,
          generated_at: "2026-04-09T03:00:00.000Z",
        });
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("tiktok"));
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="tiktok" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Backfill Posts" })).toBeEnabled();
    });
    expect(screen.queryByRole("button", { name: "Cancel Run" })).not.toBeInTheDocument();
  });

  it("renders comment-row and media-file totals in the top summary tiles", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({ ...baseSummary, network_name: "Bravo" });
      }
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: baseSummary,
          catalog_run_progress: null,
          generated_at: "2026-04-09T03:00:00.000Z",
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    const commentsTile = await screen.findByText("Saved Instagram comments and replies");
    const commentsCard = commentsTile.closest("div.rounded-2xl");
    expect(commentsCard).not.toBeNull();
    expect(within(commentsCard as HTMLElement).getByText("41")).toBeInTheDocument();
    expect(within(commentsCard as HTMLElement).getByText(/^Canonical saved Instagram comment records/)).toBeInTheDocument();

    const mediaTile = screen.getByText("All-time Media Saved");
    const mediaCard = mediaTile.closest("div.rounded-2xl");
    expect(mediaCard).not.toBeNull();
    expect(within(mediaCard as HTMLElement).getByText("1,289")).toBeInTheDocument();
    expect(within(mediaCard as HTMLElement).getByText("1,289 / 1,400 files")).toBeInTheDocument();
  });

  it("explains unavailable saved inventory separately from reported-count coverage", async () => {
    const unavailableSummary = { ...baseSummary, comment_counts: instagramCountSummary({ inventory_status: "unavailable", instagram_saved_count: null, post_minus_saved_difference_known_subtotal: null, post_reported_known_subtotal: 0, post_reported_known_posts_count: 0, post_reported_unknown_posts_count: 18490 }) };
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) return profileSnapshotResponse(unavailableSummary);
      if (url.includes("/summary")) return jsonResponse(unavailableSummary);
      throw new Error(`Unhandled request: ${url}`);
    });
    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="stats" />);
    const savedCard = (await screen.findByText("Saved Instagram comments and replies")).closest("div.rounded-2xl") as HTMLElement;
    await waitFor(() => expect(within(savedCard).getByText("Unknown", { exact: true })).toBeInTheDocument());
    expect(within(savedCard).getByText("Saved Instagram inventory is unavailable. The saved count is unknown.")).toBeInTheDocument();
    expect(within(savedCard).queryByText(/known subtotal/)).not.toBeInTheDocument();
    const differenceCard = screen.getByText("Post count minus saved Instagram records (known subtotal)").closest("div.rounded-2xl") as HTMLElement;
    expect(within(differenceCard).getByText("Unknown", { exact: true })).toBeInTheDocument();
    expect(within(differenceCard).getByText("The difference is unknown because saved Instagram inventory is unavailable.")).toBeInTheDocument();
    expect(within(differenceCard).queryByText(/0 known subtotal/)).not.toBeInTheDocument();
  });

  it("preserves summary cards while run-progress polling omits the summary", async () => {
    const requestUrls: string[] = [];
    const runId = "run-progress-only";
    const commentsFollowup = {
      run_id: null,
      state: "failed",
      status: "failed",
      source: "deferred_after_catalog",
      error_message: 'column "p.*" must appear in the GROUP BY clause',
      retryable: true,
    };
    const progress = {
      run_id: runId,
      run_status: "running",
      selected_tasks: ["post_details", "comments"],
      effective_selected_tasks: ["post_details", "comments"],
      listing_progress: { posts_seen: 0, posts_upserted: 0 },
      details_progress: { completed_posts: 437, total_posts: 438, status: "completed" },
      post_progress: { completed_posts: 437, matched_posts: 437, total_posts: 438 },
      attached_followups: { comments: commentsFollowup },
      stages: {},
      per_handle: [],
      recent_log: [],
      summary: {
        total_jobs: 1,
        completed_jobs: 1,
        failed_jobs: 0,
        active_jobs: 0,
        items_found_total: 437,
      },
    };
    const traitorsSummary = {
      ...baseSummary,
      comment_counts: instagramCountSummary({ instagram_saved_count: 102300, post_reported_known_subtotal: 106702, post_minus_saved_difference_known_subtotal: 4402 }),
      account_handle: "thetraitorsus",
      profile_url: "https://www.instagram.com/thetraitorsus/",
      total_posts: 438,
      live_total_posts: 438,
      catalog_total_posts: 437,
      live_catalog_total_posts: 437,
      live_catalog_last_post_at: "2026-05-01T21:30:41.000Z",
      comments_saved_summary: {
        saved_comments: 102300,
        retrieved_comments: 106702,
        saved_comment_posts: 437,
        retrieved_comment_posts: 437,
        saved_comment_media_files: 7,
      },
      comments_coverage: {
        ...baseSummary.comments_coverage,
        active_run_id: "comments-run-active-full-1234567890",
      },
      catalog_recent_runs: [
        {
          job_id: "job-progress-only",
          run_id: runId,
          status: "running",
          created_at: "2026-05-05T07:03:54.000Z",
          selected_tasks: ["post_details", "comments"],
          effective_selected_tasks: ["post_details", "comments"],
          attached_followups: { comments: commentsFollowup },
        },
      ],
    };

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      requestUrls.push(url);
      if (url.includes("/snapshot")) {
        if (url.includes("run_id=")) {
          return jsonResponse({
            summary: null,
            summary_omitted_reason: "progress_only",
            catalog_run_progress: progress,
            dashboard_freshness: { status: "degraded", source: "direct-progress" },
            generated_at: "2026-05-05T07:18:14.000Z",
          });
        }
        return jsonResponse({
          summary: traitorsSummary,
          catalog_run_progress: null,
          generated_at: "2026-05-05T07:18:00.000Z",
        });
      }
      if (url.includes(`/catalog/runs/${runId}/progress`)) {
        return jsonResponse(progress);
      }
      if (url.includes("/summary")) {
        return jsonResponse(traitorsSummary);
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("instagram"));
      }
      if (url.includes("/live-profile-total")) {
        return jsonResponse({
          platform: "instagram",
          account_handle: "thetraitorsus",
          profile_url: "https://www.instagram.com/thetraitorsus/",
          live_total_posts_current: 438,
        });
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse({ items: [], pagination: { page: 1, page_size: 25, total: 437, total_pages: 18 } });
      }
      if (url.includes("/catalog/review-queue")) {
        return jsonResponse({ items: [] });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="thetraitorsus" activeTab="catalog" />);

    await waitFor(() => {
      expect(requestUrls.some((url) => url.includes(`/catalog/runs/${runId}/progress`))).toBe(true);
    });

    const browserRunIds = await screen.findByLabelText("Active catalog run ids");
    expect(within(browserRunIds).getByText("Active catalog run")).toBeInTheDocument();
    expect(within(browserRunIds).getByText(runId)).toBeInTheDocument();
    expect(within(browserRunIds).getByText("Active comments run")).toBeInTheDocument();
    expect(within(browserRunIds).getByText("comments-run-active-full-1234567890")).toBeInTheDocument();

    expect(screen.getByText("Saved Posts", { selector: "p" }).parentElement?.textContent?.replace(/\s+/g, " ").trim()).toContain(
      "437 / 438",
    );
    const commentsCard = screen.getByText("Saved Instagram comments and replies").closest("div.rounded-2xl");
    expect(commentsCard).not.toBeNull();
    expect(within(commentsCard as HTMLElement).getByText(/^Canonical saved Instagram comment records/)).toBeInTheDocument();
    const mediaCard = screen.getByText("All-time Media Saved").closest("div.rounded-2xl");
    expect(mediaCard).not.toBeNull();
    expect(within(mediaCard as HTMLElement).queryByText("Unavailable")).not.toBeInTheDocument();
    expect(screen.queryByText("0 / 438")).not.toBeInTheDocument();
  });

  it("aliases the legacy posts tab to catalog for catalog-backed platforms", async () => {
    const requestUrls: string[] = [];
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      requestUrls.push(url);
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: baseSummary,
          catalog_run_progress: null,
          generated_at: "2026-04-09T03:00:00.000Z",
        });
      }
      if (url.includes("/summary")) {
        return jsonResponse(baseSummary);
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      if (url.includes("/catalog/review-queue")) {
        return jsonResponse({ items: [] });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="posts" />);

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Catalog" })).toBeInTheDocument();
      expect(requestUrls.some((url) => url.includes("/catalog/posts"))).toBe(true);
    });

    expect(screen.queryByRole("link", { name: "Posts" })).not.toBeInTheDocument();
    expect(requestUrls.some((url) => url.includes("/profiles/instagram/bravotv/posts?page="))).toBe(false);
  });

  it("renders supported-platform catalog actions on the stats tab", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({ ...baseSummary, network_name: "Bravo" });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Backfill Posts" })).toBeInTheDocument();
    });

    expect(screen.queryByRole("button", { name: "Sync Recent" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Resume Tail" })).not.toBeInTheDocument();
    expect(
      screen.getByText(
        "Backfill Posts starts with listing saved post identities. Post Details, Comments, and Media are follow-up lanes and stay separate from listing completion.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("Cataloged / Stored total")).toBeInTheDocument();
    expect(screen.getByText("Pending Review")).toBeInTheDocument();
    expect(screen.queryByText("Catalog Actions Unavailable In V1")).not.toBeInTheDocument();
  });

  it("shows catalog-supported post totals as cataloged over profile total on the stats card", async () => {
    const twitterSummary = {
      ...baseSummary,
      platform: "twitter",
      total_posts: 124_619,
      live_total_posts: 124_619,
      catalog_total_posts: 45,
      live_catalog_total_posts: 45,
      top_hashtags: [],
    };

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return profileSnapshotResponse(twitterSummary);
      }
      if (url.includes("/summary")) {
        return jsonResponse(twitterSummary);
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="twitter" handle="bravotv" activeTab="stats" />);

    await waitFor(() => {
      expect(screen.getByText("Cataloged / Profile total")).toBeInTheDocument();
    });

    expect(screen.getByText("45 / 124,619")).toBeInTheDocument();
    expect(screen.queryByText("Catalog Posts")).not.toBeInTheDocument();
    expect(screen.getByText("Pending Review")).toBeInTheDocument();
  });

  it("first paint issues exactly one dashboard snapshot fetch and no diagnostics/detail fetches", async () => {
    const snapshotSpy = vi.fn().mockResolvedValue(
      jsonResponse({
        data: {
          summary: {
            ...baseSummary,
            summary_detail: "lite" as const,
            comments_coverage: null,
            per_show_counts: [],
            per_season_counts: [],
            top_hashtags: [],
            top_collaborators: [],
            top_tags: [],
          },
          catalog_run_progress: null,
          dashboard_freshness: {
            status: "fresh",
            source: "live",
            generated_at: "2026-04-09T03:00:00.000Z",
            age_seconds: 0,
          },
        },
        generated_at: "2026-04-09T03:00:00.000Z",
        cache_age_ms: 0,
        stale: false,
      }),
    );
    const requestUrls: string[] = [];

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      requestUrls.push(url);
      if (url.includes("/snapshot")) {
        return await snapshotSpy();
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="thetraitorsus" activeTab="stats" />);

    await waitFor(() => {
      expect(snapshotSpy).toHaveBeenCalledTimes(1);
    });

    expect(requestUrls.filter((url) => url.includes("/snapshot"))).toHaveLength(1);
    expect(requestUrls.some((url) => url.includes("/summary"))).toBe(false);
    expect(requestUrls.some((url) => url.includes("/posts"))).toBe(false);
    expect(requestUrls.some((url) => url.includes("/comments"))).toBe(false);
    expect(requestUrls.some((url) => url.includes("/hashtags"))).toBe(false);
    expect(requestUrls.some((url) => url.includes("/gap-analysis"))).toBe(false);
  });

  it("defers secondary catalog reads while the selected catalog tab read is active", async () => {
    const catalogPosts = deferredResponse();
    const requestUrls: string[] = [];
    const summaryWithCompletedRun = {
      ...baseSummary,
      catalog_recent_runs: [
        {
          run_id: "catalog-run-completed",
          status: "completed",
          created_at: "2026-05-18T12:00:00.000Z",
        },
      ],
    };

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      requestUrls.push(url);
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: summaryWithCompletedRun,
          catalog_run_progress: null,
          generated_at: "2026-05-19T12:00:00.000Z",
        });
      }
      if (url.includes("/catalog/posts")) {
        await catalogPosts.promise.catch(() => undefined);
        return jsonResponse({ items: [], pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 } });
      }
      if (url.includes("/catalog/freshness")) {
        return jsonResponse({
          platform: "instagram",
          account_handle: "bravotv",
          eligible: true,
          checked_at: "2026-05-19T12:00:01.000Z",
          stored_total_posts: 12,
          live_total_posts_current: 12,
          delta_posts: 0,
          needs_recent_sync: false,
        });
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("instagram"));
      }
      if (url.includes("/catalog/review-queue")) {
        return jsonResponse({ items: [] });
      }
      if (url.includes("/live-profile-total")) {
        return jsonResponse({
          platform: "instagram",
          account_handle: "bravotv",
          live_total_posts_current: 12,
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(requestUrls.some((url) => url.includes("/catalog/posts"))).toBe(true);
    });
    expect(requestUrls.some((url) => url.includes("/catalog/freshness"))).toBe(false);
    expect(requestUrls.some((url) => url.includes("/cookies/health"))).toBe(false);
    expect(requestUrls.some((url) => url.includes("/catalog/review-queue"))).toBe(false);

    await act(async () => {
      catalogPosts.resolve(jsonResponse({}));
    });

    await waitFor(() => {
      expect(requestUrls.some((url) => url.includes("/catalog/freshness"))).toBe(true);
    });
  });

  it("pauses automatic secondary reads after degraded catalog freshness while keeping catalog usable", async () => {
    const requestUrls: string[] = [];
    const summaryWithDrift = {
      ...baseSummary,
      total_posts: 14,
      live_total_posts: 14,
      catalog_total_posts: 12,
      live_catalog_total_posts: 12,
      catalog_recent_runs: [
        {
          run_id: "catalog-run-completed",
          status: "completed",
          created_at: "2026-05-18T12:00:00.000Z",
        },
      ],
    };

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: true, account: "bravotv", supported_actions: ["backfill", "sync_recent", "sync_newer"], replay_apply_enabled: false });
      requestUrls.push(url);
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: summaryWithDrift,
          catalog_run_progress: null,
          generated_at: "2026-05-19T12:00:00.000Z",
        });
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse({ items: [], pagination: { page: 1, page_size: 25, total: 12, total_pages: 1 } });
      }
      if (url.includes("/catalog/freshness")) {
        return jsonResponse({
          platform: "instagram",
          account_handle: "bravotv",
          eligible: true,
          checked_at: "2026-05-19T12:00:01.000Z",
          stored_total_posts: 12,
          live_total_posts_current: null,
          delta_posts: 0,
          needs_recent_sync: false,
          degraded: true,
          degraded_reason: "session_pool_capacity",
        });
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("instagram"));
      }
      if (url.includes("/catalog/review-queue")) {
        return jsonResponse({ items: [] });
      }
      if (url.includes("/live-profile-total")) {
        return jsonResponse({
          platform: "instagram",
          account_handle: "bravotv",
          live_total_posts_current: 14,
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Catalog" })).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(screen.getByText("Freshness check returned partial data. Automatic retries are paused; saved catalog data remains usable.")).toBeInTheDocument();
    });

    expect(screen.getByRole("button", { name: "Backfill Posts" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Retry Freshness" })).toBeEnabled();
    expect(requestUrls.filter((url) => url.includes("/catalog/freshness"))).toHaveLength(1);
    expect(requestUrls.some((url) => url.includes("/cookies/health"))).toBe(false);
    expect(requestUrls.some((url) => url.includes("/catalog/review-queue"))).toBe(false);
  });

  it("renders stale dashboard data as degraded but usable", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return jsonResponse({
          data: {
            summary: baseSummary,
            catalog_run_progress: null,
            dashboard_freshness: {
              status: "stale",
              source: "cache",
              generated_at: "2026-04-09T03:00:00.000Z",
              age_seconds: 120,
            },
          },
          generated_at: "2026-04-09T03:00:00.000Z",
          cache_age_ms: 120_000,
          stale: true,
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="stats" />);

    const statusRow = (await screen.findByText("Data status: Cached")).closest('[role="status"]');
    expect(statusRow).toHaveTextContent("Data status: Cached");
    expect(statusRow).toHaveTextContent("updated 2 minutes ago");
    expect(screen.getByText("Saved Instagram comments and replies")).toBeInTheDocument();
  });

  it("renders cached summary data when dashboard freshness is error", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return jsonResponse({
          data: {
            summary: baseSummary,
            catalog_run_progress: null,
            dashboard_freshness: {
              status: "error",
              source: "cache",
              generated_at: "2026-04-09T03:00:00.000Z",
              age_seconds: 180,
            },
          },
          generated_at: "2026-04-09T03:00:00.000Z",
          cache_age_ms: 180_000,
          stale: true,
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="stats" />);

    const statusRow = (await screen.findByText("Data status: Degraded")).closest('[role="status"]');
    expect(statusRow).toHaveTextContent("Data status: Degraded");
    expect(statusRow).toHaveTextContent("showing the last successful profile data");
    expect(screen.getByText("Saved Instagram comments and replies")).toBeInTheDocument();
    expect(screen.queryByText("Failed to load social account profile summary")).not.toBeInTheDocument();
  });

  it("keeps stats on lite summary data without loading removed distribution content", async () => {
    const liteSummary = {
      ...baseSummary,
      summary_detail: "lite" as const,
      comments_coverage: null,
      per_show_counts: [],
      per_season_counts: [],
      top_hashtags: [],
      top_collaborators: [],
      top_tags: [],
    };
    const requestUrls: string[] = [];

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      requestUrls.push(url);
      if (url.includes("/summary?detail=lite")) {
        return jsonResponse(liteSummary);
      }
      if (url.includes("/summary?detail=distribution")) {
        return jsonResponse({ ...baseSummary, summary_detail: "distribution" });
      }
      if (url.includes("/hashtags")) {
        return jsonResponse({ items: [] });
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("instagram"));
      }
      if (url.includes("/live-profile-total")) {
        return jsonResponse({
          platform: "instagram",
          account_handle: "bravotv",
          profile_url: "https://www.instagram.com/bravotv/",
          live_total_posts_current: 14,
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="stats" />);

    await waitFor(() => {
      expect(screen.getByText("Saved Instagram comments and replies")).toBeInTheDocument();
    });
    expect(screen.getByText("429 known subtotal · 2 posts known · 1 posts unknown")).toBeInTheDocument();
    expect(screen.getByText("1,289 / 1,400 files")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Load Full Profile Insights" })).not.toBeInTheDocument();
    expect(screen.queryByText("Loads with full profile insights.")).not.toBeInTheDocument();
    expect(screen.queryByText("The Real Housewives of Salt Lake City")).not.toBeInTheDocument();
    expect(requestUrls.some((url) => url.includes("/summary?detail=distribution"))).toBe(false);
    await waitFor(() => {
      expect(screen.getByText("Saved Posts", { selector: "p" }).parentElement?.textContent?.replace(/\s+/g, " ").trim()).toContain(
        "12 / 14",
      );
    });
    expect(screen.getByText("Cataloged / Profile total")).toBeInTheDocument();
    expect(requestUrls.some((url) => url.includes("/live-profile-total"))).toBe(true);
  });

  it("checks Instagram cookie health on page load without probing posts auth", async () => {
    const requestUrls: string[] = [];
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      requestUrls.push(url);
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: baseSummary,
          catalog_run_progress: null,
          generated_at: "2026-05-03T16:00:00.000Z",
        });
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("instagram"));
      }
      if (url.includes("/live-profile-total")) {
        return jsonResponse({
          platform: "instagram",
          account_handle: "bravotv",
          profile_url: "https://www.instagram.com/bravotv/",
          live_total_posts_current: 12,
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByText("Local cookies healthy")).toBeInTheDocument();
    });
    const cookieHealthUrl = requestUrls.find((url) => url.includes("/cookies/health"));
    expect(cookieHealthUrl).toBeDefined();
    expect(cookieHealthUrl).not.toContain("posts_auth=true");
  });

  it.each(["catalog", "comments"] as const)("shows public-only access on the Instagram %s surface without sign-in controls", async (tab) => {
    const requestUrls: string[] = [];
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      requestUrls.push(url);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) return profileSnapshotResponse(baseSummary);
      if (url.includes("/summary")) return jsonResponse(baseSummary);
      if (url.includes("/cookies/health")) return jsonResponse({
        platform: "instagram", required: false, healthy: true, reason: "public_only_policy", source_kind: "public_only", auth_probe_skipped: true,
        refresh_supported: false, refresh_available: false, refresh_action: null, refresh_label: null,
        cookie_fingerprint: "stale-local-fixture", posts_auth_probe: { status: "valid", cookie_fingerprint: "stale-local-fixture" },
        comments_auth_health: { platform: "instagram", status: "public", category: "public", ready: false, public_ready: true, authenticated_ready: false, auth_probe_skipped: true, reason: "public_only_policy" },
      });
      if (url.includes("/posts?")) return jsonResponse({ items: [], pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 } });
      if (url.includes("/live-profile-total")) return jsonResponse({ platform: "instagram", account_handle: "bravotv", live_total_posts_current: 12 });
      throw new Error(`Unhandled request: ${url}`);
    });
    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab={tab} />);
    expect(await screen.findByText("Instagram sign-in is disabled", { exact: true })).toBeInTheDocument();
    expect(screen.getAllByText("Public access only", { exact: true }).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Local cookies healthy|Cookie file present|Modal uses same cookie payload|Modal posts auth verified|authenticated comments not verified/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Manual Instagram Auth|Confirm Manual Auth Check|Repair Comments Auth|Sync Validated Cookies/ })).not.toBeInTheDocument();
    expect(requestUrls.some(url => /cookies\/refresh|repair-auth|auth-repair/.test(url))).toBe(false);
  });

  it("reuses the Instagram cookie health check across route remounts without probing posts auth", async () => {
    const cookieHealthUrls: string[] = [];
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: baseSummary,
          catalog_run_progress: null,
          generated_at: "2026-05-03T16:00:00.000Z",
        });
      }
      if (url.includes("/cookies/health")) {
        cookieHealthUrls.push(url);
        return jsonResponse(healthyCookieHealth("instagram"));
      }
      if (url.includes("/live-profile-total")) {
        return jsonResponse({
          platform: "instagram",
          account_handle: "bravotv",
          profile_url: "https://www.instagram.com/bravotv/",
          live_total_posts_current: 12,
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    const firstRender = render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);
    await waitFor(() => {
      expect(screen.getByText("Local cookies healthy")).toBeInTheDocument();
    });
    firstRender.unmount();

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);
    await waitFor(() => {
      expect(screen.getByText("Local cookies healthy")).toBeInTheDocument();
    });

    expect(cookieHealthUrls).toHaveLength(1);
    expect(cookieHealthUrls[0]).toContain("/cookies/health");
    expect(cookieHealthUrls[0]).not.toContain("posts_auth=true");
  });

  it("allows a new Instagram backfill when a stale blocked-auth run has verified Modal posts auth", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: true, account: "bravotv", supported_actions: ["backfill", "sync_recent", "sync_newer"], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: {
            ...baseSummary,
            catalog_recent_runs: [
              {
                run_id: "run-stale-blocked-auth",
                status: "failed",
                created_at: "2026-05-03T15:31:45.000Z",
              },
            ],
          },
          catalog_run_progress: {
            run_id: "run-stale-blocked-auth",
            run_status: "failed",
            run_state: "failed",
            operational_state: "blocked_auth",
            repair_action: "repair_instagram_auth",
            repair_status: "idle",
            repairable_reason: "remote_probe_failed",
            posts_auth_probe: {
              status: "auth_blocked",
              reason: "instagram_posts_warmup_auth_failed",
            },
            post_progress: {
              completed_posts: 0,
              matched_posts: 0,
              total_posts: 437,
            },
            summary: {
              total_jobs: 0,
              completed_jobs: 0,
              failed_jobs: 0,
              active_jobs: 0,
              items_found_total: 0,
            },
          },
          generated_at: "2026-05-03T16:00:00.000Z",
        });
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse({
          ...healthyCookieHealth("instagram"),
          posts_auth_health: {
            platform: "instagram",
            account_handle: "bravotv",
            ready: true,
            reason: null,
            execution_backend: "modal",
          },
          posts_auth_probe: {
            platform: "instagram",
            account_handle: "bravotv",
            status: "valid",
            result: "valid",
            ready: true,
            execution_backend: "modal",
            posts_seen: 33,
            has_next_page: true,
          },
        });
      }
      if (url.includes("/live-profile-total")) {
        return jsonResponse({
          platform: "instagram",
          account_handle: "bravotv",
          profile_url: "https://www.instagram.com/bravotv/",
          live_total_posts_current: 437,
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByText("Modal posts auth verified")).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Backfill Posts" })).toBeEnabled();
    });
    expect(
      screen.queryByText(/Catalog launch is blocked until the required manual auth is complete/i),
    ).not.toBeInTheDocument();
  });

  it("loads the comments tab from the lite summary without a full-summary gate", async () => {
    const liteSummary = {
      ...baseSummary,
      summary_detail: "lite" as const,
      comments_coverage: null,
      per_show_counts: [],
      per_season_counts: [],
      top_hashtags: [],
      top_collaborators: [],
      top_tags: [],
    };
    let fullSummaryCalls = 0;
    let commentsPostsCalls = 0;

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: liteSummary,
          catalog_run_progress: null,
          generated_at: "2026-04-09T03:00:00.000Z",
        });
      }
      if (url.includes("/summary?detail=full")) {
        fullSummaryCalls += 1;
        return jsonResponse({ error: "TRR-Backend request timed out." }, 504);
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("instagram"));
      }
      if (url.includes("/live-profile-total")) {
        return jsonResponse({
          platform: "instagram",
          account_handle: "bravotv",
          profile_url: "https://www.instagram.com/bravotv/",
          live_total_posts_current: 12,
        });
      }
      if (url.includes("/posts?page=1&page_size=25&comments_only=true")) {
        commentsPostsCalls += 1;
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="comments" />);

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Instagram Comments" })).toBeInTheDocument();
    });
    expect(fullSummaryCalls).toBe(0);
    await waitFor(() => {
      expect(commentsPostsCalls).toBe(1);
    });
    expect(screen.getByText("Posts with reported comments: 1")).toBeInTheDocument();
    expect(screen.getByText("Run status", { exact: true }).parentElement).toHaveTextContent("Unknown");
    expect(screen.queryByText("TRR-Backend request timed out.")).not.toBeInTheDocument();
  });

  it("keeps comments controls visible while the account summary is still loading", async () => {
    let commentsPostsCalls = 0;
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: true, account: "bravotv", supported_actions: ["backfill", "sync_recent", "sync_newer"], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return new Promise<Response>(() => undefined);
      }
      if (url.includes("/posts?page=1&page_size=25&comments_only=true")) {
        commentsPostsCalls += 1;
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="comments" />);

    expect(await screen.findByText(/Loading account summary/)).toBeInTheDocument();
    const availablePostsCard = screen.getByText("Available Posts").closest("div.rounded-2xl") as HTMLElement;
    expect(within(availablePostsCard).getByText("Unknown", { exact: true })).toBeInTheDocument();
    expect(within(availablePostsCard).queryByText("0", { exact: true })).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "Choose Bounded Backfill" })).toBeEnabled());
    expect(screen.queryByRole("button", { name: "Count-difference targets", exact: true })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Repair gaps" })).not.toBeInTheDocument();
    expect(commentsPostsCalls).toBe(0);
    expect(screen.getByText("Loading posts with comments...")).toBeInTheDocument();
  });

  it("hydrates the account total from the live Instagram profile after the page loads", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return jsonResponse(
          { error: "Social account profile not found." },
          404,
        );
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("instagram"));
      }
      if (url.includes("/live-profile-total")) {
        return jsonResponse({
          platform: "instagram",
          account_handle: "thetraitorsus",
          profile_url: "https://www.instagram.com/thetraitorsus/",
          live_total_posts_current: 321,
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="thetraitorsus" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByText("Saved Posts", { selector: "p" }).parentElement?.textContent?.replace(/\s+/g, " ").trim()).toContain(
        "0 / 321",
      );
    });
    expect(screen.getByText("No saved posts yet for @thetraitorsus.")).toBeInTheDocument();
  });

  it("replaces a stale cached account total with the live Instagram profile total", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: {
            ...baseSummary,
            account_handle: "thetraitorsus",
            profile_url: "https://www.instagram.com/thetraitorsus/",
            total_posts: 500,
            live_total_posts: 500,
            catalog_total_posts: 431,
            live_catalog_total_posts: 431,
          },
          catalog_run_progress: null,
          generated_at: "2026-04-09T03:00:00.000Z",
        });
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("instagram"));
      }
      if (url.includes("/live-profile-total")) {
        return jsonResponse({
          platform: "instagram",
          account_handle: "thetraitorsus",
          profile_url: "https://www.instagram.com/thetraitorsus/",
          live_total_posts_current: 436,
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="thetraitorsus" activeTab="stats" />);

    await waitFor(
      () => {
        expect(screen.getByText("Saved Posts", { selector: "p" }).parentElement?.textContent?.replace(/\s+/g, " ").trim()).toContain(
          "431 / 436",
        );
      },
      { timeout: 5000 },
    );
    expect(screen.queryByText("431 / 500")).not.toBeInTheDocument();
  });

  it("keeps the live profile denominator after a post-backfill snapshot refresh", async () => {
    let snapshotCalls = 0;

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const ingestionRead = boundedIngestionRead(url);
      if (ingestionRead) return ingestionRead;
      if (url.includes("/snapshot")) {
        snapshotCalls += 1;
        const progressOnlyRunSnapshot = url.includes("run_id=catalog-run-12345678");
        return jsonResponse({
          summary: progressOnlyRunSnapshot
            ? null
            : {
                ...baseSummary,
                account_handle: "thetraitorsus",
                profile_url: "https://www.instagram.com/thetraitorsus/",
                total_posts: 431,
                live_total_posts: null,
                catalog_total_posts: 431,
                live_catalog_total_posts: 431,
              },
          summary_omitted_reason: progressOnlyRunSnapshot ? "progress_only" : null,
          catalog_run_progress:
            snapshotCalls > 1
              ? {
                  run_id: "catalog-run-12345678",
                  run_status: "running",
                  stages: {},
                  per_handle: [],
                  recent_log: [],
                  post_progress: {
                    completed_posts: 0,
                    matched_posts: 0,
                    total_posts: 436,
                  },
                  summary: {
                    total_jobs: 1,
                    completed_jobs: 0,
                    failed_jobs: 0,
                    active_jobs: 1,
                    items_found_total: 0,
                  },
                }
              : null,
          generated_at: "2026-04-30T11:30:00.000Z",
        });
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("instagram"));
      }
      if (url.includes("/live-profile-total")) {
        return jsonResponse({
          platform: "instagram",
          account_handle: "thetraitorsus",
          profile_url: "https://www.instagram.com/thetraitorsus/",
          live_total_posts_current: 436,
        });
      }
      if (url.endsWith("/instagram-ingestion/thetraitorsus/runs")) {
        expect(init?.method).toBe("POST");
        return jsonResponse({
          run_id: "catalog-run-12345678",
          catalog_run_id: "catalog-run-12345678",
          status: "queued", state: "running", engine: "dbos", workflow_version: "v1", generation: 1,
          selected_tasks: [...INSTAGRAM_BACKFILL_DEFAULT_TASKS],
          effective_selected_tasks: [...INSTAGRAM_BACKFILL_DEFAULT_TASKS],
        });
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse({ items: [], pagination: { page: 1, page_size: 25, total: 431, total_pages: 18 } });
      }
      if (url.includes("/catalog/review-queue")) {
        return jsonResponse({ items: [] });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="thetraitorsus" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByText("Saved Posts", { selector: "p" }).parentElement?.textContent?.replace(/\s+/g, " ").trim()).toContain(
        "431 / 436",
      );
    });

    fireEvent.click(screen.getByRole("button", { name: "Backfill Posts" }));
    expect(await screen.findByText("Choose what this backfill should run")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Start Backfill" }));

    await waitFor(() => {
      expectInstagramIngestionAccepted();
    });
    await waitFor(() => {
      expect(screen.getByText("Saved Posts", { selector: "p" }).parentElement?.textContent?.replace(/\s+/g, " ").trim()).toContain(
        "431 / 436",
      );
    });
    expect(screen.getByText("Cataloged / Profile total")).toBeInTheDocument();
  });

  it("retries the live profile denominator after a transient failure and summary refresh", async () => {
    let snapshotCalls = 0;
    let liveTotalCalls = 0;

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const ingestionRead = boundedIngestionRead(url);
      if (ingestionRead) return ingestionRead;
      if (url.includes("/snapshot")) {
        snapshotCalls += 1;
        return jsonResponse({
          summary: {
            ...baseSummary,
            account_handle: "thetraitorsus",
            profile_url: "https://www.instagram.com/thetraitorsus/",
            total_posts: 431,
            live_total_posts: null,
            catalog_total_posts: 431,
            live_catalog_total_posts: 431,
          },
          catalog_run_progress:
            snapshotCalls > 1
              ? {
                  run_id: "catalog-run-retry-total",
                  run_status: "running",
                  stages: {},
                  per_handle: [],
                  recent_log: [],
                  post_progress: {
                    completed_posts: 431,
                    matched_posts: 431,
                    total_posts: 436,
                  },
                  summary: {
                    total_jobs: 1,
                    completed_jobs: 0,
                    failed_jobs: 0,
                    active_jobs: 1,
                    items_found_total: 431,
                  },
                }
              : null,
          generated_at: "2026-04-30T11:30:00.000Z",
        });
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("instagram"));
      }
      if (url.includes("/live-profile-total")) {
        liveTotalCalls += 1;
        if (liveTotalCalls === 1) {
          return jsonResponse({ error: "Timed out" }, 504);
        }
        return jsonResponse({
          platform: "instagram",
          account_handle: "thetraitorsus",
          profile_url: "https://www.instagram.com/thetraitorsus/",
          live_total_posts_current: 436,
        });
      }
      if (url.endsWith("/instagram-ingestion/thetraitorsus/runs")) {
        expect(init?.method).toBe("POST");
        return jsonResponse({
          run_id: "catalog-run-retry-total",
          catalog_run_id: "catalog-run-retry-total",
          status: "queued", state: "running", engine: "dbos", workflow_version: "v1", generation: 1,
          selected_tasks: [...INSTAGRAM_BACKFILL_DEFAULT_TASKS],
          effective_selected_tasks: [...INSTAGRAM_BACKFILL_DEFAULT_TASKS],
        });
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse({ items: [], pagination: { page: 1, page_size: 25, total: 431, total_pages: 18 } });
      }
      if (url.includes("/catalog/review-queue")) {
        return jsonResponse({ items: [] });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="thetraitorsus" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByText("Saved Posts", { selector: "p" }).parentElement?.textContent?.replace(/\s+/g, " ").trim()).toContain(
        "431 / 431",
      );
    });

    fireEvent.click(screen.getByRole("button", { name: "Backfill Posts" }));
    expect(await screen.findByText("Choose what this backfill should run")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Start Backfill" }));

    await waitFor(() => {
      expect(screen.getByText("Saved Posts", { selector: "p" }).parentElement?.textContent?.replace(/\s+/g, " ").trim()).toContain(
        "431 / 436",
      );
    });
    expect(liveTotalCalls).toBeGreaterThanOrEqual(2);
    expect(screen.getByText("Cataloged / Profile total")).toBeInTheDocument();
  });

  it("shows an empty-state banner instead of an error when the account has never been loaded", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return jsonResponse(
          { error: "Social account profile not found." },
          404,
        );
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("instagram"));
      }
      if (url.includes("/live-profile-total")) {
        return jsonResponse({
          platform: "instagram",
          account_handle: "bravodailydish",
          profile_url: "https://www.instagram.com/bravodailydish/",
          live_total_posts_current: 5517,
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravodailydish" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Backfill Posts" })).toBeInTheDocument();
    });

    expect(screen.getByText("No saved posts yet for @bravodailydish.")).toBeInTheDocument();
    await waitFor(() => {
      expect(
        screen.getByText("Saved Posts", { selector: "p" }).parentElement?.textContent?.replace(/\s+/g, " ").trim(),
      ).toContain("0 / 5,517");
    });
    expect(screen.queryByText("Social account profile not found.")).not.toBeInTheDocument();
  });

  it("shows the SocialBlade tab only for supported platforms", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        if (url.includes("/facebook/")) {
          return jsonResponse({ ...baseSummary, platform: "facebook" });
        }
        if (url.includes("/tiktok/")) {
          return jsonResponse({ ...baseSummary, platform: "tiktok" });
        }
        return jsonResponse({ ...baseSummary, platform: "twitter" });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    const { rerender } = render(<SocialAccountProfilePage platform="facebook" handle="bravotv" activeTab="stats" />);

    await waitFor(() => {
      expect(screen.getByRole("link", { name: "SocialBlade" })).toBeInTheDocument();
    });

    rerender(<SocialAccountProfilePage platform="tiktok" handle="bravotv" activeTab="stats" />);

    await waitFor(() => {
      expect(screen.getByRole("link", { name: "SocialBlade" })).toBeInTheDocument();
    });

    rerender(<SocialAccountProfilePage platform="twitter" handle="bravotv" activeTab="stats" />);

    await waitFor(() => {
      expect(screen.queryByRole("link", { name: "SocialBlade" })).not.toBeInTheDocument();
    });
  });

  it("falls back to a supported tab when the account switcher target cannot render the current tab", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({ ...baseSummary, network_name: "Bravo" });
      }
      if (url.includes("/social/shared/sources")) {
        return jsonResponse({
          sources: [
            {
              platform: "twitter",
              account_handle: "bravodailydish",
              display_name: "Bravo Daily Dish",
              network_name: "Bravo",
              metadata: { profile_kind: "show_official" },
            },
          ],
        });
      }
      if (url.includes("/socialblade")) {
        return jsonResponse(baseSocialBladeResponse);
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="socialblade" />);

    fireEvent.click(await screen.findByRole("button", { name: /Instagram/i }));

    const target = await screen.findByRole("link", { name: /Bravo Daily Dish/i });
    expect(target).toHaveAttribute("href", "/social/twitter/bravodailydish");
    expect(target).not.toHaveAttribute("href", "/social/twitter/bravodailydish/socialblade");
  });

  it("shows the Comments tab only for platforms with saved discussion support", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        if (url.includes("/facebook/")) {
          return jsonResponse({ ...baseSummary, platform: "facebook" });
        }
        if (url.includes("/tiktok/")) {
          return jsonResponse({ ...baseSummary, platform: "tiktok" });
        }
        return jsonResponse(baseSummary);
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    const { rerender } = render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="stats" />);

    await waitFor(() => {
      expect(screen.getByRole("link", { name: "Comments" })).toBeInTheDocument();
    });

    rerender(<SocialAccountProfilePage platform="tiktok" handle="bravotv" activeTab="stats" />);

    await waitFor(() => {
      expect(screen.getByRole("link", { name: "Comments" })).toBeInTheDocument();
    });

    rerender(<SocialAccountProfilePage platform="facebook" handle="bravotv" activeTab="stats" />);

    await waitFor(() => {
      expect(screen.queryByRole("link", { name: "Comments" })).not.toBeInTheDocument();
    });
  });




  it("previews incomplete fill with public relay without enqueueing a run", async () => {
    const scrapeCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    setWindowLocation(
      "https://admin.therealityreport.com/social/instagram/bravotv/comments?date_start=2026-01-01&date_end=2027-01-01",
    );

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse(baseSummary);
      }
      if (url.includes("/posts?page=1&page_size=25&comments_only=true")) {
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      if (url.includes("/comments/audit-cursor-retries")) {
        return jsonResponse({ ok: true, selected_target_source_ids_count: 0, rows: [] });
      }
      if (url.includes("/comments/scrape")) {
        const body = init?.body && typeof init.body === "string" ? JSON.parse(init.body) : {};
        scrapeCalls.push({ url, body: body as Record<string, unknown> });
        return jsonResponse({
          dry_run: true,
          target_source_ids_count: 12,
          comments_shard_count: 2,
          comments_load_strategy: "public_relay",
          comments_session_scope: "public_relay",
          date_start: "2026-01-01T00:00:00+00:00",
          date_end: "2027-01-01T00:00:00+00:00",
          sample_target_source_ids: ["DTgXh94kXyo", "DYiDH6pN-1Z"],
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="comments" />);

    fireEvent.click(await screen.findByRole("button", { name: "Preview Count-difference targets" }));

    await waitFor(() => {
      expect(scrapeCalls).toHaveLength(1);
    });
    expect(scrapeCalls[0].body).toMatchObject({
      mode: "profile",
      source_scope: "network",
      refresh_policy: "stale_or_missing",
      target_filter: "incomplete",
      max_comments_per_post: 0,
      comments_load_strategy: "public_relay",
      date_start: "2026-01-01",
      date_end: "2027-01-01",
      dry_run: true,
    });
    expect(
      await screen.findByText(
        /Count-difference targets preview: 12 targets \/ 2 shards \/ public relay .* DTgXh94kXyo, DYiDH6pN-1Z/i,
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("Count-difference targets Preview")).toBeInTheDocument();
    expect(screen.getByText("Dry-run only. No run was queued and no workers were dispatched.")).toBeInTheDocument();
    expect(screen.getByText(/Public relay does not require auth cookies/i)).toBeInTheDocument();
    expect(scrapeCalls[0].url).not.toContain("dry_run=true");
    expect(screen.queryByText(/Run incfill/i)).not.toBeInTheDocument();
  });

  it("keeps bounded backfill available when no incomplete comment targets are known", async () => {
    const coveredSummary = {
      ...baseSummary,
      comments_coverage: {
        ...baseSummary.comments_coverage,
        missing_posts: 0,
        stale_posts: 0,
      },
    };

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: true, account: "bravotv", supported_actions: ["backfill", "sync_recent", "sync_newer"], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse(coveredSummary);
      }
      if (url.includes("/posts?page=1&page_size=25&comments_only=true")) {
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="comments" />);

    await waitFor(() => expect(screen.getByRole("button", { name: "Choose Bounded Backfill" })).toBeEnabled());
    expect(screen.queryByRole("button", { name: "Count-difference targets", exact: true })).not.toBeInTheDocument();
  });

  it("hides catalog progress chrome on the comments tab", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse(baseSummary);
      }
      if (url.includes("/posts?page=1&page_size=25&comments_only=true")) {
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="comments" />);

    expect(await screen.findByText("Instagram Comments")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Active Run Progress" })).not.toBeInTheDocument();
  });

  it("reattaches the comments tab to an already-active comments sync", async () => {
    const activeSummary = {
      ...baseSummary,
      comments_coverage: {
        ...baseSummary.comments_coverage,
        active_run_id: "comments-run-active-1234",
        effective_status: "running",
      },
      top_hashtags: [],
    };

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return profileSnapshotResponse(activeSummary);
      }
      if (url.includes("/summary")) {
        return jsonResponse(activeSummary);
      }
      if (url.includes("/posts?page=1&page_size=25&comments_only=true")) {
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      if (url.includes("/comments/runs/comments-run-active-1234/progress")) {
        return jsonResponse({
          run_id: "comments-run-active-1234",
          platform: "instagram",
          account_handle: "bravotv",
          run_status: "running",
          job_status: "running",
          target_source_ids: ["C123"],
          target_source_ids_count: 12,
          comments_shard_count: 4,
          comments_sharding_enabled: true,
          active_comment_jobs: 2,
          queued_comment_jobs: 1,
          completed_comment_jobs: 1,
          failed_comment_jobs: 0,
          post_progress: {
            completed_posts: 5,
            total_posts: 12,
          },
          throughput: {
            posts_per_minute: 15.5,
          },
          network_spend: {
            observed_proxy_bytes: 12345678,
            observed_request_count: 42,
            static_cdninstagram_bytes: 250000,
            static_cdninstagram_request_count: 4,
            static_cdninstagram_blocked_request_count: 38,
            top_hosts: [{ host: "i.instagram.com", bytes: 12000000, request_count: 38 }],
            network_policy_modes: { production: 2 },
            spend_basis: "observed_proxy_response_bytes",
          },
          target_progress_rows: [
            {
              source_id: "C123",
              shortcode: "C123",
              status: "running",
              saved_comment_count: 120,
              reported_comment_count: 200,
              missing_comment_gap: 80,
              latest_reason: "network_stopped",
              network_stopped: true,
              has_top_level_cursor: true,
              reply_resume_count: 3,
            },
          ],
          comment_shards: [
            {
              shard_index: 1,
              shard_count: 4,
              job_id: "shard-job-1",
              status: "running",
              target_count: 3,
              processed_post_count: 2,
              remaining_target_count: 1,
              comments_upserted: 120,
              queue_wait_seconds: 4,
              posts_per_minute: 9.5,
              comments_per_minute: 96.25,
            },
            {
              shard_index: 2,
              shard_count: 4,
              job_id: "shard-job-2",
              status: "failed",
              target_count: 3,
              processed_post_count: 1,
              remaining_target_count: 2,
              latest_failure_reason: "stale heartbeat",
            },
          ],
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="comments" />);

    expect(await screen.findByRole("button", { name: "Choose Bounded Backfill" })).toBeDisabled();
    await waitFor(() => {
      expect(
        mocks.fetchAdminWithAuth.mock.calls.some(([input]) =>
          String(input).includes("/comments/runs/comments-run-active-1234/progress"),
        ),
      ).toBe(true);
    });
    expect(
      await screen.findByText(/4 shards: 2 active, 1 queued, 1 complete, 0 failed.*5 \/ 12 posts checked.*15\.5 posts\/min/),
    ).toBeInTheDocument();
    expect(await screen.findByText("Instagram network spend")).toBeInTheDocument();
    expect(await screen.findByText("12.35 MB")).toBeInTheDocument();
    expect(await screen.findByText(/static CDN \/ 38 blocked/)).toBeInTheDocument();
    expect(await screen.findByText("Target recovery progress")).toBeInTheDocument();
    expect(await screen.findByText("network stopped / Running")).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "Active Comments Run" })).toBeInTheDocument();
  });

  it("prevents a new legacy guarded restart for an active Instagram comments run", async () => {
    const runId = "comments-run-active-restart-1234";
    const restartCalls: { url: string; body: Record<string, unknown> }[] = [];
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    const activeSummary = {
      ...baseSummary,
      comments_coverage: {
        ...baseSummary.comments_coverage,
        active_run_id: runId,
        effective_status: "running",
      },
      top_hashtags: [],
    };

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return profileSnapshotResponse(activeSummary);
      }
      if (url.includes("/summary")) {
        return jsonResponse(activeSummary);
      }
      if (url.includes("/comments/runs/") && url.includes("/guarded-restart")) {
        const parsedBody =
          init?.body && typeof init.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : {};
        restartCalls.push({ url, body: parsedBody });
        return jsonResponse({ old_run_id: runId, new_run_id: "comments-run-restarted-9999" });
      }
      if (url.includes("/posts?page=1&page_size=25&comments_only=true")) {
        return jsonResponse({ items: [], pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 } });
      }
      if (url.includes(`/comments/runs/${runId}/progress`)) {
        return jsonResponse({
          run_id: runId,
          platform: "instagram",
          account_handle: "bravotv",
          run_status: "running",
          job_status: "running",
          date_start: "2025-01-01T00:00:00Z",
          date_end: "2027-01-01T00:00:00Z",
          target_filter: "incomplete",
          target_source_ids_count: 12,
          comments_shard_count: 4,
          active_comment_jobs: 2,
          post_progress: { completed_posts: 5, total_posts: 12 },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="comments" />);

    await screen.findByRole("button", { name: "Choose Bounded Backfill" });
    expect(screen.queryByTestId("restart-comments-run-button")).not.toBeInTheDocument();
    expect(restartCalls).toHaveLength(0);

    confirmSpy.mockRestore();
  });

  it("prevents a new legacy guarded restart for a paused Instagram comments run", async () => {
    const runId = "comments-run-paused-restart-5678";
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    const pausedSummary = {
      ...baseSummary,
      comments_coverage: {
        ...baseSummary.comments_coverage,
        active_run_id: runId,
        effective_status: "paused",
      },
      top_hashtags: [],
    };

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return profileSnapshotResponse(pausedSummary);
      }
      if (url.includes("/summary")) {
        return jsonResponse(pausedSummary);
      }
      if (url.includes("/posts?page=1&page_size=25&comments_only=true")) {
        return jsonResponse({ items: [], pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 } });
      }
      if (url.includes(`/comments/runs/${runId}/progress`)) {
        // Public blocks paused the run via dispatch_control; it is not an active status.
        return jsonResponse({
          run_id: runId,
          platform: "instagram",
          account_handle: "bravotv",
          run_status: "paused",
          job_status: "paused",
          date_start: "2025-01-01T00:00:00Z",
          date_end: "2027-01-01T00:00:00Z",
          target_filter: "incomplete",
          dispatch_control: {
            pause_after_current: true,
            pause_reason: "public_blocked_repeated",
          },
          post_progress: { completed_posts: 3, total_posts: 12 },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="comments" />);

    await screen.findByRole("button", { name: "Choose Bounded Backfill" });
    expect(screen.queryByTestId("restart-comments-run-button")).not.toBeInTheDocument();

    confirmSpy.mockRestore();
  });

  it("shows active comments progress on the profile header and refreshes the comments saved tile", async () => {
    const runId = "comments-run-live-1234";
    const activeSummary = {
      ...baseSummary,
      comments_coverage: {
        ...baseSummary.comments_coverage,
        active_run_id: runId,
        effective_status: "running",
      },
    };
    const refreshedSummary = {
      ...activeSummary,
      comment_counts: instagramCountSummary({ instagram_saved_count: 52, post_reported_known_subtotal: 429, post_minus_saved_difference_known_subtotal: 377 }),
      comments_saved_summary: {
        ...baseSummary.comments_saved_summary,
        saved_comments: 52,
        retrieved_comments: 429,
      },
    };

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse(activeSummary);
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse({
          ...healthyCookieHealth("instagram"),
          posts_auth_probe: { status: "valid" },
        });
      }
      if (url.includes(`/comments/runs/${runId}/progress`)) {
        return jsonResponse({
          run_id: runId,
          platform: "instagram",
          account_handle: "bravotv",
          run_status: "running",
          target_source_ids_count: 12,
          comments_shard_count: 4,
          active_comment_jobs: 2,
          queued_comment_jobs: 1,
          completed_comment_jobs: 1,
          failed_comment_jobs: 0,
          post_progress: {
            completed_posts: 5,
            total_posts: 12,
          },
          summary: {
            items_found_total: 204,
            comments_processed_total: 204,
            comments_upserted_total: 120,
            comments_inserted_total: 7,
            comments_refreshed_total: 113,
            comments_changed_total: 9,
            new_comments_total: 16,
          },
          comment_shards: [
            {
              shard_index: 1,
              shard_count: 4,
              job_id: "live-shard-job",
              status: "running",
              target_count: 3,
              processed_post_count: 2,
              comments_processed: 120,
              comments_upserted: 120,
              comments_inserted: 7,
              comments_refreshed: 113,
              comments_changed: 9,
              new_comments: 16,
            },
          ],
        });
      }
      if (url.includes(`/comments/runs/${runId}/jobs/live-shard-job/cancel`)) {
        expect(init?.method).toBe("POST");
        return jsonResponse({
          run_id: runId,
          job_id: "live-shard-job",
          status: "cancelled",
          accepted: true,
        });
      }
      if (url.includes("/snapshot")) {
        expect(url).toContain("refresh=1");
        return jsonResponse({
          summary: refreshedSummary,
          catalog_run_progress: null,
          generated_at: "2026-04-09T03:00:00.000Z",
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="stats" />);

    expect(await screen.findByText("Modal posts auth verified")).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "Active Comments Run" })).toBeInTheDocument();
    expect(await screen.findByText("4 shards: 2 active, 1 queued, 1 complete, 0 failed")).toBeInTheDocument();
    expect(await screen.findByText("5 / 12 posts checked")).toBeInTheDocument();
    expect(await screen.findByText("204 comments fetched this run")).toBeInTheDocument();
    expect(await screen.findByText("7 new comments saved this run")).toBeInTheDocument();
    expect(screen.getByText("Shard Health")).toBeInTheDocument();
    expect(screen.getByText("Shard 1 of 4 · job live-sha")).toBeInTheDocument();
    expect(screen.getByText("2 / 3")).toBeInTheDocument();
    expect(screen.getByText("120 fetched")).toBeInTheDocument();
    const shardRow = screen.getByRole("row", { name: /Shard 1 of 4.*live-sha/i });
    fireEvent.click(within(shardRow).getByRole("button", { name: "Cancel" }));
    await waitFor(() => {
      expect(
        mocks.fetchAdminWithAuth.mock.calls.some(([input, init]) =>
          String(input).includes(`/comments/runs/${runId}/jobs/live-shard-job/cancel`) &&
          (init as RequestInit | undefined)?.method === "POST",
        ),
      ).toBe(true);
    });

    await waitFor(() => {
      expect(screen.getAllByText("429 known subtotal · 2 posts known · 1 posts unknown").length).toBeGreaterThan(0);
    });
  });

  it("cancels an already-active comments sync from the comments tab", async () => {
    const runId = "comments-run-active-1234";
    const activeSummary = {
      ...baseSummary,
      comments_coverage: {
        ...baseSummary.comments_coverage,
        active_run_id: runId,
        effective_status: "running",
      },
      top_hashtags: [],
    };

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return profileSnapshotResponse(activeSummary);
      }
      if (url.includes("/summary")) {
        return jsonResponse(activeSummary);
      }
      if (url.includes("/posts?page=1&page_size=25&comments_only=true")) {
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      if (url.includes(`/comments/runs/${runId}/cancel`)) {
        return jsonResponse({
          run_id: runId,
          status: "cancelled",
          accepted: true,
          cancelled_jobs: 1,
        });
      }
      if (url.includes(`/comments/runs/${runId}/progress`)) {
        return jsonResponse({
          run_id: runId,
          platform: "instagram",
          account_handle: "bravotv",
          run_status: "running",
          job_status: "running",
          target_source_ids_count: 12,
          post_progress: {
            completed_posts: 0,
            total_posts: 12,
          },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="comments" />);

    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));

    await waitFor(() => {
      expect(
        mocks.fetchAdminWithAuth.mock.calls.some(([input, init]) => {
          return (
            String(input).includes(`/comments/runs/${runId}/cancel`) &&
            (init as RequestInit | undefined)?.method === "POST"
          );
        }),
      ).toBe(true);
    });
    expect(
      await screen.findByText("Cancel requested. Waiting for run comments to finish cancelling."),
    ).toBeInTheDocument();
  });

  it("ignores stale cached terminal comments progress when coverage says the same run is active", async () => {
    const runId = "comments-run-stale-1234";
    const staleSnapshotKey = `trr:shared-live:instagram-comments-run:instagram:bravotv:${runId}:snapshot:v1`;
    const staleTimestamp = Date.now() - 60_000;
    window.localStorage.setItem(
      staleSnapshotKey,
      JSON.stringify({
        data: {
          run_id: runId,
          platform: "instagram",
          account_handle: "bravotv",
          run_status: "failed",
          job_status: "failed",
          error_message: "[SSL: WRONG_VERSION_NUMBER] wrong version number",
          cancellation_summary: {
            failed_jobs: 1,
            remaining_target_source_ids_count: 18,
            resume_recommendation: "stale_or_missing",
          },
          comment_shards: [
            {
              shard_index: 5,
              shard_count: 8,
              job_id: "stale-shard-job",
              status: "failed",
              target_count: 49,
              processed_post_count: 31,
              remaining_target_count: 18,
              latest_failure_reason: "[SSL: WRONG_VERSION_NUMBER] wrong version number",
            },
          ],
        },
        error: null,
        errorDetails: null,
        lastEventAtMs: staleTimestamp,
        lastSuccessAtMs: staleTimestamp,
        connected: false,
      }),
    );

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return profileSnapshotResponse({
          ...baseSummary,
          comments_coverage: {
            ...baseSummary.comments_coverage,
            active_run_id: runId,
            effective_status: "running",
          },
          top_hashtags: [],
        });
      }
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          comments_coverage: {
            ...baseSummary.comments_coverage,
            active_run_id: runId,
            effective_status: "running",
          },
        });
      }
      if (url.includes("/posts?page=1&page_size=25&comments_only=true")) {
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      if (url.includes(`/comments/runs/${runId}/progress`)) {
        return jsonResponse({
          run_id: runId,
          platform: "instagram",
          account_handle: "bravotv",
          run_status: "running",
          job_status: "running",
          target_source_ids_count: 49,
          comments_shard_count: 8,
          active_comment_jobs: 1,
          queued_comment_jobs: 0,
          completed_comment_jobs: 7,
          failed_comment_jobs: 0,
          post_progress: {
            completed_posts: 6,
            total_posts: 49,
          },
          comment_shards: [
            {
              shard_index: 5,
              shard_count: 8,
              job_id: "fresh-shard-job",
              status: "running",
              target_count: 49,
              processed_post_count: 6,
              remaining_target_count: 18,
              items_found_total: 399,
            },
          ],
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="comments" />);

    expect(await screen.findByRole("button", { name: "Choose Bounded Backfill" })).toBeDisabled();
    expect(screen.queryByText(/\[SSL: WRONG_VERSION_NUMBER\]/)).not.toBeInTheDocument();
    expect(
      await screen.findByText((content) => content.includes("Shard 5 of 8") && content.includes("fresh-sh")),
    ).toBeInTheDocument();
    expect(screen.getByText("6 / 49")).toBeInTheDocument();
    expect(screen.getByText("399 fetched")).toBeInTheDocument();
  });

  it("warns when an active comments run predates sharding", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return profileSnapshotResponse({
          ...baseSummary,
          comments_coverage: {
            ...baseSummary.comments_coverage,
            active_run_id: "comments-run-single-1234",
            effective_status: "running",
          },
          top_hashtags: [],
        });
      }
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          comments_coverage: {
            ...baseSummary.comments_coverage,
            active_run_id: "comments-run-single-1234",
            effective_status: "running",
          },
        });
      }
      if (url.includes("/posts?page=1&page_size=25&comments_only=true")) {
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      if (url.includes("/comments/runs/comments-run-single-1234/progress")) {
        return jsonResponse({
          run_id: "comments-run-single-1234",
          platform: "instagram",
          account_handle: "bravotv",
          run_status: "running",
          job_status: "running",
          target_source_ids_count: 431,
          comments_shard_count: 1,
          comments_sharding_enabled: false,
          active_comment_jobs: 1,
          queued_comment_jobs: 0,
          completed_comment_jobs: 0,
          failed_comment_jobs: 0,
          post_progress: {
            completed_posts: 33,
            total_posts: 431,
          },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="comments" />);

    await waitFor(() => {
      expect(
        screen.getAllByText(
          "Pre-sharding run: one comments job is covering 431 targets. New launches should use sharded workers.",
        ).length,
      ).toBeGreaterThan(0);
    });
  });

  it("labels active single-post comment repairs separately from account-wide syncs", async () => {
    const runId = "comments-run-single-post-1234";
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          comments_coverage: {
            ...baseSummary.comments_coverage,
            active_run_id: runId,
            effective_status: "running",
          },
        });
      }
      if (url.includes("/posts?page=1&page_size=25&comments_only=true")) {
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      if (url.includes(`/comments/runs/${runId}/progress`)) {
        return jsonResponse({
          run_id: runId,
          platform: "instagram",
          account_handle: "bravotv",
          run_status: "running",
          job_status: "retrying",
          target_source_ids: ["DVfQnTcjsCA"],
          target_source_ids_count: 1,
          post_progress: {
            completed_posts: 0,
            total_posts: 1,
          },
          job_metadata: {
            mode: "single_post",
            target_source_ids: ["DVfQnTcjsCA"],
            target_source_ids_count: 1,
          },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="comments" />);

    expect(await screen.findByRole("button", { name: "Choose Bounded Backfill" })).toBeDisabled();
    expect(
      await screen.findByText(
        "Single-post repair for DVfQnTcjsCA: this run only updates one post and will not close the account-wide comments gap. Choose a bounded ingestion run after it finishes to review unfinished posts.",
      ),
    ).toBeInTheDocument();
  });

  it("shows a bounded ingestion hint for cancelled comments runs", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          comments_coverage: {
            ...baseSummary.comments_coverage,
            active_run_id: "comments-run-cancelled-1234",
            effective_status: "running",
          },
        });
      }
      if (url.includes("/posts?page=1&page_size=25&comments_only=true")) {
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      if (url.includes("/comments/runs/comments-run-cancelled-1234/progress")) {
        return jsonResponse({
          run_id: "comments-run-cancelled-1234",
          platform: "instagram",
          account_handle: "bravotv",
          run_status: "cancelled",
          job_status: "cancelled",
          error_message: "Stopped by operator.",
          cancellation_summary: {
            cancelled_jobs: 1,
            failed_jobs: 0,
            remaining_target_source_ids_count: 7,
            resume_recommendation: "stale_or_missing",
          },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="comments" />);

    expect(
      await screen.findByText("Stopped by operator. 7 targets remain; choose a bounded ingestion run for unfinished posts."),
    ).toBeInTheDocument();
  });

  it("does not detach and reattach a comments run when terminal progress races an active coverage summary", async () => {
    const runId = "comments-run-terminal-race-1234";
    let summaryRequests = 0;
    let progressRequests = 0;
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        summaryRequests += 1;
        return jsonResponse({
          ...baseSummary,
          comments_coverage: {
            ...baseSummary.comments_coverage,
            active_run_id: runId,
            effective_status: "running",
          },
        });
      }
      if (url.includes("/posts?page=1&page_size=25&comments_only=true")) {
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      if (url.includes(`/comments/runs/${runId}/progress`)) {
        progressRequests += 1;
        return jsonResponse({
          run_id: runId,
          platform: "instagram",
          account_handle: "bravotv",
          run_status: "cancelled",
          job_status: "cancelled",
          error_message: "Stopped by operator.",
          cancellation_summary: {
            cancelled_jobs: 1,
            failed_jobs: 0,
            remaining_target_source_ids_count: 7,
            resume_recommendation: "stale_or_missing",
          },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    const { unmount } = render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="comments" />);

    expect(
      await screen.findByText("Stopped by operator. 7 targets remain; choose a bounded ingestion run for unfinished posts."),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(summaryRequests).toBeGreaterThanOrEqual(2);
    });
    expect(progressRequests).toBe(1);
    expect(screen.getByRole("button", { name: "Choose Bounded Backfill" })).toBeDisabled();
    unmount();
  });

  it("queues a catalog-driven discussion refresh from the comments tab for TikTok", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({ ...baseSummary, platform: "tiktok" });
      }
      if (url.includes("/posts?page=1&page_size=25&comments_only=true")) {
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      if (url.includes("/catalog/backfill")) {
        expect(init?.method).toBe("POST");
        expect(init?.body).toBe(
          JSON.stringify({
            source_scope: "network",
            backfill_scope: "full_history",
            selected_tasks: ["post_details", "comments", "media"],
          }),
        );
        return jsonResponse({ run_id: "catalog-run-12345678", catalog_run_id: "catalog-run-12345678", status: "queued" });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="tiktok" handle="bravotv" activeTab="comments" />);

    expect(await screen.findByText("TikTok Discussion")).toBeInTheDocument();

    const button = await screen.findByRole("button", { name: "Refresh Details + Comments + Media" });
    fireEvent.click(button);

    await waitFor(() => {
      expect(
        mocks.fetchAdminWithAuth.mock.calls.some(([input]) =>
          String(input).includes("/api/admin/trr-api/social/profiles/tiktok/bravotv/catalog/backfill"),
        ),
      ).toBe(true);
    });
  });

  it("retries a retryable timeout once before surfacing a comments-posts failure", async () => {
    let postsCalls = 0;

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return profileSnapshotResponse(baseSummary);
      }
      if (url.includes("/summary")) {
        return jsonResponse(baseSummary);
      }
      if (url.includes("/posts?page=1&page_size=25&comments_only=true")) {
        postsCalls += 1;
        if (postsCalls === 1) {
          return jsonResponse(
            {
              error: "TRR-Backend request timed out.",
              code: "BACKEND_REQUEST_TIMEOUT",
              retryable: true,
              upstream_status: 504,
              upstream_detail_code: "REQUEST_TIMEOUT",
            },
            504,
          );
        }
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="comments" />);

    expect(await screen.findByText("Instagram Comments")).toBeInTheDocument();
    await waitFor(() => {
      expect(postsCalls).toBe(2);
    });
    expect(screen.queryByText("TRR-Backend request timed out.")).not.toBeInTheDocument();
    expect(
      screen.getByText("No posts match this count filter. Unknown counts stay unknown."),
    ).toBeInTheDocument();
  });

  it("renders one row per post and opens a post comments modal from the post link", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return profileSnapshotResponse(baseSummary);
      }
      if (url.includes("/summary")) {
        return jsonResponse(baseSummary);
      }
      if (url.includes("/posts?page=1&page_size=25&comments_only=true")) {
        return jsonResponse({
          items: [
            {
              id: "post-1",
              source_id: "DVfQnTcjsCA",
              platform: "instagram",
              account_handle: "bravotv",
              content: "Recap caption for the reunion post.",
              url: "https://www.instagram.com/p/DVfQnTcjsCA/",
              posted_at: "2026-04-09T14:30:00.000Z",
              saved_comments: 999,
              comment_counts: instagramCounts({ post_reported_count: 27, instagram_saved_count: 14, instagram_saved_top_level_count: 13, instagram_saved_reply_count: 1, facebook_count_observed_on_instagram: 0, post_minus_saved_difference: 13 }),
              facebook_crosspost: {
                comments_count: 0,
                post_url: "not a valid facebook url",
              },
              comment_breakdown: {
                reported_comments: 27,
                saved_parent_comments: 13,
                saved_child_replies: 1,
                facebook_comments: 0,
                saved_instagram_comments: 14,
                accounted_comments: 27,
                missing_comments: 13,
                capture_health: {
                  capture_rate: 0.52,
                  phase_counts: {
                    ranked: 12,
                    headload: 1,
                    child: 1,
                  },
                  cursor_param_counts: {
                    cached_comments_cursor: 1,
                    next_min_id: 1,
                  },
                  covered_comments: 1,
                  status_counts: {
                    Active: 13,
                    Filtered: 1,
                  },
                  observed_at: "2026-05-05T20:00:00.000Z",
                },
                capture_rate_trend: [
                  {
                    run_id: "run-1",
                    observed_at: "2026-05-05T20:00:00.000Z",
                    reported_comments: 27,
                    fetched_comments: 14,
                    capture_rate: 0.52,
                  },
                ],
              },
              metrics: {
                likes: 842,
                comments_count: 27,
              },
            },
          ],
          pagination: { page: 1, page_size: 25, total: 1, total_pages: 1 },
        });
      }
      if (url.includes("/comments?post_source_id=DVfQnTcjsCA&page=1&page_size=25")) {
        return jsonResponse({
          items: [
            {
              id: "comment-1",
              comment_id: "178",
              post_id: "post-1",
              post_source_id: "DVfQnTcjsCA",
              post_url: "https://www.instagram.com/p/DVfQnTcjsCA/",
              username: "andycohen",
              text: "",
              author_is_verified: true,
              author_profile_pic_url_hd: "https://cdn.example.com/andy-hd.jpg",
              likes: 22,
              is_reply: false,
              hosted_media_urls: [
                "https://cdn.example.com/comment-media-1.jpg",
                "https://cdn.example.com/comment-media-2.jpg",
              ],
              created_at: "2026-04-09T15:00:00.000Z",
              parent_comment_id: null,
              replies_count: 1,
            },
            {
              id: "comment-2",
              comment_id: "179",
              post_id: "post-1",
              post_source_id: "DVfQnTcjsCA",
              post_url: "https://www.instagram.com/p/DVfQnTcjsCA/",
              username: "replyviewer",
              text: "Reply saved under parent comment",
              likes: 2,
              is_reply: true,
              created_at: "2026-04-09T15:05:00.000Z",
              parent_comment_id: "comment-1",
              parent_comment_external_id: "178",
            },
          ],
          pagination: { page: 1, page_size: 25, total: 1, total_pages: 1 },
          facebook_crosspost: {
            comments_count: 0,
            post_url: "not a valid facebook url",
          },
          comment_breakdown: {
            reported_comments: 27,
            saved_parent_comments: 13,
            saved_child_replies: 1,
            facebook_comments: 0,
            saved_instagram_comments: 14,
            accounted_comments: 27,
            missing_comments: 13,
            capture_health: {
              capture_rate: 0.52,
              phase_counts: {
                ranked: 12,
                headload: 1,
                child: 1,
              },
              cursor_param_counts: {
                cached_comments_cursor: 1,
                next_min_id: 1,
              },
              covered_comments: 1,
              status_counts: {
                Active: 13,
                Filtered: 1,
              },
              observed_at: "2026-05-05T20:00:00.000Z",
            },
            capture_rate_trend: [
              {
                run_id: "run-1",
                observed_at: "2026-05-05T20:00:00.000Z",
                reported_comments: 27,
                fetched_comments: 14,
                capture_rate: 0.52,
              },
            ],
          },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="comments" />);

    const postLink = await screen.findByRole("link", { name: "DVfQnTcjsCA" });
    expect(postLink).toBeInTheDocument();
    expect(screen.getByText("Post comment count")).toBeInTheDocument();
    expect(screen.getAllByText(/Saved Instagram comments and replies$/).length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText(/Post count minus saved Instagram records/).length).toBeGreaterThanOrEqual(2);
    const row = postLink.closest("tr") as HTMLElement;
    expect(within(row).getByText("27")).toBeInTheDocument();
    expect(within(row).getByText("13 saved top-level comments")).toBeInTheDocument();
    expect(within(row).getByText("1 saved replies")).toBeInTheDocument();
    expect(within(row).getByText("0 Facebook comments shown on Instagram")).toBeInTheDocument();
    expect(within(row).queryByText(/Capture 52%/)).not.toBeInTheDocument();
    expect(within(row).getByText("+13")).toBeInTheDocument();
    expect(within(row).queryByText("Incomplete")).not.toBeInTheDocument();
    expect(within(row).getByText("842")).toBeInTheDocument();
    expect(screen.getByText(formatLocalDateTime("2026-04-09T14:30:00.000Z"))).toBeInTheDocument();

    fireEvent.click(postLink);

    const dialog = await screen.findByRole("dialog", { name: "Comments for DVfQnTcjsCA" });
    expect(mocks.routerReplace).toHaveBeenCalledWith(
      expect.stringContaining("post=DVfQnTcjsCA"),
      { scroll: false },
    );
    expect(within(dialog).getByText("Recap caption for the reunion post.")).toBeInTheDocument();
    expect(within(dialog).getByText("Count comparison").closest("details")).not.toHaveAttribute("open");
    expect(within(dialog).getByText("Saved Instagram comments and replies")).toBeInTheDocument();
    expect(within(dialog).getByText("Hypothetical combined count: Unknown")).toBeInTheDocument();
    expect(within(dialog).queryByText(/not captured/)).not.toBeInTheDocument();
    expect(within(dialog).getByText("1 parent threads")).toBeInTheDocument();
    expect(within(dialog).getByText("Parent-thread page 1 of 1")).toBeInTheDocument();
    expect(within(dialog).queryByText("No text")).not.toBeInTheDocument();
    expect(within(dialog).getByText("Reply saved under parent comment")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: /1 saved replies shown · Source-reported replies: 1/ })).toBeInTheDocument();
    expect(within(dialog).queryByText("2 media")).not.toBeInTheDocument();
    expect(within(dialog).getAllByRole("img", { name: "Comment media" })).toHaveLength(2);
    expect(within(dialog).getAllByRole("img", { name: "Comment media" })[0]).toHaveAttribute(
      "src",
      "https://cdn.example.com/comment-media-1.jpg",
    );
    expect(within(dialog).getByRole("link", { name: "Open comment media 2" })).toHaveAttribute(
      "href", "https://cdn.example.com/comment-media-2.jpg",
    );
    expect(within(dialog).getByRole("img", { name: "andycohen avatar" })).toHaveAttribute(
      "src", "https://cdn.example.com/andy-hd.jpg",
    );
    expect(within(dialog).getAllByRole("img", { name: "Verified account" })).toHaveLength(1);
    const mediaLink = within(dialog).getByRole("link", { name: "Open comment media 1" });
    expect(mediaLink).toHaveAttribute("href", "https://cdn.example.com/comment-media-1.jpg");
    fireEvent.mouseEnter(mediaLink, { clientX: 100, clientY: 100 });
    expect(within(dialog).getByRole("tooltip", { name: "Comment media preview" })).toBeInTheDocument();
    fireEvent.mouseOut(within(dialog).getByRole("link", { name: "Open comment media 1" }), {
      relatedTarget: document.body,
    });
    await waitFor(() => {
      expect(within(dialog).queryByRole("tooltip", { name: "Comment media preview" })).not.toBeInTheDocument();
    });
    expect(within(dialog).getByText("14 saved Instagram comments and replies")).toBeInTheDocument();
  });

  it("opens a comments modal once when a post link is double-clicked", async () => {
    let commentFetches = 0;
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return profileSnapshotResponse(baseSummary);
      }
      if (url.includes("/summary")) {
        return jsonResponse(baseSummary);
      }
      if (url.includes("/posts?page=1&page_size=25&comments_only=true")) {
        return jsonResponse({
          items: [
            {
              id: "post-1",
              source_id: "DVfQnTcjsCA",
              platform: "instagram",
              account_handle: "bravotv",
              content: "Double click caption.",
              url: "https://www.instagram.com/p/DVfQnTcjsCA/",
              posted_at: "2026-04-09T14:30:00.000Z",
              saved_comments: 1,
              metrics: { likes: 10, comments_count: 1 },
            },
          ],
          pagination: { page: 1, page_size: 25, total: 1, total_pages: 1 },
        });
      }
      if (url.includes("/comments?post_source_id=DVfQnTcjsCA&page=1&page_size=25")) {
        commentFetches += 1;
        return jsonResponse({
          items: [
            {
              id: "comment-1",
              comment_id: "178",
              post_id: "post-1",
              post_source_id: "DVfQnTcjsCA",
              username: "andycohen",
              text: "Loaded once",
              likes: 1,
              is_reply: false,
              created_at: "2026-04-09T15:00:00.000Z",
              parent_comment_id: null,
            },
          ],
          pagination: { page: 1, page_size: 25, total: 1, total_pages: 1 },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="comments" />);

    const postLink = await screen.findByRole("link", { name: "DVfQnTcjsCA" });
    fireEvent.click(postLink);
    fireEvent.click(postLink);

    const dialog = await screen.findByRole("dialog", { name: "Comments for DVfQnTcjsCA" });
    expect(within(dialog).getByText("Loaded once")).toBeInTheDocument();
    await waitFor(() => {
      expect(commentFetches).toBe(1);
    });
  });

  it("sorts comments table columns through the posts query", async () => {
    const postRequestUrls: string[] = [];

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse(baseSummary);
      }
      if (url.includes("/posts?page=") && url.includes("comments_only=true")) {
        postRequestUrls.push(url);
        return jsonResponse({
          items: [],
          pagination: { page: Number(new URL(url, window.location.origin).searchParams.get("page") ?? 1), page_size: 25, total: 50, total_pages: 2 },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="comments" />);

    await waitFor(() => {
      expect(
        postRequestUrls.some((url) => url.includes("sort_by=count_difference") && url.includes("sort_dir=desc")),
      ).toBe(true);
    });

    fireEvent.click(await screen.findByRole("button", { name: "Next" }));
    await waitFor(() => {
      expect(postRequestUrls.some((url) => url.includes("page=2"))).toBe(true);
    });

    const sortableHeaders: Array<[string, string, string]> = [
      ["Post", "post", "asc"],
      ["Created", "created", "desc"],
      ["Caption", "caption", "asc"],
      ["Post comment count", "post_reported_count", "desc"],
      ["Saved Instagram comments and replies", "instagram_saved_count", "desc"],
      ["Post count minus saved Instagram records", "count_difference", "desc"],
      ["Likes", "likes", "desc"],
    ];

    for (const [label, field, direction] of sortableHeaders) {
      const directionLabel = direction === "asc" ? "ascending" : "descending";
      fireEvent.click(screen.getByRole("button", { name: `Sort by ${label} ${directionLabel}` }));
      await waitFor(() => {
        expect(
          postRequestUrls.some(
            (url) =>
              url.includes("page=1") &&
              url.includes(`sort_by=${field}`) &&
              url.includes(`sort_dir=${direction}`),
          ),
        ).toBe(true);
      });
    }

    fireEvent.click(screen.getByRole("button", { name: "Sort by Likes ascending" }));
    await waitFor(() => {
      expect(
        postRequestUrls.some(
          (url) => url.includes("page=1") && url.includes("sort_by=likes") && url.includes("sort_dir=asc"),
        ),
      ).toBe(true);
    });
  });

  it("opens a post comments modal from the post query parameter", async () => {
    setWindowLocation("https://admin.therealityreport.com/social/instagram/bravotv/comments?post=DVfQnTcjsCA");
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse(baseSummary);
      }
      if (url.includes("/posts?page=1&page_size=25&comments_only=true")) {
        return jsonResponse({
          items: [
            {
              id: "post-1",
              source_id: "DVfQnTcjsCA",
              platform: "instagram",
              account_handle: "bravotv",
              content: "URL-selected caption.",
              url: "https://www.instagram.com/p/DVfQnTcjsCA/",
              posted_at: "2026-04-09T14:30:00.000Z",
              saved_comments: 1551,
              metrics: {
                likes: 842,
                comments_count: 2373,
              },
            },
          ],
          pagination: { page: 1, page_size: 25, total: 1, total_pages: 1 },
        });
      }
      if (url.includes("/comments?post_source_id=DVfQnTcjsCA&page=1&page_size=25")) {
        return jsonResponse({
          items: [
            {
              id: "comment-1",
              comment_id: "178",
              post_id: "post-1",
              post_source_id: "DVfQnTcjsCA",
              username: "andycohen",
              text: "Direct URL comment",
              likes: 22,
              replies_count: 1,
              is_reply: false,
              created_at: "2026-04-09T15:00:00.000Z",
              parent_comment_id: null,
              replies: [
                {
                  id: "comment-2",
                  comment_id: "179",
                  post_id: "post-1",
                  post_source_id: "DVfQnTcjsCA",
                  username: "replyviewer",
                  text: "Direct URL reply saved under parent",
                  likes: 2,
                  is_reply: true,
                  created_at: "2026-04-09T15:05:00.000Z",
                  parent_comment_id: "comment-1",
                  parent_comment_external_id: "178",
                },
              ],
            },
          ],
          pagination: { page: 1, page_size: 25, total: 2, total_pages: 1 },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="comments" />);

    const dialog = await screen.findByRole("dialog", { name: "Comments for DVfQnTcjsCA" });
    expect(within(dialog).getByText("URL-selected caption.")).toBeInTheDocument();
    const parentComment = await within(dialog).findByText("Direct URL comment");
    const replyComment = within(dialog).getByText("Direct URL reply saved under parent");
    expect(parentComment.compareDocumentPosition(replyComment) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(dialog).getByText("Unknown saved Instagram comments and replies")).toBeInTheDocument();
  });

  it("keeps the post comments modal closed after a posts refresh", async () => {
    setWindowLocation("https://admin.therealityreport.com/social/instagram/bravotv/comments?post=DVfQnTcjsCA");
    const postsRequests: string[] = [];
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse(baseSummary);
      }
      if (url.includes("/posts?page=1&page_size=25&comments_only=true")) {
        postsRequests.push(url);
        return jsonResponse({
          items: [
            {
              id: "post-1",
              source_id: "DVfQnTcjsCA",
              platform: "instagram",
              account_handle: "bravotv",
              content: "URL-selected caption.",
              url: "https://www.instagram.com/p/DVfQnTcjsCA/",
              posted_at: "2026-04-09T14:30:00.000Z",
              saved_comments: 2,
              metrics: { likes: 842, comments_count: 2 },
            },
          ],
          pagination: { page: 1, page_size: 25, total: 1, total_pages: 1 },
        });
      }
      if (url.includes("/comments?post_source_id=DVfQnTcjsCA&page=1&page_size=25")) {
        return jsonResponse({
          items: [
            {
              id: "comment-1",
              comment_id: "178",
              post_id: "post-1",
              post_source_id: "DVfQnTcjsCA",
              username: "andycohen",
              text: "Direct URL comment",
              likes: 22,
              is_reply: false,
              created_at: "2026-04-09T15:00:00.000Z",
              parent_comment_id: null,
            },
          ],
          pagination: { page: 1, page_size: 25, total: 1, total_pages: 1 },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="comments" />);

    const dialog = await screen.findByRole("dialog", { name: "Comments for DVfQnTcjsCA" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Comments for DVfQnTcjsCA" })).not.toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Sort by Likes descending" }));
    await waitFor(() => {
      expect(postsRequests.some((url) => url.includes("sort_by=likes"))).toBe(true);
    });
    expect(screen.queryByRole("dialog", { name: "Comments for DVfQnTcjsCA" })).not.toBeInTheDocument();
  });

  it("filters reported positive, zero, unknown, and known count differences through the posts query", async () => {
    const urls: string[] = [];
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) return profileSnapshotResponse(baseSummary);
      if (url.includes("/summary")) return jsonResponse(baseSummary);
      if (url.includes("/posts?page=")) {
        urls.push(url);
        return jsonResponse({ items: [], pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 } });
      }
      throw new Error(`Unhandled request: ${url}`);
    });
    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="comments" />);
    for (const [label, filter] of [["Reported positive", "reported_positive"], ["Reported zero", "reported_zero"], ["Reported unknown", "reported_unknown"], ["Count difference", "count_difference"]]) {
      fireEvent.click(await screen.findByRole("button", { name: new RegExp(`^${label}`) }));
      await waitFor(() => expect(urls.some(url => url.includes(`comment_filter=${filter}`))).toBe(true));
    }
  });

  it("sources comments panel `Available Posts` from saved-post inventory, not the commentable subset", async () => {
    // P0-1 regression lock: before the fix, `Available Posts` was wired to
    // `comments_coverage.available_posts` (the smaller commentable subset), so it
    // showed ~1,099 for an account with 16,200 saved posts. The headline figure must
    // match the saved-post total shown by the Posts card (`live_catalog_total_posts`
    // with `catalog_total_posts` fallback). `Commentable now` stays on the smaller
    // `coverage.eligible_posts` value.
    const divergentSummary = {
      ...baseSummary,
      total_posts: 16737,
      live_total_posts: 16737,
      catalog_total_posts: 16200,
      live_catalog_total_posts: 16200,
      comments_coverage: {
        ...baseSummary.comments_coverage,
        available_posts: 1099, // stale backend field — UI must ignore
        eligible_posts: 1099,
      },
    };
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse(divergentSummary);
      }
      if (url.includes("/posts?page=1&page_size=25&comments_only=true")) {
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="comments" />);

    expect(await screen.findByText("Available Posts")).toBeInTheDocument();
    // Saved-post total (16,200), NOT coverage.available_posts (1,099).
    expect(screen.getByText("16,200")).toBeInTheDocument();
    // The reported-positive count uses the canonical count summary.
    expect(screen.getByText("Posts with reported comments: 1")).toBeInTheDocument();
  });

  it("falls back to catalog_total_posts when live_catalog_total_posts is absent", async () => {
    // P0-1 fallback path: `live_catalog_total_posts` is the preferred source; when the
    // live counter is missing, the component must fall back to `catalog_total_posts`.
    const fallbackSummary = {
      ...baseSummary,
      total_posts: 16737,
      live_total_posts: 16737,
      catalog_total_posts: 16200,
      live_catalog_total_posts: undefined,
      comments_coverage: {
        ...baseSummary.comments_coverage,
        available_posts: 1099,
        eligible_posts: 1099,
      },
    };
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse(fallbackSummary);
      }
      if (url.includes("/posts?page=1&page_size=25&comments_only=true")) {
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="comments" />);

    expect(await screen.findByText("Available Posts")).toBeInTheDocument();
    expect(screen.getByText("16,200")).toBeInTheDocument();
    expect(screen.getByText("Posts with reported comments: 1")).toBeInTheDocument();
  });

  it("shows the historical run status separately from saved data", async () => {
    const summary = {
      ...baseSummary,
      comments_coverage: {
        ...baseSummary.comments_coverage,
        last_comments_run_status: "failed",
        effective_status: "needs_refresh",
        effective_label: "Needs refresh",
        historical_failure: true,
        last_attempt_status: "failed",
        last_attempt_at: "2026-04-21T23:50:01.000Z",
      },
      comments_saved_summary: {
        ...baseSummary.comments_saved_summary,
        saved_comments: 9912,
        retrieved_comments: 106098,
        saved_comment_posts: 427,
        retrieved_comment_posts: 427,
      },
    };

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse(summary);
      }
      if (url.includes("/posts?page=1&page_size=25&comments_only=true")) {
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="thetraitorsus" activeTab="comments" />);

    expect(await screen.findByText("Failed")).toBeInTheDocument();
    expect(screen.getByText(/Last attempt failed at/i)).toBeInTheDocument();
    expect(screen.getByText("Run status")).toBeInTheDocument();
  });

  it("renders saved comment rows separately from a failed last run", async () => {
    const summary = {
      ...baseSummary,
      comments_coverage: {
        ...baseSummary.comments_coverage,
        last_comments_run_status: "failed",
        effective_status: "needs_refresh",
        effective_label: "Needs refresh",
        historical_failure: true,
        last_attempt_status: "failed",
        last_attempt_at: "2026-04-21T23:51:18.000Z",
      },
    };

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse(summary);
      }
      if (url.includes("/posts?page=1&page_size=25&comments_only=true")) {
        return jsonResponse({
          items: [
            {
              id: "post-1",
              source_id: "ABC123",
              posted_at: "2026-04-20T16:01:54.000Z",
              title: "",
              content: "Reunion night",
              excerpt: "",
              url: "https://www.instagram.com/p/ABC123/",
              metrics: { likes: 120, comments: 14, views: 0 },
              saved_comments: 9,
              match_mode: "owner",
              source_surface: "materialized",
            },
          ],
          pagination: { page: 1, page_size: 25, total: 1, total_pages: 1 },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="comments" />);

    expect(await screen.findByText("Failed")).toBeInTheDocument();
    expect(screen.getByText(/Last attempt failed at/i)).toBeInTheDocument();
    expect(await screen.findByRole("link", { name: "ABC123" })).toHaveAttribute(
      "href",
      "https://www.instagram.com/p/ABC123/",
    );
    expect(await screen.findByText("Reunion night")).toBeInTheDocument();
    expect(screen.queryByText(/list index out of range/i)).not.toBeInTheDocument();
  });

  it("shows actionable copy when the comments worker lane is offline", async () => {
    // P2-7: When the backend returns 503 with detail.code=SOCIAL_WORKER_UNAVAILABLE,
    // the admin proxy extracts it as `upstream_detail_code`. The UI must surface
    // a specific message with the launch command, not a generic 503.
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse(baseSummary);
      }
      if (url.includes("/posts?page=1&page_size=25&comments_only=true")) {
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      if (url.includes("/comments/scrape") && init?.method === "POST") {
        return jsonResponse(
          {
            error: "No healthy instagram_comments_scrapling social ingest workers are reporting heartbeats.",
            code: "UPSTREAM_ERROR",
            upstream_status: 503,
            upstream_detail_code: "SOCIAL_WORKER_UNAVAILABLE",
          },
          503,
        );
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="comments" />);

    const button = await screen.findByRole("button", { name: "Preview Count-difference targets" });
    fireEvent.click(button);

    await waitFor(() => {
      // The component's readErrorMessage surfaces the actionable runbook pointer.
      expect(screen.getByText(/No Instagram comments worker is online/i)).toBeInTheDocument();
    });
  });

  it("shows Modal-specific guidance when comments scrape requires Modal dispatch", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse(baseSummary);
      }
      if (url.includes("/posts?page=1&page_size=25&comments_only=true")) {
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      if (url.includes("/comments/scrape") && init?.method === "POST") {
        return jsonResponse(
          {
            error: "Modal social dispatch is required for Instagram comments scraping.",
            code: "UPSTREAM_ERROR",
            upstream_status: 503,
            upstream_detail_code: "SOCIAL_MODAL_EXECUTOR_REQUIRED",
            upstream_detail: {
              required_execution_backend: "modal",
            },
          },
          503,
        );
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="comments" />);

    const button = await screen.findByRole("button", { name: "Preview Count-difference targets" });
    fireEvent.click(button);

    await waitFor(() => {
      expect(screen.getByText(/configured for Modal-backed execution/i)).toBeInTheDocument();
    });
  });

  it("routes the legacy posts tab to catalog actions for Instagram accounts", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse(baseSummary);
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse({
          items: [
            {
              id: "catalog-post-1",
              source_id: "C123",
              platform: "instagram",
              account_handle: "bravotv",
              title: "Bravo post",
              content: "Caption text.",
              url: "https://www.instagram.com/p/C123/",
              posted_at: "2026-03-22T12:00:00Z",
              thumbnail_url: "https://images.example/bravo.jpg",
              media_urls: ["https://images.example/bravo.jpg"],
              post_format: "carousel",
              show_name: "The Real Housewives of Beverly Hills",
              season_number: 14,
              match_mode: "owner",
              source_surface: "catalog",
              metrics: {
                engagement: 1250,
                views: 9000,
                comments_count: 42,
              },
            },
          ],
          pagination: {
            page: 1,
            page_size: 25,
            total: 1,
            total_pages: 1,
          },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="posts" />);

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Catalog" })).toBeInTheDocument();
    });

    expect(screen.getByRole("button", { name: "Backfill Posts" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Sync Comments" })).not.toBeInTheDocument();
    expect(await screen.findByTestId("catalog-post-gallery")).toBeInTheDocument();
    expect(screen.getByTestId("catalog-post-thumbnail")).toHaveClass("aspect-[3/4]");
    expect(screen.getByRole("img", { name: "Bravo post" })).toBeInTheDocument();
  });

  it("surfaces comments scrape worker errors on the comments tab", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse(baseSummary);
      }
      if (url.includes("/posts?page=1&page_size=25&comments_only=true")) {
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      if (url.includes("/comments/scrape")) {
        return jsonResponse({ detail: "Instagram comments worker unavailable" }, 503);
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="comments" />);

    const button = await screen.findByRole("button", { name: "Preview Count-difference targets" });
    fireEvent.click(button);

    await waitFor(() => {
      expect(screen.getByText("Instagram comments worker unavailable")).toBeInTheDocument();
    });
  });

  it("surfaces classified comments read-path errors instead of collapsing to the generic fallback", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse(baseSummary);
      }
      if (url.includes("/posts?page=1&page_size=25&comments_only=true")) {
        return jsonResponse(
          {
            error: "Database service unavailable: runtime DB configuration is incomplete. Set TRR_DB_DIRECT_URL, TRR_DB_SESSION_URL, TRR_DB_URL, or optional TRR_DB_FALLBACK_URL.",
            code: "UPSTREAM_ERROR",
            upstream_status: 503,
            upstream_detail_code: "DATABASE_SERVICE_UNAVAILABLE",
          },
          503,
        );
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="comments" />);

    await waitFor(() => {
      expect(
        screen.getByText(/runtime DB configuration is incomplete/i),
      ).toBeInTheDocument();
    });
    expect(screen.queryByText("Failed to load Instagram comments")).not.toBeInTheDocument();
  });

  it("renders the SocialBlade dashboard and refreshes through the account proxy", async () => {
    let refreshResolver: ((value: Response) => void) | null = null;
    mocks.fetchAdminWithAuth.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return Promise.resolve(jsonResponse(baseSummary));
      }
      if (url.includes("/socialblade/refresh")) {
        return new Promise<Response>((resolve) => {
          refreshResolver = resolve;
        });
      }
      if (url.includes("/socialblade")) {
        return Promise.resolve(jsonResponse(baseSocialBladeResponse));
      }
      throw new Error(`Unhandled request: ${url} (${init?.method ?? "GET"})`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="socialblade" />);

    await waitFor(() => {
      expect(screen.getByText("Followers Growth")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTitle("Re-scrape SocialBlade data. Historical totals older than one day are preserved."));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Refreshing..." })).toBeInTheDocument();
    });

    expect(
      mocks.fetchAdminWithAuth.mock.calls.some(([input]) =>
        String(input).includes("/api/admin/trr-api/social/profiles/instagram/bravotv/socialblade/refresh"),
      ),
    ).toBe(true);

    await act(async () => {
      refreshResolver?.(jsonResponse({ ...baseSocialBladeResponse, refresh_status: "refreshed" }));
    });

    await waitFor(() => {
      expect(screen.getByText("SocialBlade data refreshed.")).toBeInTheDocument();
    });
  });

  it("renders SocialBlade chart and table rows chronologically when the response order is reversed", async () => {
    mocks.fetchAdminWithAuth.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return Promise.resolve(jsonResponse(baseSummary));
      }
      if (url.includes("/socialblade")) {
        return Promise.resolve(
          jsonResponse({
            ...baseSocialBladeResponse,
            daily_channel_metrics_60day: {
              ...baseSocialBladeResponse.daily_channel_metrics_60day,
              data: [
                { Date: "2026-04-08", "Followers Total": "1000" },
                { Date: "2026-04-07", "Followers Total": "990" },
              ],
            },
            daily_total_followers_chart: {
              ...baseSocialBladeResponse.daily_total_followers_chart,
              data: [
                { date: "2026-04-08", followers: 1000 },
                { date: "2026-04-07", followers: 990 },
              ],
            },
          }),
        );
      }
      throw new Error(`Unhandled request: ${url} (${init?.method ?? "GET"})`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="socialblade" />);

    await waitFor(() => {
      expect(screen.getByText("Followers Growth")).toBeInTheDocument();
    });

    expect(screen.getByText("+10")).toBeInTheDocument();
    const rows = Array.from(document.querySelectorAll("tbody tr"));
    expect(rows[0]?.textContent).toContain("2026-04-07");
    expect(rows[1]?.textContent).toContain("2026-04-08");
  });

  it("preserves the active source scope across SocialBlade refresh and following pagination", async () => {
    const refreshBodies: unknown[] = [];
    const relationshipUrls: string[] = [];
    const scopedSummary = {
      ...baseSummary,
      source_status: [{ source_scope: "creator" }],
    };

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse(scopedSummary);
      }
      if (url.includes("/socialblade/refresh")) {
        refreshBodies.push(JSON.parse(String(init?.body ?? "{}")));
        return jsonResponse({ ...baseSocialBladeResponse, refresh_status: "refreshed" });
      }
      if (url.includes("/relationships")) {
        relationshipUrls.push(url);
        const searchParams = new URL(url, "http://localhost").searchParams;
        const page = Number(searchParams.get("page") ?? "1");
        return jsonResponse({
          owner: { username: "bravotv" },
          relationship_type: "following",
          items: [
            {
              id: `relationship-${page}`,
              relationship_type: "following",
              user: {
                username: page === 1 ? "first_creator" : "second_creator",
                full_name: page === 1 ? "First Creator" : "Second Creator",
              },
            },
          ],
          pagination: {
            page,
            page_size: Number(searchParams.get("page_size") ?? "100"),
            total: 2,
            total_pages: 2,
          },
        });
      }
      if (url.includes("/socialblade")) {
        return jsonResponse(baseSocialBladeResponse);
      }
      throw new Error(`Unhandled request: ${url} (${init?.method ?? "GET"})`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="socialblade" />);

    await waitFor(() => {
      expect(screen.getByText("Followers Growth")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTitle("Re-scrape SocialBlade data. Historical totals older than one day are preserved."));

    await waitFor(() => {
      expect(refreshBodies).toContainEqual({ force: false, source_scope: "creator" });
    });

    fireEvent.click(screen.getByRole("button", { name: "Open following list" }));

    await waitFor(() => {
      expect(screen.getByText("@first_creator")).toBeInTheDocument();
    });
    expect(new URL(relationshipUrls[0], "http://localhost").searchParams.toString()).toBe(
      "type=following&source_scope=creator&page=1&page_size=100",
    );

    fireEvent.click(screen.getByRole("button", { name: "Load next following page" }));

    await waitFor(() => {
      expect(screen.getByText("@second_creator")).toBeInTheDocument();
    });
    expect(new URL(relationshipUrls[1], "http://localhost").searchParams.toString()).toBe(
      "type=following&source_scope=creator&page=2&page_size=100",
    );
  });

  it("does not offer another following page when fallback pagination has no continuation signal", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse(baseSummary);
      }
      if (url.includes("/relationships")) {
        const searchParams = new URL(url, "http://localhost").searchParams;
        return jsonResponse({
          owner: { username: "bravotv" },
          relationship_type: "following",
          items: Array.from({ length: 100 }, (_, index) => ({
            id: `relationship-${index + 1}`,
            relationship_type: "following",
            user: {
              username: `fallback_${index + 1}`,
              full_name: `Fallback ${index + 1}`,
            },
          })),
          pagination: {
            page: Number(searchParams.get("page") ?? "1"),
            page_size: Number(searchParams.get("page_size") ?? "100"),
          },
        });
      }
      if (url.includes("/socialblade")) {
        return jsonResponse(baseSocialBladeResponse);
      }
      throw new Error(`Unhandled request: ${url} (${init?.method ?? "GET"})`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="socialblade" />);

    await waitFor(() => {
      expect(screen.getByText("Followers Growth")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Open following list" }));

    await waitFor(() => {
      expect(screen.getByText("@fallback_1")).toBeInTheDocument();
    });
    expect(screen.queryByRole("button", { name: "Load next following page" })).not.toBeInTheDocument();
  });

  it("surfaces SocialBlade refresh errors on the account tab", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse(baseSummary);
      }
      if (url.includes("/socialblade/refresh")) {
        return jsonResponse({ detail: "SocialBlade challenge blocked the refresh" }, 502);
      }
      if (url.includes("/socialblade")) {
        return jsonResponse(baseSocialBladeResponse);
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="socialblade" />);

    await waitFor(() => {
      expect(screen.getByText("Followers Growth")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTitle("Re-scrape SocialBlade data. Historical totals older than one day are preserved."));

    await waitFor(() => {
      expect(screen.getByText(/Refresh failed:/)).toBeInTheDocument();
      expect(screen.getByText(/SocialBlade challenge blocked the refresh/)).toBeInTheDocument();
    });
  });

  it("does not fan out secondary reads while the summary is saturated", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse(
          {
            error: "Local TRR-Backend is saturated. Showing last successful data while retrying.",
            code: "BACKEND_SATURATED",
            retryable: true,
            retry_after_seconds: 2,
            upstream_status: 500,
            upstream_detail: {
              code: "DATABASE_SERVICE_UNAVAILABLE",
              reason: "session_pool_capacity",
              message:
                "Database service unavailable: Supabase session-pool capacity is saturated. Reduce local DB concurrency or use the explicit local fallback lane.",
            },
          },
          503,
        );
      }
      throw new Error(`Unexpected request during summary saturation: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="hashtags" />);

    await waitFor(() => {
      expect(screen.getByText(/backend is saturated/i)).toBeInTheDocument();
    });

    expect(
      mocks.fetchAdminWithAuth.mock.calls.some(([input]) => String(input).includes("/catalog/freshness")),
    ).toBe(false);
    expect(
      mocks.fetchAdminWithAuth.mock.calls.some(([input]) => String(input).includes("/catalog/gap-analysis")),
    ).toBe(false);
  });

  it("shows the timeout-specific summary banner when the dashboard snapshot times out", async () => {
    let liveSummaryCalls = 0;
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return jsonResponse(
          {
            error: "TRR-Backend request timed out.",
            code: "BACKEND_REQUEST_TIMEOUT",
            retryable: true,
            upstream_status: 504,
            upstream_detail_code: "REQUEST_TIMEOUT",
          },
          504,
        );
      }
      if (url.includes("/summary")) {
        liveSummaryCalls += 1;
        return jsonResponse({
          ...baseSummary,
          account_handle: "bravodailydish",
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravodailydish" activeTab="stats" />);

    await waitFor(() => {
      expect(
        screen.getByText("Account summary temporarily unavailable. Saved profile totals may be stale until the summary reloads."),
      ).toBeInTheDocument();
    });

    expect(liveSummaryCalls).toBe(0);
    expect(screen.queryByText("12 / 12")).not.toBeInTheDocument();
  });

  it("shows the timeout-specific summary banner when the first-paint lite summary times out", async () => {
    let liveSummaryCalls = 0;

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        liveSummaryCalls += 1;
        return jsonResponse(
          {
            error: "TRR-Backend request timed out.",
            code: "BACKEND_REQUEST_TIMEOUT",
            retryable: true,
            upstream_status: 504,
            upstream_detail_code: "REQUEST_TIMEOUT",
          },
          504,
        );
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravodailydish" activeTab="stats" />);

    await waitFor(() => {
      expect(
        screen.getByText("Account summary temporarily unavailable. Saved profile totals may be stale until the summary reloads."),
      ).toBeInTheDocument();
    });

    expect(liveSummaryCalls).toBe(1);
    expect(screen.queryByText("12 / 12")).not.toBeInTheDocument();
  });

  it("shows a timeout-specific summary banner when the lite summary fallback also times out", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return jsonResponse(
          {
            error: "TRR-Backend request timed out.",
            code: "BACKEND_REQUEST_TIMEOUT",
            retryable: true,
            upstream_status: 504,
            upstream_detail_code: "REQUEST_TIMEOUT",
          },
          504,
        );
      }
      if (url.includes("/summary")) {
        return jsonResponse(
          {
            error: "Could not reach TRR-Backend. Confirm TRR-Backend is running and TRR_API_URL is correct.",
            code: "BACKEND_REQUEST_TIMEOUT",
            retryable: true,
            upstream_status: 504,
            upstream_detail_code: "REQUEST_TIMEOUT",
          },
          504,
        );
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravodailydish" activeTab="stats" />);

    await waitFor(() => {
      expect(
        screen.getByText("Account summary temporarily unavailable. Saved profile totals may be stale until the summary reloads."),
      ).toBeInTheDocument();
    });
    expect(
      screen.queryByText("Could not reach TRR-Backend. Confirm TRR-Backend is running and TRR_API_URL is correct."),
    ).not.toBeInTheDocument();
  });

  it("keeps the primary summary usable when a secondary stats panel times out", async () => {
    const requestUrls: string[] = [];
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      requestUrls.push(url);
      if (url.includes("/snapshot")) {
        return profileSnapshotResponse({
          ...baseSummary,
          top_hashtags: [],
        });
      }
      if (url.includes("/live-profile-total")) {
        return jsonResponse({
          platform: "instagram",
          account_handle: "bravotv",
          profile_url: "https://www.instagram.com/bravotv/",
          live_total_posts_current: 12,
        });
      }
      if (url.includes("/hashtags")) {
        return jsonResponse(
          {
            error: "TRR-Backend request timed out.",
            code: "BACKEND_REQUEST_TIMEOUT",
            retryable: true,
            upstream_status: 504,
            upstream_detail_code: "REQUEST_TIMEOUT",
          },
          504,
        );
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="stats" />);

    expect(await screen.findByText("Saved Instagram comments and replies")).toBeInTheDocument();
    expect(screen.getByText("429 known subtotal · 2 posts known · 1 posts unknown")).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByText("Hashtag load timed out before completion. Retry when needed.")).toBeInTheDocument();
    });
    expect(screen.queryByText("TRR-Backend request timed out.")).not.toBeInTheDocument();
    expect(requestUrls.some((url) => url.includes("/hashtags"))).toBe(true);
  });

  it("renders an empty account shell when the dashboard responds without summary data", async () => {
    let liveSummaryCalls = 0;
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: null,
          catalog_run_progress: null,
          generated_at: "2026-04-21T04:16:03.571Z",
        });
      }
      if (url.includes("/summary")) {
        liveSummaryCalls += 1;
        return jsonResponse({
          ...baseSummary,
          account_handle: "bravodailydish",
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravodailydish" activeTab="stats" />);

    await waitFor(() => {
      expect(screen.getByText("No saved posts yet for @bravodailydish.")).toBeInTheDocument();
    });

    expect(liveSummaryCalls).toBe(0);
    expect(screen.getByText("Saved Posts", { selector: "p" }).parentElement?.textContent?.replace(/\s+/g, " ").trim()).toContain(
      "0 / 0",
    );
    expect(screen.queryByText("Loading account summary…")).not.toBeInTheDocument();
  });

  it("does not render fake zero-value hero stats while the first summary request is still pending", async () => {
    let resolveSummary: ((value: Response) => void) | null = null;
    mocks.fetchAdminWithAuth.mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        throw new Error(`Unhandled request: ${url}`);
      }
      if (url.includes("/summary")) {
        return new Promise<Response>((resolve) => {
          resolveSummary = resolve;
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravodailydish" activeTab="stats" />);

    await waitFor(() => {
      expect(screen.getAllByText("Loading…").length).toBeGreaterThan(0);
    });

    expect(screen.queryByText("0 / 0")).not.toBeInTheDocument();
    expect(screen.queryByText("Never")).not.toBeInTheDocument();

    await act(async () => {
      resolveSummary?.(
        jsonResponse({
          ...baseSummary,
          account_handle: "bravodailydish",
        }),
      );
    });

    await waitFor(() => {
      expect(screen.getByText("12 / 12")).toBeInTheDocument();
    });
  });

  it("renders collaborator-backed Instagram catalog posts without requiring a new run", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          account_handle: "bravodailydish",
          total_posts: 1,
          catalog_total_posts: 1,
          live_catalog_total_posts: 1,
          top_collaborators: [
            {
              handle: "bravo",
              usage_count: 1,
              post_count: 1,
              shows: [],
            },
          ],
        });
      }
      if (url.includes("/posts?page=1&page_size=25")) {
        return jsonResponse({
          items: [
            {
              id: "catalog-post-1",
              source_id: "C123",
              platform: "instagram",
              account_handle: "bravodailydish",
              title: "Bravo Daily Dish x Bravo",
              content: "Collaborator post already in the catalog.",
              url: "https://www.instagram.com/p/C123/",
              posted_at: "2026-03-22T12:00:00Z",
              show_name: "The Real Housewives of Beverly Hills",
              season_number: 14,
              match_mode: "collaborator",
              source_surface: "catalog",
              metrics: {
                engagement: 1250,
                views: 9000,
                comments_count: 42,
              },
            },
          ],
          pagination: {
            page: 1,
            page_size: 25,
            total: 1,
            total_pages: 1,
          },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravodailydish" activeTab="posts" />);

    await waitFor(() => {
      expect(screen.getByText("Bravo Daily Dish x Bravo")).toBeInTheDocument();
    });

    expect(screen.getByText("Collaborator post already in the catalog.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open post" })).toHaveAttribute(
      "href",
      "https://www.instagram.com/p/C123/",
    );
  });

  it.each([
    { startMonth: "2026-05", endMonth: "2026-07", dateStart: "2026-05-01T00:00:00.000Z", dateEnd: "2026-07-31T23:59:59.999Z" },
    { startMonth: "2026-01", endMonth: "2026-12", dateStart: "2026-01-01T00:00:00.000Z", dateEnd: "2026-12-31T23:59:59.999Z" },
  ])("preserves month boundaries in bounded v2 payloads ($startMonth to $endMonth)", async ({ startMonth, endMonth, dateStart, dateEnd }) => {
    let backfillBody: Record<string, unknown> | null = null;

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const ingestionRead = boundedIngestionRead(url);
      if (ingestionRead) return ingestionRead;
      if (url.includes("/summary")) {
        return jsonResponse(baseSummary);
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("instagram"));
      }
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: baseSummary,
          catalog_run_progress: null,
          generated_at: "2026-07-08T12:00:00.000Z",
        });
      }
      if (url.endsWith("/instagram-ingestion/bravotv/runs")) {
        expect(init?.method).toBe("POST");
        backfillBody = typeof init?.body === "string" ? JSON.parse(init.body) : {};
        return jsonResponse({
          run_id: "catalog-run-reused-comments",
          status: "queued", state: "running", engine: "dbos", workflow_version: "v1", generation: 1,
          catalog_run_id: "catalog-run-reused-comments",
          comments_run_id: "comments-run-existing",
          comments_reused_existing_run: true,
          attached_followups: {
            comments: {
              run_id: "comments-run-existing",
              status: "running",
              state: "running",
              source: "reused_run",
            },
          },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Backfill Posts" })).toBeEnabled();
    });

    fireEvent.click(screen.getByRole("button", { name: "Backfill Posts" }));
    expect(await screen.findByText("Choose what this backfill should run")).toBeInTheDocument();

    fireEvent.input(screen.getByLabelText("Instagram backfill start month"), { target: { value: startMonth } });
    fireEvent.input(screen.getByLabelText("Instagram backfill end month"), { target: { value: endMonth } });

    fireEvent.click(screen.getByRole("button", { name: "Start Backfill" }));

    await waitFor(() => {
      expect(backfillBody).toMatchObject({
        backfill_scope: "bounded_window",
        date_start: dateStart,
        date_end: new Date(Date.parse(dateEnd) + 1).toISOString(),
      });
    });
    expect(mocks.fetchAdminWithAuth.mock.calls.some(([input]) => String(input).includes("/catalog/backfill"))).toBe(false);
  });

  it("queues a TikTok full-history catalog backfill with all selected tasks from one click", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          platform: "tiktok",
          account_handle: "bravotv",
          profile_url: "https://www.tiktok.com/@bravotv",
        });
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("tiktok"));
      }
      if (url.includes("/catalog/backfill")) {
        expect(init?.method).toBe("POST");
        expect(init?.body).toBe(
          JSON.stringify({
            source_scope: "network",
            backfill_scope: "full_history",
            selected_tasks: [...TIKTOK_BACKFILL_DEFAULT_TASKS],
          }),
        );
        return jsonResponse({
          run_id: "catalog-run-tiktok-12345678",
          status: "queued",
          catalog_run_id: "catalog-run-tiktok-12345678",
          selected_tasks: [...TIKTOK_BACKFILL_DEFAULT_TASKS],
          effective_selected_tasks: [...TIKTOK_BACKFILL_DEFAULT_TASKS],
          comments_run_id: null,
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="tiktok" handle="bravotv" activeTab="catalog" />);

    const button = await screen.findByRole("button", { name: "Backfill Posts" });
    fireEvent.click(button);

    await waitFor(() => {
      expect(screen.getByText("TikTok backfill queued for Post Details, Media. Catalog catalog-.")).toBeInTheDocument();
    });
  });

  it("starts TikTok backfill through Modal even when local cookies are unhealthy", async () => {
    const unhealthyCookieHealth = {
      platform: "tiktok",
      required: true,
      healthy: false,
      reason: "expired",
      refresh_supported: true,
      refresh_available: true,
      refresh_action: "cookie_refresh",
      refresh_label: "Refresh Cookies",
      source_kind: "default_file",
    };

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          platform: "tiktok",
          account_handle: "bravotv",
          profile_url: "https://www.tiktok.com/@bravotv",
        });
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(unhealthyCookieHealth);
      }
      if (url.includes("/cookies/refresh")) {
        throw new Error("TikTok backfill should not refresh local cookies before Modal launch");
      }
      if (url.includes("/catalog/backfill")) {
        expect(init?.method).toBe("POST");
        expect(init?.body).toBe(
          JSON.stringify({
            source_scope: "network",
            backfill_scope: "full_history",
            selected_tasks: [...TIKTOK_BACKFILL_DEFAULT_TASKS],
          }),
        );
        return jsonResponse({
          run_id: "catalog-run-tiktok-auto-repair",
          status: "queued",
          catalog_run_id: "catalog-run-tiktok-auto-repair",
          selected_tasks: [...TIKTOK_BACKFILL_DEFAULT_TASKS],
          effective_selected_tasks: [...TIKTOK_BACKFILL_DEFAULT_TASKS],
          comments_run_id: null,
        });
      }
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: {
            ...baseSummary,
            platform: "tiktok",
            account_handle: "bravotv",
            profile_url: "https://www.tiktok.com/@bravotv",
          },
          catalog_run_progress: null,
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="tiktok" handle="bravotv" activeTab="catalog" />);

    fireEvent.click(await screen.findByRole("button", { name: "Backfill Posts" }));

    await waitFor(() => {
      expect(screen.getByText("TikTok backfill queued for Post Details, Media. Catalog catalog-.")).toBeInTheDocument();
    });
  });

  it("starts Threads backfill without cookie preflight", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      expect(url).not.toContain("/cookies/health");
      expect(url).not.toContain("/cookies/refresh");
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          platform: "threads",
          account_handle: "bravotv",
          profile_url: "https://www.threads.com/@bravotv",
        });
      }
      if (url.includes("/catalog/backfill")) {
        expect(init?.method).toBe("POST");
        expect(init?.body).toBe(JSON.stringify({ source_scope: "network", backfill_scope: "full_history" }));
        return jsonResponse({
          run_id: "catalog-run-threads-public",
          status: "queued",
          catalog_run_id: "catalog-run-threads-public",
        });
      }
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: {
            ...baseSummary,
            platform: "threads",
            account_handle: "bravotv",
            profile_url: "https://www.threads.com/@bravotv",
          },
          catalog_run_progress: null,
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="threads" handle="bravotv" activeTab="catalog" />);

    fireEvent.click(await screen.findByRole("button", { name: "Backfill Posts" }));

    await waitFor(() => {
      expect(screen.getByText("Post backfill queued (catalog-).")).toBeInTheDocument();
    });
  });

  it("preserves deselection in the Instagram backfill dialog and launch copy", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const ingestionRead = boundedIngestionRead(url);
      if (ingestionRead) return ingestionRead;
      if (url.includes("/summary")) {
        return jsonResponse(baseSummary);
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("instagram"));
      }
      if (url.endsWith("/instagram-ingestion/bravotv/runs")) {
        expect(init?.method).toBe("POST");
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
        expect(body).toMatchObject({ action: "backfill", source_scope: "network", backfill_scope: "bounded_window", selected_tasks: ["media"] });

        return jsonResponse({
          run_id: "catalog-run-abcdef12",
          status: "queued", state: "running", engine: "dbos", workflow_version: "v1", generation: 1,
          selected_tasks: body.selected_tasks,
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Backfill Posts" })).toBeEnabled();
    });

    fireEvent.click(screen.getByRole("button", { name: "Backfill Posts" }));

    const checkboxes = screen.getAllByRole("checkbox");
    expect(checkboxes[0]).not.toBeChecked();
    expect(checkboxes[1]).toBeChecked();
    expect(checkboxes[2]).toBeChecked();
    fireEvent.click(checkboxes[1]);
    expect(screen.getByText(/Selected: .* · Media/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Start Backfill" }));

    await waitFor(() => {
      expect(mocks.fetchAdminWithAuth.mock.calls.some(([input, init]) => String(input).endsWith("/instagram-ingestion/bravotv/runs") && init?.method === "POST")).toBe(true);
      expect(mocks.fetchAdminWithAuth.mock.calls.some(([input]) => String(input).includes("/catalog/backfill"))).toBe(false);
    });
  });

  it("renders deferred attached lanes on recent Instagram catalog runs", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          catalog_recent_runs: [
            {
              run_id: "catalog-run-deferred-1",
              status: "running",
              created_at: "2026-04-21T12:00:00Z",
              launch_group_id: "launch-group-deferred-1",
              launch_state: "ready",
              selected_tasks: ["post_details", "comments", "media"],
              effective_selected_tasks: ["post_details", "comments", "media"],
              attached_followups: {
                comments: {
                  run_id: null,
                  state: "pending",
                  status: "pending",
                  source: "deferred_after_catalog",
                },
                media: {
                  attachment_id: "media-launch-group-deferred-1",
                  state: "pending",
                  status: "queued",
                  source: "catalog_media_mirror",
                  enqueued_job_ids: [],
                  enqueued_job_count: 0,
                },
              },
            },
            {
              run_id: "catalog-run-invalid-finished-1",
              status: "failed",
              created_at: "2026-04-28T21:37:32Z",
              started_at: "2026-04-28T23:38:38Z",
              completed_at: "2026-04-28T21:38:35Z",
              launch_group_id: "launch-group-invalid-finished-1",
              launch_state: "failed",
              selected_tasks: ["post_details", "comments", "media"],
              effective_selected_tasks: ["post_details", "comments", "media"],
              error_message: "stale_heartbeat_timeout: no heartbeat for >= 300 seconds",
            },
          ],
        });
      }
      if (url.includes("/catalog/runs/catalog-run-deferred-1/progress")) {
        return jsonResponse({
          run_id: "catalog-run-deferred-1",
          run_status: "running",
          source_scope: "network",
          stages: {},
          per_handle: [],
          recent_log: [],
          alerts: [],
          summary: {
            total_jobs: 1,
            completed_jobs: 0,
            failed_jobs: 0,
            active_jobs: 1,
            items_found_total: 0,
          },
        });
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("instagram"));
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    const progressHeading = await screen.findByText("Worker and Lane Details");
    const progressSection = progressHeading.closest("section");
    expect(progressSection).not.toBeNull();
    const progress = within(progressSection as HTMLElement);
    expect(progress.getByText("Deferred")).toBeInTheDocument();
    expect(progress.getByText("Waiting for target readiness")).toBeInTheDocument();
  });

  it("uses attached follow-up state for the recent backfill aggregate label", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          catalog_recent_runs: [
            {
              run_id: "catalog-run-complete-comments-running-1",
              status: "completed",
              created_at: "2026-05-03T17:05:53Z",
              completed_at: "2026-05-03T17:08:53Z",
              selected_tasks: ["post_details", "comments"],
              effective_selected_tasks: ["post_details", "comments"],
              comments_run_id: "comments-run-running-1",
              attached_followups: {
                comments: {
                  run_id: "comments-run-running-1",
                  state: "running",
                  status: "running",
                  source: "new_run",
                },
              },
            },
          ],
        });
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("instagram"));
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    const recentRunsHeading = await screen.findByText("Recent Catalog Runs");
    const recentRunsSection = recentRunsHeading.closest("section");
    expect(recentRunsSection).not.toBeNull();
    const recentRuns = within(recentRunsSection as HTMLElement);
    expect(recentRuns.getByText("Backfill Running")).toBeInTheDocument();
    expect(recentRuns.queryByText("Catalog Completed")).not.toBeInTheDocument();
  });

  it("dedupes catalog recent runs and keeps the displayed active run out of history", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          catalog_recent_runs: [
            {
              job_id: "active-job-a",
              run_id: "active-run-4324",
              status: "running",
              created_at: "2026-05-03T17:05:53Z",
              selected_tasks: ["post_details", "comments", "media"],
              effective_selected_tasks: ["post_details", "comments", "media"],
            },
            {
              job_id: "active-job-b",
              run_id: "active-run-4324",
              status: "running",
              created_at: "2026-05-03T17:05:54Z",
              selected_tasks: ["post_details", "comments", "media"],
              effective_selected_tasks: ["post_details", "comments", "media"],
            },
            {
              job_id: "old-job-a",
              run_id: "old-run-1234",
              status: "cancelled",
              created_at: "2026-05-02T17:05:53Z",
            },
          ],
        });
      }
      if (url.includes("/catalog/runs/active-run-4324/progress")) {
        return jsonResponse({
          run_id: "active-run-4324",
          run_status: "running",
          selected_tasks: ["post_details", "comments", "media"],
          effective_selected_tasks: ["post_details", "comments", "media"],
          post_progress: {
            completed_posts: 74,
            total_posts: 17574,
          },
          summary: {
            total_jobs: 2,
            completed_jobs: 0,
            failed_jobs: 0,
            active_jobs: 2,
            items_found_total: 74,
          },
          stages: {},
          per_handle: [],
          recent_log: [],
          alerts: [],
        });
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("instagram"));
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      if (url.includes("/catalog/review-queue")) {
        return jsonResponse({ items: [] });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    expect(await screen.findByText("Live Backfill Status")).toBeInTheDocument();
    const recentRunsHeading = await screen.findByText("Recent Catalog Runs");
    const recentRunsSection = recentRunsHeading.closest("section");
    expect(recentRunsSection).not.toBeNull();
    const recentRuns = within(recentRunsSection as HTMLElement);
    expect(recentRuns.queryByText("Run active-r")).not.toBeInTheDocument();
    expect(recentRuns.getByText("Run old-run-")).toBeInTheDocument();
  });

  it("does not mark cancelled historical catalog runs as still running because a follow-up lane is pending", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          catalog_recent_runs: [
            {
              job_id: "cancelled-job-a",
              run_id: "cancelled-run-1",
              status: "cancelled",
              created_at: "2026-05-02T17:05:53Z",
              completed_at: "2026-05-02T17:15:53Z",
              selected_tasks: ["post_details", "comments", "media"],
              effective_selected_tasks: ["post_details", "comments", "media"],
              comments_run_id: "comments-pending-1",
              attached_followups: {
                comments: {
                  run_id: "comments-pending-1",
                  state: "pending",
                  status: "pending",
                  source: "deferred_after_catalog",
                },
                media: {
                  attachment_id: "media-pending-1",
                  state: "pending",
                  status: "queued",
                  source: "catalog_media_mirror",
                  enqueued_job_ids: [],
                  enqueued_job_count: 0,
                },
              },
            },
          ],
        });
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("instagram"));
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    const recentRunsHeading = await screen.findByText("Recent Catalog Runs");
    const recentRunsSection = recentRunsHeading.closest("section");
    expect(recentRunsSection).not.toBeNull();
    const recentRuns = within(recentRunsSection as HTMLElement);
    expect(recentRuns.getByText("Run Cancelled")).toBeInTheDocument();
    expect(recentRuns.queryByText("Lanes Still Running")).not.toBeInTheDocument();
    expect(recentRuns.getAllByText("Cancelled").length).toBeGreaterThanOrEqual(2);
  });

  it("does not mark failed historical catalog runs as still running because a follow-up lane is pending", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          catalog_recent_runs: [
            {
              job_id: "failed-job-a",
              run_id: "failed-run-1",
              status: "failed",
              created_at: "2026-05-02T17:05:53Z",
              completed_at: "2026-05-02T17:15:53Z",
              selected_tasks: ["post_details", "comments", "media"],
              effective_selected_tasks: ["post_details", "comments", "media"],
              comments_run_id: "comments-pending-failed-1",
              attached_followups: {
                comments: {
                  run_id: "comments-pending-failed-1",
                  state: "pending",
                  status: "pending",
                  source: "deferred_after_catalog",
                },
                media: {
                  attachment_id: "media-pending-failed-1",
                  state: "pending",
                  status: "queued",
                  source: "catalog_media_mirror",
                  enqueued_job_ids: [],
                  enqueued_job_count: 0,
                },
              },
            },
          ],
        });
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("instagram"));
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    const recentRunsHeading = await screen.findByText("Recent Catalog Runs");
    const recentRunsSection = recentRunsHeading.closest("section");
    expect(recentRunsSection).not.toBeNull();
    const recentRuns = within(recentRunsSection as HTMLElement);
    expect(recentRuns.getByText("Run Failed")).toBeInTheDocument();
    expect(recentRuns.queryByText("Lanes Still Running")).not.toBeInTheDocument();
    expect(recentRuns.queryByText("Pending")).not.toBeInTheDocument();
    expect(recentRuns.getAllByText("Not Started").length).toBeGreaterThanOrEqual(1);
  });

  it("does not render stale active launch or follow-up states on terminal catalog runs", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          catalog_recent_runs: [
            {
              run_id: "catalog-run-stale-terminal-1",
              status: "cancelled",
              created_at: "2026-04-30T11:13:02Z",
              started_at: "2026-04-30T11:13:02Z",
              completed_at: "2026-04-30T14:21:10Z",
              launch_group_id: "launch-group-stale-terminal-1",
              launch_state: "ready",
              selected_tasks: ["post_details", "comments", "media"],
              effective_selected_tasks: ["post_details", "comments", "media"],
              error_message: "Remote Modal dispatch lease expired before any worker claimed the job.",
              attached_followups: {
                comments: {
                  run_id: null,
                  state: "pending",
                  status: "pending",
                  source: "deferred_after_catalog",
                },
                media: {
                  attachment_id: "media-launch-group-stale-terminal-1",
                  state: "running",
                  status: "running",
                  source: "catalog_media_mirror",
                  enqueued_job_ids: [],
                  enqueued_job_count: 0,
                },
              },
            },
          ],
        });
      }
      if (url.includes("/catalog/runs/catalog-run-stale-terminal-1/progress")) {
        return jsonResponse({
          run_id: "catalog-run-stale-terminal-1",
          run_status: "cancelled",
          source_scope: "network",
          selected_tasks: ["post_details", "comments", "media"],
          effective_selected_tasks: ["post_details", "comments", "media"],
          attached_followups: {
            comments: {
              run_id: null,
              state: "pending",
              status: "pending",
              source: "deferred_after_catalog",
            },
            media: {
              attachment_id: "media-launch-group-stale-terminal-1",
              state: "running",
              status: "running",
              source: "catalog_media_mirror",
              enqueued_job_ids: [],
              enqueued_job_count: 0,
            },
          },
          stages: {},
          per_handle: [],
          recent_log: [],
          alerts: [],
          summary: {
            total_jobs: 1,
            completed_jobs: 0,
            failed_jobs: 0,
            active_jobs: 0,
            items_found_total: 0,
          },
        });
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("instagram"));
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    const recentRunsHeading = await screen.findByText("Recent Catalog Runs");
    const recentRunsSection = recentRunsHeading.closest("section");
    expect(recentRunsSection).not.toBeNull();
    const recentRuns = within(recentRunsSection as HTMLElement);
    expect(recentRuns.getAllByText(/Cancelled/i).length).toBeGreaterThanOrEqual(3);
    expect(recentRuns.queryByText("Ready")).not.toBeInTheDocument();
    expect(recentRuns.queryByText("Running")).not.toBeInTheDocument();
    expect(recentRuns.queryByText("Pending")).not.toBeInTheDocument();
    expect(recentRuns.queryByText("Starts after catalog completion")).not.toBeInTheDocument();
    expect(recentRuns.queryByText(/finished 4\/28\/2026, 5:38:35 PM/i)).not.toBeInTheDocument();
  });

  it("renders reused comments and attached media lanes in catalog progress", async () => {
    const progressPayload = {
      run_id: "catalog-run-reused-1",
      run_status: "running",
      source_scope: "network",
      selected_tasks: ["comments", "media"],
      effective_selected_tasks: ["comments", "media"],
      comments_run_id: "comments-run-reused-1",
      attached_followups: {
        comments: {
          run_id: "comments-run-reused-1",
          state: "running",
          status: "running",
          source: "reused_run",
        },
        media: {
          attachment_id: "media-launch-group-reused-1",
          state: "pending",
          status: "queued",
          source: "catalog_media_mirror",
          enqueued_job_ids: ["media-job-1", "media-job-2"],
          enqueued_job_count: 2,
        },
      },
      stages: {},
      per_handle: [],
      recent_log: [],
      alerts: [],
      summary: {
        total_jobs: 1,
        completed_jobs: 0,
        failed_jobs: 0,
        active_jobs: 1,
        items_found_total: 0,
      },
    };

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          catalog_recent_runs: [
            {
              run_id: "catalog-run-reused-1",
              status: "running",
              created_at: "2026-04-21T12:00:00Z",
              selected_tasks: ["comments", "media"],
              effective_selected_tasks: ["comments", "media"],
              comments_run_id: "comments-run-reused-1",
              attached_followups: {
                comments: {
                  run_id: "comments-run-reused-1",
                  state: "running",
                  status: "running",
                  source: "reused_run",
                },
                media: {
                  attachment_id: "media-launch-group-reused-1",
                  state: "pending",
                  status: "queued",
                  source: "catalog_media_mirror",
                  enqueued_job_ids: ["media-job-1", "media-job-2"],
                  enqueued_job_count: 2,
                },
              },
            },
          ],
        });
      }
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: {
            ...baseSummary,
            catalog_recent_runs: [
              {
                run_id: "catalog-run-reused-1",
                status: "running",
                created_at: "2026-04-21T12:00:00Z",
                selected_tasks: ["comments", "media"],
                effective_selected_tasks: ["comments", "media"],
                comments_run_id: "comments-run-reused-1",
                attached_followups: progressPayload.attached_followups,
              },
            ],
          },
          catalog_run_progress: progressPayload,
        });
      }
      if (url.includes("/catalog/runs/catalog-run-reused-1/progress")) {
        return jsonResponse(progressPayload);
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("instagram"));
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    const progressHeading = await screen.findByText("Active Run Progress");
    const progressSection = progressHeading.closest("section");
    expect(progressSection).not.toBeNull();
    await waitFor(() => {
      expect(within(progressSection as HTMLElement).getByText("Reused")).toBeInTheDocument();
      expect(within(progressSection as HTMLElement).getByText("2 repair jobs")).toBeInTheDocument();
    });
  });

  it("shows a compact current-year completion split for bounded backfills", async () => {
    const expectedYear = new Date().getUTCFullYear();

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          catalog_recent_runs: [],
        });
      }
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: {
            ...baseSummary,
            catalog_recent_runs: [],
          },
        });
      }
      if (url.includes(`/completion-summary?year=${expectedYear}`)) {
        return jsonResponse({
          year: expectedYear,
          total_posts: 437,
          total_reported_comments: 1820,
          saved_comments: 1764,
          missing_comments: 56,
          accounted_comments: 1820,
          lanes: {
            comments: { finished: 320, in_progress: 18, not_started: 99 },
            details: { finished: 401, in_progress: 11, not_started: 25 },
            media: { finished: 288, in_progress: 44, not_started: 105 },
          },
        });
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("instagram"));
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    const completionHeading = await screen.findByText(`${expectedYear} Run outcomes`);
    const completionCard = completionHeading.closest("div.rounded-2xl.border.border-zinc-200.bg-white");
    expect(completionCard).not.toBeNull();
    const completion = within(completionCard as HTMLElement);
    expect(completion.getByText("437 posts")).toBeInTheDocument();
    expect(completion.getByText("Saved Instagram comments and replies:")).toBeInTheDocument();
    expect(completion.queryByText(/56 missing/)).not.toBeInTheDocument();
    expect(completion.getByText("Details")).toBeInTheDocument();
    expect(completion.getByText("Comments")).toBeInTheDocument();
    expect(completion.getByText("Media")).toBeInTheDocument();
    expect(completion.getByText("401 finished")).toBeInTheDocument();
    expect(completion.getByText("Scan status: Unknown")).toBeInTheDocument();
    expect(completion.getByText("Verification: Not verified")).toBeInTheDocument();
    expect(completion.getByText("288 finished")).toBeInTheDocument();
    expect(
      mocks.fetchAdminWithAuth.mock.calls.some(([input]) =>
        String(input).includes(`/completion-summary?year=${expectedYear}`),
      ),
    ).toBe(true);
    expect(
      mocks.fetchAdminWithAuth.mock.calls.some(([input]) =>
        String(input).includes("/completion-summary?year=2025"),
      ),
    ).toBe(false);
  });

  it("shows live catalog-to-comments streaming metadata in the Instagram completion card", async () => {
    const expectedYear = new Date().getUTCFullYear();
    const progressPayload = {
      run_id: "catalog-stream-run-1",
      run_status: "running",
      source_scope: "network",
      selected_tasks: ["post_details", "comments"],
      effective_selected_tasks: ["post_details", "comments"],
      comments_run_id: "comments-stream-run-1",
      comments_streaming: {
        enabled: true,
        state: "appending",
        source: "catalog_batch_persist",
        comments_run_id: "comments-stream-run-1",
        targets_seen: 139,
        targets_enqueued: 137,
        targets_skipped_duplicate: 2,
        append_failures: 0,
        worker_count: 8,
        last_batch_source_ids_count: 3,
        last_enqueue_lag_ms: 275,
        max_enqueue_lag_ms: 400,
        average_enqueue_lag_ms: 337.5,
        enqueue_attempt_count: 2,
        next_action: {
          code: "workers_processing_streamed_posts",
          label: "Workers processing streamed posts",
          detail:
            "Saved catalog posts have been queued to public-first comments workers. Keep the catalog run open while new batches arrive.",
        },
        history: [
          {
            recorded_at: "2026-07-01T12:00:00Z",
            state: "appending",
            enqueue_targets_seen: 3,
            enqueue_targets_enqueued: 2,
            last_enqueue_lag_ms: 275,
          },
        ],
      },
      stages: {},
      per_handle: [],
      recent_log: [],
      alerts: [],
      summary: {
        total_jobs: 1,
        completed_jobs: 0,
        failed_jobs: 0,
        active_jobs: 1,
      },
    };

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          catalog_recent_runs: [
            {
              run_id: "catalog-stream-run-1",
              status: "running",
              created_at: "2026-06-12T12:00:00Z",
              selected_tasks: ["post_details", "comments"],
              effective_selected_tasks: ["post_details", "comments"],
              comments_run_id: "comments-stream-run-1",
            },
          ],
          comments_coverage: {
            ...baseSummary.comments_coverage,
            active_run_id: "comments-stream-run-1",
          },
        });
      }
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: {
            ...baseSummary,
            catalog_recent_runs: [
              {
                run_id: "catalog-stream-run-1",
                status: "running",
                created_at: "2026-06-12T12:00:00Z",
                selected_tasks: ["post_details", "comments"],
                effective_selected_tasks: ["post_details", "comments"],
                comments_run_id: "comments-stream-run-1",
              },
            ],
            comments_coverage: {
              ...baseSummary.comments_coverage,
              active_run_id: "comments-stream-run-1",
            },
          },
          catalog_run_progress: progressPayload,
        });
      }
      if (url.includes("/catalog/runs/catalog-stream-run-1/progress")) {
        return jsonResponse(progressPayload);
      }
      if (url.includes("/comments/runs/comments-stream-run-1/progress")) {
        return jsonResponse({
          run_id: "comments-stream-run-1",
          platform: "instagram",
          account_handle: "bravotv",
          run_status: "running",
          summary: {
            comments_processed_total: 320,
            comments_inserted_total: 42,
          },
          post_progress: {
            completed_posts: 27,
            total_posts: 137,
          },
          worker_counters: {
            total: 8,
            running: 8,
            queued: 0,
            completed: 0,
            failed: 0,
          },
          target_progress_rows: [
            {
              source_id: "DVstream1",
              shortcode: "DVstream1",
              status: "running",
              current_phase: "comments_fetch",
              latest_reason: "public recovery pending",
              reported_comment_count: 12,
              saved_comment_count: 4,
              missing_comment_gap: 8,
            },
          ],
        });
      }
      if (url.includes(`/completion-summary?year=${expectedYear}`)) {
        return jsonResponse({
          year: expectedYear,
          total_posts: 437,
          total_reported_comments: 1820,
          saved_comments: 1764,
          missing_comments: 56,
          accounted_comments: 1820,
          lanes: {
            comments: { finished: 320, in_progress: 18, not_started: 99 },
            details: { finished: 401, in_progress: 11, not_started: 25 },
            media: { finished: 288, in_progress: 44, not_started: 105 },
          },
        });
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("instagram"));
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    const banner = await screen.findByTestId("instagram-comments-streaming-banner");
    const streaming = within(banner);
    expect(streaming.getByText("Comments Are Streaming From Saved Catalog Posts")).toBeInTheDocument();
    expect(streaming.getByText("Appending")).toBeInTheDocument();
    expect(streaming.getByText("run comments")).toBeInTheDocument();
    expect(streaming.getByText("137 posts enqueued")).toBeInTheDocument();
    expect(streaming.getByText("139 posts seen")).toBeInTheDocument();
    expect(streaming.getByText("2 skipped as duplicates")).toBeInTheDocument();
    expect(streaming.getByText("8 comment workers")).toBeInTheDocument();
    expect(streaming.getByText("3 posts in latest batch")).toBeInTheDocument();
    expect(streaming.getByText("275 ms enqueue lag")).toBeInTheDocument();
    expect(streaming.getByText("400 ms max lag")).toBeInTheDocument();
    expect(streaming.getByText("337.5 ms average lag")).toBeInTheDocument();
    expect(streaming.getByText("2 enqueue attempts")).toBeInTheDocument();
    expect(streaming.getByText("Next: Workers processing streamed posts")).toBeInTheDocument();
    expect(streaming.getByText(/Saved catalog posts have been queued to public-first comments workers/)).toBeInTheDocument();
    expect(streaming.getByText("Recent Streaming Activity")).toBeInTheDocument();
    expect(streaming.getByText(/Appending · 3 seen · 2 enqueued · 275 ms/)).toBeInTheDocument();
    expect(await screen.findByText("Posts waiting in the streaming comments lane")).toBeInTheDocument();
    expect(screen.getByText("DVstream1")).toBeInTheDocument();
    expect(screen.getByText("Public-first")).toBeInTheDocument();
  });

  it("shows the attached comments run when catalog streaming is superseded", async () => {
    const expectedYear = new Date().getUTCFullYear();
    const progressPayload = {
      run_id: "catalog-direct-run-1",
      run_status: "running",
      source_scope: "network",
      selected_tasks: ["post_details", "comments"],
      effective_selected_tasks: ["post_details", "comments"],
      comments_run_id: "comments-direct-run-1",
      comments_streaming: {
        enabled: false,
        state: "superseded_by_direct_comments_run",
        source: "catalog_batch_persist",
        comments_run_id: "comments-direct-run-1",
        next_action: {
          label: "Watch direct comments run",
          detail: "The comments run is processing the saved post set.",
        },
      },
      stages: {},
      per_handle: [],
      recent_log: [],
      alerts: [],
      summary: {
        total_jobs: 1,
        completed_jobs: 0,
        failed_jobs: 0,
        active_jobs: 1,
      },
    };

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          catalog_recent_runs: [
            {
              run_id: "catalog-direct-run-1",
              status: "running",
              created_at: "2026-06-12T12:00:00Z",
              selected_tasks: ["post_details", "comments"],
              effective_selected_tasks: ["post_details", "comments"],
              comments_run_id: "comments-direct-run-1",
            },
          ],
        });
      }
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: {
            ...baseSummary,
            catalog_recent_runs: [
              {
                run_id: "catalog-direct-run-1",
                status: "running",
                created_at: "2026-06-12T12:00:00Z",
                selected_tasks: ["post_details", "comments"],
                effective_selected_tasks: ["post_details", "comments"],
                comments_run_id: "comments-direct-run-1",
              },
            ],
          },
          catalog_run_progress: progressPayload,
        });
      }
      if (url.includes("/catalog/runs/catalog-direct-run-1/progress")) {
        return jsonResponse(progressPayload);
      }
      if (url.includes(`/completion-summary?year=${expectedYear}`)) {
        return jsonResponse({
          year: expectedYear,
          total_posts: 437,
          total_reported_comments: 1820,
          saved_comments: 1764,
          missing_comments: 56,
          accounted_comments: 1820,
          lanes: {
            comments: { finished: 320, in_progress: 18, not_started: 99 },
            details: { finished: 401, in_progress: 11, not_started: 25 },
            media: { finished: 288, in_progress: 44, not_started: 105 },
          },
        });
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("instagram"));
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    const banner = await screen.findByTestId("instagram-comments-streaming-banner");
    const streaming = within(banner);
    expect(streaming.getByText("Comments Moved To A Direct Run")).toBeInTheDocument();
    expect(streaming.getByText("Superseded By Direct Comments Run")).toBeInTheDocument();
    expect(streaming.getByText("run comments")).toBeInTheDocument();
    expect(streaming.getByText("Next: Watch the attached comments run")).toBeInTheDocument();
  });

  it("uses resolved attached follow-up status over stale stage graph lanes", async () => {
    const attachedFollowups = {
      comments: {
        run_id: "comments-run-cancelled-1",
        state: "cancelled",
        status: "cancelled",
        source: "new_run",
      },
    };
    const progressPayload = {
      run_id: "catalog-run-stale-stage-1",
      run_status: "completed",
      source_scope: "network",
      selected_tasks: ["post_details", "comments"],
      effective_selected_tasks: ["post_details", "comments"],
      comments_run_id: "comments-run-cancelled-1",
      attached_followups: attachedFollowups,
      stage_graph: {
        comments: {
          status: "queued",
          detail: "Waiting for target readiness",
        },
      },
      stages: {},
      per_handle: [],
      recent_log: [],
      alerts: [],
      summary: {
        total_jobs: 1,
        completed_jobs: 1,
        failed_jobs: 0,
        active_jobs: 0,
        items_found_total: 437,
      },
    };

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          catalog_recent_runs: [
            {
              run_id: "catalog-run-stale-stage-1",
              status: "running",
              created_at: "2026-05-03T18:05:53Z",
              selected_tasks: ["post_details", "comments"],
              effective_selected_tasks: ["post_details", "comments"],
              comments_run_id: "comments-run-cancelled-1",
              attached_followups: attachedFollowups,
            },
            {
              run_id: "catalog-run-completed-label-1",
              status: "completed",
              created_at: "2026-05-03T17:05:53Z",
              selected_tasks: ["post_details", "comments"],
              effective_selected_tasks: ["post_details", "comments"],
              comments_run_id: "comments-run-cancelled-1",
              attached_followups: attachedFollowups,
            },
          ],
        });
      }
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: {
            ...baseSummary,
            catalog_recent_runs: [
              {
                run_id: "catalog-run-stale-stage-1",
                status: "running",
                created_at: "2026-05-03T18:05:53Z",
                selected_tasks: ["post_details", "comments"],
                effective_selected_tasks: ["post_details", "comments"],
                comments_run_id: "comments-run-cancelled-1",
                attached_followups: attachedFollowups,
              },
              {
                run_id: "catalog-run-completed-label-1",
                status: "completed",
                created_at: "2026-05-03T17:05:53Z",
                selected_tasks: ["post_details", "comments"],
                effective_selected_tasks: ["post_details", "comments"],
                comments_run_id: "comments-run-cancelled-1",
                attached_followups: attachedFollowups,
              },
            ],
          },
          catalog_run_progress: progressPayload,
        });
      }
      if (url.includes("/catalog/runs/catalog-run-stale-stage-1/progress")) {
        return jsonResponse(progressPayload);
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("instagram"));
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    const progressHeading = await screen.findByText("Active Run Progress");
    const progressSection = progressHeading.closest("section");
    expect(progressSection).not.toBeNull();
    const progress = within(progressSection as HTMLElement);
    await waitFor(() => {
      expect(progress.getByText("Comments")).toBeInTheDocument();
      expect(progress.getByText("Cancelled")).toBeInTheDocument();
      expect(progress.getByText("New")).toBeInTheDocument();
      expect(progress.getByText("Run comments")).toBeInTheDocument();
      expect(progress.getByText("Lanes Pending")).toBeInTheDocument();
    });
    expect(progress.queryByText("Queued")).not.toBeInTheDocument();

    const recentRunsHeading = screen.getByText("Recent Catalog Runs");
    const recentRunsSection = recentRunsHeading.closest("section");
    expect(recentRunsSection).not.toBeNull();
    const recentRuns = within(recentRunsSection as HTMLElement);
    expect(recentRuns.getAllByText("Backfill Cancelled").length).toBeGreaterThanOrEqual(1);
    expect(recentRuns.queryByText("Status Completed")).not.toBeInTheDocument();
  });

  it("does not POST comments scrape from the page when catalog completion is backend-driven", async () => {
    const calls: string[] = [];
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      calls.push(url);
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          catalog_recent_runs: [
            {
              run_id: "catalog-run-completed-1",
              status: "completed",
              created_at: "2026-04-21T12:00:00Z",
            },
          ],
        });
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("instagram"));
      }
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: {
            ...baseSummary,
            catalog_recent_runs: [
              {
                run_id: "catalog-run-completed-1",
                status: "completed",
                created_at: "2026-04-21T12:00:00Z",
              },
            ],
          },
          catalog_run_progress: {
            run_id: "catalog-run-completed-1",
            run_status: "completed",
            run_state: "completed",
            operational_state: "completed",
            source_scope: "network",
            created_at: "2026-04-21T12:00:00Z",
            stages: {},
            per_handle: [],
            recent_log: [],
            alerts: [],
            summary: {
              total_jobs: 1,
              completed_jobs: 1,
              failed_jobs: 0,
              active_jobs: 0,
              items_found_total: 0,
            },
          },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="thetraitorsus" activeTab="catalog" />);

    await waitFor(() => {
      expect(calls.some((url) => url.includes("/snapshot"))).toBe(true);
    });

    expect(calls.filter((url) => url.includes("/comments/scrape"))).toHaveLength(0);
  });

  it("opens the Instagram catalog detail modal from a catalog row", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse(baseSummary);
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("instagram"));
      }
      if (url.includes("/catalog/posts/source-1/detail")) {
        return jsonResponse({
          platform: "instagram",
          account_handle: "bravotv",
          source_id: "source-1",
          source_surface: "materialized",
          title: "Premiere night",
          content: "Caption copy for the saved post.",
          permalink: "https://www.instagram.com/p/source-1/",
          posted_at: "2026-04-01T12:00:00Z",
          media_mirror_last_job_id: "mirror-job-1",
          media_mirror_status: { status: "mirrored" },
          saved_metrics: {
            likes: 321,
            comments_count: 17,
            views: null,
            video_play_count: 1400,
            ig_play_count: 0,
            reposts: 4,
            shares: null,
          },
          facebook_crosspost: {
            comments_count: null,
            likes_count: 0,
            plays_count: 1200,
          },
          comment_completeness: {
            reported_comments: 759,
            external_facebook_comments: 742,
            instagram_fetchable_comments: 17,
            saved_instagram_comments: 12,
            missing_instagram_comments: 5,
          },
          hashtags: ["bravo"],
          mentions: ["andycohen"],
          collaborators: ["bravotv"],
          tags: ["cast"],
          post_details: {
            people: { user_tags: [{ username: "cast", tag_x: 0, tag_y: null, decoded_native_key: "saved" }] },
            source_flags: { "source.comments_disabled": false, "source.hidden": null },
            metrics: {
              fb_play_count: { value: 1200, source: "fb_play_count", observed_at: "2026-05-03T04:30:00Z" },
            },
          },
          file_metadata: { ["a".repeat(64)]: { width: 1080, duration_seconds: null } },
          hosted_media_urls: ["https://cdn.example.com/post.mp4"],
          source_media_urls: ["https://instagram.example.com/post.mp4"],
        });
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse({
          items: [
            {
              id: "catalog-1",
              source_id: "source-1",
              platform: "instagram",
              account_handle: "bravotv",
              title: "Premiere night",
              content: "Caption preview",
              assignment_status: "assigned",
              show_name: "RHOSLC",
              season_number: 6,
              posted_at: "2026-04-01T12:00:00Z",
              metrics: {
                likes: 321,
                comments_count: 17,
              },
            },
          ],
          pagination: {
            page: 1,
            page_size: 25,
            total: 1,
            total_pages: 1,
          },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    const rowTitle = await screen.findByText("Premiere night");
    fireEvent.click(rowTitle);

    await waitFor(() => {
      expect(screen.getByText("Catalog Detail")).toBeInTheDocument();
    });
    expect(screen.getByText("Caption copy for the saved post.")).toBeInTheDocument();
    expect(screen.getByText("mirror-job-1")).toBeInTheDocument();
    const instagramMetrics = within(screen.getByRole("region", { name: "Instagram engagement" }));
    expect(within(instagramMetrics.getByText("Views").closest("div") as HTMLElement).getByText("Unknown")).toBeInTheDocument();
    expect(within(instagramMetrics.getByText("Video plays").closest("div") as HTMLElement).getByText("1,400")).toBeInTheDocument();
    expect(within(instagramMetrics.getByText("Instagram plays").closest("div") as HTMLElement).getByText("0")).toBeInTheDocument();
    expect(within(instagramMetrics.getByText("Reposts").closest("div") as HTMLElement).getByText("4")).toBeInTheDocument();
    expect(within(instagramMetrics.getByText("Shares").closest("div") as HTMLElement).getByText("Unknown")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open permalink" })).toHaveAttribute(
      "href",
      "https://www.instagram.com/p/source-1/",
    );
    const facebookCrosspost = within(screen.getByRole("region", { name: "Facebook Crosspost" }));
    expect(within(facebookCrosspost.getByText("Facebook comments").closest("div") as HTMLElement).getByText("Unknown")).toBeInTheDocument();
    expect(within(facebookCrosspost.getByText("Facebook likes").closest("div") as HTMLElement).getByText("0")).toBeInTheDocument();
    expect(within(facebookCrosspost.getByText("Facebook plays").closest("div") as HTMLElement).getByText("1,200")).toBeInTheDocument();
    expect(facebookCrosspost.getByText("fb_play_count")).toBeInTheDocument();
    expect(facebookCrosspost.getByText("Facebook share state unknown")).toBeInTheDocument();
    const people = within(screen.getByRole("region", { name: "People" }));
    expect(people.getByText("decoded native key")).toBeInTheDocument();
    expect(people.getByText("saved")).toBeInTheDocument();
    expect(people.getByText("0")).toBeInTheDocument();
    expect(people.getByText("Supplied as null")).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "Source flags" })).getByText("No")).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "File metadata" })).getByText("1080")).toBeInTheDocument();
    expect(screen.queryByText(/Instagram-fetchable comments/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Facebook accounted outside Instagram comments/)).not.toBeInTheDocument();
  });

  it("ignores stale catalog detail responses after another post is opened", async () => {
    const staleDetail = deferredResponse();
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse(baseSummary);
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("instagram"));
      }
      if (url.includes("/catalog/posts/source-1/detail")) {
        return staleDetail.promise;
      }
      if (url.includes("/catalog/posts/source-2/detail")) {
        return jsonResponse({
          platform: "instagram",
          account_handle: "bravotv",
          source_id: "source-2",
          title: "Current detail row",
          content: "Current catalog detail should stay visible.",
          permalink: "https://www.instagram.com/p/source-2/",
          posted_at: "2026-04-02T12:00:00Z",
          saved_metrics: { likes: 22, comments_count: 3, views: 200, engagement: 25 },
        });
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse({
          items: [
            {
              id: "catalog-1",
              source_id: "source-1",
              platform: "instagram",
              account_handle: "bravotv",
              title: "Slow detail row",
              content: "First card",
              assignment_status: "assigned",
              posted_at: "2026-04-01T12:00:00Z",
              metrics: { likes: 11, comments_count: 2 },
            },
            {
              id: "catalog-2",
              source_id: "source-2",
              platform: "instagram",
              account_handle: "bravotv",
              title: "Fast detail row",
              content: "Second card",
              assignment_status: "assigned",
              posted_at: "2026-04-02T12:00:00Z",
              metrics: { likes: 22, comments_count: 3 },
            },
          ],
          pagination: { page: 1, page_size: 25, total: 2, total_pages: 1 },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    fireEvent.click(await screen.findByText("Slow detail row"));
    await waitFor(() => {
      expect(screen.getByText("Loading catalog post detail…")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByText("Fast detail row"));

    await waitFor(() => {
      expect(screen.getByText("Current catalog detail should stay visible.")).toBeInTheDocument();
    });

    await act(async () => {
      staleDetail.resolve(
        jsonResponse({
          platform: "instagram",
          account_handle: "bravotv",
          source_id: "source-1",
          title: "Stale detail row",
          content: "Stale catalog detail must not replace the current modal.",
          permalink: "https://www.instagram.com/p/source-1/",
          posted_at: "2026-04-01T12:00:00Z",
          saved_metrics: { likes: 11, comments_count: 2, views: 100, engagement: 13 },
        }),
      );
    });

    expect(screen.getByText("Current catalog detail should stay visible.")).toBeInTheDocument();
    expect(screen.queryByText("Stale catalog detail must not replace the current modal.")).not.toBeInTheDocument();
  });

  it("renders catalog detail media from media_urls and thumbnail-only assets", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse(baseSummary);
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("instagram"));
      }
      if (url.includes("/catalog/posts/source-1/detail")) {
        return jsonResponse({
          platform: "instagram",
          account_handle: "bravotv",
          source_id: "source-1",
          title: "Legacy media row",
          content: "Catalog row with legacy media fields.",
          permalink: "https://www.instagram.com/p/source-1/",
          posted_at: "2026-04-01T12:00:00Z",
          saved_metrics: {
            likes: 11,
            comments_count: 2,
            views: 140,
            engagement: 13,
          },
          thumbnail_url: "https://images.example/catalog-thumbnail.jpg",
          media_urls: ["https://images.example/catalog-media-1.jpg"],
          hosted_media_urls: [],
          source_media_urls: [],
        });
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse({
          items: [
            {
              id: "catalog-1",
              source_id: "source-1",
              platform: "instagram",
              account_handle: "bravotv",
              title: "Legacy media row",
              content: "Caption preview",
              assignment_status: "unassigned",
              posted_at: "2026-04-01T12:00:00Z",
              metrics: {
                likes: 11,
                comments_count: 2,
              },
            },
          ],
          pagination: {
            page: 1,
            page_size: 25,
            total: 1,
            total_pages: 1,
          },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    const rowTitle = await screen.findByText("Legacy media row");
    fireEvent.click(rowTitle);

    await waitFor(() => {
      expect(screen.getByText("Catalog Detail")).toBeInTheDocument();
    });
    expect(screen.queryByText("No saved media URLs are available for this catalog row yet.")).not.toBeInTheDocument();
    expect(document.querySelector("img[src='https://images.example/catalog-thumbnail.jpg']")).not.toBeNull();
    expect(document.querySelector("img[src='https://images.example/catalog-media-1.jpg']")).not.toBeNull();
    expect(screen.getByRole("link", { name: "https://images.example/catalog-thumbnail.jpg" })).toHaveAttribute(
      "href",
      "https://images.example/catalog-thumbnail.jpg",
    );
    expect(screen.getByRole("link", { name: "https://images.example/catalog-media-1.jpg" })).toHaveAttribute(
      "href",
      "https://images.example/catalog-media-1.jpg",
    );
  });

  it("renders saved discussion inside catalog detail for supported non-instagram platforms", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({ ...baseSummary, platform: "tiktok" });
      }
      if (url.includes("/catalog/posts/source-1/detail")) {
        return jsonResponse({
          platform: "tiktok",
          account_handle: "bravotv",
          source_id: "source-1",
          source_surface: "materialized",
          title: "After show clip",
          content: "Caption copy for the saved post.",
          permalink: "https://www.tiktok.com/@bravotv/video/source-1",
          posted_at: "2026-04-01T12:00:00Z",
          saved_metrics: {
            likes: 321,
            comments_count: 17,
            views: 1400,
            engagement: 338,
          },
          discussion_items: [
            {
              id: "comment-1",
              comment_id: "comment-1",
              username: "bravofan",
              display_name: "Bravo Fan",
              discussion_type: "comment",
              text: "Saved TikTok comment",
              created_at: "2026-04-01T12:30:00Z",
            },
          ],
          total_comments_in_db: 1,
          hosted_media_urls: ["https://cdn.example.com/post.mp4"],
          source_media_urls: ["https://tiktok.example.com/post.mp4"],
        });
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse({
          items: [
            {
              id: "catalog-1",
              source_id: "source-1",
              platform: "tiktok",
              account_handle: "bravotv",
              title: "After show clip",
              content: "Caption preview",
              assignment_status: "assigned",
              show_name: "RHOSLC",
              season_number: 6,
              posted_at: "2026-04-01T12:00:00Z",
              metrics: {
                likes: 321,
                comments_count: 17,
              },
            },
          ],
          pagination: {
            page: 1,
            page_size: 25,
            total: 1,
            total_pages: 1,
          },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="tiktok" handle="bravotv" activeTab="catalog" />);

    const rowTitle = await screen.findByText("After show clip");
    fireEvent.click(rowTitle);

    await waitFor(() => {
      expect(screen.getByText("Catalog Detail")).toBeInTheDocument();
    });
    expect(screen.getByText("Saved Discussion")).toBeInTheDocument();
    expect(screen.getByText("Saved TikTok comment")).toBeInTheDocument();
    expect(screen.getByText("Bravo Fan")).toBeInTheDocument();
  });

  it("renders Manual Instagram Auth CTA in the cookie preflight card when cookies are unhealthy", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse(baseSummary);
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse({
          platform: "instagram",
          required: true,
          healthy: false,
          reason: "expired",
          refresh_supported: true,
          refresh_available: true,
          refresh_action: "instagram_auth_repair",
          refresh_label: "Manual Instagram Auth",
          source_kind: "default_file",
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Manual Instagram Auth" })).toBeInTheDocument();
    });
  });

  it("confirmed cookie refresh allows the backend to refresh cookies", async () => {
    const refreshBodies: unknown[] = [];
    let cookieHealthChecks = 0;

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse(baseSummary);
      }
      if (url.includes("/cookies/health")) {
        cookieHealthChecks += 1;
        if (cookieHealthChecks === 1) {
          return jsonResponse({
            platform: "instagram",
            required: true,
            healthy: false,
            reason: "expired",
            refresh_supported: true,
            refresh_available: true,
            refresh_action: "instagram_auth_repair",
            refresh_label: "Manual Instagram Auth",
            source_kind: "default_file",
          });
        }
        return jsonResponse(healthyCookieHealth("instagram"));
      }
      if (url.includes("/cookies/refresh")) {
        expect(init?.method).toBe("POST");
        refreshBodies.push(JSON.parse(String(init?.body || "{}")));
        return jsonResponse({
          success: true,
          healthy: true,
          reason: null,
          refresh_action: "instagram_auth_repair",
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    fireEvent.click(await screen.findByRole("button", { name: "Manual Instagram Auth" }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Confirm Manual Auth Check" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Confirm Manual Auth Check" }));

    await waitFor(() => {
      expect(refreshBodies).toEqual([
        expect.objectContaining({
          operator_confirmation: "I UNDERSTAND INSTAGRAM AUTH RISK",
          allow_cookie_refresh: true,
        }),
      ]);
    });
  });

  it("does not keep rechecking cookie health when a comments auth probe response has no comments payload", async () => {
    const cookieHealthUrls: string[] = [];

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse(baseSummary);
      }
      if (url.includes("/posts?page=1&page_size=25&comments_only=true")) {
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      if (url.includes("/cookies/health")) {
        cookieHealthUrls.push(url);
        return jsonResponse({
          ...healthyCookieHealth("instagram"),
          cookie_fingerprint: "cookie-fp-1",
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="comments" />);

    await waitFor(() => {
      expect(screen.getByText("Cookie file present")).toBeInTheDocument();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(cookieHealthUrls).toHaveLength(1);
    expect(cookieHealthUrls[0]).toContain("comments_auth=true");
    expect(screen.queryByText("Checking cookies…")).not.toBeInTheDocument();
  });

  it("renders fill-missing and backfill copy buttons on catalog-enabled platforms", async () => {
    const writeText = installClipboardMock();

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          platform: "twitter",
          account_handle: "bravotv",
          profile_url: "https://x.com/BravoTV",
          source_status: [{ source_scope: "creator" }],
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="twitter" handle="bravotv" activeTab="catalog" />);

    expect(await screen.findByRole("link", { name: "Open public profile" })).toHaveAttribute(
      "href",
      "https://x.com/BravoTV",
    );
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Backfill Posts" })).toBeInTheDocument();
    });

    expect(screen.getByRole("button", { name: "Fill Missing Posts" })).toBeInTheDocument();

    const copyButtons = screen.getAllByRole("button", { name: "Copy terminal command" });
    expect(copyButtons).toHaveLength(2);

    fireEvent.click(copyButtons[0]!);
    await waitFor(() => {
      expect(String(writeText.mock.calls[0]?.[0] ?? "")).toContain(
        "cd ~/Projects/TRR/TRR-Backend && source .venv/bin/activate && python3 scripts/socials/local_catalog_action.py --platform twitter --account bravotv --source-scope creator --action backfill",
      );
      expect(String(writeText.mock.calls[0]?.[0] ?? "")).toContain("TRR Backfill Posts debug snapshot");
    });

    fireEvent.click(copyButtons[1]!);
    await waitFor(() => {
      expect(String(writeText.mock.calls[1]?.[0] ?? "")).toContain(
        "cd ~/Projects/TRR/TRR-Backend && source .venv/bin/activate && python3 scripts/socials/local_catalog_action.py --platform twitter --account bravotv --source-scope creator --action fill_missing_posts",
      );
    });
  });

  it("renders Twitter env-cookie source without a stale refresh warning when refresh auto-syncs env JSON", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          platform: "twitter",
          account_handle: "bravotv",
          profile_url: "https://x.com/BravoTV",
          source_status: [{ source_scope: "creator" }],
        });
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse({
          ...healthyCookieHealth("twitter"),
          source_kind: "env_json",
          refresh_target_path:
            "/Users/thomashulihan/Projects/TRR/TRR-Backend/scripts/socials/twitter/twitter_cookies.json",
          refresh_sync_mode: "env_json_source",
          refresh_sync_message:
            "Refresh writes the cookie file and syncs the active env JSON source so it remains authoritative.",
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="twitter" handle="bravotv" activeTab="catalog" />);

    expect(await screen.findByText("Local cookies healthy (env JSON)")).toBeInTheDocument();
    expect(screen.queryByText("⚠ Refresh writes file")).not.toBeInTheDocument();
  });

  it("does not show checking cookies alongside active Modal comments auth", async () => {
    const runId = "comments-active-auth-run";
    let resolveCookieHealth: ((response: Response) => void) | null = null;
    const cookieHealthPromise = new Promise<Response>((resolve) => {
      resolveCookieHealth = resolve;
    });
    const activeSummary = {
      ...baseSummary,
      account_handle: "thetraitorsus",
      profile_url: "https://www.instagram.com/thetraitorsus/",
      comments_coverage: {
        ...baseSummary.comments_coverage,
        active_run_id: runId,
        effective_status: "running",
        last_comments_run_status: "running",
      },
    };

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: activeSummary,
          catalog_run_progress: null,
          generated_at: "2026-05-11T18:00:00.000Z",
        });
      }
      if (url.includes("/summary")) {
        return jsonResponse(activeSummary);
      }
      if (url.includes("/cookies/health")) {
        return cookieHealthPromise;
      }
      if (url.includes(`/comments/runs/${runId}/progress`)) {
        return jsonResponse({
          run_id: runId,
          platform: "instagram",
          account_handle: "thetraitorsus",
          run_status: "running",
          manual_auth_required: false,
          comments_shard_count: 4,
          active_comment_jobs: 2,
          completed_comment_jobs: 2,
          failed_comment_jobs: 0,
          post_progress: { completed_posts: 150, total_posts: 230 },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="thetraitorsus" activeTab="catalog" />);

    expect(await screen.findByText("Modal Instagram comments auth active")).toBeInTheDocument();
    expect(screen.queryByText("Checking cookies…")).not.toBeInTheDocument();
    await act(async () => {
      resolveCookieHealth?.(jsonResponse(healthyCookieHealth("instagram")));
      await Promise.resolve();
    });
  });

  it("does not offer Instagram cookie refresh on the comments surface while Modal comments auth is active", async () => {
    const runId = "comments-active-auth-run";
    const activeSummary = {
      ...baseSummary,
      account_handle: "thetraitorsus",
      profile_url: "https://www.instagram.com/thetraitorsus/",
      comments_coverage: {
        ...baseSummary.comments_coverage,
        active_run_id: runId,
        effective_status: "running",
        last_comments_run_status: "running",
      },
    };

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: activeSummary,
          catalog_run_progress: null,
          generated_at: "2026-05-11T18:00:00.000Z",
        });
      }
      if (url.includes("/summary")) {
        return jsonResponse(activeSummary);
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse({
          ...healthyCookieHealth("instagram"),
          healthy: false,
          reason: "request_error",
        });
      }
      if (url.includes("/posts?page=1&page_size=25&comments_only=true")) {
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      if (url.includes(`/comments/runs/${runId}/progress`)) {
        return jsonResponse({
          run_id: runId,
          platform: "instagram",
          account_handle: "thetraitorsus",
          run_status: "running",
          manual_auth_required: false,
          comments_shard_count: 4,
          active_comment_jobs: 2,
          completed_comment_jobs: 2,
          failed_comment_jobs: 0,
          post_progress: { completed_posts: 150, total_posts: 230 },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="thetraitorsus" activeTab="comments" />);

    expect(await screen.findByText("Modal Instagram comments auth active")).toBeInTheDocument();
    expect(await screen.findByText("Comments auth active")).toBeInTheDocument();
    expect(screen.queryByText(/Cookies expired/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Manual Instagram Auth" })).not.toBeInTheDocument();
  });

  it("treats advisory comments endpoint auth blocks as continuing fallback work", async () => {
    const runId = "comments-advisory-auth-run";
    const activeSummary = {
      ...baseSummary,
      account_handle: "thetraitorsus",
      profile_url: "https://www.instagram.com/thetraitorsus/",
      comments_coverage: {
        ...baseSummary.comments_coverage,
        active_run_id: runId,
        effective_status: "running",
        last_comments_run_status: "running",
      },
    };

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: activeSummary,
          catalog_run_progress: null,
          generated_at: "2026-05-18T18:45:00.000Z",
        });
      }
      if (url.includes("/summary")) {
        return jsonResponse(activeSummary);
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse({
          ...healthyCookieHealth("instagram"),
          healthy: false,
          reason: "request_error",
        });
      }
      if (url.includes("/posts?page=1&page_size=25&comments_only=true")) {
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      if (url.includes(`/comments/runs/${runId}/progress`)) {
        return jsonResponse({
          run_id: runId,
          platform: "instagram",
          account_handle: "thetraitorsus",
          run_status: "running",
          manual_auth_required: false,
          comments_endpoint_probe_advisory_active: true,
          comments_endpoint_probe: {
            status: "auth_blocked",
            reason: "redirect_to_checkpoint",
            advisory_continue: true,
          },
          comments_shard_count: 4,
          active_comment_jobs: 3,
          completed_comment_jobs: 0,
          failed_comment_jobs: 0,
          summary: {
            total_jobs: 4,
            completed_jobs: 0,
            failed_jobs: 0,
            active_jobs: 4,
            items_found_total: 5259,
            comments_processed_total: 5259,
            comments_upserted_total: 5202,
          },
          post_progress: { completed_posts: 22, total_posts: 442 },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="thetraitorsus" activeTab="comments" />);

    expect(await screen.findByText("Modal Instagram comments auth active")).toBeInTheDocument();
    expect(await screen.findByText("Comments auth active")).toBeInTheDocument();
    expect(
      (await screen.findAllByText("Comments endpoint preflight was blocked; workers are continuing with fallback.")).length,
    ).toBeGreaterThan(0);
    expect(
      screen.queryByText("Instagram comments auth is blocked. Complete manual Instagram auth, then rerun the comments scrape."),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Manual Instagram Auth" })).not.toBeInTheDocument();
  });

  it("hides cached comments progress rows when the current poll is failing", async () => {
    const runId = "comments-stale-progress-run";
    window.localStorage.removeItem(`trr:shared-live:instagram-comments-run:instagram:thetraitorsus:${runId}:lease:v1`);
    window.localStorage.setItem(
      `trr:shared-live:instagram-comments-run:instagram:thetraitorsus:${runId}:snapshot:v1`,
      JSON.stringify({
        data: {
          run_id: runId,
          platform: "instagram",
          account_handle: "thetraitorsus",
          run_status: "running",
          manual_auth_required: false,
          comments_shard_count: 4,
          active_comment_jobs: 2,
          completed_comment_jobs: 0,
          failed_comment_jobs: 2,
          comment_shards: [
            {
              shard_index: 2,
              shard_count: 4,
              job_id: "451cc01e-old",
              status: "failed",
              target_count: 58,
              completed_posts: 2,
              retry_target_count: 56,
              comments_processed: 411,
              error_message: "function max(uuid) does not exist",
            },
          ],
        },
        error: null,
        errorDetails: null,
        lastEventAtMs: Date.now() - 60_000,
        lastSuccessAtMs: Date.now() - 60_000,
        connected: true,
      }),
    );
    const activeSummary = {
      ...baseSummary,
      account_handle: "thetraitorsus",
      profile_url: "https://www.instagram.com/thetraitorsus/",
      comments_coverage: {
        ...baseSummary.comments_coverage,
        active_run_id: runId,
        effective_status: "running",
        last_comments_run_status: "running",
      },
    };

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: activeSummary,
          catalog_run_progress: null,
          generated_at: "2026-05-11T18:00:00.000Z",
        });
      }
      if (url.includes("/summary")) {
        return jsonResponse(activeSummary);
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("instagram"));
      }
      if (url.includes(`/comments/runs/${runId}/progress`)) {
        return jsonResponse({ error: "Allowlist admin access required" }, 403);
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="thetraitorsus" activeTab="catalog" />);

    expect(
      await screen.findByText("Progress poll is retrying: Allowlist admin access required", {}, { timeout: 7_000 }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/451cc01e/)).not.toBeInTheDocument();
    expect(screen.queryByText(/function max\(uuid\)/)).not.toBeInTheDocument();
  }, 10_000);

  it("does not show a blocker for transient comments progress fetch failures while summary says the run is active", async () => {
    const runId = "comments-transient-fetch-run";
    const activeSummary = {
      ...baseSummary,
      account_handle: "bravotv",
      profile_url: "https://www.instagram.com/bravotv/",
      comments_coverage: {
        ...baseSummary.comments_coverage,
        active_run_id: runId,
        effective_status: "running",
        last_comments_run_status: "running",
      },
    };

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: activeSummary,
          catalog_run_progress: null,
          generated_at: "2026-05-11T18:00:00.000Z",
        });
      }
      if (url.includes("/summary")) {
        return jsonResponse(activeSummary);
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("instagram"));
      }
      if (url.includes(`/comments/runs/${runId}/progress`)) {
        throw new TypeError("Failed to fetch");
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    expect(await screen.findByRole("heading", { name: "Active Comments Run" })).toBeInTheDocument();
    await waitFor(() => {
      expect(
        mocks.fetchAdminWithAuth.mock.calls.some(([input]) =>
          String(input).includes(`/comments/runs/${runId}/progress`),
        ),
      ).toBe(true);
    });
    expect(screen.queryByText(/Progress poll is retrying/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Comments progress poll is retrying/i)).not.toBeInTheDocument();
  }, 10_000);

  it("routes Fill Missing Posts to sync-newer for head gaps", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          platform: "tiktok",
          account_handle: "bravotv",
          profile_url: "https://www.tiktok.com/@bravotv",
        });
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("tiktok"));
      }
      if (url.includes("/catalog/gap-analysis/run")) {
        expect(init?.method).toBe("POST");
        return jsonResponse({
          platform: "tiktok",
          account_handle: "bravotv",
          status: "completed",
          operation_id: "gap-op-head-1",
          stale: false,
          result: {
            platform: "tiktok",
            account_handle: "bravotv",
            gap_type: "head_gap",
            recommended_action: "sync_newer",
            repair_window_start: null,
            repair_window_end: null,
          },
        });
      }
      if (url.includes("/catalog/sync-newer")) {
        expect(init?.method).toBe("POST");
        expect(init?.body).toBe(JSON.stringify({ source_scope: "network" }));
        return jsonResponse({ run_id: "catalog-run-head-1", status: "queued" });
      }
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: {
            ...baseSummary,
            platform: "tiktok",
            account_handle: "bravotv",
            profile_url: "https://www.tiktok.com/@bravotv",
          },
          catalog_run_progress: null,
          generated_at: "2026-04-15T12:00:00.000Z",
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="tiktok" handle="bravotv" activeTab="catalog" />);

    const button = await screen.findByRole("button", { name: "Fill Missing Posts" });
    fireEvent.click(button);

    await waitFor(() => {
      expect(screen.getByText("Sync newer posts queued (catalog-).")).toBeInTheDocument();
    });
  });

  it("routes Fill Missing Posts to full-history backfill for tail gaps", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          platform: "threads",
          account_handle: "bravotv",
          profile_url: "https://www.threads.net/@bravotv",
        });
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("threads"));
      }
      if (url.includes("/catalog/gap-analysis/run")) {
        expect(init?.method).toBe("POST");
        return jsonResponse({
          platform: "threads",
          account_handle: "bravotv",
          status: "completed",
          operation_id: "gap-op-tail-1",
          stale: false,
          result: {
            platform: "threads",
            account_handle: "bravotv",
            gap_type: "tail_gap",
            recommended_action: "backfill_posts",
            repair_window_start: null,
            repair_window_end: null,
          },
        });
      }
      if (url.includes("/catalog/backfill")) {
        expect(init?.method).toBe("POST");
        expect(init?.body).toBe(JSON.stringify({ source_scope: "network", backfill_scope: "full_history" }));
        return jsonResponse({ run_id: "catalog-run-tail-2", status: "queued" });
      }
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: {
            ...baseSummary,
            platform: "threads",
            account_handle: "bravotv",
            profile_url: "https://www.threads.net/@bravotv",
          },
          catalog_run_progress: null,
          generated_at: "2026-04-15T12:00:00.000Z",
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="threads" handle="bravotv" activeTab="catalog" />);

    const button = await screen.findByRole("button", { name: "Fill Missing Posts" });
    fireEvent.click(button);

    await waitFor(() => {
      expect(screen.getByText("Post backfill queued (catalog-).")).toBeInTheDocument();
    });
  });

  it("routes Fill Missing Posts to bounded-window backfill for interior gaps", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          platform: "facebook",
          account_handle: "bravotv",
          profile_url: "https://www.facebook.com/bravotv",
        });
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("facebook"));
      }
      if (url.includes("/catalog/gap-analysis/run")) {
        expect(init?.method).toBe("POST");
        return jsonResponse({
          platform: "facebook",
          account_handle: "bravotv",
          status: "completed",
          operation_id: "gap-op-window-1",
          stale: false,
          result: {
            platform: "facebook",
            account_handle: "bravotv",
            gap_type: "interior_gaps",
            recommended_action: "bounded_window_backfill",
            repair_window_start: "2026-04-01T00:00:00Z",
            repair_window_end: "2026-04-03T23:59:59Z",
          },
        });
      }
      if (url.includes("/catalog/backfill")) {
        expect(init?.method).toBe("POST");
        expect(init?.body).toBe(
          JSON.stringify({
            source_scope: "network",
            backfill_scope: "bounded_window",
            date_start: "2026-04-01T00:00:00Z",
            date_end: "2026-04-03T23:59:59Z",
          }),
        );
        return jsonResponse({ run_id: "catalog-run-window-1", status: "queued" });
      }
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: {
            ...baseSummary,
            platform: "facebook",
            account_handle: "bravotv",
            profile_url: "https://www.facebook.com/bravotv",
          },
          catalog_run_progress: null,
          generated_at: "2026-04-15T12:00:00.000Z",
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="facebook" handle="bravotv" activeTab="catalog" />);

    const button = await screen.findByRole("button", { name: "Fill Missing Posts" });
    fireEvent.click(button);

    await waitFor(() => {
      expect(screen.getByText("Post backfill queued (catalog-).")).toBeInTheDocument();
    });
  });

  it("does not start another catalog action when Fill Missing Posts resolves to none", async () => {
    let backfillCalled = false;
    let syncNewerCalled = false;

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          platform: "youtube",
          account_handle: "bravo",
          profile_url: "https://www.youtube.com/@bravo",
        });
      }
      if (url.includes("/catalog/gap-analysis/run")) {
        expect(init?.method).toBe("POST");
        return jsonResponse({
          platform: "youtube",
          account_handle: "bravo",
          status: "completed",
          operation_id: "gap-op-none-1",
          stale: false,
          result: {
            platform: "youtube",
            account_handle: "bravo",
            gap_type: "complete",
            recommended_action: "none",
            repair_window_start: null,
            repair_window_end: null,
          },
        });
      }
      if (url.includes("/catalog/backfill")) {
        backfillCalled = true;
        return jsonResponse({ run_id: "unexpected-backfill", status: "queued" });
      }
      if (url.includes("/catalog/sync-newer")) {
        syncNewerCalled = true;
        return jsonResponse({ run_id: "unexpected-sync-newer", status: "queued" });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="youtube" handle="bravo" activeTab="catalog" />);

    const button = await screen.findByRole("button", { name: "Fill Missing Posts" });
    fireEvent.click(button);

    await waitFor(() => {
      expect(screen.getByText("No missing posts to fill right now.")).toBeInTheDocument();
    });

    expect(backfillCalled).toBe(false);
    expect(syncNewerCalled).toBe(false);
  });

  it("shows head-gap guidance and queues sync newer from the integrity banner", async () => {
    const ingestionRunId = "11111111-1111-4111-8111-111111111112";
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const ingestionRead = boundedIngestionRead(url);
      if (ingestionRead) return ingestionRead;
      if (url.endsWith("/instagram-ingestion/bravotv/runs") && init?.method === "POST") {
        return jsonResponse({
          run_id: ingestionRunId,
          state: "queued",
          engine: "dbos",
          workflow_version: "v1",
          generation: 1,
        }, 202);
      }
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          total_posts: 12,
          catalog_total_posts: 10,
          catalog_recent_runs: [
            {
              run_id: "run-head-1",
              status: "completed",
              created_at: "2026-03-20T12:00:00.000Z",
            },
          ],
        });
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("instagram"));
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      if (url.includes("/catalog/freshness")) {
        return jsonResponse({
          platform: "instagram",
          account_handle: "bravotv",
          eligible: true,
          checked_at: "2026-03-20T12:30:00.000Z",
          stored_total_posts: 10,
          live_total_posts_current: 12,
          delta_posts: 2,
          needs_recent_sync: true,
          has_resumable_frontier: false,
        });
      }
      if (url.includes("/catalog/gap-analysis/run")) {
        expect(init?.method).toBe("POST");
        return jsonResponse({
          platform: "instagram",
          account_handle: "bravotv",
          status: "queued",
          operation_id: "gap-op-head-1",
          result: null,
          stale: false,
        });
      }
      if (url.includes("/catalog/gap-analysis")) {
        return jsonResponse({
          platform: "instagram",
          account_handle: "bravotv",
          status: "completed",
          operation_id: "gap-op-head-1",
          stale: false,
          result: {
            platform: "instagram",
            account_handle: "bravotv",
            gap_type: "head_gap",
            catalog_posts: 10,
            materialized_posts: 12,
            expected_total_posts: 12,
            live_total_posts_current: 12,
            missing_from_catalog_count: 2,
            sample_missing_source_ids: ["new-post-1"],
            has_resumable_frontier: false,
            needs_recent_sync: true,
            recommended_action: "sync_newer",
            latest_catalog_run_status: "completed",
            active_run_status: null,
          },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Run Gap Analysis" })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: "Run Gap Analysis" }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Sync Newer Now" })).toBeEnabled();
    });

    fireEvent.click(screen.getByRole("button", { name: "Sync Newer Now" }));

    await waitFor(() => {
      expect(screen.getByText(`Instagram ingestion accepted. Run ${ingestionRunId.slice(0, 8)} · queued.`)).toBeInTheDocument();
    });
    const launch = mocks.fetchAdminWithAuth.mock.calls.find(([input, init]) =>
      String(input).endsWith("/instagram-ingestion/bravotv/runs") && init?.method === "POST",
    );
    expect(launch).toBeDefined();
    expect(JSON.parse(String(launch![1].body))).toMatchObject({
      action: "sync_newer",
      source_scope: "network",
      execution_placement: "modal",
    });
    expect(new Headers(launch![1].headers).get("Idempotency-Key")).toBeTruthy();
    expect(mocks.fetchAdminWithAuth.mock.calls.some(([input]) => String(input).includes("/catalog/sync-newer"))).toBe(false);
  });

  it("shows interior-gap guidance and queues a bounded repair window", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const ingestionRead = boundedIngestionRead(url);
      if (ingestionRead) return ingestionRead;
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          total_posts: 12,
          catalog_total_posts: 10,
          catalog_recent_runs: [
            {
              run_id: "run-interior-1",
              status: "completed",
              created_at: "2026-03-20T12:00:00.000Z",
            },
          ],
        });
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("instagram"));
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      if (url.includes("/catalog/freshness")) {
        return jsonResponse({
          platform: "instagram",
          account_handle: "bravotv",
          eligible: true,
          checked_at: "2026-03-20T12:30:00.000Z",
          stored_total_posts: 10,
          live_total_posts_current: 12,
          delta_posts: 2,
          needs_recent_sync: false,
          has_resumable_frontier: false,
        });
      }
      if (url.includes("/catalog/gap-analysis/run")) {
        expect(init?.method).toBe("POST");
        return jsonResponse({
          platform: "instagram",
          account_handle: "bravotv",
          status: "queued", state: "running", engine: "dbos", workflow_version: "v1", generation: 1,
          operation_id: "gap-op-window-1",
          result: null,
          stale: false,
        });
      }
      if (url.includes("/catalog/gap-analysis")) {
        return jsonResponse({
          platform: "instagram",
          account_handle: "bravotv",
          status: "completed",
          operation_id: "gap-op-window-1",
          stale: false,
          result: {
            platform: "instagram",
            account_handle: "bravotv",
            gap_type: "interior_gaps",
            catalog_posts: 10,
            materialized_posts: 12,
            expected_total_posts: 12,
            live_total_posts_current: 12,
            missing_from_catalog_count: 2,
            missing_oldest_post_at: "2026-03-01T12:00:00Z",
            missing_newest_post_at: "2026-03-02T12:00:00Z",
            sample_missing_source_ids: ["mid-post-1", "mid-post-2"],
            has_resumable_frontier: false,
            needs_recent_sync: false,
            recommended_action: "bounded_window_backfill",
            repair_window_start: "2026-03-01T12:00:00Z",
            repair_window_end: "2026-03-02T12:00:00Z",
            latest_catalog_run_status: "completed",
            active_run_status: null,
          },
        });
      }
      if (url.endsWith("/instagram-ingestion/bravotv/runs")) {
        expect(init?.method).toBe("POST");
        expect(JSON.parse(String(init?.body))).toMatchObject({ action: "backfill", source_scope: "network", backfill_scope: "bounded_window", date_start: "2026-03-01T12:00:00Z", date_end: "2026-03-02T12:00:00Z", selected_tasks: ["comments", "media"] });

        return jsonResponse({ run_id: "catalog-run-window-12345678", status: "queued" });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Run Gap Analysis" })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: "Run Gap Analysis" }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Repair Missing Window" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Repair Missing Window" }));

    await waitFor(() => {
      expectInstagramIngestionAccepted();
    });
  });

  it("renders TikTok catalog actions and skips the Instagram-only hashtag timeline fetch", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          platform: "tiktok",
          profile_url: "https://www.tiktok.com/@bravotv",
          avatar_url: "https://images.test/tiktok-avatar.jpg",
          display_name: "Bravo TV",
          bio: "Official Bravo TV account",
          is_verified: true,
          follower_count: 1200000,
          following_count: 42,
          live_total_posts: 2450,
          total_posts: 2450,
        });
      }
      if (url.endsWith("/hashtags")) {
        return jsonResponse({ items: [] });
      }
      if (url.endsWith("/catalog/review-queue")) {
        return jsonResponse({ items: [] });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    const { rerender } = render(<SocialAccountProfilePage platform="tiktok" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Backfill Posts" })).toBeInTheDocument();
    });

    expect(screen.getByRole("button", { name: "Sync Recent" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open public profile" })).toHaveAttribute(
      "href",
      "https://www.tiktok.com/@bravotv",
    );

    rerender(<SocialAccountProfilePage platform="tiktok" handle="bravotv" activeTab="hashtags" />);

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Hashtags", level: 2 })).toBeInTheDocument();
    });

    expect(
      mocks.fetchAdminWithAuth.mock.calls.some(([input]) => String(input).includes("/hashtags/timeline")),
    ).toBe(false);
  });

  it("renders Twitter catalog actions with the shared profile UI", async () => {
    let receivedBackfillBody: Record<string, unknown> | null = null;
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          platform: "twitter",
          profile_url: "https://x.com/bravotv",
          avatar_url: "https://images.test/twitter-avatar.jpg",
          display_name: "Bravo TV",
          is_verified: true,
          total_posts: 1200,
          catalog_total_posts: 1200,
          live_catalog_total_posts: 1200,
        });
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("twitter"));
      }
      if (url.endsWith("/catalog/review-queue")) {
        return jsonResponse({ items: [] });
      }
      if (url.includes("/catalog/backfill")) {
        receivedBackfillBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return jsonResponse({
          run_id: "catalog-run-twitter-12345678",
          status: "queued",
          catalog_run_id: "catalog-run-twitter-12345678",
          effective_selected_tasks: ["post_details", "comments", "media"],
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="twitter" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Backfill Posts" })).toBeInTheDocument();
    });

    expect(screen.getByRole("button", { name: "Sync Recent" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open public profile" })).toHaveAttribute(
      "href",
      "https://x.com/bravotv",
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Backfill Posts" })).toBeEnabled();
    });

    fireEvent.click(screen.getByRole("button", { name: "Backfill Posts" }));

    await waitFor(() => {
      expect(screen.getByText("Twitter / X backfill queued for Post Details, Comments, Media. Catalog catalog-.")).toBeInTheDocument();
    });
    expect(receivedBackfillBody).toMatchObject({
      source_scope: "network",
      backfill_scope: "bounded_window",
    });
    const dateStart = Date.parse(String(receivedBackfillBody?.date_start));
    const dateEnd = Date.parse(String(receivedBackfillBody?.date_end));
    expect(Number.isNaN(dateStart)).toBe(false);
    expect(Number.isNaN(dateEnd)).toBe(false);
    expect(dateEnd - dateStart).toBe(365 * 24 * 60 * 60 * 1000);
  });

  it("expands caption search without switching tabs and shows backend search results", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          platform: "instagram",
        });
      }
      if (url.includes("/posts?page=1&page_size=25&search=%23BravoCon")) {
        return jsonResponse({
          items: [
            {
              id: "post-1",
              source_id: "source-1",
              platform: "instagram",
              account_handle: "bravotv",
              title: "BravoCon backstage",
              content: "Catch @andycohen and the cast live from #BravoCon.",
              posted_at: "2026-03-18T12:00:00.000Z",
              show_name: "Watch What Happens Live",
              season_number: 21,
              hashtags: ["BravoCon"],
              mentions: ["andycohen"],
              collaborators: ["andycohen"],
              tags: ["bravotv"],
              metrics: {},
            },
          ],
          pagination: {
            page: 1,
            page_size: 100,
            total: 1,
            total_pages: 1,
          },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="hashtags" />);

    await waitFor(() => {
      expect(screen.getByRole("link", { name: "Stats" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Open caption search" }));

    await waitFor(() => {
      expect(screen.getByRole("searchbox", { name: "Search captions" })).toBeInTheDocument();
    });

    fireEvent.change(screen.getByRole("searchbox", { name: "Search captions" }), {
      target: { value: "#BravoCon" },
    });

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Caption Search", level: 2 })).toBeInTheDocument();
      expect(screen.getByText("BravoCon backstage")).toBeInTheDocument();
    });

    await waitFor(() => {
      expect(
        screen.getByText((content) => content.includes("1 matching caption") && content.includes("#BravoCon")),
      ).toBeInTheDocument();
    });
    expect(screen.queryByText("RHOSLC reunion")).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Collaborators / Tags", level: 2 })).not.toBeInTheDocument();
  });

  it("debounces caption search and aborts a stale in-flight search", async () => {
    let firstSearchSignal: AbortSignal | null = null;

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          platform: "instagram",
        });
      }
      if (url.includes("/posts?page=1&page_size=25&search=old")) {
        firstSearchSignal = init?.signal ?? null;
        return new Promise<Response>((resolve, reject) => {
          const timeoutId = window.setTimeout(() => {
            resolve(
              jsonResponse({
                items: [
                  {
                    id: "old-post",
                    source_id: "old",
                    platform: "instagram",
                    account_handle: "bravotv",
                    title: "Old caption",
                    content: "This stale result should never render.",
                    posted_at: "2026-03-18T12:00:00.000Z",
                    metrics: {},
                  },
                ],
                pagination: { page: 1, page_size: 25, total: 1, total_pages: 1 },
              }),
            );
          }, 1_000);
          init?.signal?.addEventListener("abort", () => {
            window.clearTimeout(timeoutId);
            const abortError = new Error("caption search aborted");
            abortError.name = "AbortError";
            reject(abortError);
          });
        });
      }
      if (url.includes("/posts?page=1&page_size=25&search=new")) {
        return jsonResponse({
          items: [
            {
              id: "new-post",
              source_id: "new",
              platform: "instagram",
              account_handle: "bravotv",
              title: "New caption",
              content: "This is the current search result.",
              posted_at: "2026-03-19T12:00:00.000Z",
              metrics: {},
            },
          ],
          pagination: { page: 1, page_size: 25, total: 1, total_pages: 1 },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="hashtags" />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Open caption search" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Open caption search" }));
    const searchbox = await screen.findByRole("searchbox", { name: "Search captions" });
    vi.useFakeTimers();
    fireEvent.change(searchbox, { target: { value: "old" } });

    act(() => {
      vi.advanceTimersByTime(250);
    });
    await Promise.resolve();
    expect(firstSearchSignal).not.toBeNull();

    fireEvent.change(searchbox, { target: { value: "new" } });
    expect(firstSearchSignal?.aborted).toBe(true);

    act(() => {
      vi.advanceTimersByTime(250);
    });
    await Promise.resolve();
    vi.useRealTimers();

    expect(await screen.findByText("New caption")).toBeInTheDocument();
    expect(screen.queryByText("Old caption")).not.toBeInTheDocument();
  }, 10_000);

  it("shows the caption search control beside the tab pills before any tab change", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          platform: "tiktok",
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="tiktok" handle="bravotv" activeTab="stats" />);

    await waitFor(() => {
      expect(screen.getByRole("link", { name: "Collaborators / Tags" })).toBeInTheDocument();
    });

    expect(screen.getByRole("button", { name: "Open caption search" })).toBeInTheDocument();
    expect(screen.queryByText("Search Posts")).not.toBeInTheDocument();
  });

  it("renders separate collaborator, tagged account, and mention columns", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          platform: "tiktok",
        });
      }
      if (url.includes("/collaborators-tags")) {
        return jsonResponse({
          collaborators: [
            {
              handle: "bravochatroom",
              platform: "tiktok",
              usage_count: 4,
              post_count: 4,
              latest_seen_at: "2026-03-22T12:00:00.000Z",
              shows: [],
              seasons: [],
            },
          ],
          tags: [
            {
              handle: "staciarusch",
              platform: "tiktok",
              usage_count: 2,
              post_count: 2,
              latest_seen_at: "2026-03-21T12:00:00.000Z",
              shows: [],
              seasons: [],
            },
          ],
          mentions: [
            {
              handle: "peacock",
              platform: "tiktok",
              usage_count: 12,
              post_count: 12,
              latest_seen_at: "2026-03-22T12:00:00.000Z",
              shows: [],
              seasons: [],
            },
          ],
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="tiktok" handle="bravotv" activeTab="collaborators-tags" />);

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Collaborators / Tagged Accounts / Mentions", level: 2 })).toBeInTheDocument();
    });

    expect(screen.getByRole("heading", { name: "Collaborators", level: 2 })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Tagged Accounts", level: 2 })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Mentions", level: 2 })).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByText("@bravochatroom")).toBeInTheDocument();
      expect(screen.getByText("@staciarusch")).toBeInTheDocument();
      expect(screen.getByText("@peacock")).toBeInTheDocument();
    });
  });

  it("renders YouTube catalog actions and skips the Instagram-only hashtag timeline fetch", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          platform: "youtube",
          account_handle: "bravo",
          profile_url: "https://www.youtube.com/@bravo",
          avatar_url: "https://images.test/youtube-avatar.jpg",
          display_name: "Bravo",
          bio: "Official Bravo channel",
          follower_count: 1200000,
          live_total_posts: 12562,
          total_posts: 417,
          catalog_total_posts: 417,
          live_catalog_total_posts: 417,
        });
      }
      if (url.endsWith("/hashtags")) {
        return jsonResponse({ items: [] });
      }
      if (url.endsWith("/catalog/review-queue")) {
        return jsonResponse({ items: [] });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    const { rerender } = render(<SocialAccountProfilePage platform="youtube" handle="bravo" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Backfill Posts" })).toBeInTheDocument();
    });

    expect(screen.getByRole("button", { name: "Sync Recent" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open public profile" })).toHaveAttribute(
      "href",
      "https://www.youtube.com/@bravo",
    );
    expect(screen.getByText("417 / 12,562")).toBeInTheDocument();

    rerender(<SocialAccountProfilePage platform="youtube" handle="bravo" activeTab="hashtags" />);

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Hashtags", level: 2 })).toBeInTheDocument();
    });

    expect(
      mocks.fetchAdminWithAuth.mock.calls.some(([input]) => String(input).includes("/hashtags/timeline")),
    ).toBe(false);
  });

  it("shows cancel controls and discovery progress for an active catalog run", async () => {
    const activeSummary = {
      ...baseSummary,
      catalog_recent_runs: [
        {
          run_id: "run-active-1",
          status: "running",
          created_at: "2026-03-18T11:00:00.000Z",
        },
      ],
    };
    const activeProgress = {
      run_id: "run-active-1",
      run_status: "running",
      source_scope: "network",
      created_at: "2026-03-18T11:00:00.000Z",
      stages: {
        shared_account_discovery: {
          jobs_total: 1,
          jobs_completed: 0,
          jobs_failed: 0,
          jobs_active: 1,
          jobs_running: 1,
          jobs_waiting: 0,
          scraped_count: 420,
          saved_count: 0,
        },
      },
      per_handle: [],
      recent_log: [],
      worker_runtime: {
        runner_strategy: "full_history_cursor_breakpoints",
        runner_count: 4,
        scheduler_lanes: ["A", "B", "C", "D"],
      },
      discovery: {
        status: "queued",
        partition_strategy: "cursor_breakpoints",
        partition_count: 4,
        discovered_count: 4,
        queued_count: 4,
        running_count: 0,
        completed_count: 0,
        failed_count: 0,
        cancelled_count: 0,
      },
      post_progress: {
        completed_posts: 420,
        matched_posts: 420,
        total_posts: 4500,
      },
      summary: {
        total_jobs: 5,
        completed_jobs: 0,
        failed_jobs: 0,
        active_jobs: 5,
        items_found_total: 420,
      },
    };

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return profileSnapshotResponse(activeSummary);
      }
      if (url.includes("/summary")) {
        return jsonResponse(activeSummary);
      }
      if (url.includes("/catalog/runs/run-active-1/progress")) {
        return jsonResponse(activeProgress);
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Cancel Run" })).toBeInTheDocument();
    });

    await waitFor(() => {
      expect(
        screen.getAllByText((content) => content.includes("420") && content.includes("posts checked")).length,
      ).toBeGreaterThan(0);
      expect(
        screen.getAllByText((content) => content.includes("420") && content.includes("persisted")).length,
      ).toBeGreaterThan(0);
    });
    expect(
      mocks.fetchAdminWithAuth.mock.calls.some(([input]) =>
        String(input).includes("/catalog/runs/run-active-1/progress?recent_log_limit=25&fast=1"),
      ),
    ).toBe(true);
    expect(screen.queryByText("420 scraped")).not.toBeInTheDocument();
  });

  it("renders rich field coverage and sample-comment rows separately from full comments completion", async () => {
    const progressPayload = {
      run_id: "run-rich-fields-1",
      run_status: "running",
      run_state: "fetching",
      source_scope: "network",
      selected_tasks: ["post_details", "comments", "media"],
      effective_selected_tasks: ["post_details", "comments", "media"],
      stages: {},
      per_handle: [],
      recent_log: [],
      listing_progress: {
        pages_scanned: 4,
        posts_seen: 132,
        posts_upserted: 130,
        total_posts: 436,
      },
      details_progress: {
        status: "queued",
        total_posts: 130,
      },
      inline_comments_upserted: 18,
      field_coverage: {
        music_info: { present_count: 8, total_count: 130 },
        owner_detail: { present_count: 129, total_count: 130 },
        tagged_collaborator_detail: { present_count: 21, total_count: 130 },
        child_post_data: { present_count: 14, total_count: 130 },
        dimensions_alt_text: { present_count: 97, total_count: 130 },
        inline_comment_samples: { present_count: 18, total_count: 130 },
      },
      post_progress: {
        completed_posts: 132,
        matched_posts: 132,
        saved_posts: 130,
        total_posts: 436,
      },
      summary: {
        total_jobs: 1,
        completed_jobs: 0,
        failed_jobs: 0,
        active_jobs: 1,
        items_found_total: 132,
      },
    };
    const summary = {
      ...baseSummary,
      account_handle: "thetraitorsus",
      catalog_recent_runs: [
        {
          run_id: "run-rich-fields-1",
          status: "running",
          created_at: "2026-05-03T12:00:00.000Z",
          selected_tasks: ["post_details", "comments", "media"],
          effective_selected_tasks: ["post_details", "comments", "media"],
        },
      ],
      comments_coverage: {
        ...baseSummary.comments_coverage,
        missing_posts: 40,
        effective_status: "needs_refresh",
        effective_label: "Needs refresh",
      },
      comments_saved_summary: {
        ...baseSummary.comments_saved_summary,
        inline_comments_upserted: 18,
      },
    };

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary,
          catalog_run_progress: progressPayload,
          generated_at: "2026-05-03T12:00:00.000Z",
        });
      }
      if (url.includes("/summary")) {
        return jsonResponse(summary);
      }
      if (url.includes("/catalog/runs/run-rich-fields-1/progress")) {
        return jsonResponse(progressPayload);
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse({ items: [], pagination: { page: 1, page_size: 25, total: 130, total_pages: 6 } });
      }
      if (url.includes("/catalog/review-queue")) {
        return jsonResponse({ items: [] });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="thetraitorsus" activeTab="catalog" />);

    const diagnostics = await screen.findByText("Operator Diagnostics");
    const diagnosticsSection = diagnostics.closest("div");
    expect(diagnosticsSection).not.toBeNull();
    expect(within(diagnosticsSection as HTMLElement).getByText("Rich Field Coverage")).toBeInTheDocument();
    expect(within(diagnosticsSection as HTMLElement).getByText(/Music 8 \/ 130/)).toBeInTheDocument();
    expect(within(diagnosticsSection as HTMLElement).getByText("Sample Comments")).toBeInTheDocument();
    expect(within(diagnosticsSection as HTMLElement).getByText("18 inline samples saved")).toBeInTheDocument();
    expect(
      within(diagnosticsSection as HTMLElement).getByText(/do not satisfy the full comments lane/i),
    ).toBeInTheDocument();
    expect(screen.getByText(/Listing saves reachable post identities first/i)).toBeInTheDocument();
  });

  it(
    "backs off catalog progress polling when the backend is saturated",
    async () => {
      let summaryCalls = 0;
      let progressCalls = 0;

      mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
        const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
        if (url.includes("/snapshot") && url.includes("run_id=run-saturated-1")) {
          return jsonResponse(
            {
              error: "Local TRR-Backend is saturated. Showing last successful data while retrying.",
              code: "BACKEND_SATURATED",
              retryable: true,
              retry_after_seconds: 2,
              upstream_status: 500,
              upstream_detail: {
                code: "DATABASE_SERVICE_UNAVAILABLE",
                reason: "session_pool_capacity",
                message:
                  "Database service unavailable: Supabase session-pool capacity is saturated. Reduce local DB concurrency or use the explicit local fallback lane.",
              },
            },
            503,
          );
        }
        if (url.includes("/snapshot")) {
          return jsonResponse({
            summary: {
              ...baseSummary,
              catalog_recent_runs: [
                {
                  run_id: "run-saturated-1",
                  status: "running",
                  created_at: "2026-03-20T15:14:42.000Z",
                },
              ],
            },
            catalog_run_progress: null,
            generated_at: "2026-03-20T15:14:42.000Z",
          });
        }
        if (url.includes("/summary")) {
          summaryCalls += 1;
          return jsonResponse({
            ...baseSummary,
            catalog_recent_runs: [
              {
                run_id: "run-saturated-1",
                status: "running",
                created_at: "2026-03-20T15:14:42.000Z",
              },
            ],
          });
        }
        if (url.includes("/catalog/runs/run-saturated-1/progress")) {
          progressCalls += 1;
          return jsonResponse(
            {
              error: "Local TRR-Backend is saturated. Showing last successful data while retrying.",
              code: "BACKEND_SATURATED",
              retryable: true,
              retry_after_seconds: 2,
              upstream_status: 500,
              upstream_detail: {
                code: "DATABASE_SERVICE_UNAVAILABLE",
                reason: "session_pool_capacity",
                message:
                  "Database service unavailable: Supabase session-pool capacity is saturated. Reduce local DB concurrency or use the explicit local fallback lane.",
              },
            },
            503,
          );
        }
        throw new Error(`Unhandled request: ${url}`);
      });

      render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

      await waitFor(() => {
        expect(progressCalls).toBe(1);
      });
      expect(summaryCalls).toBe(0);

      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 1_900));
      });
      expect(progressCalls).toBe(1);

      await waitFor(
        () => {
          expect(progressCalls).toBe(2);
        },
        { timeout: 1_500 },
      );

      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 3_500));
      });
      expect(progressCalls).toBe(2);

      await waitFor(
        () => {
          expect(progressCalls).toBe(3);
        },
        { timeout: 1_500 },
      );
      expect(summaryCalls).toBe(0);
    },
    12_000,
  );

  it("renders frontier-mode labels and suppresses shard copy for newest-first runs", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          catalog_recent_runs: [
            {
              run_id: "run-frontier-1",
              status: "running",
              created_at: "2026-03-20T12:00:00.000Z",
            },
          ],
        });
      }
      if (url.includes("/catalog/runs/run-frontier-1/progress")) {
        return jsonResponse({
          run_id: "run-frontier-1",
          run_status: "running",
          source_scope: "network",
          stages: {
            shared_account_discovery: {
              jobs_total: 1,
              jobs_completed: 1,
              jobs_failed: 0,
              jobs_active: 0,
              jobs_running: 0,
              jobs_waiting: 0,
              scraped_count: 33,
              saved_count: 33,
            },
            shared_account_posts: {
              jobs_total: 1,
              jobs_completed: 0,
              jobs_failed: 0,
              jobs_active: 1,
              jobs_running: 1,
              jobs_waiting: 0,
              scraped_count: 99,
              saved_count: 99,
            },
          },
          per_handle: [
            {
              platform: "instagram",
              account_handle: "bravotv",
              stage: "shared_account_posts",
              jobs_total: 1,
              jobs_completed: 0,
              jobs_failed: 0,
              jobs_active: 1,
              jobs_running: 1,
              jobs_waiting: 0,
              scraped_count: 99,
              saved_count: 99,
              has_started: true,
              next_stage: "shared_account_posts",
            },
          ],
          recent_log: [],
          worker_runtime: {
            runner_strategy: "newest_first_frontier",
            frontier_strategy: "newest_first_frontier",
            runner_count: 4,
            partition_strategy: "newest_first_frontier",
          },
          frontier: {
            status: "running",
            pages_scanned: 3,
            posts_checked: 99,
            posts_saved: 99,
            expected_total_posts: 16454,
            transport: "public",
            lease_owner: "modal:test",
            retry_count: 1,
          },
          post_progress: {
            completed_posts: 99,
            matched_posts: 99,
            total_posts: 16454,
          },
          summary: {
            total_jobs: 4,
            completed_jobs: 1,
            failed_jobs: 0,
            active_jobs: 3,
            items_found_total: 99,
          },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByText("History Bootstrap")).toBeInTheDocument();
    });

    expect(screen.getAllByText("Catalog Fetch").length).toBeGreaterThan(0);
    expect(screen.queryByText(/shards complete/i)).not.toBeInTheDocument();
    expect(screen.getByText(/Frontier active/i)).toBeInTheDocument();
  });

  it("blocks duplicate backfill actions while the same profile already has an active run", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          catalog_recent_runs: [
            {
              run_id: "run-active-2",
              status: "retrying",
              created_at: "2026-03-18T11:00:00.000Z",
            },
          ],
        });
      }
      if (url.includes("/catalog/runs/run-active-2/progress")) {
        return jsonResponse({
          run_id: "run-active-2",
          run_status: "retrying",
          source_scope: "network",
          stages: {},
          per_handle: [],
          recent_log: [],
          summary: {
            total_jobs: 3,
            completed_jobs: 1,
            failed_jobs: 0,
            active_jobs: 2,
            items_found_total: 24,
          },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Backfill Posts" })).toBeDisabled();
    });

    expect(screen.queryByRole("button", { name: "Sync Recent" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel Run" })).toBeInTheDocument();
    expect(screen.getByText(/Run run-acti is Retrying\./i)).toBeInTheDocument();
    expect(
      screen.getAllByText((content) =>
        content.includes("Start buttons unlock after it finishes or cancel is confirmed."),
      ).length,
    ).toBeGreaterThan(0);
  });

  it("blocks duplicate backfill actions while an attached comments run is active", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          catalog_recent_runs: [
            {
              run_id: "catalog-completed-1",
              status: "completed",
              created_at: "2026-03-18T10:00:00.000Z",
            },
          ],
          comments_coverage: {
            ...baseSummary.comments_coverage,
            active_run_id: "comments-active-1",
            effective_status: "running",
            last_attempt_status: "running",
            last_comments_run_status: "running",
          },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Backfill Posts" })).toBeDisabled();
    });

    expect(screen.getByRole("button", { name: "Fill Missing Posts" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Cancel Run" })).not.toBeInTheDocument();
    expect(screen.getByText(/Comments run comments is Running\./i)).toBeInTheDocument();
    expect(screen.getByText(/Start buttons unlock after it finishes\./i)).toBeInTheDocument();
  });

  it("prefers live polled status over stale summary status for the displayed run", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          catalog_recent_runs: [
            {
              run_id: "run-active-3",
              status: "queued",
              created_at: "2026-03-18T11:00:00.000Z",
            },
          ],
        });
      }
      if (url.includes("/catalog/runs/run-active-3/progress")) {
        return jsonResponse({
          run_id: "run-active-3",
          run_status: "running",
          source_scope: "network",
          stages: {},
          per_handle: [],
          recent_log: [],
          summary: {
            total_jobs: 2,
            completed_jobs: 0,
            failed_jobs: 0,
            active_jobs: 2,
            items_found_total: 24,
          },
        });
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      if (url.includes("/catalog/review-queue")) {
        return jsonResponse({ items: [] });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(
        screen.getAllByText((content) =>
          content.includes("Run run-acti is Running.") &&
          content.includes("Start buttons unlock after it finishes or cancel is confirmed."),
        ).length,
      ).toBeGreaterThan(0);
    });
  });

  it("keeps start actions blocked when viewing an older run while another run is active", async () => {
    const blockedSummary = {
      ...baseSummary,
      catalog_recent_runs: [
        {
          run_id: "run-active-new",
          status: "running",
          created_at: "2026-03-19T11:00:00.000Z",
        },
        {
          run_id: "run-failed-old",
          status: "failed",
          created_at: "2026-03-18T11:00:00.000Z",
        },
      ],
    };
    const activeNewProgress = {
      run_id: "run-active-new",
      run_status: "running",
      source_scope: "network",
      stages: {},
      per_handle: [],
      recent_log: [],
      summary: {
        total_jobs: 4,
        completed_jobs: 1,
        failed_jobs: 0,
        active_jobs: 3,
        items_found_total: 48,
      },
    };

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: blockedSummary,
          catalog_run_progress: activeNewProgress,
          generated_at: "2026-04-09T03:00:00.000Z",
        });
      }
      if (url.includes("/summary")) {
        return jsonResponse(blockedSummary);
      }
      if (url.includes("/catalog/runs/run-active-new/progress")) {
        return jsonResponse(activeNewProgress);
      }
      if (url.includes("/catalog/runs/run-failed-old/progress")) {
        return jsonResponse({
          run_id: "run-failed-old",
          run_status: "failed",
          source_scope: "network",
          stages: {},
          per_handle: [],
          recent_log: [],
          summary: {
            total_jobs: 1,
            completed_jobs: 0,
            failed_jobs: 1,
            active_jobs: 0,
            items_found_total: 0,
          },
        });
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      if (url.includes("/catalog/review-queue")) {
        return jsonResponse({ items: [] });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Backfill Posts" })).toBeDisabled();
    });

    const failedRunCard = screen.getByText("Run run-fail").closest(".rounded-xl");
    expect(failedRunCard).not.toBeNull();
    fireEvent.click(within(failedRunCard as HTMLElement).getByRole("button", { name: "View Details" }));

    await waitFor(() => {
      // After the snapshot cache refactor, selecting a historical run reissues a
      // snapshot request keyed on `run_id=run-failed-old` instead of calling the
      // legacy direct progress endpoint. Accept either call site so the test
      // covers both the snapshot path and any residual direct fallback.
      expect(
        mocks.fetchAdminWithAuth.mock.calls.some(([input]) => {
          const url = String(input);
          return (
            url.includes("/catalog/runs/run-failed-old/progress") ||
            (url.includes("/snapshot") && url.includes("run_id=run-failed-old"))
          );
        }),
      ).toBe(true);
    });
    expect(screen.getByRole("button", { name: "Backfill Posts" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Sync Recent" })).not.toBeInTheDocument();
  });

  it("cancels the true active run even when an older run is being inspected", async () => {
    const cancelCalls: string[] = [];
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          catalog_recent_runs: [
            {
              run_id: "run-active-live",
              status: "running",
              created_at: "2026-03-19T11:00:00.000Z",
            },
            {
              run_id: "run-old-history",
              status: "failed",
              created_at: "2026-03-18T11:00:00.000Z",
            },
          ],
        });
      }
      if (url.includes("/catalog/runs/run-active-live/progress")) {
        return jsonResponse({
          run_id: "run-active-live",
          run_status: "running",
          source_scope: "network",
          stages: {},
          per_handle: [],
          recent_log: [],
          summary: {
            total_jobs: 2,
            completed_jobs: 0,
            failed_jobs: 0,
            active_jobs: 2,
            items_found_total: 24,
          },
        });
      }
      if (url.includes("/catalog/runs/run-old-history/progress")) {
        return jsonResponse({
          run_id: "run-old-history",
          run_status: "failed",
          source_scope: "network",
          stages: {},
          per_handle: [],
          recent_log: [],
          summary: {
            total_jobs: 1,
            completed_jobs: 0,
            failed_jobs: 1,
            active_jobs: 0,
            items_found_total: 0,
          },
        });
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      if (url.includes("/catalog/review-queue")) {
        return jsonResponse({ items: [] });
      }
      if (url.includes("/cancel")) {
        expect(init?.method).toBe("POST");
        cancelCalls.push(url);
        return jsonResponse({ ok: true });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getAllByRole("button", { name: "View Details" }).length).toBeGreaterThan(0);
    });

    const oldRunCard = screen.getByText("Run run-old-").closest(".rounded-xl");
    expect(oldRunCard).not.toBeNull();
    fireEvent.click(within(oldRunCard as HTMLElement).getByRole("button", { name: "View Details" }));

    await waitFor(() => {
      expect(
        mocks.fetchAdminWithAuth.mock.calls.some(([input]) =>
          String(input).includes("/catalog/runs/run-old-history/progress"),
        ),
      ).toBe(true);
    });

    fireEvent.click(screen.getByRole("button", { name: "Cancel Run" }));

    await waitFor(() => {
      expect(cancelCalls.length).toBe(1);
    });
    expect(cancelCalls[0]).toContain("/catalog/runs/run-active-live/cancel");
    expect(cancelCalls[0]).not.toContain("/catalog/runs/run-old-history/cancel");
    confirmSpy.mockRestore();
  });

  it("uses live progress status in the action banner when summary status is stale", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          catalog_recent_runs: [
            {
              run_id: "run-live-1",
              status: "queued",
              created_at: "2026-03-22T07:45:33.000Z",
            },
          ],
        });
      }
      if (url.includes("/catalog/runs/run-live-1/progress")) {
        return jsonResponse({
          run_id: "run-live-1",
          run_status: "running",
          source_scope: "network",
          stages: {},
          per_handle: [],
          recent_log: [],
          summary: {
            total_jobs: 2,
            completed_jobs: 0,
            failed_jobs: 0,
            active_jobs: 2,
            items_found_total: 24,
          },
        });
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      if (url.includes("/catalog/review-queue")) {
        return jsonResponse({ items: [] });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByText(/Run run-live is Running\./)).toBeInTheDocument();
    });
  });

  it("shows waiting for Modal capacity when a queued catalog job is pending inside Modal", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          platform: "tiktok",
          account_handle: "bravotv",
          profile_url: "https://www.tiktok.com/@bravotv",
          catalog_recent_runs: [
            {
              run_id: "run-modal-wait-1",
              status: "queued",
              created_at: "2026-03-22T09:45:33.000Z",
            },
          ],
        });
      }
      if (url.includes("/catalog/runs/run-modal-wait-1/progress")) {
        return jsonResponse({
          run_id: "run-modal-wait-1",
          run_status: "queued",
          source_scope: "network",
          stages: {
            shared_account_discovery: {
              jobs_total: 1,
              jobs_completed: 0,
              jobs_failed: 0,
              jobs_active: 1,
              jobs_running: 0,
              jobs_waiting: 1,
              scraped_count: 0,
              saved_count: 0,
            },
          },
          per_handle: [],
          recent_log: [],
          dispatch_health: {
            queued_unclaimed_jobs: 0,
            modal_pending_jobs: 1,
            modal_running_unclaimed_jobs: 0,
            retrying_dispatch_jobs: 0,
            stale_dispatch_failed_jobs: 0,
            latest_dispatch_requested_at: "2026-03-22T09:45:33.000Z",
            remote_invocation_checked_at: "2026-03-22T09:46:03.000Z",
            max_stale_dispatch_retries: 3,
          },
          summary: {
            total_jobs: 1,
            completed_jobs: 0,
            failed_jobs: 0,
            active_jobs: 1,
            items_found_total: 0,
          },
        });
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      if (url.includes("/catalog/review-queue")) {
        return jsonResponse({ items: [] });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="tiktok" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByText("Waiting for Modal capacity")).toBeInTheDocument();
    });
    expect(screen.getAllByText(/already dispatched to Modal and waiting for capacity/i).length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "Cancel Run" })).toBeInTheDocument();
  });

  it("keeps waiting for Modal worker when the backend has no live remote invocation yet", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          platform: "tiktok",
          account_handle: "bravotv",
          profile_url: "https://www.tiktok.com/@bravotv",
          catalog_recent_runs: [
            {
              run_id: "run-modal-worker-1",
              status: "queued",
              created_at: "2026-03-22T09:45:33.000Z",
            },
          ],
        });
      }
      if (url.includes("/catalog/runs/run-modal-worker-1/progress")) {
        return jsonResponse({
          run_id: "run-modal-worker-1",
          run_status: "queued",
          source_scope: "network",
          stages: {
            shared_account_discovery: {
              jobs_total: 1,
              jobs_completed: 0,
              jobs_failed: 0,
              jobs_active: 1,
              jobs_running: 0,
              jobs_waiting: 1,
              scraped_count: 0,
              saved_count: 0,
            },
          },
          per_handle: [],
          recent_log: [],
          dispatch_health: {
            queued_unclaimed_jobs: 1,
            modal_pending_jobs: 0,
            modal_running_unclaimed_jobs: 0,
            retrying_dispatch_jobs: 0,
            stale_dispatch_failed_jobs: 0,
            latest_dispatch_requested_at: "2026-03-22T09:45:33.000Z",
            max_stale_dispatch_retries: 3,
          },
          summary: {
            total_jobs: 1,
            completed_jobs: 0,
            failed_jobs: 0,
            active_jobs: 1,
            items_found_total: 0,
          },
        });
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      if (url.includes("/catalog/review-queue")) {
        return jsonResponse({ items: [] });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="tiktok" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByText("Waiting for Modal worker")).toBeInTheDocument();
    });
    expect(screen.getAllByText(/waiting for a Modal worker claim/i).length).toBeGreaterThan(0);
  });

  it("shows background classification instead of a queued rerun when fetch is already complete", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          platform: "instagram",
          account_handle: "bravotv",
          profile_url: "https://www.instagram.com/bravotv/",
          catalog_recent_runs: [
            {
              run_id: "run-classify-1",
              status: "queued",
              created_at: "2026-04-02T23:18:10.000Z",
            },
          ],
        });
      }
      if (url.includes("/catalog/runs/run-classify-1/progress")) {
        return jsonResponse({
          run_id: "run-classify-1",
          run_status: "queued",
          source_scope: "network",
          created_at: "2026-04-02T23:18:10.000Z",
          scrape_complete: true,
          classify_incomplete: true,
          stages: {
            shared_account_discovery: {
              jobs_total: 1,
              jobs_completed: 1,
              jobs_failed: 0,
              jobs_active: 0,
              jobs_running: 0,
              jobs_waiting: 0,
              scraped_count: 33,
              saved_count: 33,
            },
            shared_account_posts: {
              jobs_total: 1,
              jobs_completed: 0,
              jobs_failed: 1,
              jobs_active: 0,
              jobs_running: 0,
              jobs_waiting: 0,
              scraped_count: 66,
              saved_count: 66,
            },
            post_classify: {
              jobs_total: 2,
              jobs_completed: 0,
              jobs_failed: 0,
              jobs_active: 2,
              jobs_running: 0,
              jobs_waiting: 2,
              scraped_count: 0,
              saved_count: 0,
            },
          },
          post_progress: {
            completed_posts: 66,
            matched_posts: 66,
            total_posts: 16619,
          },
          worker_runtime: {
            runner_strategy: "newest_first_frontier",
            partition_strategy: "newest_first_frontier",
            frontier_strategy: "newest_first_frontier",
            runner_count: 1,
            scheduler_lanes: ["A"],
            active_workers_now: 0,
            worker_ids_sample: [],
          },
          frontier: {
            status: "retrying",
            pages_scanned: 2,
            posts_checked: 66,
            posts_saved: 66,
            expected_total_posts: 16619,
            transport: "public",
            retry_count: 2,
            exhausted: false,
          },
          discovery: {
            partition_count: 1,
            completed_count: 1,
            running_count: 0,
            queued_count: 0,
          },
          per_handle: [],
          recent_log: [],
          dispatch_health: {
            queued_unclaimed_jobs: 0,
            modal_pending_jobs: 2,
            modal_running_unclaimed_jobs: 0,
            retrying_dispatch_jobs: 0,
            stale_dispatch_failed_jobs: 0,
            latest_dispatch_requested_at: "2026-04-02T23:28:35.000Z",
            remote_invocation_checked_at: "2026-04-02T23:46:22.000Z",
            max_stale_dispatch_retries: 3,
          },
          summary: {
            total_jobs: 4,
            completed_jobs: 1,
            failed_jobs: 1,
            active_jobs: 2,
            items_found_total: 99,
          },
        });
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 66, total_pages: 3 },
        });
      }
      if (url.includes("/catalog/review-queue")) {
        return jsonResponse({ items: [] });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByText("Classifying posts")).toBeInTheDocument();
    });
    expect(screen.getByText("Classifying")).toBeInTheDocument();
    expect(screen.getAllByText(/Run run-clas · Classifying/i)[0]).toBeInTheDocument();
    expect(
      screen.getAllByText(/2 classify jobs from this run are already dispatched to Modal and waiting for capacity/i)
        .length,
    ).toBeGreaterThan(0);
  expect(screen.queryByText(/Run run-clas · Queued/i)).not.toBeInTheDocument();
  expect(screen.queryByText(/Run run-clas is Queued/i)).not.toBeInTheDocument();
});

it("shows recovering catalog state details when the backend is waiting on a recovery handoff", async () => {
  mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
    if (url.includes("/summary")) {
      return jsonResponse({
        ...baseSummary,
        catalog_recent_runs: [
          {
            run_id: "run-recov-1",
            status: "queued",
            created_at: "2026-04-07T09:48:03.000Z",
          },
        ],
      });
    }
    if (url.includes("/catalog/runs/run-recov-1/progress")) {
      return jsonResponse({
        run_id: "run-recov-1",
        run_status: "queued",
        run_state: "recovering",
        source_scope: "network",
        created_at: "2026-04-07T09:48:03.000Z",
        stages: {
          shared_account_discovery: {
            jobs_total: 2,
            jobs_completed: 1,
            jobs_failed: 0,
            jobs_active: 1,
            jobs_running: 0,
            jobs_waiting: 1,
            scraped_count: 120,
            saved_count: 0,
          },
        },
        per_handle: [
          {
            platform: "instagram",
            account_handle: "bravotv",
            stage: "shared_account_discovery",
            jobs_total: 2,
            jobs_completed: 1,
            jobs_failed: 0,
            jobs_active: 1,
            jobs_running: 0,
            jobs_waiting: 1,
            scraped_count: 120,
            saved_count: 0,
            has_started: true,
            next_stage: "shared_account_posts",
          },
        ],
        recent_log: [],
        recovery: {
          status: "queued",
          reason: "initial_empty_page",
          stage: "shared_account_discovery",
          job_id: "job-recovery-1",
          recovery_depth: 1,
          waited_seconds: 95,
          attempt_count: 1,
          next_stage: "shared_account_posts",
          transport: "authenticated",
          execution_backend: "modal",
        },
        alerts: [
          {
            code: "instagram_modal_empty_page",
            severity: "error",
            message: "Instagram returned no posts on the first page from a Modal worker.",
          },
        ],
        summary: {
          total_jobs: 2,
          completed_jobs: 1,
          failed_jobs: 0,
          active_jobs: 1,
          items_found_total: 0,
        },
      });
    }
    if (url.includes("/catalog/posts")) {
      return jsonResponse({
        items: [],
        pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
      });
    }
    if (url.includes("/catalog/review-queue")) {
      return jsonResponse({ items: [] });
    }
    throw new Error(`Unhandled request: ${url}`);
  });

  render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

  await waitFor(() => {
    expect(screen.getByText("Recovering")).toBeInTheDocument();
  });
  expect(screen.getByText("Instagram blocked first-page fetch")).toBeInTheDocument();
  expect(screen.getByText("Recovery")).toBeInTheDocument();
  expect(screen.getByText(/reason: initial empty page/i)).toBeInTheDocument();
  expect(screen.getByText(/transport: authenticated/i)).toBeInTheDocument();
  expect(screen.getByText(/attempt 1/i)).toBeInTheDocument();
  expect(screen.getByText(/next: catalog fetch/i)).toBeInTheDocument();
});

it("shows Retry Locally for failed TikTok empty-body runs on local dev", async () => {
  setWindowLocation("http://localhost:3000/admin/social");

  mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname.includes("/summary")) {
      return jsonResponse({
        ...baseSummary,
        platform: "tiktok",
        account_handle: "bravowwhl",
        profile_url: "https://www.tiktok.com/@bravowwhl",
        catalog_recent_runs: [
          {
            run_id: "run-tiktok-failed-alert",
            status: "failed",
            created_at: "2026-04-08T17:08:30.000Z",
            completed_at: "2026-04-08T17:21:00.000Z",
          },
        ],
      });
    }
    const runId = url.searchParams.get("run_id");
    if (url.pathname.includes("/snapshot") && (!runId || runId === "run-tiktok-failed-alert")) {
      return jsonResponse({
        summary: {
          ...baseSummary,
          platform: "tiktok",
          account_handle: "bravowwhl",
          profile_url: "https://www.tiktok.com/@bravowwhl",
          catalog_recent_runs: [
            {
              run_id: "run-tiktok-failed-alert",
              status: "failed",
              created_at: "2026-04-08T17:08:30.000Z",
              completed_at: "2026-04-08T17:21:00.000Z",
            },
          ],
        },
        catalog_run_progress: {
          run_id: "run-tiktok-failed-alert",
          run_status: "failed",
          run_state: "failed",
          source_scope: "network",
          last_error_code: "tiktok_discovery_empty_first_page",
          stages: {},
          per_handle: [],
          recent_log: [],
          alerts: [
            {
              code: "tiktok_empty_first_page",
              severity: "error",
              message: "TikTok returned no posts on the first discovery page.",
            },
          ],
          summary: {
            total_jobs: 1,
            completed_jobs: 0,
            failed_jobs: 1,
            active_jobs: 0,
            items_found_total: 0,
          },
        },
      });
    }
    if (url.pathname.includes("/catalog/posts")) {
      return jsonResponse({
        items: [],
        pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
      });
    }
    if (url.pathname.includes("/catalog/review-queue")) {
      return jsonResponse({ items: [] });
    }
    throw new Error(`Unhandled request: ${url}`);
  });

  render(<SocialAccountProfilePage platform="tiktok" handle="bravowwhl" activeTab="catalog" />);

  await waitFor(() => {
    expect(screen.getByRole("button", { name: "View Details" })).toBeInTheDocument();
  });

  fireEvent.click(screen.getByRole("button", { name: "View Details" }));

  await waitFor(() => {
    expect(screen.getByRole("button", { name: "Retry Locally" })).toBeInTheDocument();
  });
});

it("hides Retry Locally while a TikTok recovery handoff is still active", async () => {
  setWindowLocation("http://localhost:3000/admin/social");

  mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname.includes("/summary")) {
      return jsonResponse({
        ...baseSummary,
        platform: "tiktok",
        account_handle: "bravowwhl",
        profile_url: "https://www.tiktok.com/@bravowwhl",
        catalog_recent_runs: [
          {
            run_id: "run-tiktok-recovery-active",
            status: "failed",
            created_at: "2026-04-08T17:08:30.000Z",
            completed_at: "2026-04-08T17:21:00.000Z",
          },
        ],
      });
    }
    const runId = url.searchParams.get("run_id");
    if (url.pathname.includes("/snapshot") && (!runId || runId === "run-tiktok-recovery-active")) {
      return jsonResponse({
        summary: {
          ...baseSummary,
          platform: "tiktok",
          account_handle: "bravowwhl",
          profile_url: "https://www.tiktok.com/@bravowwhl",
          catalog_recent_runs: [
            {
              run_id: "run-tiktok-recovery-active",
              status: "failed",
              created_at: "2026-04-08T17:08:30.000Z",
              completed_at: "2026-04-08T17:21:00.000Z",
            },
          ],
        },
        catalog_run_progress: {
          run_id: "run-tiktok-recovery-active",
          run_status: "failed",
          run_state: "failed",
          source_scope: "network",
          last_error_code: "tiktok_discovery_empty_first_page",
          stages: {},
          per_handle: [],
          recent_log: [],
          recovery: {
            status: "running",
            reason: "tiktok_empty_body_transport_failure",
            stage: "shared_account_posts",
            job_id: "job-recovery-2",
            attempt_count: 1,
            transport: "public",
            execution_backend: "local",
          },
          alerts: [],
          summary: {
            total_jobs: 1,
            completed_jobs: 0,
            failed_jobs: 1,
            active_jobs: 0,
            items_found_total: 0,
          },
        },
      });
    }
    if (url.pathname.includes("/catalog/posts")) {
      return jsonResponse({
        items: [],
        pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
      });
    }
    if (url.pathname.includes("/catalog/review-queue")) {
      return jsonResponse({ items: [] });
    }
    throw new Error(`Unhandled request: ${url}`);
  });

  render(<SocialAccountProfilePage platform="tiktok" handle="bravowwhl" activeTab="catalog" />);

  await waitFor(() => {
    expect(screen.getByRole("button", { name: "View Details" })).toBeInTheDocument();
  });

  fireEvent.click(screen.getByRole("button", { name: "View Details" }));

  await waitFor(() => {
    expect(screen.getByText(/reason: tiktok empty body transport failure/i)).toBeInTheDocument();
  });

  expect(screen.queryByRole("button", { name: "Retry Locally" })).not.toBeInTheDocument();
});

it("sends the explicit local TikTok backfill payload when Retry Locally is clicked", async () => {
  setWindowLocation("http://localhost:3000/admin/social");

  const backfillBodies: unknown[] = [];

  mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname.includes("/summary")) {
      return jsonResponse({
        ...baseSummary,
        platform: "tiktok",
        account_handle: "bravowwhl",
        profile_url: "https://www.tiktok.com/@bravowwhl",
        catalog_recent_runs: [
          {
            run_id: "run-tiktok-failed-payload",
            status: "failed",
            created_at: "2026-04-08T17:08:30.000Z",
            completed_at: "2026-04-08T17:21:00.000Z",
          },
        ],
      });
    }
    if (url.pathname.includes("/snapshot")) {
      const runId = url.searchParams.get("run_id");
      if (!runId || runId === "run-tiktok-failed-payload") {
        return jsonResponse({
          summary: {
            ...baseSummary,
            platform: "tiktok",
            account_handle: "bravowwhl",
            profile_url: "https://www.tiktok.com/@bravowwhl",
            catalog_recent_runs: [
              {
                run_id: "run-tiktok-failed-payload",
                status: "failed",
                created_at: "2026-04-08T17:08:30.000Z",
                completed_at: "2026-04-08T17:21:00.000Z",
              },
            ],
          },
          catalog_run_progress: {
            run_id: "run-tiktok-failed-payload",
            run_status: "failed",
            run_state: "failed",
            source_scope: "network",
            last_error_code: "tiktok_discovery_empty_first_page",
            stages: {},
            per_handle: [],
            recent_log: [],
            alerts: [],
            summary: {
              total_jobs: 1,
              completed_jobs: 0,
              failed_jobs: 1,
              active_jobs: 0,
              items_found_total: 0,
            },
          },
        });
      }
      if (runId === "run-tiktok-retry-queued") {
        return jsonResponse({
          summary: {
            ...baseSummary,
            platform: "tiktok",
            account_handle: "bravowwhl",
            profile_url: "https://www.tiktok.com/@bravowwhl",
            catalog_recent_runs: [
              {
                run_id: "run-tiktok-retry-queued",
                status: "queued",
                created_at: "2026-04-08T17:30:00.000Z",
              },
            ],
          },
          catalog_run_progress: {
            run_id: "run-tiktok-retry-queued",
            run_status: "queued",
            run_state: "queued",
            source_scope: "network",
            stages: {},
            per_handle: [],
            recent_log: [],
            alerts: [],
            summary: {
              total_jobs: 1,
              completed_jobs: 0,
              failed_jobs: 0,
              active_jobs: 1,
              items_found_total: 0,
            },
          },
        });
      }
      return jsonResponse({
        summary: {
          ...baseSummary,
          platform: "tiktok",
          account_handle: "bravowwhl",
          profile_url: "https://www.tiktok.com/@bravowwhl",
          catalog_recent_runs: [],
        },
        catalog_run_progress: null,
      });
    }
    if (url.pathname.includes("/cookies/health")) {
      return jsonResponse(healthyCookieHealth("tiktok"));
    }
    if (url.pathname.includes("/catalog/backfill")) {
      backfillBodies.push(JSON.parse(String(init?.body || "{}")));
      return jsonResponse({
        run_id: "run-tiktok-retry-queued",
        status: "queued",
      });
    }
    if (url.pathname.includes("/catalog/posts")) {
      return jsonResponse({
        items: [],
        pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
      });
    }
    if (url.pathname.includes("/catalog/review-queue")) {
      return jsonResponse({ items: [] });
    }
    throw new Error(`Unhandled request: ${url}`);
  });

  render(<SocialAccountProfilePage platform="tiktok" handle="bravowwhl" activeTab="catalog" />);

  await waitFor(() => {
    expect(screen.getByRole("button", { name: "View Details" })).toBeInTheDocument();
  });

  fireEvent.click(screen.getByRole("button", { name: "View Details" }));

  const retryButton = await screen.findByRole("button", { name: "Retry Locally" });
  fireEvent.click(retryButton);

  await waitFor(() => {
    expect(backfillBodies).toEqual([
      {
        source_scope: "network",
        backfill_scope: "full_history",
        allow_inline_dev_fallback: true,
        execution_preference: "prefer_local_inline",
        selected_tasks: [...TIKTOK_BACKFILL_DEFAULT_TASKS],
      },
    ]);
  });
});

it("shows the direct fallback recovery copy for active TikTok recovery handoffs", async () => {
  mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname.includes("/summary")) {
      return jsonResponse({
        ...baseSummary,
        platform: "tiktok",
        account_handle: "bravowwhl",
        profile_url: "https://www.tiktok.com/@bravowwhl",
        catalog_recent_runs: [
          {
            run_id: "run-tiktok-recovering",
            status: "queued",
            created_at: "2026-04-08T17:08:30.000Z",
          },
        ],
      });
    }
    const runId = url.searchParams.get("run_id");
    if (url.pathname.includes("/snapshot") && (!runId || runId === "run-tiktok-recovering")) {
      return jsonResponse({
        summary: {
          ...baseSummary,
          platform: "tiktok",
          account_handle: "bravowwhl",
          profile_url: "https://www.tiktok.com/@bravowwhl",
          catalog_recent_runs: [
            {
              run_id: "run-tiktok-recovering",
              status: "queued",
              created_at: "2026-04-08T17:08:30.000Z",
            },
          ],
        },
        catalog_run_progress: {
          run_id: "run-tiktok-recovering",
          run_status: "queued",
          run_state: "recovering",
          source_scope: "network",
          stages: {
            shared_account_posts: {
              jobs_total: 1,
              jobs_completed: 0,
              jobs_failed: 0,
              jobs_active: 1,
              jobs_running: 0,
              jobs_waiting: 1,
              scraped_count: 0,
              saved_count: 0,
            },
          },
          per_handle: [],
          recent_log: [],
          recovery: {
            status: "fallback_enqueued",
            reason: "tiktok_empty_body_transport_failure",
            stage: "shared_account_posts",
            next_stage: "shared_account_posts",
            transport: "public",
            execution_backend: "local",
          },
          alerts: [],
          summary: {
            total_jobs: 1,
            completed_jobs: 0,
            failed_jobs: 0,
            active_jobs: 1,
            items_found_total: 0,
          },
        },
      });
    }
    if (url.pathname.includes("/catalog/posts")) {
      return jsonResponse({
        items: [],
        pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
      });
    }
    if (url.pathname.includes("/catalog/review-queue")) {
      return jsonResponse({ items: [] });
    }
    throw new Error(`Unhandled request: ${url}`);
  });

  render(<SocialAccountProfilePage platform="tiktok" handle="bravowwhl" activeTab="catalog" />);

  await waitFor(() => {
    expect(screen.getByText("Falling back to direct catalog fetch")).toBeInTheDocument();
  });
});

it("prefers terminal cancelled status labels over stale recovering state", async () => {
  mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
    if (url.includes("/summary")) {
      return jsonResponse({
        ...baseSummary,
        catalog_recent_runs: [
          {
            run_id: "run-cancelled-1",
            status: "cancelled",
            created_at: "2026-04-07T09:48:03.000Z",
          },
        ],
      });
    }
    if (url.includes("/catalog/runs/run-cancelled-1/progress")) {
      return jsonResponse({
        run_id: "run-cancelled-1",
        run_status: "cancelled",
        run_state: "recovering",
        source_scope: "network",
        created_at: "2026-04-07T09:48:03.000Z",
        stages: {
          shared_account_discovery: {
            jobs_total: 2,
            jobs_completed: 1,
            jobs_failed: 0,
            jobs_active: 1,
            jobs_running: 0,
            jobs_waiting: 1,
            scraped_count: 120,
            saved_count: 0,
          },
        },
        per_handle: [],
        recent_log: [],
        recovery: {
          status: "queued",
          reason: "no_partitions_discovered",
          stage: "shared_account_discovery",
          job_id: "job-recovery-1",
          recovery_depth: 1,
        },
        summary: {
          total_jobs: 2,
          completed_jobs: 1,
          failed_jobs: 0,
          active_jobs: 1,
          items_found_total: 0,
        },
      });
    }
    if (url.includes("/snapshot") && url.includes("run_id=run-cancelled-1")) {
      return jsonResponse({
        summary: {
          ...baseSummary,
          catalog_recent_runs: [
            {
              run_id: "run-cancelled-1",
              status: "cancelled",
              created_at: "2026-04-07T09:48:03.000Z",
            },
          ],
        },
        catalog_run_progress: {
          run_id: "run-cancelled-1",
          run_status: "cancelled",
          run_state: "recovering",
          source_scope: "network",
          created_at: "2026-04-07T09:48:03.000Z",
          stages: {
            shared_account_discovery: {
              jobs_total: 2,
              jobs_completed: 1,
              jobs_failed: 0,
              jobs_active: 1,
              jobs_running: 0,
              jobs_waiting: 1,
              scraped_count: 120,
              saved_count: 0,
            },
          },
          per_handle: [],
          recent_log: [],
          recovery: {
            status: "queued",
            reason: "no_partitions_discovered",
            stage: "shared_account_discovery",
            job_id: "job-recovery-1",
            recovery_depth: 1,
          },
          summary: {
            total_jobs: 2,
            completed_jobs: 1,
            failed_jobs: 0,
            active_jobs: 1,
            items_found_total: 0,
          },
        },
        generated_at: "2026-04-07T09:50:00.000Z",
      });
    }
    if (url.includes("/catalog/posts")) {
      return jsonResponse({
        items: [],
        pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
      });
    }
    if (url.includes("/catalog/review-queue")) {
      return jsonResponse({ items: [] });
    }
    throw new Error(`Unhandled request: ${url}`);
  });

  render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

  await waitFor(() => {
    expect(screen.getAllByText("Cancelled").length).toBeGreaterThan(0);
  });

  fireEvent.click(screen.getByRole("button", { name: "View Details" }));

  await waitFor(() => {
    expect(screen.getAllByText(/Run run-canc · Cancelled/i)[0]).toBeInTheDocument();
  });
  expect(screen.getAllByText(/Run run-canc · Cancelled/i)[0]).toBeInTheDocument();
  expect(screen.queryByText(/^Recovering$/)).not.toBeInTheDocument();
  expect(screen.getByText("Run cancelled")).toBeInTheDocument();
});

  it("renders catalog operational alerts from the backend progress payload", async () => {
    const alertsSummary = {
      ...baseSummary,
      catalog_recent_runs: [{ run_id: "run-alerts-1", status: "running", created_at: "2026-04-02T23:18:10.000Z" }],
    };
    const alertsProgress = {
      run_id: "run-alerts-1",
      run_status: "running",
      run_state: "classifying",
      source_scope: "network",
      scrape_complete: true,
      classify_incomplete: true,
      alerts: [
        {
          code: "runtime_version_drift",
          severity: "warning",
          message: "This run was observed on more than one worker runtime version.",
        },
        {
          code: "classify_backlog_after_scrape",
          severity: "warning",
          message: "Scrape finished, but classification still has queued backlog.",
        },
      ],
      stages: {
        post_classify: {
          jobs_total: 2,
          jobs_completed: 0,
          jobs_failed: 0,
          jobs_active: 2,
          jobs_running: 0,
          jobs_waiting: 2,
          scraped_count: 0,
          saved_count: 0,
        },
      },
      per_handle: [],
      recent_log: [],
      dispatch_health: {
        queued_unclaimed_jobs: 0,
        modal_pending_jobs: 0,
        modal_running_unclaimed_jobs: 0,
        retrying_dispatch_jobs: 0,
        stale_dispatch_failed_jobs: 0,
      },
      summary: {
        total_jobs: 2,
        completed_jobs: 0,
        failed_jobs: 0,
        active_jobs: 2,
        items_found_total: 0,
      },
    };
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: alertsSummary,
          catalog_run_progress: alertsProgress,
          generated_at: "2026-04-02T23:18:15.000Z",
        });
      }
      if (url.includes("/summary")) {
        return jsonResponse(alertsSummary);
      }
      if (url.includes("/catalog/runs/run-alerts-1/progress")) {
        return jsonResponse(alertsProgress);
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      if (url.includes("/catalog/review-queue")) {
        return jsonResponse({ items: [] });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getAllByText("Classify Backlog After Scrape").length).toBeGreaterThan(0);
    });
    expect(screen.getAllByText("Scrape finished, but classification still has queued backlog.").length).toBeGreaterThan(0);
  });

  it("renders a Cancel + Requeue button when no_eligible_worker_for_required_runtime alert is present and POSTs to remediate-drift on click", async () => {
    const remediateResponse = {
      platform: "instagram",
      account_handle: "bravotv",
      candidate_job_count: 1,
      candidate_runs: [
        {
          run_id: "run-stuck-1",
          run_status: "running",
          job_ids: ["job-1"],
          job_statuses: ["queued"],
          job_types: ["history_discovery"],
          runner_strategy: "newest_first_frontier",
          partition_strategy: "newest_first_frontier",
          catalog_action: "backfill",
        },
      ],
      cancelled_runs: [{ run_id: "run-stuck-1", status: "cancelled" }],
      requeued_canary: { run_id: "run-canary-2", status: "queued" },
    };

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          catalog_recent_runs: [{ run_id: "run-stuck-1", status: "running", created_at: "2026-04-20T17:09:36.000Z" }],
        });
      }
      if (url.includes("/catalog/runs/run-stuck-1/progress")) {
        return jsonResponse({
          run_id: "run-stuck-1",
          run_status: "running",
          run_state: "discovering",
          source_scope: "network",
          alerts: [
            {
              code: "no_eligible_worker_for_required_runtime",
              severity: "warning",
              message:
                "Queued jobs for this run require a worker runtime that no live worker currently matches.",
              required_runtime: { label: "modal:main · im-AAA" },
              observed_runtime_labels: ["modal:main · im-BBB"],
            },
          ],
          stages: {},
          per_handle: [],
          recent_log: [],
        });
      }
      if (url.includes("/catalog/remediate-drift")) {
        expect(init?.method).toBe("POST");
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
        expect(body.requeue_canary).toBe(true);
        return jsonResponse(remediateResponse);
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse({ items: [], pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 } });
      }
      if (url.includes("/catalog/review-queue")) {
        return jsonResponse({ items: [] });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    const button = await screen.findByRole("button", { name: /cancel \+ requeue clean run/i });
    fireEvent.click(button);

    await waitFor(() => {
      const remediateCalls = mocks.fetchAdminWithAuth.mock.calls.filter(([url]: [RequestInfo | URL]) =>
        String(url).includes("/catalog/remediate-drift"),
      );
      expect(remediateCalls.length).toBeGreaterThan(0);
    });
  });

  it.each(["fresh", "delayed", "stale"])("keeps the superseding run selected with %s snapshot", async (snapshotState) => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: true, account: "bravotv", supported_actions: ["backfill", "sync_recent", "sync_newer"], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          catalog_recent_runs: [{ run_id: "run-old-1", status: "running", created_at: "2026-04-20T17:09:36.000Z" }],
        });
      }
      if (url.includes("/catalog/runs/run-old-1/progress")) {
        return jsonResponse({
          run_id: "run-old-1",
          run_status: "cancelled",
          run_state: "cancelled",
          operational_state: "runtime_superseded",
          worker_runtime: {
            replacement_run_id: "run-new-2",
            auto_requeue_status: "queued",
            runtime_superseded: true,
          },
          alerts: [
            {
              code: "runtime_superseded",
              severity: "warning",
              message: "This run was superseded by a replacement run on the current worker runtime.",
            },
          ],
          stages: {},
          per_handle: [],
          recent_log: [],
        });
      }
      if (url.includes("/snapshot") && url.includes("run_id=run-new-2")) {
        if (snapshotState === "delayed") return new Promise<Response>(() => {});
        return jsonResponse({
          data: {
            summary: {
              ...baseSummary,
              catalog_recent_runs: [
                { run_id: "run-new-2", status: "queued", created_at: "2026-04-20T17:12:00.000Z" },
                { run_id: "run-old-1", status: "cancelled", created_at: "2026-04-20T17:09:36.000Z" },
              ],
            },
            catalog_run_progress: snapshotState === "stale" ? {
              run_id: "run-old-1",
              run_status: "cancelled",
              worker_runtime: { replacement_run_id: "run-new-2", auto_requeue_status: "queued" },
              stages: {}, per_handle: [], recent_log: [],
            } : {
              run_id: "run-new-2",
              run_status: "queued",
              run_state: "discovering",
              alerts: [],
              stages: {},
              per_handle: [],
              recent_log: [],
            },
          },
          generated_at: "2026-04-20T17:12:01.000Z",
        });
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse({ items: [], pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 } });
      }
      if (url.includes("/catalog/review-queue")) {
        return jsonResponse({ items: [] });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(
        mocks.fetchAdminWithAuth.mock.calls.some(([url]: [RequestInfo | URL]) => String(url).includes("run_id=run-new-2")),
      ).toBe(true);
      expect(screen.getByRole("button", { name: "Cancel Run" })).toBeEnabled();
      expect(screen.getByText(/^Run run-new.* is /)).toBeInTheDocument();
    });
  });

  it("does not auto-pivot away from unrelated runs", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          catalog_recent_runs: [{ run_id: "run-archive-1", status: "running", created_at: "2026-04-20T17:09:36.000Z" }],
        });
      }
      if (url.includes("/catalog/runs/run-archive-1/progress")) {
        return jsonResponse({
          run_id: "run-archive-1",
          run_status: "cancelled",
          run_state: "cancelled",
          alerts: [],
          stages: {},
          per_handle: [],
          recent_log: [],
        });
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse({ items: [], pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 } });
      }
      if (url.includes("/catalog/review-queue")) {
        return jsonResponse({ items: [] });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(
        mocks.fetchAdminWithAuth.mock.calls.some(([url]: [RequestInfo | URL]) =>
          String(url).includes("/catalog/runs/run-archive-1/progress"),
        ),
      ).toBe(true);
    });

    expect(
      mocks.fetchAdminWithAuth.mock.calls.some(([url]: [RequestInfo | URL]) => String(url).includes("run_id=run-new-2")),
    ).toBe(false);
  });

  it("hides manual remediation only after auto-requeue has a replacement run in queued or running state", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          catalog_recent_runs: [{ run_id: "run-stuck-2", status: "cancelled", created_at: "2026-04-20T17:09:36.000Z" }],
        });
      }
      if (url.includes("/catalog/runs/run-stuck-2/progress")) {
        return jsonResponse({
          run_id: "run-stuck-2",
          run_status: "cancelled",
          run_state: "cancelled",
          worker_runtime: {
            replacement_run_id: "run-clean-3",
            auto_requeue_status: "queued",
            runtime_superseded: true,
          },
          alerts: [
            {
              code: "no_eligible_worker_for_required_runtime",
              severity: "warning",
              message: "Queued jobs for this run require a worker runtime that no live worker currently matches.",
            },
          ],
          stages: {},
          per_handle: [],
          recent_log: [],
        });
      }
      if (url.includes("/snapshot") && url.includes("run_id=run-clean-3")) {
        return jsonResponse({
          data: {
            summary: {
              ...baseSummary,
              catalog_recent_runs: [{ run_id: "run-clean-3", status: "queued", created_at: "2026-04-20T17:12:00.000Z" }],
            },
            catalog_run_progress: {
              run_id: "run-clean-3",
              run_status: "queued",
              run_state: "discovering",
              alerts: [],
              stages: {},
              per_handle: [],
              recent_log: [],
            },
          },
          generated_at: "2026-04-20T17:12:01.000Z",
        });
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse({ items: [], pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 } });
      }
      if (url.includes("/catalog/review-queue")) {
        return jsonResponse({ items: [] });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /cancel \+ requeue clean run/i })).not.toBeInTheDocument();
    });
  });

  it("keeps manual remediation visible when auto-requeue failed or is unknown", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          catalog_recent_runs: [{ run_id: "run-stuck-3", status: "running", created_at: "2026-04-20T17:09:36.000Z" }],
        });
      }
      if (url.includes("/catalog/runs/run-stuck-3/progress")) {
        return jsonResponse({
          run_id: "run-stuck-3",
          run_status: "running",
          run_state: "discovering",
          worker_runtime: {
            replacement_run_id: "run-clean-4",
            auto_requeue_status: "failed",
            runtime_superseded: false,
          },
          alerts: [
            {
              code: "no_eligible_worker_for_required_runtime",
              severity: "warning",
              message: "Queued jobs for this run require a worker runtime that no live worker currently matches.",
            },
          ],
          stages: {},
          per_handle: [],
          recent_log: [],
        });
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse({ items: [], pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 } });
      }
      if (url.includes("/catalog/review-queue")) {
        return jsonResponse({ items: [] });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    expect(await screen.findByRole("button", { name: /cancel \+ requeue clean run/i })).toBeInTheDocument();
  });

  it("uses shared-profile network metadata in the header and source status", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          network_name: "Bravo",
          source_status: [
            {
              id: "shared-source-1",
              source_scope: "network",
              network_name: "Bravo",
              profile_kind: "network_streaming",
              assignment_mode: "multi_show_match",
              metadata: {},
              last_scrape_status: "completed",
              last_scrape_at: "2026-04-02T23:18:10.000Z",
            },
          ],
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="stats" />);

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Instagram · Bravo · @bravotv" })).toBeInTheDocument();
    });
    expect(screen.getByText("Source Status")).toBeInTheDocument();
    expect(screen.getAllByText("Bravo").length).toBeGreaterThan(0);
    expect(screen.getByText(/network streaming · multi show match · network/i)).toBeInTheDocument();
  });

  it("uses catalog run status when source scrape status has never been recorded", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          network_name: "Peacock",
          last_catalog_run_at: "2026-03-17T12:00:00.000Z",
          last_catalog_run_status: "completed",
          source_status: [
            {
              id: "shared-source-1",
              source_scope: "peacock",
              network_name: "Peacock",
              profile_kind: "network_streaming",
              assignment_mode: "multi_show_match",
              metadata: {},
              last_scrape_status: null,
              last_scrape_at: null,
            },
          ],
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="thetraitorsus" activeTab="stats" />);

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Instagram · Peacock · @thetraitorsus" })).toBeInTheDocument();
    });
    expect(screen.getByText((content: string) => content.startsWith("Catalog Completed · Last catalog"))).toBeInTheDocument();
    expect(screen.queryByText(/Scrape Not run/i)).not.toBeInTheDocument();
  });

  it("shows a dispatch-blocked banner with the configured Modal target when dispatch resolution fails", async () => {
    const blockedSummary = {
      ...baseSummary,
      account_handle: "bravodailydish",
      catalog_recent_runs: [
        {
          run_id: "run-modal-blocked-1",
          status: "queued",
          created_at: "2026-03-26T01:13:50.000Z",
        },
      ],
    };
    const blockedProgress = {
      run_id: "run-modal-blocked-1",
      run_status: "queued",
      source_scope: "network",
      stages: {
        shared_account_discovery: {
          jobs_total: 1,
          jobs_completed: 0,
          jobs_failed: 0,
          jobs_active: 1,
          jobs_running: 0,
          jobs_waiting: 1,
          scraped_count: 0,
          saved_count: 0,
        },
      },
      per_handle: [],
      recent_log: [],
      dispatch_health: {
        queued_unclaimed_jobs: 0,
        dispatch_blocked_jobs: 1,
        modal_pending_jobs: 0,
        modal_running_unclaimed_jobs: 0,
        retrying_dispatch_jobs: 0,
        stale_dispatch_failed_jobs: 0,
        latest_dispatch_requested_at: "2026-03-26T01:13:50.000Z",
        latest_dispatch_backend: "modal",
        latest_dispatch_error_code: "modal_dispatch_failed",
        latest_dispatch_error:
          "Lookup failed for Function 'run_social_job' from the 'trr-backend-jobs' app: App 'trr-backend-jobs' not found in environment 'main'.",
        latest_remote_blocked_reason: "modal_app_not_found",
        configured_app_name: "trr-backend-jobs",
        configured_function_name: "run_social_job",
        modal_environment: "main",
        max_stale_dispatch_retries: 3,
      },
      summary: {
        total_jobs: 1,
        completed_jobs: 0,
        failed_jobs: 0,
        active_jobs: 1,
        items_found_total: 0,
      },
    };

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: blockedSummary,
          catalog_run_progress: blockedProgress,
          generated_at: "2026-04-09T03:00:00.000Z",
        });
      }
      if (url.includes("/summary")) {
        return jsonResponse(blockedSummary);
      }
      if (url.includes("/catalog/runs/run-modal-blocked-1/progress")) {
        return jsonResponse(blockedProgress);
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      if (url.includes("/catalog/review-queue")) {
        return jsonResponse({ items: [] });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravodailydish" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByText("Modal dispatch blocked")).toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: "Backfill Posts" })).toBeDisabled();
    expect(screen.getAllByText(/blocked before claim/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/trr-backend-jobs\.run_social_job in env main/i).length).toBeGreaterThan(0);
    expect(screen.queryByText("Waiting for Modal worker")).not.toBeInTheDocument();
  });

  it("shows retrying remote dispatch when the backend is recovering stale unclaimed Modal dispatches", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          catalog_recent_runs: [
            {
              run_id: "run-retry-1",
              status: "queued",
              created_at: "2026-03-22T09:45:33.000Z",
            },
          ],
        });
      }
      if (url.includes("/catalog/runs/run-retry-1/progress")) {
        return jsonResponse({
          run_id: "run-retry-1",
          run_status: "queued",
          source_scope: "network",
          stages: {
            shared_account_discovery: {
              jobs_total: 1,
              jobs_completed: 0,
              jobs_failed: 0,
              jobs_active: 1,
              jobs_running: 0,
              jobs_waiting: 1,
              scraped_count: 0,
              saved_count: 0,
            },
          },
          per_handle: [],
          recent_log: [],
          dispatch_health: {
            queued_unclaimed_jobs: 0,
            retrying_dispatch_jobs: 1,
            stale_dispatch_failed_jobs: 0,
            max_stale_dispatch_retries: 3,
          },
          summary: {
            total_jobs: 1,
            completed_jobs: 0,
            failed_jobs: 0,
            active_jobs: 1,
            items_found_total: 0,
          },
        });
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      if (url.includes("/catalog/review-queue")) {
        return jsonResponse({ items: [] });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByText("Retrying remote dispatch")).toBeInTheDocument();
    });
    expect(screen.getAllByText(/retrying remote dispatch after an unclaimed Modal lease expired/i).length).toBeGreaterThan(0);
  });

  it("renders single-runner fallback shared-account posts as catalog fetch with checked counts", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          platform: "tiktok",
          account_handle: "bravotv",
          profile_url: "https://www.tiktok.com/@bravotv",
          total_posts: 10_100,
          catalog_recent_runs: [
            {
              run_id: "run-fallback-fetch-1",
              status: "running",
              created_at: "2026-03-22T10:31:06.000Z",
            },
          ],
        });
      }
      if (url.includes("/catalog/runs/run-fallback-fetch-1/progress")) {
        return jsonResponse({
          run_id: "run-fallback-fetch-1",
          run_status: "running",
          source_scope: "network",
          stages: {
            shared_account_discovery: {
              jobs_total: 1,
              jobs_completed: 1,
              jobs_failed: 0,
              jobs_active: 0,
              jobs_running: 0,
              jobs_waiting: 0,
              scraped_count: 0,
              saved_count: 0,
            },
            shared_account_posts: {
              jobs_total: 1,
              jobs_completed: 0,
              jobs_failed: 0,
              jobs_active: 1,
              jobs_running: 1,
              jobs_waiting: 0,
              scraped_count: 42,
              saved_count: 18,
            },
          },
          per_handle: [
            {
              platform: "tiktok",
              account_handle: "bravotv",
              stage: "shared_account_discovery",
              jobs_total: 1,
              jobs_completed: 1,
              jobs_failed: 0,
              jobs_active: 0,
              jobs_running: 0,
              jobs_waiting: 0,
              scraped_count: 0,
              saved_count: 0,
              has_started: true,
              next_stage: "shared_account_posts",
            },
            {
              platform: "tiktok",
              account_handle: "bravotv",
              stage: "shared_account_posts",
              jobs_total: 1,
              jobs_completed: 0,
              jobs_failed: 0,
              jobs_active: 1,
              jobs_running: 1,
              jobs_waiting: 0,
              scraped_count: 42,
              saved_count: 18,
              has_started: true,
            },
          ],
          recent_log: [
            {
              id: "log-1",
              timestamp: "2026-03-22T10:35:01.000Z",
              platform: "tiktok",
              account_handle: "bravotv",
              stage: "shared_account_posts",
              status: "running",
              line: "Importing TikTok posts",
            },
          ],
          worker_runtime: {
            runner_strategy: "single_runner_fallback",
            partition_strategy: "cursor_breakpoints",
            runner_count: 1,
          },
          summary: {
            total_jobs: 2,
            completed_jobs: 1,
            failed_jobs: 0,
            active_jobs: 1,
            items_found_total: 42,
          },
        });
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      if (url.includes("/catalog/review-queue")) {
        return jsonResponse({ items: [] });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="tiktok" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByText("Fetching catalog posts")).toBeInTheDocument();
    });
    expect(screen.getAllByText("Catalog Fetch").length).toBeGreaterThan(0);
    expect(screen.queryByText("Shard Workers")).not.toBeInTheDocument();
    expect(screen.getAllByText(/42 checked · 18 saved/i).length).toBeGreaterThan(0);
    expect(screen.getByText(/Next Catalog Fetch/)).toBeInTheDocument();
  });

  it("shows an explicit stale-dispatch failure message instead of leaving the page in a fake active state", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          catalog_recent_runs: [
            {
              run_id: "run-stale-fail-1",
              status: "queued",
              created_at: "2026-03-22T09:45:33.000Z",
            },
          ],
        });
      }
      if (url.includes("/catalog/runs/run-stale-fail-1/progress")) {
        return jsonResponse({
          run_id: "run-stale-fail-1",
          run_status: "failed",
          source_scope: "network",
          stages: {
            shared_account_discovery: {
              jobs_total: 1,
              jobs_completed: 0,
              jobs_failed: 1,
              jobs_active: 0,
              jobs_running: 0,
              jobs_waiting: 0,
              scraped_count: 0,
              saved_count: 0,
            },
          },
          per_handle: [],
          recent_log: [],
          dispatch_health: {
            queued_unclaimed_jobs: 0,
            retrying_dispatch_jobs: 0,
            stale_dispatch_failed_jobs: 1,
            max_stale_dispatch_retries: 3,
          },
          summary: {
            total_jobs: 1,
            completed_jobs: 0,
            failed_jobs: 1,
            active_jobs: 0,
            items_found_total: 0,
          },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getAllByText(/Cancel this run before retrying/i).length).toBeGreaterThan(0);
    });
    expect(screen.queryByRole("button", { name: "Cancel Run" })).not.toBeInTheDocument();
  });

  it("keeps catalog runs locked after cancel is requested when confirmation refreshes time out", async () => {
    const cancelCalls: string[] = [];
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    let summaryCalls = 0;
    let snapshotCalls = 0;
    const runningSummaryBody = {
      ...baseSummary,
      catalog_recent_runs: [
        {
          run_id: "cancelok1-run",
          status: "running",
          created_at: "2026-03-22T07:45:33.000Z",
        },
      ],
    };
    const runningProgressBody = {
      run_id: "cancelok1-run",
      run_status: "running",
      source_scope: "network",
      stages: {},
      per_handle: [],
      recent_log: [],
      summary: {
        total_jobs: 1,
        completed_jobs: 0,
        failed_jobs: 0,
        active_jobs: 1,
        items_found_total: 10,
      },
    };

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        snapshotCalls += 1;
        // First snapshot returns the running run; later snapshots time out so the
        // component falls back to /summary (also timing out) — this exercises the
        // "cancel success stays visible despite refresh failures" path.
        if (snapshotCalls === 1) {
          return jsonResponse({
            summary: runningSummaryBody,
            catalog_run_progress: runningProgressBody,
            generated_at: "2026-03-22T07:50:00.000Z",
          });
        }
        return jsonResponse({ error: "TRR-Backend request timed out." }, 504);
      }
      if (url.includes("/summary")) {
        summaryCalls += 1;
        if (summaryCalls === 1) {
          return jsonResponse(runningSummaryBody);
        }
        return jsonResponse({ error: "TRR-Backend request timed out." }, 504);
      }
      if (url.includes("/catalog/runs/cancelok1-run/progress")) {
        return jsonResponse(runningProgressBody);
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      if (url.includes("/catalog/review-queue")) {
        return jsonResponse({ items: [] });
      }
      if (url.includes("/cancel")) {
        expect(init?.method).toBe("POST");
        cancelCalls.push(url);
        return jsonResponse({ ok: true });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Cancel Run" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Cancel Run" }));

    await waitFor(() => {
      expect(cancelCalls).toEqual([expect.stringContaining("/catalog/runs/cancelok1-run/cancel")]);
    });
    expect(cancelCalls).toEqual([expect.stringContaining("/catalog/runs/cancelok1-run/cancel")]);
    expect(screen.getByRole("button", { name: "Backfill Posts" })).toBeDisabled();
    // This case is about avoiding a false local cancellation when the
    // follow-up summary refresh times out; the stale running snapshot should
    // keep launch controls locked until a later authoritative poll lands.
    expect(screen.queryByText("TRR-Backend request timed out.")).not.toBeInTheDocument();
    confirmSpy.mockRestore();
  });

  it("reconciles a cancel attempt when the first cancel request fails but the run is already cancelled upstream", async () => {
    const cancelCalls: string[] = [];
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    let progressCalls = 0;

    const runningSummary = {
      ...baseSummary,
      catalog_recent_runs: [
        {
          run_id: "cancel-race-1",
          status: "running",
          created_at: "2026-03-22T10:05:20.000Z",
        },
      ],
    };
    const runningProgress = {
      run_id: "cancel-race-1",
      run_status: "running",
      source_scope: "network",
      completed_at: null,
      stages: {
        shared_account_discovery: {
          jobs_total: 1,
          jobs_completed: 1,
          jobs_failed: 0,
          jobs_active: 0,
          jobs_running: 0,
          jobs_waiting: 0,
          scraped_count: 33,
          saved_count: 33,
        },
      },
      per_handle: [],
      recent_log: [],
      summary: {
        total_jobs: 2,
        completed_jobs: 1,
        failed_jobs: 0,
        active_jobs: 1,
        items_found_total: 33,
      },
    };
    const cancelledProgress = {
      ...runningProgress,
      run_status: "cancelled",
      completed_at: "2026-03-22T10:14:53.000Z",
      summary: {
        ...runningProgress.summary,
        completed_jobs: 2,
        active_jobs: 0,
      },
    };

    let cancelAttempted = false;

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        // Before the cancel attempt, snapshot polling shows the run as running. After
        // the user clicks Cancel and the reconcile flow discovers the upstream
        // cancellation, subsequent snapshot polls should return the cancelled state
        // so they don't re-assert a "running" UI.
        return jsonResponse({
          summary: runningSummary,
          catalog_run_progress: cancelAttempted ? cancelledProgress : runningProgress,
          generated_at: "2026-04-09T03:00:00.000Z",
        });
      }
      if (url.includes("/summary")) {
        return jsonResponse(runningSummary);
      }
      if (url.includes("/catalog/runs/cancel-race-1/progress")) {
        progressCalls += 1;
        // The reconcile flow should observe the upstream cancellation.
        return jsonResponse(cancelledProgress);
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      if (url.includes("/catalog/review-queue")) {
        return jsonResponse({ items: [] });
      }
      if (url.includes("/cancel")) {
        expect(init?.method).toBe("POST");
        cancelCalls.push(url);
        cancelAttempted = true;
        return jsonResponse(
          { error: "Could not reach TRR-Backend. Confirm TRR-Backend is running and TRR_API_URL is correct." },
          502,
        );
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="tiktok" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Cancel Run" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Cancel Run" }));

    await waitFor(() => {
      expect(screen.getByText("Cancelled run cancel-r.")).toBeInTheDocument();
    });
    expect(cancelCalls).toEqual([expect.stringContaining("/catalog/runs/cancel-race-1/cancel")]);
    expect(progressCalls).toBeGreaterThanOrEqual(1);
    expect(screen.queryByRole("button", { name: "Cancel Run" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Backfill Posts" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Sync Recent" })).toBeEnabled();
    confirmSpy.mockRestore();
  });

  it("keeps a queued run non-terminal until cancel confirmation is observed", async () => {
    const cancelCalls: string[] = [];
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    let cancelled = false;
    const buildSummary = () => ({
      ...baseSummary,
      catalog_recent_runs: cancelled
        ? []
        : [
            {
              run_id: "queued-run-1",
              status: "queued",
              created_at: "2026-03-22T09:45:33.000Z",
            },
          ],
    });
    const queuedProgress = {
      run_id: "queued-run-1",
      run_status: "queued",
      source_scope: "network",
      stages: {
        shared_account_discovery: {
          jobs_total: 1,
          jobs_completed: 0,
          jobs_failed: 0,
          jobs_active: 1,
          jobs_running: 0,
          jobs_waiting: 1,
          scraped_count: 0,
          saved_count: 0,
        },
      },
      per_handle: [],
      recent_log: [],
      dispatch_health: {
        queued_unclaimed_jobs: 1,
        retrying_dispatch_jobs: 0,
        stale_dispatch_failed_jobs: 0,
        latest_dispatch_requested_at: "2026-03-22T09:45:33.000Z",
        max_stale_dispatch_retries: 3,
      },
      summary: {
        total_jobs: 1,
        completed_jobs: 0,
        failed_jobs: 0,
        active_jobs: 1,
        items_found_total: 0,
      },
    };

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: buildSummary(),
          catalog_run_progress: cancelled ? null : queuedProgress,
          generated_at: "2026-03-22T09:50:00.000Z",
        });
      }
      if (url.includes("/summary")) {
        return jsonResponse(buildSummary());
      }
      if (url.includes("/catalog/runs/queued-run-1/progress")) {
        return jsonResponse(queuedProgress);
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      if (url.includes("/catalog/review-queue")) {
        return jsonResponse({ items: [] });
      }
      if (url.includes("/cancel")) {
        expect(init?.method).toBe("POST");
        cancelled = true;
        cancelCalls.push(url);
        return jsonResponse({ ok: true });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="tiktok" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Cancel Run" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Cancel Run" }));

    expect(
      await screen.findByText(
        "Cancel requested for run queued-r. No queued jobs were available to cancel; claimed work may still finish before workers stop. Waiting for backend confirmation.",
      ),
    ).toBeInTheDocument();
    expect(cancelCalls).toEqual([expect.stringContaining("/catalog/runs/queued-run-1/cancel")]);
    expect(screen.queryByText("Cancelled run queued-r.")).not.toBeInTheDocument();
    confirmSpy.mockRestore();
  });

  it(
    "hides a dismissed run and keeps it hidden after the dismiss request resolves",
    async () => {
      mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
        if (url.includes("/summary")) {
          return jsonResponse({
            ...baseSummary,
            catalog_recent_runs: [
              {
                run_id: "run-dismiss-now",
                status: "cancelled",
                created_at: "2026-03-19T22:00:00.000Z",
                completed_at: "2026-03-19T23:00:00.000Z",
              },
            ],
          });
        }
        if (url.includes("/snapshot")) {
          return jsonResponse({
            summary: {
              ...baseSummary,
              catalog_recent_runs: [
                {
                  run_id: "run-dismiss-now",
                  status: "cancelled",
                  created_at: "2026-03-19T22:00:00.000Z",
                  completed_at: "2026-03-19T23:00:00.000Z",
                },
              ],
            },
            catalog_run_progress: null,
            generated_at: "2026-03-19T23:00:00.000Z",
          });
        }
        if (url.includes("/catalog/runs/run-dismiss-now/dismiss")) {
          expect(init?.method).toBe("POST");
          return jsonResponse({ ok: true });
        }
        throw new Error(`Unhandled request: ${url}`);
      });

      const { unmount } = render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

      const dismissButtons = await screen.findAllByRole("button", { name: "Dismiss" });
      expect(dismissButtons).toHaveLength(1);

      fireEvent.click(dismissButtons[0]);

      await waitFor(() => {
        expect(screen.queryAllByRole("button", { name: "Dismiss" })).toHaveLength(0);
      });
      expect(screen.queryByText("No active catalog run. Ready to start the next backfill.")).not.toBeInTheDocument();
      unmount();
    },
    12_000,
  );

  it("shows restart backfill after a terminal catalog run", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          catalog_recent_runs: [
            {
              run_id: "run-failed-1",
              status: "failed",
              created_at: "2026-03-18T11:00:00.000Z",
            },
          ],
        });
      }
      if (url.includes("/catalog/runs/run-failed-1/progress")) {
        return jsonResponse({
          run_id: "run-failed-1",
          run_status: "failed",
          source_scope: "network",
          stages: {},
          per_handle: [],
          recent_log: [],
          summary: {
            total_jobs: 1,
            completed_jobs: 0,
            failed_jobs: 1,
            active_jobs: 0,
            items_found_total: 0,
          },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Backfill Posts" })).toBeInTheDocument();
    });
    expect(screen.queryByRole("button", { name: "Restart Backfill" })).not.toBeInTheDocument();
    expect(screen.queryByText("No active catalog run. Ready to start the next backfill.")).not.toBeInTheDocument();
  });

  it("prefers live catalog-backed summary cards while a frontier run is active", async () => {
    const frontierSummary = {
      ...baseSummary,
      total_posts: 16475,
      total_engagement: 1200,
      total_views: 5000,
      last_post_at: "2026-03-17T14:00:00.000Z",
      catalog_total_posts: 4088,
      live_catalog_total_posts: 16474,
      live_catalog_total_engagement: 8359747,
      live_catalog_total_views: 110072264,
      live_catalog_last_post_at: "2026-02-22T21:30:00.000Z",
      catalog_recent_runs: [
        {
          run_id: "run-live-1",
          status: "running",
          created_at: "2026-03-20T15:14:42.000Z",
        },
      ],
    };
    const frontierProgress = {
      run_id: "run-live-1",
      run_status: "running",
      source_scope: "network",
      stages: {
        shared_account_discovery: {
          jobs_total: 1,
          jobs_completed: 1,
          jobs_failed: 0,
          jobs_active: 0,
          jobs_running: 0,
          jobs_waiting: 0,
          scraped_count: 33,
          saved_count: 33,
        },
        shared_account_posts: {
          jobs_total: 1,
          jobs_completed: 1,
          jobs_failed: 0,
          jobs_active: 0,
          jobs_running: 0,
          jobs_waiting: 0,
          scraped_count: 16474,
          saved_count: 16474,
        },
        post_classify: {
          jobs_total: 500,
          jobs_completed: 71,
          jobs_failed: 71,
          jobs_active: 2,
          jobs_running: 2,
          jobs_waiting: 427,
          scraped_count: 198,
          saved_count: 0,
        },
      },
      per_handle: [],
      recent_log: [],
      frontier: {
        strategy: "newest_first_frontier",
        pages_scanned: 500,
        posts_checked: 16474,
        posts_saved: 16474,
        transport: "authenticated",
      },
      post_progress: {
        completed_posts: 16474,
        matched_posts: 16474,
        total_posts: 16475,
      },
      scrape_complete: true,
      classify_incomplete: true,
      summary: {
        total_jobs: 502,
        completed_jobs: 72,
        failed_jobs: 71,
        active_jobs: 2,
        items_found_total: 16474,
      },
    };
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: frontierSummary,
          catalog_run_progress: frontierProgress,
          generated_at: "2026-03-20T15:20:00.000Z",
        });
      }
      if (url.includes("/summary")) {
        return jsonResponse(frontierSummary);
      }
      if (url.includes("/catalog/runs/run-live-1/progress")) {
        return jsonResponse(frontierProgress);
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse({ items: [], pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 } });
      }
      if (url.includes("/catalog/review-queue")) {
        return jsonResponse({ items: [] });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByText("16,474 / 16,475")).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(
        screen.getByText(
          "Catalog fetch is complete. Saved catalog totals and hashtags are live while post classification finishes in the background.",
        ),
      ).toBeInTheDocument();
    });
  });

  it(
    "does not re-poll the heavy summary while an active run is still running",
    async () => {
      let summaryCalls = 0;

      mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
        const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
        if (url.includes("/summary")) {
          summaryCalls += 1;
          return jsonResponse({
            ...baseSummary,
            total_posts: 16475,
            catalog_total_posts: 4088,
            live_catalog_total_posts: summaryCalls === 1 ? 1001 : 1234,
            live_catalog_total_engagement: 2000,
            live_catalog_total_views: 3000,
            live_catalog_last_post_at: "2026-03-20T16:00:00.000Z",
            catalog_recent_runs: [
              {
                run_id: "run-refresh-1",
                status: "running",
                created_at: "2026-03-20T15:14:42.000Z",
              },
            ],
          });
        }
        if (url.includes("/catalog/runs/run-refresh-1/progress")) {
          return jsonResponse({
            run_id: "run-refresh-1",
            run_status: "running",
            source_scope: "network",
            stages: {
              shared_account_discovery: {
                jobs_total: 1,
                jobs_completed: 1,
                jobs_failed: 0,
                jobs_active: 0,
                jobs_running: 0,
                jobs_waiting: 0,
                scraped_count: 33,
                saved_count: 33,
              },
              shared_account_posts: {
                jobs_total: 1,
                jobs_completed: 0,
                jobs_failed: 0,
                jobs_active: 1,
                jobs_running: 1,
                jobs_waiting: 0,
                scraped_count: 1001,
                saved_count: 1001,
              },
            },
            per_handle: [],
            recent_log: [],
            frontier: {
              strategy: "newest_first_frontier",
              pages_scanned: 31,
              posts_checked: 1001,
              posts_saved: 1001,
              transport: "public",
            },
            post_progress: {
              completed_posts: 1001,
              matched_posts: 1001,
              total_posts: 16475,
            },
            summary: {
              total_jobs: 2,
              completed_jobs: 1,
              failed_jobs: 0,
              active_jobs: 1,
              items_found_total: 1001,
            },
          });
        }
        throw new Error(`Unhandled request: ${url}`);
      });

      const { unmount } = render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="stats" />);

      await waitFor(() => {
        expect(screen.getByText("1,001 / 16,475")).toBeInTheDocument();
      });

      expect(summaryCalls).toBe(1);
      expect(screen.queryByText("1,234")).not.toBeInTheDocument();
      unmount();
    },
    12_000,
  );

  it(
    "keeps the last good summary visible without retrying timed-out summaries during an active run",
    async () => {
      let summaryCalls = 0;

      mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
        const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
        if (url.includes("/summary")) {
          summaryCalls += 1;
          if (summaryCalls === 1) {
            return jsonResponse({
              ...baseSummary,
              catalog_recent_runs: [
                {
                  run_id: "run-timeout-1",
                  status: "running",
                  created_at: "2026-03-20T15:14:42.000Z",
                },
              ],
            });
          }
          return jsonResponse({ error: "TRR-Backend request timed out." }, 504);
        }
        if (url.includes("/catalog/runs/run-timeout-1/progress")) {
          return jsonResponse({
            run_id: "run-timeout-1",
            run_status: "running",
            source_scope: "network",
            stages: {},
            per_handle: [],
            recent_log: [],
            summary: {
              total_jobs: 2,
              completed_jobs: 0,
              failed_jobs: 0,
              active_jobs: 2,
              items_found_total: 24,
            },
          });
        }
        throw new Error(`Unhandled request: ${url}`);
      });

      const { unmount } = render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="stats" />);

      await waitFor(() => {
        expect(screen.getByRole("heading", { name: "Top Hashtags" })).toBeInTheDocument();
      });

      expect(summaryCalls).toBe(1);
      expect(screen.getByRole("heading", { name: "Top Hashtags" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Cancel Run" })).toBeInTheDocument();
      unmount();
    },
    12_000,
  );

  it("clears stale summary content when switching to a different handle", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        if (url.includes("/bravotv/summary")) {
          return jsonResponse({
            ...baseSummary,
            source_status: [
              {
                id: "source-bravo-network",
                network_name: "Bravo network source",
                source_scope: "network",
                profile_kind: "shared_profile",
                assignment_mode: "multi_show_match",
              },
            ],
          });
        }
        if (url.includes("/bravowwhl/summary")) {
          return jsonResponse({ error: "TRR-Backend request timed out." }, 504);
        }
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    const { rerender } = render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="stats" />);

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Source Status" })).toBeInTheDocument();
    });
    expect(screen.getByText("Bravo network source")).toBeInTheDocument();

    rerender(<SocialAccountProfilePage platform="instagram" handle="bravowwhl" activeTab="stats" />);

    await waitFor(() => {
      expect(
        screen.getByText("Account summary temporarily unavailable. Saved profile totals may be stale until the summary reloads."),
      ).toBeInTheDocument();
    });
    expect(screen.queryByRole("heading", { name: "Source Status" })).not.toBeInTheDocument();
    expect(screen.queryByText("Bravo network source")).not.toBeInTheDocument();
  });

  it("loads authoritative all-time hashtags on the Instagram stats tab from the hashtags endpoint", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return profileSnapshotResponse({
          ...baseSummary,
          top_hashtags: [],
        });
      }
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          top_hashtags: [],
        });
      }
      if (url.includes("/hashtags")) {
        return jsonResponse({
          items: [
            {
              hashtag: "alltime",
              display_hashtag: "#alltime",
              usage_count: 88,
              first_seen_at: "2026-01-01T12:00:00.000Z",
              latest_seen_at: "2026-03-20T14:00:29.000Z",
            },
          ],
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="stats" />);
    expect(await screen.findByText("#alltime")).toBeInTheDocument();
    expect(screen.queryByText("#summaryonly")).not.toBeInTheDocument();
    expect(
      mocks.fetchAdminWithAuth.mock.calls.some(([input]) =>
        String(input) === "/api/admin/trr-api/social/profiles/instagram/bravotv/hashtags",
      ),
    ).toBe(true);
  });

  it("updates stats-tab hashtags when operators change the window selector", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return profileSnapshotResponse({
          ...baseSummary,
          top_hashtags: [],
        });
      }
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          top_hashtags: [],
        });
      }
      if (url.includes("/hashtags?window=30d")) {
        return jsonResponse({
          items: [
            {
              hashtag: "monthonly",
              display_hashtag: "#monthonly",
              usage_count: 12,
              first_seen_at: "2026-03-01T12:00:00.000Z",
              latest_seen_at: "2026-03-20T14:00:29.000Z",
            },
          ],
        });
      }
      if (url.includes("/hashtags?window=7d")) {
        return jsonResponse({
          items: [
            {
              hashtag: "weekonly",
              display_hashtag: "#weekonly",
              usage_count: 5,
              first_seen_at: "2026-03-27T12:00:00.000Z",
              latest_seen_at: "2026-04-02T14:00:29.000Z",
            },
          ],
        });
      }
      if (url.includes("/hashtags")) {
        return jsonResponse({
          items: [
            {
              hashtag: "alltime",
              display_hashtag: "#alltime",
              usage_count: 88,
              first_seen_at: "2026-01-01T12:00:00.000Z",
              latest_seen_at: "2026-03-20T14:00:29.000Z",
            },
          ],
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="stats" />);
    await waitFor(() => {
      expect(screen.getByText("#alltime")).toBeInTheDocument();
    });

    fireEvent.change(screen.getByRole("combobox", { name: "Window" }), {
      target: { value: "30d" },
    });

    await waitFor(() => {
      expect(screen.getByText("#monthonly")).toBeInTheDocument();
    });
    expect(screen.queryByText("#summaryonly")).not.toBeInTheDocument();
    expect(
      mocks.fetchAdminWithAuth.mock.calls.some(([input]) =>
        String(input).includes("/api/admin/trr-api/social/profiles/instagram/bravotv/hashtags?window=30d"),
      ),
    ).toBe(true);

    fireEvent.change(screen.getByRole("combobox", { name: "Window" }), {
      target: { value: "7d" },
    });

    await waitFor(() => {
      expect(screen.getByText("#weekonly")).toBeInTheDocument();
    });
    expect(
      mocks.fetchAdminWithAuth.mock.calls.some(([input]) =>
        String(input).includes("/api/admin/trr-api/social/profiles/instagram/bravotv/hashtags?window=7d"),
      ),
    ).toBe(true);
  });

  it("shows stats-tab hashtag request errors instead of falling back to the summary preview", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return profileSnapshotResponse({
          ...baseSummary,
          top_hashtags: [],
        });
      }
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          top_hashtags: [],
        });
      }
      if (url.includes("/hashtags")) {
        return jsonResponse(
          {
            error: "Local TRR-Backend is saturated. Showing last successful data while retrying.",
            code: "BACKEND_SATURATED",
            retryable: true,
            upstream_status: 503,
            upstream_detail_code: "DATABASE_SERVICE_UNAVAILABLE",
          },
          503,
        );
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="stats" />);
    await waitFor(() => {
      expect(screen.getByText("Hashtag data is retryable while the backend is busy.")).toBeInTheDocument();
    });
    expect(screen.queryByText("#summaryonly")).not.toBeInTheDocument();
  });

  it("preserves cached all-time hashtags when a later retry for that window is retryably saturated", async () => {
    let allTimeRequestCount = 0;

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return profileSnapshotResponse(baseSummary);
      }
      if (url.includes("/summary")) {
        return jsonResponse(baseSummary);
      }
      if (url.includes("/hashtags?window=30d")) {
        return jsonResponse({
          items: [
            {
              hashtag: "monthonly",
              display_hashtag: "#monthonly",
              usage_count: 12,
              first_seen_at: "2026-03-01T12:00:00.000Z",
              latest_seen_at: "2026-03-20T14:00:29.000Z",
            },
          ],
        });
      }
      if (url.includes("/hashtags/timeline")) {
        return jsonResponse({
          platform: "instagram",
          account_handle: "bravotv",
          years: [],
          series: [],
          top_rank_limit: 10,
          off_chart_rank: 11,
        });
      }
      if (url.includes("/hashtags")) {
        allTimeRequestCount += 1;
        if (allTimeRequestCount === 1) {
          return jsonResponse({
            items: [
              {
                hashtag: "alltime",
                display_hashtag: "#alltime",
                usage_count: 88,
                first_seen_at: "2026-01-01T12:00:00.000Z",
                latest_seen_at: "2026-03-20T14:00:29.000Z",
              },
            ],
          });
        }
        return jsonResponse(
          {
            error: "Local TRR-Backend is saturated. Showing last successful data while retrying.",
            code: "BACKEND_SATURATED",
            retryable: true,
            upstream_status: 503,
            upstream_detail_code: "DATABASE_SERVICE_UNAVAILABLE",
            upstream_detail: {
              code: "DATABASE_SERVICE_UNAVAILABLE",
              reason: "session_pool_capacity",
              message:
                "Database service unavailable: Supabase session-pool capacity is saturated. Reduce local DB concurrency or use the explicit local fallback lane.",
            },
          },
          503,
        );
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="hashtags" />);
    await waitFor(() => {
      expect(screen.getByText("#alltime")).toBeInTheDocument();
    });

    fireEvent.change(screen.getByRole("combobox", { name: "Window" }), {
      target: { value: "30d" },
    });

    await waitFor(() => {
      expect(screen.getByText("#monthonly")).toBeInTheDocument();
    });

    fireEvent.change(screen.getByRole("combobox", { name: "Window" }), {
      target: { value: "all" },
    });

    await waitFor(() => {
      expect(screen.getByText("Hashtag data is retryable while the backend is busy.")).toBeInTheDocument();
    });
    expect(screen.getByText("#alltime")).toBeInTheDocument();
    expect(screen.queryByText("No hashtags found yet.")).not.toBeInTheDocument();
  });

  it.each(["completed", "cancelled", "failed"])("uses accurate terminal %s status copy and unlocks actions", async (status) => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: true, account: "bravotv", supported_actions: ["backfill", "sync_recent", "sync_newer"], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          total_posts: 16475,
          live_catalog_total_posts: 16474,
          catalog_recent_runs: [
            {
              run_id: "run-scrape-complete-1",
              status: "running",
              created_at: "2026-03-20T15:14:42.000Z",
            },
          ],
        });
      }
      if (url.includes("/catalog/runs/run-scrape-complete-1/progress")) {
        return jsonResponse({
          run_id: "run-scrape-complete-1",
          run_status: status,
          source_scope: "network",
          stages: {
            shared_account_discovery: {
              jobs_total: 1,
              jobs_completed: 1,
              jobs_failed: 0,
              jobs_active: 0,
              jobs_running: 0,
              jobs_waiting: 0,
              scraped_count: 33,
              saved_count: 33,
            },
            shared_account_posts: {
              jobs_total: 1,
              jobs_completed: 1,
              jobs_failed: 0,
              jobs_active: 0,
              jobs_running: 0,
              jobs_waiting: 0,
              scraped_count: 16474,
              saved_count: 16474,
            },
            post_classify: {
              jobs_total: 500,
              jobs_completed: 80,
              jobs_failed: 80,
              jobs_active: 2,
              jobs_running: 2,
              jobs_waiting: 418,
              scraped_count: 201,
              saved_count: 0,
            },
          },
          per_handle: [],
          recent_log: [],
          frontier: {
            strategy: "newest_first_frontier",
            pages_scanned: 500,
            posts_checked: 16474,
            posts_saved: 16474,
            transport: "authenticated",
          },
          post_progress: {
            completed_posts: 16474,
            matched_posts: 16474,
            total_posts: 16475,
          },
          scrape_complete: status === "completed",
          classify_incomplete: status === "completed",
          summary: {
            total_jobs: 502,
            completed_jobs: 82,
            failed_jobs: 80,
            active_jobs: 2,
            items_found_total: 16474,
          },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(
        screen.getByText(
          status === "completed"
            ? "Run run-scra is scrape-complete. New backfills are unlocked while classification continues in the background."
            : `Run run-scra is ${status === "cancelled" ? "Cancelled" : "Failed"}. New backfills are unlocked.`,
        ),
      ).toBeInTheDocument();
    });

    expect(screen.queryByRole("button", { name: "Cancel Run" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Backfill Posts" })).toBeEnabled();
    if (status === "completed") expect(screen.getByText("Background")).toBeInTheDocument();
  });

  it("falls back to catalog posts preview when summary catalog totals are zero", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          total_posts: 16475,
          live_total_posts: 16475,
          catalog_total_posts: 0,
          live_catalog_total_posts: 0,
          catalog_last_post_at: null,
          live_catalog_last_post_at: null,
          catalog_recent_runs: [
            {
              run_id: "run-preview-fallback-1",
              status: "completed",
              created_at: "2026-03-20T17:14:42.000Z",
            },
          ],
        });
      }
      if (url.includes("/catalog/posts?page=1&page_size=1&filter=all")) {
        return jsonResponse({
          items: [
            {
              id: "catalog-row-1",
              source_id: "DWG-R4IjjH-",
              platform: "instagram",
              account_handle: "bravotv",
              title: null,
              content: "Captain of the vibe",
              excerpt: "Captain of the vibe",
              url: "https://www.instagram.com/p/DWG-R4IjjH-/",
              profile_url: "https://www.instagram.com/bravotv/",
              posted_at: "2026-03-20T14:06:43.000Z",
              show_id: null,
              show_name: null,
              show_slug: null,
              season_id: null,
              season_number: null,
              hashtags: ["BelowDeck"],
              mentions: [],
              collaborators: [],
              tags: [],
              metrics: {
                likes: 564,
                comments_count: 15,
                views: 0,
                shares: 0,
                retweets: 0,
                replies_count: 0,
                quotes: 0,
                engagement: 579,
              },
              assignment_status: "needs_review",
              assignment_source: null,
              candidate_matches: [],
            },
          ],
          pagination: {
            page: 1,
            page_size: 1,
            total: 16474,
            total_pages: 16474,
          },
        });
      }
      if (url.includes("/catalog/runs/run-preview-fallback-1/progress")) {
        return jsonResponse({
          run_id: "run-preview-fallback-1",
          run_status: "completed",
          source_scope: "network",
          stages: {},
          per_handle: [],
          recent_log: [],
          post_progress: {
            completed_posts: 16474,
            matched_posts: 16474,
            total_posts: 16475,
          },
          summary: {
            total_jobs: 2,
            completed_jobs: 2,
            failed_jobs: 0,
            active_jobs: 0,
            items_found_total: 16474,
          },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="stats" />);

    await waitFor(() => {
      expect(screen.getByText("16,474 / 16,475")).toBeInTheDocument();
    });
    expect(screen.getByText(formatLocalDateTime("2026-03-20T14:06:43.000Z"))).toBeInTheDocument();
  });

  it("falls back to the account total when inspecting a terminal run with no catalog denominator", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          total_posts: 16453,
          catalog_total_posts: 4049,
          catalog_recent_runs: [
            {
              run_id: "run-discovery-only",
              status: "failed",
              created_at: "2026-03-18T18:04:00.000Z",
            },
          ],
        });
      }
      if (url.includes("/catalog/runs/run-discovery-only/progress")) {
        return jsonResponse({
          run_id: "run-discovery-only",
          run_status: "failed",
          source_scope: "network",
          created_at: "2026-03-18T18:04:00.000Z",
          stages: {
            shared_account_discovery: {
              jobs_total: 1,
              jobs_completed: 1,
              jobs_failed: 0,
              jobs_active: 0,
              jobs_running: 0,
              jobs_waiting: 0,
              scraped_count: 0,
              saved_count: 0,
            },
          },
          per_handle: [],
          recent_log: [],
          discovery: {
            status: "completed",
            partition_strategy: "cursor_breakpoints",
            partition_count: 0,
            discovered_count: 0,
            queued_count: 0,
            running_count: 0,
            completed_count: 0,
            failed_count: 0,
            cancelled_count: 0,
          },
          post_progress: {
            completed_posts: 0,
            matched_posts: 0,
            total_posts: null,
          },
          summary: {
            total_jobs: 1,
            completed_jobs: 1,
            failed_jobs: 0,
            active_jobs: 0,
            items_found_total: 0,
          },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "View Details" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "View Details" }));

    await waitFor(() => {
      expect(screen.getAllByText("0%").length).toBeGreaterThanOrEqual(1);
      expect(screen.getByText("0 / 16,453 posts checked")).toBeInTheDocument();
    });
  });

  it("keeps the live account denominator when an active full-history run completes with a stored total", async () => {
    const runId = "run-completed-stored-denominator";
    const summary = {
      ...baseSummary,
      account_handle: "thetraitorsus",
      profile_url: "https://www.instagram.com/thetraitorsus/",
      total_posts: 431,
      live_total_posts: 436,
      catalog_total_posts: 431,
      live_catalog_total_posts: 431,
      catalog_recent_runs: [
        {
          run_id: runId,
          status: "running",
          created_at: "2026-04-30T11:30:00.000Z",
          catalog_action: "backfill",
          catalog_action_scope: "full_history",
        },
      ],
    };
    const progress = {
      run_id: runId,
      run_status: "completed",
      catalog_action: "backfill",
      catalog_action_scope: "full_history",
      source_scope: "thetraitorsus",
      created_at: "2026-04-30T11:30:00.000Z",
      stages: {
        shared_account_posts: {
          jobs_total: 1,
          jobs_completed: 1,
          jobs_failed: 0,
          jobs_active: 0,
          jobs_running: 0,
          jobs_waiting: 0,
          scraped_count: 436,
          saved_count: 431,
        },
      },
      per_handle: [],
      recent_log: [],
      post_progress: {
        completed_posts: 431,
        matched_posts: 431,
        saved_posts: 431,
        total_posts: 431,
      },
      summary: {
        total_jobs: 1,
        completed_jobs: 1,
        failed_jobs: 0,
        active_jobs: 0,
        items_found_total: 436,
      },
    };

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary,
          catalog_run_progress: progress,
          generated_at: "2026-04-30T11:40:00.000Z",
        });
      }
      if (url.includes("/summary")) {
        return jsonResponse(summary);
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="thetraitorsus" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByText("431 / 436 posts checked")).toBeInTheDocument();
    });
    expect(screen.queryByText("431 / 431 posts checked")).not.toBeInTheDocument();
  });

  it("caps displayed catalog progress at the account total", async () => {
    const runId = "run-over-counted-progress";
    const summary = {
      ...baseSummary,
      account_handle: "thetraitorsus",
      profile_url: "https://www.instagram.com/thetraitorsus/",
      total_posts: 436,
      live_total_posts: 436,
      catalog_total_posts: 436,
      live_catalog_total_posts: 436,
      catalog_recent_runs: [
        {
          run_id: runId,
          status: "running",
          created_at: "2026-04-30T11:30:00.000Z",
          catalog_action: "backfill",
          catalog_action_scope: "full_history",
        },
      ],
    };

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary,
          catalog_run_progress: {
            run_id: runId,
            run_status: "running",
            catalog_action: "backfill",
            catalog_action_scope: "full_history",
            source_scope: "thetraitorsus",
            created_at: "2026-04-30T11:30:00.000Z",
            stages: {},
            per_handle: [],
            recent_log: [],
            post_progress: {
              completed_posts: 872,
              matched_posts: 872,
              total_posts: 436,
            },
            summary: {
              total_jobs: 4,
              completed_jobs: 2,
              failed_jobs: 0,
              active_jobs: 0,
              items_found_total: 0,
            },
          },
          generated_at: "2026-04-30T11:40:00.000Z",
        });
      }
      if (url.includes("/summary")) {
        return jsonResponse(summary);
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="thetraitorsus" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByText("436 / 436 posts checked")).toBeInTheDocument();
    });
    expect(screen.queryByText("872 / 436 posts checked")).not.toBeInTheDocument();
    expect(screen.queryByText("872 persisted")).not.toBeInTheDocument();
  });

  it("renders durable detail outcomes and resumes the original manifest scope", async () => {
    const runId = "run-detail-manifest";
    const progress = {
      run_id: runId, run_status: "running", detail_contract_version: 1,
      detail_manifests: { thetraitorsus: { identity: "frozen-manifest", source_scope: "network" } },
      detail_resume_eligible: true,
      detail_outcomes: { total: 10, committed: 4, cached_satisfied: 2, source_unavailable: 1,
        unresolved: 3, failed: 1, retry_wait: 2, resumable: 3, attempted: 12, requests: 15,
        last_progress_at: "2026-09-11T12:00:00Z", next_attempt_at: "2026-09-11T13:00:00Z" },
      stages: {}, per_handle: [], recent_log: [],
      post_progress: { completed_posts: 100, matched_posts: 100, total_posts: 100 },
    };
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/retry-targets")) return jsonResponse({ resumed: true, run_id: runId });
      if (url.includes("/snapshot")) return jsonResponse({ summary: { ...baseSummary,
        catalog_recent_runs: [{ run_id: runId, status: "running" }] }, catalog_run_progress: progress });
      if (url.includes("/progress")) return jsonResponse(progress);
      if (url.includes("/summary")) return jsonResponse(baseSummary);
      throw new Error(`Unhandled request: ${url}`);
    });
    render(<SocialAccountProfilePage platform="instagram" handle="thetraitorsus" activeTab="catalog" />);
    const panel = await screen.findByRole("region", { name: "Post Details target outcomes" });
    expect(within(panel).getByText("Successfully refreshed").nextElementSibling).toHaveTextContent("4");
    expect(within(panel).getByText("Remaining targets").nextElementSibling).toHaveTextContent("3");
    expect(within(panel).getByText("Satisfied from cache").nextElementSibling).toHaveTextContent("2");
    fireEvent.click(within(panel).getByRole("button", { name: "Resume unfinished Post Details" }));
    await waitFor(() => expect(mocks.fetchAdminWithAuth).toHaveBeenCalledWith(
      expect.stringContaining("/catalog/retry-targets"),
      expect.objectContaining({ body: JSON.stringify({ run_id: runId, manifest_identity: "frozen-manifest", source_scope: "network", dispatch_immediately: true }) }),
      expect.anything(),
    ));
  });

  it("does not auto-display completed catalog runs as progress without an active polling target", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot") && url.includes("run_id=4485bca3-ebdc-4a6c-8696-1df2263f7cbf")) {
        return jsonResponse({
          summary: {
            ...baseSummary,
            total_posts: 431,
            live_total_posts: 431,
            catalog_recent_runs: [
              {
                run_id: "4485bca3-ebdc-4a6c-8696-1df2263f7cbf",
                status: "completed",
                created_at: "2026-04-21T15:12:51.564Z",
              },
            ],
          },
          catalog_run_progress: {
            run_id: "4485bca3-ebdc-4a6c-8696-1df2263f7cbf",
            run_status: "completed",
            source_scope: "network",
            created_at: "2026-04-21T15:12:51.564Z",
            stages: {
              shared_account_posts: {
                jobs_total: 1,
                jobs_completed: 1,
                jobs_failed: 0,
                jobs_active: 0,
                jobs_running: 0,
                jobs_waiting: 0,
                scraped_count: 33,
                saved_count: 33,
              },
            },
            per_handle: [],
            recent_log: [],
            post_progress: {
              completed_posts: 33,
              matched_posts: 33,
              total_posts: 431,
            },
            summary: {
              total_jobs: 1,
              completed_jobs: 1,
              failed_jobs: 0,
              active_jobs: 0,
              items_found_total: 33,
            },
          },
          generated_at: "2026-04-21T15:23:31.126Z",
        });
      }
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: {
            ...baseSummary,
            account_handle: "thetraitorsus",
            profile_url: "https://www.instagram.com/thetraitorsus/",
            total_posts: 431,
            live_total_posts: 431,
            catalog_recent_runs: [
              {
                run_id: "4485bca3-ebdc-4a6c-8696-1df2263f7cbf",
                status: "completed",
                created_at: "2026-04-21T15:12:51.564Z",
              },
            ],
          },
          generated_at: "2026-04-21T15:13:00.000Z",
        });
      }
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          account_handle: "thetraitorsus",
          profile_url: "https://www.instagram.com/thetraitorsus/",
          total_posts: 431,
          live_total_posts: 431,
          catalog_recent_runs: [
            {
              run_id: "4485bca3-ebdc-4a6c-8696-1df2263f7cbf",
              status: "completed",
              created_at: "2026-04-21T15:12:51.564Z",
            },
          ],
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="thetraitorsus" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Catalog" })).toBeInTheDocument();
    });
    expect(screen.queryByText("No active catalog run. Ready to start the next backfill.")).not.toBeInTheDocument();

    expect(
      mocks.fetchAdminWithAuth.mock.calls.some(([request]) =>
        String(request).includes("/snapshot?detail=lite&run_id=4485bca3-ebdc-4a6c-8696-1df2263f7cbf"),
      ),
    ).toBe(false);
    expect(screen.queryByText("33 / 431 posts checked")).not.toBeInTheDocument();
    expect(screen.queryByText("Shard Workers")).not.toBeInTheDocument();
  });

  it("does not auto-display cancelled catalog runs as progress without an active polling target", async () => {
    const cancelledRunId = "d9e548f3-3d1e-474f-bb0c-894ea216c973";
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot") && url.includes(`run_id=${cancelledRunId}`)) {
        throw new Error("Cancelled catalog progress should not be hydrated automatically");
      }
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: {
            ...baseSummary,
            account_handle: "thetraitorsus",
            profile_url: "https://www.instagram.com/thetraitorsus/",
            total_posts: 436,
            live_total_posts: 436,
            catalog_recent_runs: [
              {
                run_id: cancelledRunId,
                status: "cancelled",
                created_at: "2026-04-30T14:26:51.184Z",
                catalog_action: "backfill",
                catalog_action_scope: "full_history",
              },
            ],
          },
          generated_at: "2026-04-30T15:41:47.000Z",
        });
      }
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          account_handle: "thetraitorsus",
          profile_url: "https://www.instagram.com/thetraitorsus/",
          total_posts: 436,
          live_total_posts: 436,
          catalog_recent_runs: [
            {
              run_id: cancelledRunId,
              status: "cancelled",
              created_at: "2026-04-30T14:26:51.184Z",
              catalog_action: "backfill",
              catalog_action_scope: "full_history",
            },
          ],
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="thetraitorsus" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Catalog" })).toBeInTheDocument();
    });

    expect(screen.queryByRole("heading", { name: "Active Run Progress" })).not.toBeInTheDocument();
    expect(screen.queryByText("Run cancelled")).not.toBeInTheDocument();
    expect(screen.queryByText("872 / 436 posts checked")).not.toBeInTheDocument();
    expect(
      mocks.fetchAdminWithAuth.mock.calls.some(([request]) =>
        String(request).includes(`/snapshot?detail=lite&run_id=${cancelledRunId}`),
      ),
    ).toBe(false);
  });

  it("does not auto-display completed runs with no stage telemetry", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot") && url.includes("run_id=run-completed-no-stage-telemetry")) {
        return jsonResponse({
          summary: {
            ...baseSummary,
            total_posts: 431,
            live_total_posts: 431,
            catalog_recent_runs: [
              {
                run_id: "run-completed-no-stage-telemetry",
                status: "completed",
                created_at: "2026-04-21T11:35:00.000Z",
              },
            ],
          },
          catalog_run_progress: {
            run_id: "run-completed-no-stage-telemetry",
            run_status: "completed",
            source_scope: "network",
            created_at: "2026-04-21T11:35:00.000Z",
            stages: {},
            per_handle: [],
            recent_log: [],
            post_progress: {
              completed_posts: 0,
              matched_posts: 0,
              saved_posts: 0,
              total_posts: 431,
            },
            summary: {
              total_jobs: 0,
              completed_jobs: 0,
              failed_jobs: 0,
              active_jobs: 0,
              items_found_total: 0,
            },
          },
          generated_at: "2026-04-21T11:40:00.000Z",
        });
      }
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: {
            ...baseSummary,
            total_posts: 431,
            live_total_posts: 431,
            catalog_recent_runs: [
              {
                run_id: "run-completed-no-stage-telemetry",
                status: "completed",
                created_at: "2026-04-21T11:35:00.000Z",
              },
            ],
          },
          generated_at: "2026-04-21T11:36:00.000Z",
        });
      }
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          total_posts: 431,
          live_total_posts: 431,
          catalog_recent_runs: [
            {
              run_id: "run-completed-no-stage-telemetry",
              status: "completed",
              created_at: "2026-04-21T11:35:00.000Z",
            },
          ],
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="thetraitorsus" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Catalog" })).toBeInTheDocument();
    });
    expect(screen.queryByText("No active catalog run. Ready to start the next backfill.")).not.toBeInTheDocument();

    expect(screen.queryByText("Waiting for the job to report stage-level progress…")).not.toBeInTheDocument();
    expect(screen.queryByText("This completed run did not report stage-level progress telemetry.")).not.toBeInTheDocument();
    expect(
      mocks.fetchAdminWithAuth.mock.calls.some(([request]) =>
        String(request).includes("/snapshot?detail=lite&run_id=run-completed-no-stage-telemetry"),
      ),
    ).toBe(false);
  });

  it("treats completed sync-newer runs as bounded progress instead of full-history coverage", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: {
            ...baseSummary,
            platform: "tiktok",
            total_posts: 10200,
            live_total_posts: 10200,
            catalog_recent_runs: [
              {
                run_id: "run-sync-newer-1",
                status: "completed",
                created_at: "2026-04-07T20:36:47.000Z",
                catalog_action: "sync_newer",
                catalog_action_scope: "head_gap",
              },
            ],
          },
          catalog_run_progress: {
            run_id: "run-sync-newer-1",
            run_status: "completed",
            catalog_action: "sync_newer",
            catalog_action_scope: "head_gap",
            source_scope: "network",
            created_at: "2026-04-07T20:36:47.000Z",
            stages: {
              shared_account_posts: {
                jobs_total: 1,
                jobs_completed: 1,
                jobs_failed: 0,
                jobs_active: 0,
                jobs_running: 0,
                jobs_waiting: 0,
                scraped_count: 17,
                saved_count: 16,
              },
            },
            per_handle: [],
            recent_log: [],
            post_progress: {
              completed_posts: 17,
              matched_posts: 16,
              saved_posts: 16,
              total_posts: 10200,
            },
            summary: {
              total_jobs: 1,
              completed_jobs: 1,
              failed_jobs: 0,
              active_jobs: 0,
              items_found_total: 17,
            },
          },
          generated_at: "2026-04-09T03:00:00.000Z",
        });
      }
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          platform: "tiktok",
          total_posts: 10200,
          live_total_posts: 10200,
          catalog_recent_runs: [
            {
              run_id: "run-sync-newer-1",
              status: "completed",
              created_at: "2026-04-07T20:36:47.000Z",
              catalog_action: "sync_newer",
              catalog_action_scope: "head_gap",
            },
          ],
        });
      }
      if (url.includes("/catalog/runs/run-sync-newer-1/progress")) {
        return jsonResponse({
          run_id: "run-sync-newer-1",
          run_status: "completed",
          catalog_action: "sync_newer",
          catalog_action_scope: "head_gap",
          source_scope: "network",
          created_at: "2026-04-07T20:36:47.000Z",
          stages: {
            shared_account_posts: {
              jobs_total: 1,
              jobs_completed: 1,
              jobs_failed: 0,
              jobs_active: 0,
              jobs_running: 0,
              jobs_waiting: 0,
              scraped_count: 17,
              saved_count: 16,
            },
          },
          per_handle: [],
          recent_log: [],
          post_progress: {
            completed_posts: 17,
            matched_posts: 16,
            saved_posts: 16,
            total_posts: 10200,
          },
          summary: {
            total_jobs: 1,
            completed_jobs: 1,
            failed_jobs: 0,
            active_jobs: 0,
            items_found_total: 17,
          },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="tiktok" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "View Details" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "View Details" }));

    await waitFor(() => {
      expect(screen.getByText("100%")).toBeInTheDocument();
      expect(screen.getByText("17 posts checked")).toBeInTheDocument();
      expect(screen.getByText("16 persisted")).toBeInTheDocument();
    });

    expect(screen.queryByText("17 / 10,200 posts checked")).not.toBeInTheDocument();
    expect(
      screen.queryByText(/History discovery finished, but this run only checked 17 of 10,200 posts/i),
    ).not.toBeInTheDocument();
  });

  it("shows at least 1% for full-history runs that checked some posts", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: {
            ...baseSummary,
            total_posts: 10200,
            live_total_posts: 10200,
            catalog_recent_runs: [
              {
                run_id: "run-full-history-low-progress-1",
                status: "completed",
                created_at: "2026-04-07T20:36:47.000Z",
                catalog_action: "backfill",
                catalog_action_scope: "full_history",
              },
            ],
          },
          catalog_run_progress: {
            run_id: "run-full-history-low-progress-1",
            run_status: "completed",
            catalog_action: "backfill",
            catalog_action_scope: "full_history",
            source_scope: "network",
            created_at: "2026-04-07T20:36:47.000Z",
            discovery: {
              status: "completed",
              partition_strategy: "cursor_breakpoints",
              partition_count: 1,
              discovered_count: 1,
              queued_count: 0,
              running_count: 0,
              completed_count: 1,
              failed_count: 0,
              cancelled_count: 0,
            },
            stages: {
              shared_account_discovery: {
                jobs_total: 1,
                jobs_completed: 1,
                jobs_failed: 0,
                jobs_active: 0,
                jobs_running: 0,
                jobs_waiting: 0,
                scraped_count: 0,
                saved_count: 0,
              },
              shared_account_posts: {
                jobs_total: 1,
                jobs_completed: 1,
                jobs_failed: 0,
                jobs_active: 0,
                jobs_running: 0,
                jobs_waiting: 0,
                scraped_count: 17,
                saved_count: 16,
              },
            },
            per_handle: [],
            recent_log: [],
            post_progress: {
              completed_posts: 17,
              matched_posts: 16,
              saved_posts: 16,
              total_posts: 10200,
            },
            summary: {
              total_jobs: 2,
              completed_jobs: 2,
              failed_jobs: 0,
              active_jobs: 0,
              items_found_total: 17,
            },
          },
          generated_at: "2026-04-09T03:00:00.000Z",
        });
      }
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          total_posts: 10200,
          live_total_posts: 10200,
          catalog_recent_runs: [
            {
              run_id: "run-full-history-low-progress-1",
              status: "completed",
              created_at: "2026-04-07T20:36:47.000Z",
              catalog_action: "backfill",
              catalog_action_scope: "full_history",
            },
          ],
        });
      }
      if (url.includes("/catalog/runs/run-full-history-low-progress-1/progress")) {
        return jsonResponse({
          run_id: "run-full-history-low-progress-1",
          run_status: "completed",
          catalog_action: "backfill",
          catalog_action_scope: "full_history",
          source_scope: "network",
          created_at: "2026-04-07T20:36:47.000Z",
          discovery: {
            status: "completed",
            partition_strategy: "cursor_breakpoints",
            partition_count: 1,
            discovered_count: 1,
            queued_count: 0,
            running_count: 0,
            completed_count: 1,
            failed_count: 0,
            cancelled_count: 0,
          },
          stages: {
            shared_account_discovery: {
              jobs_total: 1,
              jobs_completed: 1,
              jobs_failed: 0,
              jobs_active: 0,
              jobs_running: 0,
              jobs_waiting: 0,
              scraped_count: 0,
              saved_count: 0,
            },
            shared_account_posts: {
              jobs_total: 1,
              jobs_completed: 1,
              jobs_failed: 0,
              jobs_active: 0,
              jobs_running: 0,
              jobs_waiting: 0,
              scraped_count: 17,
              saved_count: 16,
            },
          },
          per_handle: [],
          recent_log: [],
          post_progress: {
            completed_posts: 17,
            matched_posts: 16,
            saved_posts: 16,
            total_posts: 10200,
          },
          summary: {
            total_jobs: 2,
            completed_jobs: 2,
            failed_jobs: 0,
            active_jobs: 0,
            items_found_total: 17,
          },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "View Details" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "View Details" }));

    await waitFor(() => {
      expect(screen.getAllByText("1%").length).toBeGreaterThan(0);
      expect(screen.getByText("17 / 10,200 posts checked")).toBeInTheDocument();
      expect(screen.getByText("16 persisted")).toBeInTheDocument();
    });
  });

  it("does not treat classify-only items_found_total as posts checked for a failed discovery run", async () => {
    const discoveryMismatchSummary = {
      ...baseSummary,
      total_posts: 16668,
      live_total_posts: 16668,
      catalog_recent_runs: [
        {
          run_id: "run-discovery-classify-mismatch",
          status: "failed",
          created_at: "2026-04-07T13:36:41.000Z",
        },
      ],
    };
    const discoveryMismatchProgress = {
      run_id: "run-discovery-classify-mismatch",
      run_status: "failed",
      source_scope: "network",
      created_at: "2026-04-07T13:36:41.000Z",
      stages: {
        shared_account_discovery: {
          jobs_total: 1,
          jobs_completed: 1,
          jobs_failed: 0,
          jobs_active: 0,
          jobs_running: 0,
          jobs_waiting: 0,
          scraped_count: 0,
          saved_count: 0,
        },
        post_classify: {
          jobs_total: 1,
          jobs_completed: 1,
          jobs_failed: 0,
          jobs_active: 0,
          jobs_running: 0,
          jobs_waiting: 0,
          scraped_count: 86,
          saved_count: 0,
        },
      },
      per_handle: [],
      recent_log: [],
      discovery: {
        status: "completed",
        partition_strategy: "cursor_breakpoints",
        partition_count: 0,
        discovered_count: 0,
        queued_count: 0,
        running_count: 0,
        completed_count: 1,
        failed_count: 0,
        cancelled_count: 0,
      },
      post_progress: {
        completed_posts: 0,
        matched_posts: 0,
        total_posts: 16668,
      },
      summary: {
        total_jobs: 2,
        completed_jobs: 2,
        failed_jobs: 0,
        active_jobs: 0,
        items_found_total: 86,
      },
    };
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: discoveryMismatchSummary,
          catalog_run_progress: discoveryMismatchProgress,
          generated_at: "2026-04-07T13:40:00.000Z",
        });
      }
      if (url.includes("/summary")) {
        return jsonResponse(discoveryMismatchSummary);
      }
      if (url.includes("/catalog/runs/run-discovery-classify-mismatch/progress")) {
        return jsonResponse(discoveryMismatchProgress);
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "View Details" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "View Details" }));

    await waitFor(() => {
      expect(screen.getByText("0 / 16,668 posts checked")).toBeInTheDocument();
      expect(screen.getByText("0 persisted")).toBeInTheDocument();
    });
  });

it("renders blocked-auth manual-auth controls and starts the sync flow", async () => {
  const localHostSpy = vi.spyOn(devAdminBypass, "isLocalDevHostname").mockReturnValue(false);
	  try {
	    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
	      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: {
            ...baseSummary,
            total_posts: 16668,
            live_total_posts: 16668,
            catalog_recent_runs: [
              {
                run_id: "run-blocked-auth-1",
                status: "failed",
                created_at: "2026-04-07T13:36:41.000Z",
              },
            ],
          },
          catalog_run_progress: {
            run_id: "run-blocked-auth-1",
            run_status: "failed",
            run_state: "failed",
            operational_state: "blocked_auth",
            repair_action: "repair_instagram_auth",
            repair_status: "idle",
            repairable_reason: "discovery_empty_first_page",
            posts_auth_probe: {
              status: "auth_blocked",
              reason: "instagram_posts_warmup_auth_failed",
            },
            resume_stage: "discovery",
            auto_resume_pending: false,
            repair_environment: {
              supported: true,
              repair_command: "python scripts/modal/repair_instagram_auth.py --json",
            },
            source_scope: "network",
            created_at: "2026-04-07T13:36:41.000Z",
            stages: {
              shared_account_discovery: {
                jobs_total: 1,
                jobs_completed: 1,
                jobs_failed: 0,
                jobs_active: 0,
                jobs_running: 0,
                jobs_waiting: 0,
                scraped_count: 0,
                saved_count: 0,
              },
            },
            per_handle: [],
            recent_log: [],
            post_progress: {
              completed_posts: 0,
              matched_posts: 0,
              total_posts: 16668,
            },
            summary: {
              total_jobs: 1,
              completed_jobs: 1,
              failed_jobs: 0,
              active_jobs: 0,
              items_found_total: 0,
            },
          },
          generated_at: "2026-04-07T13:36:41.000Z",
        });
      }
	      if (url.includes("/summary")) {
	        return jsonResponse({
	          ...baseSummary,
          total_posts: 16668,
          live_total_posts: 16668,
          catalog_recent_runs: [
            {
              run_id: "run-blocked-auth-1",
              status: "failed",
              created_at: "2026-04-07T13:36:41.000Z",
            },
          ],
        });
      }
      if (url.includes("/catalog/runs/run-blocked-auth-1/progress")) {
        return jsonResponse({
          run_id: "run-blocked-auth-1",
          run_status: "failed",
          run_state: "failed",
          operational_state: "blocked_auth",
          repair_action: "repair_instagram_auth",
          repair_status: "idle",
          repairable_reason: "discovery_empty_first_page",
          posts_auth_probe: {
            status: "auth_blocked",
            reason: "instagram_posts_warmup_auth_failed",
          },
          resume_stage: "discovery",
          auto_resume_pending: false,
          repair_environment: {
            supported: true,
            repair_command: "python scripts/modal/repair_instagram_auth.py --json",
          },
          source_scope: "network",
          created_at: "2026-04-07T13:36:41.000Z",
          stages: {
            shared_account_discovery: {
              jobs_total: 1,
              jobs_completed: 1,
              jobs_failed: 0,
              jobs_active: 0,
              jobs_running: 0,
              jobs_waiting: 0,
              scraped_count: 0,
              saved_count: 0,
            },
          },
          per_handle: [],
          recent_log: [],
          post_progress: {
            completed_posts: 0,
            matched_posts: 0,
            total_posts: 16668,
          },
          summary: {
            total_jobs: 1,
            completed_jobs: 1,
            failed_jobs: 0,
            active_jobs: 0,
            items_found_total: 0,
          },
        });
      }
      if (url.includes("/catalog/runs/run-blocked-auth-1/manual-auth")) {
        expect(init?.method).toBe("POST");
        expect(typeof init?.body === "string" ? JSON.parse(init.body) : init?.body).toMatchObject({
          operator_confirmation: "I UNDERSTAND INSTAGRAM AUTH RISK",
          allow_cookie_refresh: false,
        });
        return jsonResponse({
          run_id: "run-blocked-auth-1",
          repair_status: "running",
          operational_state: "blocked_auth",
          resume_stage: "discovery",
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "View Details" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "View Details" }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Sync Validated Cookies" })).toBeInTheDocument();
      expect(
        screen.getByText(
          "Complete Instagram manual auth first, then sync already validated cookies for this run.",
        ),
      ).toBeInTheDocument();
      expect(screen.getByText("Instagram posts auth blocked")).toBeInTheDocument();
    });
    expect(screen.queryByRole("button", { name: "Retry Locally" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Sync Validated Cookies" }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Confirm Manual Auth Check" })).toBeInTheDocument();
      expect(
        screen.getByText(/Manual Instagram auth can surface CAPTCHA, verification code, checkpoint, or account-lock prompts/i),
      ).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Confirm Manual Auth Check" }));

    await waitFor(() => {
      expect(screen.getByText(/checking manual Instagram auth state/i)).toBeInTheDocument();
    });
  } finally {
    localHostSpy.mockRestore();
  }
});

it("routes blocked-auth cookie refresh runs to the repair-auth endpoint", () => {
  expect(getCatalogRepairAuthEndpointSegment("repair_instagram_auth")).toBe("manual-auth");
  expect(getCatalogRepairAuthEndpointSegment("cookie_refresh")).toBe("repair-auth");
  expect(getCatalogRepairAuthEndpointSegment(null)).toBe("repair-auth");
});

  it("keeps catalog launch actions enabled for a generic discovery empty first page failure", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: true, account: "bravotv", supported_actions: ["backfill", "sync_recent", "sync_newer"], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          total_posts: 16668,
          live_total_posts: 16668,
          catalog_recent_runs: [
            {
              run_id: "run-discovery-empty-generic",
              status: "failed",
              created_at: "2026-04-07T13:36:41.000Z",
            },
          ],
        });
      }
      if (url.includes("/catalog/runs/run-discovery-empty-generic/progress")) {
        return jsonResponse({
          run_id: "run-discovery-empty-generic",
          run_status: "failed",
          run_state: "failed",
          operational_state: "failed",
          repair_action: null,
          repair_status: null,
          repairable_reason: null,
          resume_stage: null,
          auto_resume_pending: false,
          source_scope: "network",
          created_at: "2026-04-07T13:36:41.000Z",
          last_error_message: "Instagram returned no posts for @bravotv on the first page.",
          stages: {
            shared_account_discovery: {
              jobs_total: 1,
              jobs_completed: 1,
              jobs_failed: 0,
              jobs_active: 0,
              jobs_running: 0,
              jobs_waiting: 0,
              scraped_count: 0,
              saved_count: 0,
            },
          },
          per_handle: [],
          recent_log: [],
          post_progress: {
            completed_posts: 0,
            matched_posts: 0,
            total_posts: 16668,
          },
          summary: {
            total_jobs: 1,
            completed_jobs: 1,
            failed_jobs: 0,
            active_jobs: 0,
            items_found_total: 0,
          },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    const backfillButton = await screen.findByRole("button", { name: "Backfill Posts" });

  await waitFor(() => {
    expect(backfillButton).toBeEnabled();
  });
  expect(screen.queryByRole("button", { name: "Retry Locally" })).not.toBeInTheDocument();
  expect(
    screen.queryByText(/Catalog launch is blocked until the required manual auth is complete/i),
  ).not.toBeInTheDocument();
});

it("opens bounded retry for failed Instagram runs without sending an inline full-history fallback", async () => {
  setWindowLocation("http://localhost:3000/admin/social");
  const localHostSpy = vi.spyOn(devAdminBypass, "isLocalDevHostname").mockReturnValue(true);

  const backfillBodies: unknown[] = [];

  try {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.pathname.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          total_posts: 16668,
          live_total_posts: 16668,
          catalog_recent_runs: [
            {
              run_id: "run-instagram-blocked-auth-local",
              status: "failed",
              created_at: "2026-04-07T13:36:41.000Z",
            },
          ],
        });
      }
      if (url.pathname.includes("/snapshot")) {
        const runId = url.searchParams.get("run_id");
        if (!runId || runId === "run-instagram-blocked-auth-local") {
          return jsonResponse({
            summary: {
              ...baseSummary,
              total_posts: 16668,
              live_total_posts: 16668,
              catalog_recent_runs: [
                {
                  run_id: "run-instagram-blocked-auth-local",
                  status: "failed",
                  created_at: "2026-04-07T13:36:41.000Z",
                },
              ],
            },
            catalog_run_progress: {
              run_id: "run-instagram-blocked-auth-local",
              run_status: "failed",
              run_state: "failed",
              operational_state: "blocked_auth",
              repair_action: "repair_instagram_auth",
              repair_status: "idle",
              repairable_reason: "discovery_empty_first_page",
              resume_stage: "discovery",
              auto_resume_pending: false,
              source_scope: "network",
              created_at: "2026-04-07T13:36:41.000Z",
              stages: {},
              per_handle: [],
              recent_log: [],
              alerts: [],
              summary: {
                total_jobs: 1,
                completed_jobs: 0,
                failed_jobs: 1,
                active_jobs: 0,
                items_found_total: 0,
              },
            },
          });
        }
        if (runId === "run-instagram-local-retry-queued") {
          return jsonResponse({
            summary: {
              ...baseSummary,
              total_posts: 16668,
              live_total_posts: 16668,
              catalog_recent_runs: [
                {
                  run_id: "run-instagram-local-retry-queued",
                  status: "queued",
                  created_at: "2026-04-07T13:45:00.000Z",
                },
              ],
            },
            catalog_run_progress: {
              run_id: "run-instagram-local-retry-queued",
              run_status: "queued",
              run_state: "queued",
              source_scope: "network",
              stages: {},
              per_handle: [],
              recent_log: [],
              alerts: [],
              summary: {
                total_jobs: 1,
                completed_jobs: 0,
                failed_jobs: 0,
                active_jobs: 1,
                items_found_total: 0,
              },
            },
          });
        }
        return jsonResponse({
          summary: {
            ...baseSummary,
            catalog_recent_runs: [],
          },
          catalog_run_progress: null,
        });
      }
      if (url.pathname.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("instagram"));
      }
      if (url.pathname.includes("/catalog/backfill")) {
        backfillBodies.push(JSON.parse(String(init?.body || "{}")));
        return jsonResponse({
          run_id: "run-instagram-local-retry-queued",
          status: "queued",
        });
      }
      if (url.pathname.includes("/catalog/posts")) {
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      if (url.pathname.includes("/catalog/review-queue")) {
        return jsonResponse({ items: [] });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "View Details" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "View Details" }));

    const retryButton = await screen.findByRole("button", { name: "Choose Bounded Retry" });
    fireEvent.click(retryButton);

    expect(await screen.findByText("Choose what this backfill should run")).toBeInTheDocument();
    expect(screen.getByLabelText("Instagram backfill start month")).toBeInTheDocument();
    expect(screen.getByLabelText("Instagram backfill end month")).toBeInTheDocument();
    expect(backfillBodies).toEqual([]);

  } finally {
    localHostSpy.mockRestore();
  }
});

it("uses the newest inspected catalog run from the summary when discovery outranks an older failed posts run", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: {
            ...baseSummary,
            catalog_recent_runs: [
              {
                run_id: "run-discovery-new",
                status: "failed",
                created_at: "2026-03-18T12:00:00.000Z",
              },
              {
                run_id: "run-posts-old",
                status: "failed",
                created_at: "2026-03-18T08:00:00.000Z",
              },
            ],
          },
          catalog_run_progress: {
            run_id: "run-discovery-new",
            run_status: "failed",
            source_scope: "network",
            created_at: "2026-03-18T12:00:00.000Z",
            stages: {
              shared_account_discovery: {
                jobs_total: 1,
                jobs_completed: 0,
                jobs_failed: 1,
                jobs_active: 0,
                jobs_running: 0,
                jobs_waiting: 0,
                scraped_count: 0,
                saved_count: 0,
              },
            },
            per_handle: [],
            recent_log: [],
            summary: {
              total_jobs: 1,
              completed_jobs: 0,
              failed_jobs: 1,
              active_jobs: 0,
              items_found_total: 0,
            },
          },
          generated_at: "2026-03-18T12:00:00.000Z",
        });
      }
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          catalog_recent_runs: [
            {
              run_id: "run-discovery-new",
              status: "failed",
              created_at: "2026-03-18T12:00:00.000Z",
            },
            {
              run_id: "run-posts-old",
              status: "failed",
              created_at: "2026-03-18T08:00:00.000Z",
            },
          ],
        });
      }
      if (url.includes("/catalog/runs/run-discovery-new/progress")) {
        return jsonResponse({
          run_id: "run-discovery-new",
          run_status: "failed",
          source_scope: "network",
          created_at: "2026-03-18T12:00:00.000Z",
          stages: {
            shared_account_discovery: {
              jobs_total: 1,
              jobs_completed: 0,
              jobs_failed: 1,
              jobs_active: 0,
              jobs_running: 0,
              jobs_waiting: 0,
              scraped_count: 0,
              saved_count: 0,
            },
          },
          per_handle: [],
          recent_log: [],
          summary: {
            total_jobs: 1,
            completed_jobs: 0,
            failed_jobs: 1,
            active_jobs: 0,
            items_found_total: 0,
          },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getAllByRole("button", { name: "View Details" }).length).toBeGreaterThan(0);
    });

    fireEvent.click(screen.getAllByRole("button", { name: "View Details" })[0]);

    await waitFor(() => {
      expect(
        mocks.fetchAdminWithAuth.mock.calls.some(([input]) => String(input).includes("/snapshot")),
      ).toBe(true);
    });
    expect(
      mocks.fetchAdminWithAuth.mock.calls.some(([input]) =>
        String(input).includes("/catalog/runs/run-posts-old/progress"),
      ),
    ).toBe(false);
  });

  it("dismisses a failed recent run and returns the page to the ready state", async () => {
    let dismissed = false;

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          catalog_recent_runs: dismissed
            ? []
            : [
                {
                  run_id: "run-failed-dismiss",
                  status: "failed",
                  created_at: "2026-03-19T22:00:00.000Z",
                },
              ],
        });
      }
      if (url.includes("/catalog/runs/run-failed-dismiss/dismiss")) {
        expect(init?.method).toBe("POST");
        dismissed = true;
        return jsonResponse({
          run_id: "run-failed-dismiss",
          status: "failed",
          dismissed: true,
          dismissed_at: "2026-03-19T23:00:00.000Z",
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Dismiss" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));

    await waitFor(() => {
      expect(screen.getByText("Dismissed run run-fail.")).toBeInTheDocument();
    });
    expect(screen.queryByText("No active catalog run. Ready to start the next backfill.")).not.toBeInTheDocument();
  });

  it("dismisses a progress-derived failed run and clears the catalog progress panel", async () => {
    let dismissed = false;

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          catalog_recent_runs: dismissed
            ? []
            : [
                {
                  run_id: "run-derived-failed",
                  status: "running",
                  created_at: "2026-04-08T17:08:30.000Z",
                },
              ],
        });
      }
      if (url.includes("/snapshot")) {
        return jsonResponse({
          summary: {
            ...baseSummary,
            catalog_recent_runs: dismissed
              ? []
              : [
                  {
                    run_id: "run-derived-failed",
                    status: "running",
                    created_at: "2026-04-08T17:08:30.000Z",
                  },
                ],
          },
          catalog_run_progress: dismissed
            ? null
            : {
                run_id: "run-derived-failed",
                run_status: "failed",
                run_state: "failed",
                source_scope: "network",
                created_at: "2026-04-08T17:08:30.000Z",
                started_at: "2026-04-08T17:08:40.000Z",
                completed_at: null,
                stages: {},
                per_handle: [],
                recent_log: [],
                worker_runtime: {},
                post_progress: {
                  completed_posts: 3729,
                  matched_posts: 3729,
                  total_posts: 5501,
                },
                summary: {
                  total_jobs: 5,
                  completed_jobs: 3,
                  failed_jobs: 1,
                  active_jobs: 0,
                  items_found_total: 3729,
                },
                repairable_reason: "checkpoint_required",
                alerts: [],
              },
          generated_at: "2026-04-09T03:00:00.000Z",
        });
      }
      if (url.includes("/catalog/runs/run-derived-failed/progress")) {
        return jsonResponse({
          run_id: "run-derived-failed",
          run_status: "failed",
          run_state: "failed",
          source_scope: "network",
          created_at: "2026-04-08T17:08:30.000Z",
          started_at: "2026-04-08T17:08:40.000Z",
          completed_at: null,
          stages: {},
          per_handle: [],
          recent_log: [],
          worker_runtime: {},
          post_progress: {
            completed_posts: 3729,
            matched_posts: 3729,
            total_posts: 5501,
          },
          summary: {
            total_jobs: 5,
            completed_jobs: 3,
            failed_jobs: 1,
            active_jobs: 0,
            items_found_total: 3729,
          },
          repairable_reason: "checkpoint_required",
          alerts: [],
        });
      }
      if (url.includes("/catalog/runs/run-derived-failed/dismiss")) {
        expect(init?.method).toBe("POST");
        dismissed = true;
        return jsonResponse({
          run_id: "run-derived-failed",
          status: "failed",
          dismissed: true,
          dismissed_at: "2026-04-08T17:53:00.000Z",
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByText("Run failed")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Dismiss" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));

    await waitFor(() => {
      expect(screen.getByText("Dismissed run run-deri.")).toBeInTheDocument();
    });
    expect(screen.queryByText("No active catalog run. Ready to start the next backfill.")).not.toBeInTheDocument();
  });

  it("renders Facebook catalog actions with the shared profile UI", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          platform: "facebook",
          account_handle: "bravotv",
          profile_url: "https://www.facebook.com/bravotv",
          avatar_url: "https://images.test/facebook-avatar.jpg",
          display_name: "Bravo TV",
          is_verified: true,
          total_posts: 320,
          catalog_total_posts: 320,
          live_catalog_total_posts: 320,
        });
      }
      if (url.endsWith("/hashtags")) {
        return jsonResponse({ items: [] });
      }
      if (url.endsWith("/catalog/review-queue")) {
        return jsonResponse({ items: [] });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="facebook" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Backfill Posts" })).toBeInTheDocument();
    });

    expect(screen.getByRole("button", { name: "Sync Recent" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open public profile" })).toHaveAttribute(
      "href",
      "https://www.facebook.com/bravotv",
    );
  });

  it("automatically probes instagram catalog freshness after a completed backfill", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          catalog_recent_runs: [
            {
              run_id: "run-freshness-1",
              status: "completed",
              created_at: "2026-03-20T12:00:00.000Z",
            },
          ],
        });
      }
      if (url.includes("/hashtags/timeline")) {
        return jsonResponse({
          platform: "instagram",
          account_handle: "bravotv",
          years: [],
          series: [],
          top_rank_limit: 10,
          off_chart_rank: 11,
        });
      }
      if (url.includes("/hashtags")) {
        return jsonResponse({
          items: [],
        });
      }
      if (url.includes("/catalog/freshness")) {
        expect(init?.method).toBe("POST");
        return jsonResponse({
          platform: "instagram",
          account_handle: "bravotv",
          eligible: true,
          live_total_posts_current: 14,
          stored_total_posts: 12,
          delta_posts: 2,
          needs_recent_sync: true,
          checked_at: "2026-03-20T12:30:00.000Z",
        });
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse({ items: [], pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 } });
      }
      if (url.includes("/catalog/review-queue")) {
        return jsonResponse({ items: [] });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByText("Catalog totals trail the live profile by 2 posts. Stored 12 posts; live profile shows 14.")).toBeInTheDocument();
    });
    expect(screen.getByRole("heading", { name: "Catalog Diagnostics" })).toBeInTheDocument();
  });

  it("keeps gap analysis deferred on the stats tab until operators request it", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          total_posts: 20,
          live_total_posts: 20,
          catalog_total_posts: 12,
          live_catalog_total_posts: 12,
          catalog_recent_runs: [
            {
              run_id: "run-gap-deferred-1",
              status: "completed",
              created_at: "2026-03-20T12:00:00.000Z",
            },
          ],
        });
      }
      if (url.includes("/catalog/freshness")) {
        expect(init?.method).toBe("POST");
        return jsonResponse({
          platform: "instagram",
          account_handle: "bravotv",
          eligible: true,
          live_total_posts_current: 20,
          stored_total_posts: 12,
          delta_posts: 8,
          needs_recent_sync: true,
          checked_at: "2026-03-20T12:30:00.000Z",
        });
      }
      if (url.includes("/catalog/gap-analysis")) {
        throw new Error(`Gap analysis should stay deferred on first stats mount: ${url}`);
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="stats" />);

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Catalog Diagnostics" })).toBeInTheDocument();
    });
    expect(screen.getByText("Gap analysis is deferred until you request it.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Run Gap Analysis" })).toBeInTheDocument();
    expect(
      mocks.fetchAdminWithAuth.mock.calls.some(([input]) => String(input).includes("/catalog/gap-analysis")),
    ).toBe(false);
  });

  it("opens bounded v2 backfill when gap analysis finds only unclassified total drift", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const ingestionRead = boundedIngestionRead(url);
      if (ingestionRead) return ingestionRead;
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          total_posts: 20,
          live_total_posts: 20,
          catalog_total_posts: 12,
          live_catalog_total_posts: 12,
          catalog_recent_runs: [
            {
              run_id: "run-gap-drift-1",
              status: "completed",
              created_at: "2026-03-20T12:00:00.000Z",
            },
          ],
        });
      }
      if (url.includes("/catalog/freshness")) {
        expect(init?.method).toBe("POST");
        return jsonResponse({
          platform: "instagram",
          account_handle: "bravotv",
          eligible: true,
          live_total_posts_current: 20,
          stored_total_posts: 12,
          delta_posts: 8,
          needs_recent_sync: true,
          checked_at: "2026-03-20T12:30:00.000Z",
        });
      }
      if (url.includes("/catalog/gap-analysis/run")) {
        expect(init?.method).toBe("POST");
        return jsonResponse({
          platform: "instagram",
          account_handle: "bravotv",
          status: "queued", state: "running", engine: "dbos", workflow_version: "v1", generation: 1,
          operation_id: "gap-op-drift-1",
          result: null,
          stale: false,
        });
      }
      if (url.includes("/catalog/gap-analysis")) {
        return jsonResponse({
          platform: "instagram",
          account_handle: "bravotv",
          status: "completed",
          operation_id: "gap-op-drift-1",
          stale: false,
          result: {
            platform: "instagram",
            account_handle: "bravotv",
            gap_type: "source_total_drift",
            catalog_posts: 12,
            materialized_posts: 20,
            expected_total_posts: 20,
            live_total_posts_current: 20,
            missing_from_catalog_count: 8,
            sample_missing_source_ids: [],
            has_resumable_frontier: false,
            needs_recent_sync: true,
            recommended_action: "backfill_posts",
            latest_catalog_run_status: "completed",
            active_run_status: null,
          },
        });
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("instagram"));
      }
      if (url.endsWith("/instagram-ingestion/bravotv/runs")) {
        expect(init?.method).toBe("POST");
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        expect(body).toMatchObject({
          source_scope: "network",
          backfill_scope: "bounded_window",
          date_start: "2025-11-01T00:00:00.000Z",
          date_end: "2026-07-01T00:00:00.000Z",
          selected_tasks: ["comments", "media"],
          comments_worker_count: 8,
          comments_enable_media_followups: true,
        });
        return jsonResponse({
          run_id: "catalog-run-drift-12345678",
          status: "queued", state: "running", engine: "dbos", workflow_version: "v1", generation: 1,
          catalog_action: "backfill",
          catalog_action_scope: "bounded_window",
        });
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse({ items: [], pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 } });
      }
      if (url.includes("/catalog/review-queue")) {
        return jsonResponse({ items: [] });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Run Gap Analysis" })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: "Run Gap Analysis" }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Backfill Posts Now" })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: "Backfill Posts Now" }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Start Backfill" })).toBeInTheDocument();
    });
    fireEvent.change(screen.getByLabelText(/Start month/i), { target: { value: "2025-11" } });
    fireEvent.change(screen.getByLabelText(/End month/i), { target: { value: "2026-06" } });
    expect(screen.getByText(/Selected: 11-2025 to 06-2026/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Start Backfill" }));

    await waitFor(() => {
      expectInstagramIngestionAccepted();
    });
  });

  it("runs gap analysis only after an explicit stats-tab trigger", async () => {
    let gapStatusPollCount = 0;

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          total_posts: 20,
          live_total_posts: 20,
          catalog_total_posts: 12,
          live_catalog_total_posts: 12,
          catalog_recent_runs: [
            {
              run_id: "run-gap-manual-1",
              status: "completed",
              created_at: "2026-03-20T12:00:00.000Z",
            },
          ],
        });
      }
      if (url.includes("/catalog/freshness")) {
        expect(init?.method).toBe("POST");
        return jsonResponse({
          platform: "instagram",
          account_handle: "bravotv",
          eligible: true,
          live_total_posts_current: 20,
          stored_total_posts: 12,
          delta_posts: 8,
          needs_recent_sync: true,
          checked_at: "2026-03-20T12:30:00.000Z",
        });
      }
      if (url.includes("/catalog/gap-analysis/run")) {
        expect(init?.method).toBe("POST");
        return jsonResponse({
          platform: "instagram",
          account_handle: "bravotv",
          status: "queued",
          operation_id: "gap-op-1",
          result: null,
          stale: false,
        });
      }
      if (url.includes("/catalog/gap-analysis")) {
        gapStatusPollCount += 1;
        return jsonResponse({
          platform: "instagram",
          account_handle: "bravotv",
          status: "completed",
          operation_id: "gap-op-1",
          stale: false,
          result: {
            platform: "instagram",
            account_handle: "bravotv",
            gap_type: "tail_gap",
            catalog_posts: 12,
            materialized_posts: 20,
            expected_total_posts: 20,
            live_total_posts_current: 20,
            missing_from_catalog_count: 8,
            sample_missing_source_ids: ["POST-20", "POST-19"],
            has_resumable_frontier: true,
            needs_recent_sync: false,
            recommended_action: "backfill_posts",
            repair_window_start: null,
            repair_window_end: null,
            catalog_oldest_post_at: "2026-03-01T12:00:00Z",
            catalog_newest_post_at: "2026-03-12T12:00:00Z",
            latest_catalog_run_status: "completed",
            active_run_status: null,
          },
        });
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse({ items: [], pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 } });
      }
      if (url.includes("/catalog/review-queue")) {
        return jsonResponse({ items: [] });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Run Gap Analysis" })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: "Run Gap Analysis" }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Backfill Posts Now" })).toBeInTheDocument();
    });
    expect(
      mocks.fetchAdminWithAuth.mock.calls.filter(([input]) => String(input).includes("/catalog/gap-analysis/run")).length,
    ).toBe(1);
    expect(gapStatusPollCount).toBeGreaterThanOrEqual(1);
  });

  it("ignores stale gap-analysis polls before rendering the follow-up repair action", async () => {
    let gapStatusPollCount = 0;
    let syncNewerCalled = false;
    let backfillCalled = false;

    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const ingestionRead = boundedIngestionRead(url);
      if (ingestionRead) return ingestionRead;
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          total_posts: 20,
          live_total_posts: 20,
          catalog_total_posts: 12,
          live_catalog_total_posts: 12,
          catalog_recent_runs: [
            {
              run_id: "run-gap-stale-poll-1",
              status: "completed",
              created_at: "2026-03-20T12:00:00.000Z",
            },
          ],
        });
      }
      if (url.includes("/catalog/freshness")) {
        expect(init?.method).toBe("POST");
        return jsonResponse({
          platform: "instagram",
          account_handle: "bravotv",
          eligible: true,
          live_total_posts_current: 20,
          stored_total_posts: 12,
          delta_posts: 8,
          needs_recent_sync: true,
          checked_at: "2026-03-20T12:30:00.000Z",
        });
      }
      if (url.includes("/catalog/gap-analysis/run")) {
        expect(init?.method).toBe("POST");
        return jsonResponse({
          platform: "instagram",
          account_handle: "bravotv",
          status: "queued", state: "running", engine: "dbos", workflow_version: "v1", generation: 1,
          operation_id: "gap-op-current",
          result: null,
          stale: false,
        });
      }
      if (url.includes("/catalog/gap-analysis")) {
        gapStatusPollCount += 1;
        if (gapStatusPollCount === 1) {
          return jsonResponse({
            platform: "instagram",
            account_handle: "bravotv",
            status: "completed",
            operation_id: "gap-op-stale",
            stale: true,
            result: {
              platform: "instagram",
              account_handle: "bravotv",
              gap_type: "tail_gap",
              catalog_posts: 12,
              materialized_posts: 20,
              expected_total_posts: 20,
              live_total_posts_current: 20,
              missing_from_catalog_count: 8,
              sample_missing_source_ids: ["old-post"],
              has_resumable_frontier: true,
              needs_recent_sync: false,
              recommended_action: "backfill_posts",
              latest_catalog_run_status: "completed",
              active_run_status: null,
            },
          });
        }
        return jsonResponse({
          platform: "instagram",
          account_handle: "bravotv",
          status: "completed",
          operation_id: "gap-op-current",
          stale: false,
          result: {
            platform: "instagram",
            account_handle: "bravotv",
            gap_type: "head_gap",
            catalog_posts: 12,
            materialized_posts: 20,
            expected_total_posts: 20,
            live_total_posts_current: 20,
            missing_from_catalog_count: 8,
            sample_missing_source_ids: ["new-post"],
            has_resumable_frontier: false,
            needs_recent_sync: true,
            recommended_action: "sync_newer",
            latest_catalog_run_status: "completed",
            active_run_status: null,
          },
        });
      }
      if (url.endsWith("/instagram-ingestion/bravotv/runs") && JSON.parse(String(init?.body)).action === "sync_newer") {
        syncNewerCalled = true;
        return jsonResponse({
          run_id: "catalog-run-current-12345678",
          status: "queued", state: "running", engine: "dbos", workflow_version: "v1", generation: 1,
          catalog_action: "sync_newer",
          catalog_action_scope: "head_gap",
        });
      }
      if (url.includes("/cookies/health")) {
        return jsonResponse(healthyCookieHealth("instagram"));
      }
      if (url.endsWith("/instagram-ingestion/bravotv/runs")) {
        backfillCalled = true;
        return jsonResponse({ run_id: "catalog-run-stale-12345678", status: "queued" });
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse({ items: [], pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 } });
      }
      if (url.includes("/catalog/review-queue")) {
        return jsonResponse({ items: [] });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Run Gap Analysis" })).toBeInTheDocument();
    });
    vi.useFakeTimers();
    fireEvent.click(screen.getByRole("button", { name: "Run Gap Analysis" }));

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      vi.advanceTimersByTime(4_000);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(gapStatusPollCount).toBe(1);
    expect(screen.queryByRole("button", { name: "Backfill Posts Now" })).not.toBeInTheDocument();

    await act(async () => {
      vi.advanceTimersByTime(4_000);
      await Promise.resolve();
      await Promise.resolve();
    });
    vi.useRealTimers();

    expect(screen.getByRole("button", { name: "Sync Newer Now" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Sync Newer Now" }));

    await waitFor(() => {
      expect(syncNewerCalled).toBe(true);
    });
    expect(backfillCalled).toBe(false);
  }, 10_000);

  it("groups catalog diagnostic failures without rendering duplicate raw backend banners", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          total_posts: 20,
          live_total_posts: 20,
          catalog_total_posts: 12,
          live_catalog_total_posts: 12,
          catalog_recent_runs: [
            {
              run_id: "run-gap-errors-1",
              status: "completed",
              created_at: "2026-03-20T12:00:00.000Z",
            },
          ],
        });
      }
      if (url.includes("/catalog/freshness")) {
        expect(init?.method).toBe("POST");
        return jsonResponse(
          {
            error: "Local TRR-Backend is saturated. Showing last successful data while retrying.",
            code: "BACKEND_SATURATED",
            retryable: true,
            retry_after_seconds: 2,
            upstream_status: 503,
          },
          503,
        );
      }
      if (url.includes("/catalog/gap-analysis/run")) {
        expect(init?.method).toBe("POST");
        return jsonResponse({
          platform: "instagram",
          account_handle: "bravotv",
          status: "queued",
          operation_id: "gap-op-errors-1",
          result: null,
          stale: false,
        });
      }
      if (url.includes("/catalog/gap-analysis")) {
        return jsonResponse({
          platform: "instagram",
          account_handle: "bravotv",
          status: "failed",
          operation_id: "gap-op-errors-1",
          result: null,
          stale: false,
          last_error: {
            error: "TRR-Backend request timed out.",
            code: "UPSTREAM_TIMEOUT",
            retryable: true,
            upstream_status: 504,
            trace_id: "trace-gap-timeout-1",
          },
        });
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse({ items: [], pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 } });
      }
      if (url.includes("/catalog/review-queue")) {
        return jsonResponse({ items: [] });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Run Gap Analysis" })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: "Run Gap Analysis" }));

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Catalog Diagnostics" })).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(screen.getByText("Freshness check is retryable while the backend is busy.")).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(
        screen.getByText(
          "Gap analysis timed out before completion. Retry when you need repair guidance. Trace trace-gap-timeout-1.",
        ),
      ).toBeInTheDocument();
    });
    expect(screen.queryByText("Local TRR-Backend is saturated. Showing last successful data while retrying.")).not.toBeInTheDocument();
    expect(screen.queryByText("TRR-Backend request timed out.")).not.toBeInTheDocument();
  });

  it("scopes catalog post timeouts to the gallery instead of showing the raw backend timeout", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          catalog_recent_runs: [],
        });
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse(
          {
            error: "TRR-Backend request timed out.",
            code: "UPSTREAM_TIMEOUT",
            retryable: true,
            upstream_status: 504,
          },
          504,
        );
      }
      if (url.includes("/catalog/review-queue")) {
        return jsonResponse({ items: [] });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(
        screen.getByText("Catalog gallery temporarily unavailable. Saved post cards will reload when the gallery request succeeds."),
      ).toBeInTheDocument();
    }, { timeout: 6_000 });
    expect(screen.queryByText("TRR-Backend request timed out.")).not.toBeInTheDocument();
  });

  it("renders the catalog tab empty state", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: false, account: "bravotv", supported_actions: [], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse(baseSummary);
      }
      if (url.includes("/catalog/posts")) {
        return jsonResponse({
          items: [],
          pagination: { page: 1, page_size: 25, total: 0, total_pages: 1 },
        });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="catalog" />);

    await waitFor(() => {
      expect(screen.getByText("No catalog posts found for this filter.")).toBeInTheDocument();
    });
    expect(screen.getByText("Recent Catalog Runs")).toBeInTheDocument();
  });

  it("lets operators resolve unknown hashtags with a show-only assignment", async () => {
    mocks.fetchAdminWithAuth.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/capabilities")) return jsonResponse({ enabled: true, account: "bravotv", supported_actions: ["backfill", "sync_recent", "sync_newer"], replay_apply_enabled: false });
      if (url.includes("/summary")) {
        return jsonResponse({
          ...baseSummary,
          per_show_counts: [],
          per_season_counts: [],
        });
      }
      if (url.endsWith("/hashtags")) {
        return jsonResponse({ items: [] });
      }
      if (url.endsWith("/catalog/review-queue")) {
        return jsonResponse({
          items: [
            {
              id: "review-1",
              platform: "instagram",
              account_handle: "bravotv",
              hashtag: "rhop",
              display_hashtag: "#RHOP",
              review_status: "pending",
              usage_count: 3,
              sample_post_ids: ["post-1"],
              sample_source_ids: ["source-1"],
              suggested_shows: [
                {
                  show_id: "show-rhop",
                  show_name: "The Real Housewives of Potomac",
                  show_slug: "rhop",
                },
              ],
              first_seen_at: "2026-03-10T12:00:00.000Z",
              last_seen_at: "2026-03-17T12:00:00.000Z",
            },
          ],
        });
      }
      if (url.includes("/catalog/review-queue/review-1/resolve")) {
        expect(init?.method).toBe("POST");
        expect(JSON.parse(String(init?.body))).toEqual({
          resolution_action: "assign_show",
          show_id: "show-rhop",
        });
        return jsonResponse({ ok: true });
      }
      throw new Error(`Unhandled request: ${url}`);
    });

    render(<SocialAccountProfilePage platform="instagram" handle="bravotv" activeTab="hashtags" />);

    await waitFor(() => {
      expect(screen.getByText("Unknown Hashtags")).toBeInTheDocument();
    });

    await waitFor(() => {
      expect(
        screen.getByText(
          `3 uses · First seen ${formatLocalDateTime("2026-03-10T12:00:00.000Z")} · Last seen ${formatLocalDateTime("2026-03-17T12:00:00.000Z")}`,
        ),
      ).toBeInTheDocument();
    });
    expect(screen.getByLabelText("Show for #RHOP")).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Resolve" }));

    await waitFor(() => {
      expect(
        mocks.fetchAdminWithAuth.mock.calls.some(([input]) =>
          String(input).includes("/catalog/review-queue/review-1/resolve"),
        ),
      ).toBe(true);
    });
    expect(
      mocks.fetchAdminWithAuth.mock.calls.some(([input]) =>
        String(input).includes("/api/admin/trr-api/shows/show-rhop/seasons"),
      ),
    ).toBe(false);
  });
});
