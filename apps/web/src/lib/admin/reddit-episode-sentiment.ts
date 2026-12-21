import { fetchAdminWithAuth, type ClientAuthOptions } from "@/lib/admin/client-auth";

export interface DiscussionPost {
  id: string;
  title: string;
  subreddit: string;
  url: string;
  numComments: number;
  comments: {
    reddit_comment_id: string;
    body: string;
    author: string | null;
    score: number;
    created_at_utc: string | null;
  }[];
}

interface EpisodeScope {
  showId: string;
  seasonId: string;
  seasonNumber: number;
  containerKey: string;
  signal: AbortSignal;
  preferredUser?: ClientAuthOptions["preferredUser"];
}

interface Community {
  id: string;
  subreddit: string;
}

interface StoredPost {
  is_show_match: boolean;
  reddit_post_id: string;
  title: string;
  num_comments: number;
}

interface PostDetail {
  subreddit: string;
  num_comments: number;
  comments: DiscussionPost["comments"];
  comment_summary: { total_comments: number };
}

const PAGE_SIZE = 200;
const COMMENTS_LIMIT = 500;
const CONCURRENCY = 4;

async function mapWithConcurrency<T, R>(
  items: T[],
  signal: AbortSignal,
  load: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < items.length) {
      signal.throwIfAborted();
      const index = nextIndex++;
      results[index] = await load(items[index]);
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, worker));
  signal.throwIfAborted();
  return results;
}

export async function loadEpisode({
  showId,
  seasonId,
  seasonNumber,
  containerKey,
  signal,
  preferredUser,
}: EpisodeScope): Promise<{ posts: DiscussionPost[]; issues: string[] }> {
  if (!/^episode-[1-9]\d*$/.test(containerKey)) {
    throw new Error("Select an episode to analyze its Reddit discussion.");
  }

  async function read<T>(path: string): Promise<T> {
    signal.throwIfAborted();
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
    const response = await fetchAdminWithAuth(
      `/api/admin/reddit${path}`,
      { signal: requestSignal },
      { preferredUser },
    );
    requestSignal.throwIfAborted();
    if (!response.ok) throw new Error(`Reddit request failed (${response.status}).`);
    return response.json() as Promise<T>;
  }

  const communityQuery = new URLSearchParams({
    trr_show_id: showId,
    include_inactive: "1",
    include_assigned_threads: "0",
  });
  const { communities } = await read<{ communities: Community[] }>(`/communities?${communityQuery}`);
  const listings = await mapWithConcurrency(communities, signal, async (community) => {
    const rows: StoredPost[] = [];
    let issue: string | undefined;
    try {
      for (let page = 1; ; page++) {
        const query = new URLSearchParams({
          season_id: seasonId,
          container_key: containerKey,
          page: String(page),
          per_page: String(PAGE_SIZE),
        });
        const payload = await read<{
          pagination: { page: number; per_page: number; total_count: number };
          posts: StoredPost[];
        }>(`/communities/${encodeURIComponent(community.id)}/stored-posts?${query}`);
        const { pagination, posts } = payload;
        if (pagination.page !== page || pagination.per_page < 1) throw new Error("Invalid Reddit page.");
        rows.push(...posts);
        if (page * pagination.per_page >= pagination.total_count) break;
        if (posts.length === 0) throw new Error("Missing Reddit page.");
      }
    } catch {
      signal.throwIfAborted();
      issue = `Some stored posts could not be loaded from r/${community.subreddit}.`;
    }
    return { community, rows, issue };
  });

  const issues = listings.flatMap(({ issue }) => (issue ? [issue] : []));
  const episodeNumber = Number(containerKey.slice(8));
  const postsById = new Map<string, { row: StoredPost; community: Community }>();
  for (const { community, rows } of listings) {
    for (const row of rows) {
      if (!row.is_show_match) continue;
      const explicit = row.title.match(/\bs(?:eason)?\s*(\d+)\s*[-,:·]?\s*e(?:pisode|p)?\s*(\d+)\b/i);
      if (explicit && (Number(explicit[1]) !== seasonNumber || Number(explicit[2]) !== episodeNumber))
        continue;
      const id = row.reddit_post_id.toLowerCase().replace(/^t3_/, "");
      if (id && !postsById.has(id)) postsById.set(id, { row, community });
    }
  }

  const commentQuery = new URLSearchParams({ season_id: seasonId, comments_limit: String(COMMENTS_LIMIT) });
  const results = await mapWithConcurrency(
    [...postsById.entries()],
    signal,
    async ([id, { row, community }]) => {
      const post: DiscussionPost = {
        id,
        title: row.title,
        subreddit: community.subreddit,
        url: `https://www.reddit.com/comments/${encodeURIComponent(id)}/`,
        numComments: row.num_comments,
        comments: [],
      };
      try {
        const { post: detail } = await read<{ post: PostDetail }>(
          `/communities/${encodeURIComponent(community.id)}/posts/${encodeURIComponent(
            row.reddit_post_id,
          )}/details?${commentQuery}`,
        );
        return {
          post: {
            ...post,
            subreddit: detail.subreddit || post.subreddit,
            numComments: detail.num_comments,
            comments: detail.comments,
          },
          failed: false,
          limited: detail.comment_summary.total_comments > detail.comments.length,
          fewerSaved: detail.num_comments > detail.comment_summary.total_comments,
        };
      } catch {
        signal.throwIfAborted();
        return { post, failed: true, limited: false, fewerSaved: false };
      }
    },
  );

  const failed = results.filter((result) => result.failed).length;
  const limited = results.filter((result) => result.limited).length;
  const fewerSaved = results.filter((result) => result.fewerSaved).length;
  if (failed) issues.push(`Could not load comments for ${failed} of ${results.length} posts.`);
  if (limited)
    issues.push(
      `The comment API returned up to the first ${COMMENTS_LIMIT} saved comments for ${limited} posts.`,
    );
  if (fewerSaved) issues.push(`${fewerSaved} posts have fewer saved comments than Reddit's recorded count.`);

  const commentIds = new Set<string>();
  const posts = results.map(({ post }) => ({
    ...post,
    comments: post.comments.filter((comment) => {
      const id = comment.reddit_comment_id.toLowerCase().replace(/^t1_/, "");
      if (!id || commentIds.has(id)) return false;
      commentIds.add(id);
      return true;
    }),
  }));
  return { posts, issues };
}
