import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import RedditDiscussionAnalysis from "@/components/admin/RedditDiscussionAnalysis";
import { classify, analyze } from "@/lib/admin/reddit-comment-tone";
import { fetchAdminWithAuth } from "@/lib/admin/client-auth";
vi.mock("@/lib/admin/client-auth", () => ({ fetchAdminWithAuth: vi.fn() }));
const comment = (id: string, body: string) => ({
  reddit_comment_id: id,
  body,
  score: 0,
  author: "poster",
  created_at_utc: null,
});
const post = {
  reddit_post_id: "abc",
  title: "Live",
  subreddit: "Bravo",
  url: "",
  num_comments: 2,
  comments: [comment("1", "I love Stacey"), comment("2", "Terrible ending")],
  comment_summary: { total_comments: 2 },
  matches: [{ matched_cast_terms: ["Stacey"] }],
};
const context = {
  showId: "show",
  showName: "Potomac",
  seasonId: "season",
  seasonNumber: 11,
  containerKey: "episode-11",
};
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
it("distinguishes uncertainty, negation and competing signals", () => {
  expect(
    ["I don’t love it", "not bad", "great but sad", "London?"].map(classify),
  ).toEqual(["Negative", "Positive", "Mixed", "Unclear"]);
  const rows = analyze(
    [
      {
        ...post,
        id: "abc",
        numComments: 6,
        comments: [
          ...post.comments,
          comment("t1_1", "duplicate"),
          comment("3", "[removed]"),
          comment("4", "[deleted]"),
          { ...comment("5", "Pinned"), author: "AutoModerator" },
        ],
      },
    ],
    ["Stacey", "Ace"],
  );
  expect(rows).toHaveLength(2);
  expect(rows[0].mentions).toEqual(["Stacey"]);
});
it("filters evidence, handles episode read failure, retries and restores the thread", async () => {
  const fetch = vi.mocked(fetchAdminWithAuth);
  fetch
    .mockResolvedValueOnce(Response.json({ cast: [] }))
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(
      Response.json({ communities: [{ id: "a", subreddit: "Bravo" }] }),
    )
    .mockResolvedValueOnce(
      Response.json({
        pagination: { page: 1, per_page: 200, total_count: 1 },
        posts: [{ ...post, is_show_match: true }],
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        post: { ...post, comments: [comment("3", "Other discussion")] },
      }),
    );
  render(
    <RedditDiscussionAnalysis context={context} post={post} user={null} />,
  );
  fireEvent.click(screen.getByRole("button", { name: /Positive/ }));
  expect(screen.queryByText(/Terrible ending/)).toBeNull();
  fireEvent.click(screen.getByText("Clear filters"));
  expect(screen.getByText(/Terrible ending/)).toBeInTheDocument();
  fireEvent.click(screen.getByText("Entire episode"));
  fireEvent.click(await screen.findByText("Retry"));
  expect(await screen.findByText(/Other discussion/)).toBeInTheDocument();
  fireEvent.click(screen.getByText("This thread"));
  expect(screen.getByText(/Terrible ending/)).toBeInTheDocument();
});
it("isolates the live pilot from episode fetching and word-based labels", async () => {
  render(
    <RedditDiscussionAnalysis
      context={context}
      post={{ ...post, reddit_post_id: "t3_1ypsr7v" }}
      user={null}
    />,
  );
  expect(screen.getByLabelText("Open live discussion report")).toBeTruthy();
  expect(fetchAdminWithAuth).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText("Open live discussion report"), {
    target: {
      files: [{ text: async () => JSON.stringify({ post_id: "other" }) }],
    },
  });
  expect(await screen.findByRole("alert")).toBeTruthy();
});
