import { describe, expect, it } from "vitest";

import { captionMatches } from "@/lib/admin/bravo-caption-matches";

describe("captionMatches", () => {
  it("groups exact normalized titles and determines whether they span platforms", () => {
    const posts = [
      { key: "ig-1", platform: "instagram", title: "  LISA’S   Big—Reveal! 🎉 ", description: "One" },
      { key: "yt-1", platform: "youtube", title: "Lisa's big reveal", description: "Two" },
      { key: "ig-2", platform: "instagram", title: "Dinner in Salt Lake City" },
      { key: "ig-3", platform: "Instagram", title: "Dinner in Salt Lake City?" },
    ];

    expect(captionMatches(posts, "title")).toEqual([
      { kind: "exact", keys: ["ig-1", "yt-1"], crossPlatform: true },
      { kind: "exact", keys: ["ig-2", "ig-3"], crossPlatform: false },
    ]);
    expect(captionMatches(posts, "description")).toEqual([]);
  });

  it("uses a 90% threshold based on the longer normalized field", () => {
    const posts = [
      { key: "a", platform: "instagram", description: "Nightclubs" },
      { key: "b", platform: "youtube", description: "Nightclub" },
      { key: "c", platform: "threads", description: "Nightcap" },
    ];

    expect(captionMatches(posts, "description")).toEqual([
      { kind: "near", keys: ["a", "b"], crossPlatform: true },
    ]);
  });

  it("requires every pair to match before expanding a near group", () => {
    const posts = [
      { key: "a", platform: "instagram", title: "Beatrice 1" },
      { key: "b", platform: "youtube", title: "Beatrice 2" },
      { key: "c", platform: "threads", title: "Bestrice 2" },
    ];

    expect(captionMatches(posts.slice(1), "title")).toEqual([
      { kind: "near", keys: ["b", "c"], crossPlatform: true },
    ]);
    expect(captionMatches(posts, "title")).toEqual([
      { kind: "near", keys: ["a", "b"], crossPlatform: true },
      { kind: "near", keys: ["b", "c"], crossPlatform: true },
    ]);
    expect(captionMatches([...posts].reverse(), "title")).toEqual(captionMatches(posts, "title"));
  });

  it("deduplicates post keys and keeps a near group when it contains a different caption", () => {
    const posts = [
      { key: "a", platform: "instagram", title: "Winter reunion" },
      { key: "a", platform: "youtube", title: "Winter reunion" },
      { key: "b", platform: "instagram", title: "Winter Reunion!" },
      { key: "c", platform: "youtube", title: "Winter reunions" },
    ];

    expect(captionMatches(posts, "title")).toEqual([
      { kind: "exact", keys: ["a", "b"], crossPlatform: false },
      { kind: "near", keys: ["a", "b", "c"], crossPlatform: true },
    ]);
  });

  it.each(["\n", " "])("ignores trailing promotional copy even when attached with %j", (separator) => {
    const footer =
      "Watch every new episode on Bravo and stream next day on Peacock. Follow us for all the latest updates!";
    const posts = [
      { key: "a", platform: "instagram", description: `Dinner${separator}${footer}` },
      { key: "b", platform: "youtube", description: `Brunch${separator}${footer}` },
      { key: "c", platform: "youtube", description: footer },
      { key: "d", platform: "tiktok", description: footer },
      { key: "e", platform: "tiktok", description: " … 🎉 " },
      { key: "f", platform: "tiktok", description: "!!!" },
      { key: "g", platform: "tiktok" },
    ];

    expect(captionMatches(posts, "description")).toEqual([]);
  });

  it("matches substantive captions with different promotional footers", () => {
    const posts = [
      { key: "a", platform: "instagram", description: "Melissa shares a secret. Watch on Bravo." },
      { key: "b", platform: "youtube", description: "Melissa shares a secret. Subscribe for more!" },
    ];

    expect(captionMatches(posts, "description")).toEqual([
      { kind: "near", keys: ["a", "b"], crossPlatform: true },
    ]);
  });
});
