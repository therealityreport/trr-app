type CaptionPost = {
  key: string;
  platform: string;
  title?: string;
  description?: string;
};

type CaptionMatch = {
  kind: "exact" | "near";
  keys: string[];
  crossPlatform: boolean;
};

type CaptionGroup = {
  body: string;
  posts: CaptionPost[];
};

function normalize(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[’'‘]/gu, "")
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim();
}

const promotionalFooterPatterns = [
  /\b(?:link in (?:our )?bio|tune in|subscribe|follow us|tap the link|visit bravotv com)\b/u,
  /\b(?:watch|stream|catch)\b.*\b(?:on bravo|on peacock|on demand|on youtube|in the bravo app)\b/u,
  /\b(?:new episodes?|all episodes?)\b.*\b(?:bravo|peacock)\b/u,
];

function captionBody(text: string): string {
  const parts = text.split(/\r?\n|(?<=[.!?])\s+|\s+[|—–]\s+/u);
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const part = parts[index];
    const words = normalize(part);
    if (!words || /^(?:\s*#(?:bravo|bravotv|peacock|streamonpeacock)\b)+\s*$/iu.test(part)) continue;

    let end = words.length;
    for (const pattern of promotionalFooterPatterns) {
      const start = words.search(pattern);
      if (start >= 0) end = Math.min(end, start);
    }
    if (end > 0) return normalize([...parts.slice(0, index), words.slice(0, end)].join(" "));
  }
  return "";
}

function isNear(left: string, right: string): boolean {
  if (left === right) return true;
  // Similarity is 1 - Levenshtein edit distance / longer normalized caption length.
  // Compute only the band of cells that can meet the 90% threshold.
  const limit = Math.floor(Math.max(left.length, right.length) / 10);
  if (Math.abs(left.length - right.length) > limit || limit === 0) return false;

  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  let current = new Array<number>(right.length + 1);
  for (let row = 1; row <= left.length; row += 1) {
    const start = Math.max(1, row - limit);
    const end = Math.min(right.length, row + limit);
    current[start - 1] = start === 1 ? row : limit + 1;
    let best = current[start - 1];
    for (let column = start; column <= end; column += 1) {
      const substitution = left[row - 1] === right[column - 1] ? 0 : 1;
      current[column] = Math.min(
        current[column - 1] + 1,
        previous[column] + 1,
        previous[column - 1] + substitution,
      );
      best = Math.min(best, current[column]);
    }
    if (best > limit) return false;
    current[end + 1] = limit + 1;
    [previous, current] = [current, previous];
  }
  return previous[right.length] <= limit;
}

function makeMatch(kind: CaptionMatch["kind"], posts: CaptionPost[]): CaptionMatch {
  return {
    kind,
    keys: posts.map(({ key }) => key),
    crossPlatform: new Set(posts.map(({ platform }) => platform.trim().toLowerCase())).size > 1,
  };
}

export function captionMatches(posts: CaptionPost[], field: "title" | "description"): CaptionMatch[] {
  const byCaption = new Map<string, CaptionGroup>();
  const seen = new Set<string>();
  for (const post of [...posts].sort((a, b) => a.key.localeCompare(b.key))) {
    const caption = post[field]?.trim();
    if (!caption || seen.has(post.key)) continue;
    const body = captionBody(caption);
    if (!body) continue;
    seen.add(post.key);

    const exact = normalize(caption);
    const group = byCaption.get(exact);
    if (group) {
      group.posts.push(post);
    } else {
      byCaption.set(exact, { body, posts: [post] });
    }
  }

  const exactGroups: CaptionMatch[] = [];
  // Overlapping groups keep both A–B and B–C when A and C differ.
  // A stable order makes the partition reproducible across scrape runs.
  const unique = [...byCaption.values()];
  const nearGroups: CaptionGroup[][] = [];
  for (const [index, group] of unique.entries()) {
    if (group.posts.length > 1) exactGroups.push(makeMatch("exact", group.posts));
    const matches = new Set(unique.slice(0, index).filter((other) => isNear(group.body, other.body)));
    for (const cluster of nearGroups) {
      if (cluster.every((member) => matches.has(member))) cluster.push(group);
    }
    for (const match of matches) {
      if (!nearGroups.some((cluster) => cluster.includes(group) && cluster.includes(match)))
        nearGroups.push([match, group]);
    }
  }
  return [
    ...exactGroups,
    ...nearGroups
      .filter((group) => group.length > 1)
      .map((group) =>
        makeMatch(
          "near",
          group.flatMap(({ posts }) => posts),
        ),
      ),
  ];
}
