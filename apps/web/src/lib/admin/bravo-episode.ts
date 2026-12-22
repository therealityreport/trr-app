export const networks = ["Instagram", "TikTok", "Facebook", "X", "Threads", "YouTube"] as const;
export const platforms = ["Reddit", ...networks] as const;
export type Platform = (typeof platforms)[number];
export const stances = ["Support", "Mixed", "Criticism", "Neutral", "Unresolved"] as const;
export type Stance = (typeof stances)[number];
export type Mode = "Engagement" | "Comments" | "Authors";
export type Opinion = { subject: string; topic: string; stance: Stance; implied: boolean };
export type Reaction = {
  key: string;
  post: string;
  platform: Platform;
  parent?: string;
  time: string;
  text: string;
  author?: string;
  engagement: number | null;
  media: boolean;
  opinions: Opinion[];
  weight: number;
};
export type Post = {
  key: string;
  platform: Platform;
  title: string;
  description: string;
  tagged: boolean;
  url?: string;
  time?: string;
  reported?: number;
  screened?: number;
  collectionNote?: string;
  verifiedCounts?: { comments: number; replies: number };
  truncated?: boolean;
};
export type Episode = {
  posts: Post[];
  rows: Reaction[];
  coverage: Partial<Record<Platform, "partial" | "complete">>;
  captured: string;
  unavailable: number;
  excluded: number;
  redditCaptured?: string;
  redditMethod?: string;
  socialMethod?: string;
};
const start = Date.parse("2026-12-20T05:00:00Z");
export const premiere = Date.parse("2026-12-21T01:00:00Z");
const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const number = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const check: (condition: unknown) => asserts condition = (condition) => {
  if (!condition) throw new Error("Invalid episode data");
};
function obj(v: unknown): Record<string, unknown> {
  check(v && typeof v === "object" && !Array.isArray(v));
  return v as Record<string, unknown>;
}
function list(v: unknown) {
  check(Array.isArray(v));
  return v.map(obj);
}
const labels = new Map<string, Stance>([
  ["defend", "Support"],
  ["criticize", "Criticism"],
  ["mixed", "Mixed"],
  ["neutral", "Neutral"],
]);
function source(value: unknown) {
  const url = text(value);
  if (!url) return;
  const target = new URL(url);
  check(
    target.protocol === "https:" &&
      !target.username &&
      !target.password &&
      /(^|\.)(reddit\.com|instagram\.com|tiktok\.com|facebook\.com|x\.com|twitter\.com|threads\.(net|com)|youtube\.com|youtu\.be)$/i.test(
        target.hostname,
      ),
  );
  return target.href;
}
function opinion(j: Record<string, unknown>): Opinion {
  return {
    subject: text(j.target) || "General",
    topic: text(j.topic).replaceAll("_", " ") || "unresolved",
    stance: j.attribution === "unresolved" ? "Unresolved" : (labels.get(text(j.stance)) ?? "Unresolved"),
    implied: j.attribution === "implied",
  };
}
// A local bundle can contain the original Reddit report, the social listings, or both.
export function readEpisode(input: unknown, now = Date.now()): Episode {
  const data = obj(input),
    reddit = data.post_id ? data : data.reddit ? obj(data.reddit) : null;
  check(data.episode === "RHOP-S11E11" || data.post_id === "1ypsr7v");
  const posts = new Map<string, Post>(),
    rows = new Map<string, Reaction>(),
    coverage: Episode["coverage"] = {};
  let unavailable = 0,
    excluded = 0;
  let redditCaptured: string | undefined;
  const captured =
    text(data.captured) || (reddit ? new Date(Number(obj(reddit.audit).captured) * 1000).toISOString() : "");
  const end = Date.parse(captured);
  check(end >= start && end <= now + 60000);
  const ingest = (
    platform: Platform,
    post: string,
    c: Record<string, unknown>,
    opinions: Opinion[],
    media: boolean,
  ) => {
    const id = text(c.comment_id),
      key = platform + ":" + id,
      time = text(c.created_at_utc);
    check(id && Date.parse(time) >= 0 && posts.has(post));
    if (Date.parse(time) < start || Date.parse(time) > end) return;
    if (rows.has(key)) {
      check(rows.get(key)?.post === post);
      return;
    }
    const author = text(c.author),
      parent = text(c.parent_comment_id);
    rows.set(key, {
      key,
      post,
      platform,
      time,
      parent: parent ? platform + ":" + parent : undefined,
      author: author && !/^\[(deleted|removed)\]$/i.test(author) ? platform + ":" + author : undefined,
      text: text(c.text),
      media,
      engagement: number(c.score),
      opinions,
      weight: 1,
    });
  };
  if (reddit) {
    check(reddit.post_id === "1ypsr7v");
    const at = Number(obj(reddit.audit).captured) * 1000;
    check(at <= end && now < at + 30 * 86400000);
    redditCaptured = new Date(at).toISOString();
    const key = "Reddit:1ypsr7v";
    posts.set(key, {
      key,
      platform: "Reddit",
      title: "Live discussion · r/BravoRealHousewives",
      url: "https://www.reddit.com/r/BravoRealHousewives/comments/1ypsr7v/",
      description: "",
      tagged: false,
    });
    coverage.Reddit = "partial";
    const map = new Map<string, Opinion[]>();
    for (const j of list(reddit.judgments)) {
      if (j.candidate_only) continue;
      const id = text(j.comment_id),
        group = map.get(id) ?? [];
      group.push(opinion(j));
      map.set(id, group);
    }
    for (const c of list(reddit.comments)) {
      check(c.post_id === reddit.post_id);
      if (c.skip && c.skip !== "media only") {
        unavailable++;
        continue;
      }
      ingest(
        "Reddit",
        key,
        c,
        map.get(text(c.comment_id)) ?? [],
        c.skip === "media only" || /\[(gif|img|video)\]/i.test(text(c.text)),
      );
    }
  }
  const statuses = obj(data.coverage ?? {});
  for (const platform of networks) {
    const status = statuses[platform];
    if (status === "partial" || status === "complete") coverage[platform] = status;
  }
  for (const p of list(data.posts ?? [])) {
    const platform = text(p.platform) as Platform,
      id = text(p.id),
      time = text(p.time);
    check(platforms.includes(platform) && id && Number.isFinite(Date.parse(time)));
    if (Date.parse(time) < start || Date.parse(time) > end) continue;
    const key = platform + ":" + id,
      title = text(p.title),
      description = text(p.description);
    coverage[platform] ??= "partial";
    const comments = list(p.comments ?? []);
    const screened = number(p.screened);
    if (screened != null) check(Number.isSafeInteger(screened) && screened >= comments.length);
    let verifiedCounts: Post["verifiedCounts"];
    if (p.verifiedCounts != null) {
      const counts = obj(p.verifiedCounts);
      const topLevel = number(counts.comments);
      const replies = number(counts.replies);
      check(topLevel !== null && Number.isSafeInteger(topLevel) && topLevel >= 0);
      check(replies !== null && Number.isSafeInteger(replies) && replies >= 0);
      verifiedCounts = { comments: topLevel, replies };
    }
    if (!posts.has(key)) {
      if (screened != null) excluded += screened - comments.length;
      posts.set(key, {
        key,
        platform,
        time,
        title,
        description,
        url: source(p.url),
        reported: number(p.reported) ?? undefined,
        screened: screened ?? undefined,
        collectionNote: text(p.collectionNote),
        verifiedCounts,
        truncated: p.truncated === true,
        tagged: /(?:^|[^\p{L}\p{N}_])#rhop(?![\p{L}\p{N}_])/iu.test(title + " " + description),
      });
    }
    for (const c of comments) {
      if (c.unavailable) {
        unavailable++;
        continue;
      }
      if (c.relevant !== true) {
        excluded++;
        continue;
      }
      const media = c.media === true;
      const opinions =
        media && !text(c.text) && c.context_clear !== true ? [] : list(c.judgments ?? []).map(opinion);
      ingest(platform, key, c, opinions, media);
    }
  }
  check(posts.size || Object.keys(coverage).length);
  const all = [...rows.values()];
  // Rank once per platform, so selecting a cast member never moves a comment's weight.
  for (const platform of platforms) {
    const group = all.filter((c) => c.platform === platform);
    const positive = group
      .map((c) => c.engagement ?? 0)
      .filter((n) => n > 0)
      .sort((a, b) => a - b);
    const ranks = new Map<number, number>();
    positive.forEach((n, i) => {
      if (!ranks.has(n)) ranks.set(n, i);
    });
    for (const c of group) {
      const n = c.engagement ?? 0;
      if (n < 0) c.weight = 1 / (1 + Math.log10(1 - n));
      else if (n > 0 && positive.length > 1) c.weight = 1 + (2 * (ranks.get(n) ?? 0)) / (positive.length - 1);
    }
  }
  return {
    posts: [...posts.values()],
    rows: all,
    coverage,
    captured,
    unavailable,
    excluded,
    redditCaptured,
    redditMethod: text(data.redditMethod),
    socialMethod: text(data.socialMethod),
  };
}
export function stance(opinions: Opinion[]): Stance {
  const s = new Set(opinions.map((j) => j.stance));
  if (s.has("Mixed") || (s.has("Support") && s.has("Criticism"))) return "Mixed";
  return stances.find((k) => s.has(k)) ?? "Unresolved";
}
export function summarize(rows: Reaction[], mode: Mode) {
  const byAuthor = new Map<string, number>();
  for (const c of rows) if (c.author) byAuthor.set(c.author, (byAuthor.get(c.author) ?? 0) + 1);
  const counts = stances.map(() => 0);
  for (const c of rows) {
    const value =
      mode === "Engagement" ? c.weight : mode === "Comments" ? 1 : c.author ? 1 / byAuthor.get(c.author)! : 0;
    counts[stances.indexOf(stance(c.opinions))] += value;
  }
  const total = counts.reduce((a, b) => a + b, 0);
  return {
    counts,
    total,
    authors: byAuthor.size,
    volume: rows.length,
    shares: counts.map((n) => (total ? n / total : 0)),
  };
}
export type Dimension = "Cast member" | "Topic" | "Platform" | "Post";
export function groupBy(rows: Reaction[], dimension: Dimension) {
  const groups = new Map<string, Reaction[]>();
  for (const c of rows) {
    const slices = new Map<string, Opinion[]>();
    if (dimension === "Platform" || dimension === "Post")
      slices.set(dimension === "Platform" ? c.platform : c.post, c.opinions);
    else
      for (const j of c.opinions) {
        const label = dimension === "Topic" ? j.topic : j.subject;
        if (dimension === "Cast member" && ["General", "Production", "Group"].includes(label)) continue;
        const set = slices.get(label) ?? [];
        set.push(j);
        slices.set(label, set);
      }
    for (const [name, opinions] of slices) {
      const bucket = groups.get(name) ?? [];
      bucket.push({ ...c, opinions });
      groups.set(name, bucket);
    }
  }
  return [...groups].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
}
