import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { readEpisode, groupBy, stance, summarize } from "@/lib/admin/bravo-episode";
import { BravoEpisode } from "@/components/admin/BravoEpisode";
const now = Date.parse("2026-12-23T12:00Z");
const captured = "2026-12-22T21:25Z";
const episode = "RHOP-S11E11";
const comment = {
  comment_id: "1",
  author: "a",
  created_at_utc: "2026-12-21T02:00Z",
  relevant: true,
  text: "Great",
  score: 10,
  judgments: [
    { target: "Stacey", topic: "wedding_preparation", stance: "defend", attribution: "direct" },
    { target: "Ashley", topic: "other", stance: "criticize", attribution: "implied" },
  ],
};
const post = {
  platform: "Instagram",
  time: "2026-12-20T05:00Z",
  id: "A",
  title: "A post",
  description: "#rhop!",
  comments: [
    comment,
    { ...comment, comment_id: "2", parent_comment_id: "1", score: 100, text: "", media: true },
  ],
};
const data = {
  episode,
  captured,
  posts: [
    post,
    {
      ...post,
      platform: "X",
      title: "Another post",
      comments: [{ ...comment, score: 5000, text: "Other", judgments: [] }],
    },
    { ...post, platform: "Threads", description: "#RHOPfan", comments: [] },
  ],
};
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
it("separates screened comments, no matches and inaccessible discussions", () => {
  vi.spyOn(Date, "now").mockReturnValue(now);
  const partial = {
    ...data,
    posts: [
      { ...post, screened: 11, collectionNote: "Some replies were unavailable." },
      { ...post, platform: "Threads", screened: 5, comments: [] },
      { ...post, platform: "Facebook", screened: 0, comments: [] },
    ],
  };
  expect(readEpisode(partial, now).excluded).toBe(14);
  expect(() => readEpisode({ ...data, posts: [{ ...post, screened: 1 }] }, now)).toThrow();
  render(<BravoEpisode initial={partial} />);
  fireEvent.click(screen.getByRole("button", { name: "Posts & captions" }));
  expect(screen.getByText("2 / 11")).toBeTruthy();
  expect(screen.getByText("0 / 5")).toBeTruthy();
  expect(screen.getByText("No RHOP matches in this sample")).toBeTruthy();
  expect(screen.getByText("No comments retrieved")).toBeTruthy();
  expect(screen.getByText("Some replies were unavailable.")).toBeTruthy();
});

it("shows follow-up counts without treating them as screened comments or sentiment", () => {
  vi.spyOn(Date, "now").mockReturnValue(now);
  const verified = {
    ...data,
    posts: [
      { ...post, platform: "YouTube", comments: [], screened: 0, verifiedCounts: { comments: 49, replies: 18 } },
      {
        ...post,
        id: "empty",
        platform: "YouTube",
        comments: [],
        screened: 0,
        reported: 0,
        verifiedCounts: { comments: 0, replies: 0 },
      },
    ],
  };
  expect(readEpisode(verified, now).rows).toEqual([]);
  render(<BravoEpisode initial={verified} />);
  fireEvent.click(screen.getByRole("button", { name: "Posts & captions" }));
  expect(screen.getByText("Follow-up verified 49 top-level comments and 18 replies.")).toBeTruthy();
  expect(screen.getByText("Verified counts only. No comment text is loaded.")).toBeTruthy();
  expect(screen.getByText("No comments reported")).toBeTruthy();
  expect(() =>
    readEpisode(
      { ...data, posts: [{ ...post, verifiedCounts: { comments: 2, replies: -1 } }] },
      now,
    ),
  ).toThrow();
});
it("checks post boundaries, platform IDs and tags independently of comment eligibility", () => {
  const d = readEpisode(
    {
      ...data,
      posts: [
        ...data.posts,
        post,
        { ...post, id: "B", time: "2026-12-20T04:59:59Z" },
        { ...post, id: "C", time: "2026-12-22T21:26:00Z" },
        {
          ...post,
          id: "D",
          description: "Other",
          comments: [
            { ...comment, comment_id: "4" },
            { ...comment, comment_id: "5", relevant: false },
          ],
        },
      ],
    },
    now,
  );
  expect(d.posts.map((p) => p.tagged)).toEqual([true, true, false, false]);
  expect(d.rows).toHaveLength(4);
  expect(d.excluded).toBe(1);
  expect(d.coverage.Facebook).toBeUndefined();
  expect(d.rows[1].parent).toBe(d.rows[0].key);
});
it("keeps replies scoped to the selected post when changing filters", () => {
  vi.spyOn(Date, "now").mockReturnValue(now);
  render(<BravoEpisode initial={data} />);
  fireEvent.click(screen.getByRole("button", { name: "Posts & captions" }));
  const entry = screen.getByRole("heading", { name: "A post" }).closest("article")!;
  fireEvent.click(within(entry).getByRole("button", { name: /View discussion/ }));
  fireEvent.change(screen.getByLabelText("Comment level"), { target: { value: "Replies only" } });
  expect(screen.getByText("Selected reactions")).toBeTruthy();
  expect(screen.getByText("Media only")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Period"), { target: { value: "Before premiere" } });
  expect(screen.getByText("Selected reactions")).toBeTruthy();
  expect(screen.queryByText("Media only")).toBeNull();
});
it("keeps opposing stances distinct and ambiguous media unresolved", () => {
  const d = readEpisode(data, now);
  expect(stance(d.rows[0].opinions)).toBe("Mixed");
  expect(stance(d.rows[1].opinions)).toBe("Unresolved");
  expect(
    Object.fromEntries(groupBy(d.rows, "Cast member").map(([k, g]) => [k, stance(g[0].opinions)])),
  ).toEqual({ Stacey: "Support", Ashley: "Criticism" });
  expect(groupBy(d.rows, "Topic")).toHaveLength(2);
  const clear = readEpisode(
    { ...data, posts: [{ ...post, comments: [{ ...post.comments[1], context_clear: true }] }] },
    now,
  );
  expect(stance(clear.rows[0].opinions)).toBe("Mixed");
});
it("ranks engagement within platforms and preserves raw and author counts", () => {
  const d = readEpisode(data, now);
  expect(d.rows.map((r) => r.weight)).toEqual([1, 3, 1]);
  expect(summarize(d.rows, "Comments").total).toBe(3);
  expect(summarize(d.rows, "Authors").total).toBe(2);
  expect(summarize(d.rows, "Engagement").total).toBe(5);
});
it("rejects incorrect episodes, invalid dates, expired threads and unsafe sources", () => {
  for (const bad of [
    { ...data, episode: "other" },
    { ...data, posts: [{ ...post, time: "" }] },
    { ...data, posts: [{ ...post, url: "javascript:alert(0)" }] },
    { post_id: "1ypsr7v", comments: [], judgments: [], audit: { captured: now / 1000 - 40 * 86400 } },
  ])
    expect(() => readEpisode(bad, now)).toThrow();
});
it("switches views and filters actual discussions, preserving valid data on import error", async () => {
  vi.spyOn(Date, "now").mockReturnValue(now);
  render(<BravoEpisode initial={data} />);
  const click = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
  click(/^Stacey/);
  expect(screen.queryByText("Other")).toBeNull();
  click("Topic");
  click(/^Wedding preparation/);
  expect(screen.getByText("Great")).toBeTruthy();
  click("Reset filters");
  click("Authors");
  click("Platform");
  click(/^Instagram/);
  expect(screen.queryByText("Other")).toBeNull();
  click("Posts & captions");
  expect(screen.getByText(/2 posts in 1 matching group/)).toBeTruthy();
  click("Titles");
  expect(screen.getByText(/0 posts in 0 matching groups/)).toBeTruthy();
  click("All Bravo");
  fireEvent.click(
    within(screen.getByText("Another post").closest("article")!).getByText("View discussion →"),
  );
  expect(screen.getByText("Other")).toBeTruthy();
  expect(screen.queryByText("Great")).toBeNull();
  fireEvent.change(screen.getByLabelText("Open episode snapshot"), {
    target: { files: [{ text: async () => "{}" }] },
  });
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.getByText("Other")).toBeTruthy();
});
it("keeps top-level and reply filters separate, then replaces the loaded snapshot atomically", async () => {
  vi.spyOn(Date, "now").mockReturnValue(now);
  render(<BravoEpisode initial={data} />);
  const level = screen.getByLabelText("Comment level");
  fireEvent.change(level, { target: { value: "Replies only" } });
  expect(screen.getByText("Media only")).toBeTruthy();
  expect(screen.queryByText("Other")).toBeNull();
  fireEvent.change(level, { target: { value: "Top-level only" } });
  expect(screen.queryByText("Media only")).toBeNull();
  const next = { ...data, posts: [{ ...post, comments: [{ ...comment, text: "Updated reply set" }] }] };
  fireEvent.change(screen.getByLabelText("Open episode snapshot"), {
    target: { files: [{ text: async () => JSON.stringify(next) }] },
  });
  expect(await screen.findByText("Updated reply set")).toBeTruthy();
  expect(screen.queryByText("Other")).toBeNull();
});
it("excludes abbreviated captions from matching even when the hashtag is visible", () => {
  vi.spyOn(Date, "now").mockReturnValue(now);
  render(
    <BravoEpisode
      initial={{ ...data, posts: [post, { ...post, id: "B", comments: [], truncated: true }] }}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Posts & captions" }));
  expect(screen.getByText(/1 of 2 listings have a complete description/)).toBeTruthy();
  expect(screen.getByText(/0 posts in 0 matching groups/)).toBeTruthy();
});
it("keeps the Reddit pilot and a social listing distinct, skipping unavailable records", () => {
  const report = {
    post_id: "1ypsr7v",
    audit: { captured: Date.parse(captured) / 1000 },
    comments: [
      { ...comment, post_id: "1ypsr7v", text: "Great [gif]" },
      { ...comment, comment_id: "2", post_id: "1ypsr7v", skip: "unavailable" },
    ],
    judgments: [
      { ...comment.judgments[0], comment_id: "1" },
      { ...comment.judgments[1], comment_id: "1", candidate_only: true },
    ],
  };
  const snapshot = readEpisode({ ...data, reddit: report }, now);
  expect(snapshot.unavailable).toBe(1);
  expect(snapshot.rows).toHaveLength(4);
  expect(stance(snapshot.rows[0].opinions)).toBe("Support");
  expect(snapshot.rows[0].platform).toBe("Reddit");
  expect(snapshot.rows[0].media).toBe(true);
  expect(snapshot.rows[1].platform).toBe("Instagram");
});

it("shows an official portrait, preserves the name after a failed image, and distinguishes confirmed zero comments", () => {
  vi.spyOn(Date, "now").mockReturnValue(now);
  render(
    <BravoEpisode
      initial={{
        ...data,
        posts: [post, { ...post, platform: "Facebook", comments: [], reported: 0 }],
        coverage: { Facebook: "complete" },
      }}
    />,
  );
  const row = screen.getByRole("button", { name: /^Stacey/ });
  const img = row.querySelector("img")!;
  expect(img.src).toMatch(/^https:\/\/www.bravotv.com\//);
  fireEvent.error(img);
  expect(row.textContent).toContain("Stacey");
  expect(row.querySelector("img")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Posts & captions" }));
  expect(screen.getByText("No comments reported")).toBeTruthy();
  expect(screen.getByText("Facebook").closest("tr")!.querySelectorAll("td")[2].textContent).toBe("0");
});
