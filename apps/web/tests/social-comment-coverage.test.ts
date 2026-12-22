import { describe, expect, it } from "vitest";
import { formatJobOutcomeNote } from "@/components/admin/season-social-analytics/job-and-media-helpers";
import type { SocialJob } from "@/components/admin/season-social-analytics/section-types";

function commentJob(platform: string, retrievalMeta: Record<string, unknown>, comments = 0): SocialJob {
  return {
    id: "comment-job",
    platform,
    status: "completed",
    config: { stage: "comments" },
    metadata: { stage_counters: { posts: 2, comments }, retrieval_meta: retrievalMeta },
  };
}

describe("comment collection job outcome", () => {
  it("reports Facebook visible-only coverage even when the job saved rows", () => {
    const job = commentJob("facebook", { facebook_comment_coverage: { posts_partial: 2 } }, 12);
    expect(formatJobOutcomeNote(job)).toBe(
      "Facebook comment coverage is partial for 2 posts. Coverage is limited to comments visible on the post pages.",
    );
  });

  it("reports failed Facebook page requests even if there are no visible rows", () => {
    const job = commentJob("facebook", { facebook_comment_coverage: { posts_partial: 1, fetch_failures: 1 } });
    expect(formatJobOutcomeNote(job)).toBe("Facebook comment coverage is partial for 1 post. One or more page requests failed.");
  });

  it("reports incomplete Instagram coverage with the provider name on authentication failure", () => {
    const job = commentJob("instagram", { comments_auth_failed: true }, 25);
    expect(formatJobOutcomeNote(job)).toBe("Comment coverage is incomplete. Instagram reported an authentication error.");
  });

  it("reports an empty YouTube result interrupted by rate limiting", () => {
    const job = { ...commentJob("youtube", {}), job_error_code: "RATE_LIMIT" };
    expect(formatJobOutcomeNote(job)).toBe("Comment coverage is incomplete. YouTube limited the requests.");
  });

  it.each(["instagram", "tiktok", "youtube"])("uses %s incomplete-fetch counts", (platform) => {
    const job = commentJob(platform, { incomplete_comment_fetches: 1 });
    expect(formatJobOutcomeNote(job)).toBe("Comment coverage is incomplete for 1 post.");
  });

  it("reports Threads page failures alongside retrieved replies", () => {
    const job = commentJob(
      "threads",
      { threads_ingest_telemetry: { comment_fetch_reasons: { threads_replies_page_error: 2 } } },
      56,
    );
    expect(formatJobOutcomeNote(job)).toBe("Comment coverage is incomplete for 2 posts.");
  });

  it("leaves a plain empty response and an ordinary successful result unchanged", () => {
    expect(formatJobOutcomeNote(commentJob("youtube", {}))).toBe(
      "Matched posts were checked, but no comments were returned for this shard.",
    );
    const job = commentJob(
      "threads",
      { threads_ingest_telemetry: { comment_fetch_reasons: { threads_replies_ok: 2 } } },
      10,
    );
    expect(formatJobOutcomeNote(job)).toBe("");
  });
});
