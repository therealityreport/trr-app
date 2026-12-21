import { beforeEach, describe, expect, it, vi } from "vitest";
import { fetchAdminWithAuth } from "@/lib/admin/client-auth";
import { loadEpisode } from "@/lib/admin/reddit-episode-sentiment";

vi.mock("@/lib/admin/client-auth", () => ({ fetchAdminWithAuth: vi.fn() }));

const fetchAdmin = vi.mocked(fetchAdminWithAuth);
const scope = { showId: "show", seasonId: "season", seasonNumber: 11, containerKey: "episode-4" };
const communities = [
  { id: "bravo-id", subreddit: "Bravo" },
  { id: "potomac-id", subreddit: "Potomac" },
];
const stored = (id: string) => ({
  is_show_match: true,
  reddit_post_id: id,
  title: `Discussion ${id}`,
  num_comments: 12,
});
const saved = (id: string) => ({
  reddit_comment_id: id,
  body: "I loved it.",
  author: null,
  score: 1,
  created_at_utc: null,
});
const page = (number: number, total: number, ids: string[]) =>
  Response.json({
    pagination: { page: number, per_page: 1, total_count: total },
    posts: ids.map(stored),
  });

beforeEach(() => {
  fetchAdmin.mockReset();
});

describe("loadEpisode", () => {
  it("combines each page of the exact episode across configured communities and deduplicates posts and comments", async () => {
    fetchAdmin.mockImplementation(async (input) => {
      const url = new URL(String(input), "https://trr.test");
      if (url.pathname.endsWith("/communities")) {
        expect(url.searchParams.get("trr_show_id")).toBe("show");
        return Response.json({ communities });
      }
      expect(url.searchParams.get("season_id"), url.href).toBe("season");
      if (url.pathname.endsWith("/stored-posts")) {
        expect(url.searchParams.get("container_key")).toBe("episode-4");
        if (url.pathname.includes("bravo-id")) {
          return url.searchParams.get("page") === "1" ? page(1, 2, ["a"]) : page(2, 2, ["b"]);
        }
        return url.searchParams.get("page") === "1" ? page(1, 2, ["t3_a"]) : page(2, 2, ["c"]);
      }
      expect(url.searchParams.get("comments_limit")).toBe("500");
      const id = url.pathname.split("/").at(-2);
      return Response.json({
        post: {
          subreddit: url.pathname.includes("bravo-id") ? "Bravo" : "Potomac",
          num_comments: 2,
          comments: [saved(id === "a" ? "same" : "t1_same"), saved(`comment-${id}`)],
          comment_summary: { total_comments: 2 },
        },
      });
    });

    const { posts, issues } = await loadEpisode({ ...scope, signal: new AbortController().signal });

    expect(posts.map(({ id }) => id)).toEqual(["a", "b", "c"]);
    expect(posts.map(({ subreddit }) => subreddit)).toEqual(["Bravo", "Bravo", "Potomac"]);
    expect(
      posts.flatMap(({ comments }) => comments.map(({ reddit_comment_id }) => reddit_comment_id)),
    ).toEqual(["same", "comment-a", "comment-b", "comment-c"]);
    expect(issues).toEqual([]);
    expect(fetchAdmin.mock.calls.filter(([url]) => String(url).includes("/details?"))).toHaveLength(3);
  });

  it("retains available results when a page or a detail request fails and reports incomplete coverage", async () => {
    fetchAdmin.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/communities?")) return Response.json({ communities });
      if (url.includes("bravo-id/stored-posts")) {
        return url.includes("page=1") ? page(1, 2, ["a"]) : new Response(null, { status: 503 });
      }
      if (url.includes("potomac-id/stored-posts")) return page(1, 1, ["b"]);
      if (url.includes("/posts/a/")) {
        return Response.json({
          post: {
            subreddit: "Bravo",
            num_comments: 900,
            comments: Array.from({ length: 500 }, (_, index) => saved(String(index))),
            comment_summary: { total_comments: 600 },
          },
        });
      }
      return new Response(null, { status: 404 });
    });

    const { posts, issues } = await loadEpisode({ ...scope, signal: new AbortController().signal });

    expect(posts.map(({ comments }) => comments.length)).toEqual([500, 0]);
    expect(issues).toHaveLength(4);
    expect(issues.join(" ")).toMatch(/r\/Bravo.*could not load comments.*first 500.*fewer saved comments/i);
  });

  it("propagates cancellation instead of reporting an incomplete episode", async () => {
    const controller = new AbortController();
    fetchAdmin.mockResolvedValueOnce(Response.json({ communities }));
    fetchAdmin.mockImplementationOnce(async (_input, init) => {
      controller.abort();
      expect(init?.signal?.aborted).toBe(true);
      return page(1, 1, ["a"]);
    });

    await expect(loadEpisode({ ...scope, signal: controller.signal })).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(fetchAdmin.mock.calls.every(([input]) => !String(input).includes("/details?"))).toBe(true);
  });

  it("bounds simultaneous comment requests when the episode has many posts", async () => {
    let active = 0;
    let peak = 0;
    fetchAdmin.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/communities?")) return Response.json({ communities: communities.slice(0, 1) });
      if (url.includes("/stored-posts?")) {
        return Response.json({
          pagination: { page: 1, per_page: 200, total_count: 10 },
          posts: Array.from({ length: 10 }, (_, index) => stored(String(index))),
        });
      }
      active++;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active--;
      return Response.json({
        post: {
          subreddit: "Bravo",
          num_comments: 0,
          comments: [],
          comment_summary: { total_comments: 0 },
        },
      });
    });

    const { posts } = await loadEpisode({ ...scope, signal: new AbortController().signal });

    expect(posts).toHaveLength(10);
    expect(peak).toBe(4);
  });

  it("does not use season or promo windows as episode sources", async () => {
    await expect(
      loadEpisode({ ...scope, containerKey: "season", signal: new AbortController().signal }),
    ).rejects.toThrow("Select an episode");
    expect(fetchAdmin).not.toHaveBeenCalled();
  });
});

it("omits unrelated flair matches and titles explicitly naming another episode", async () => {
  fetchAdmin
    .mockResolvedValueOnce(Response.json({ communities: communities.slice(0, 1) }))
    .mockResolvedValueOnce(
      Response.json({
        pagination: { page: 1, per_page: 200, total_count: 3 },
        posts: [
          { ...stored("x"), is_show_match: false },
          { ...stored("y"), title: "S11E05 live" },
          { ...stored("z"), title: "Season 11 - Episode 3" },
        ],
      }),
    );
  expect((await loadEpisode({ ...scope, signal: new AbortController().signal })).posts).toEqual([]);
  expect(fetchAdmin).toHaveBeenCalledTimes(2);
});
