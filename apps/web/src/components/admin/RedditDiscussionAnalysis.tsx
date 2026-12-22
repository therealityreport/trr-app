"use client";

import { useEffect, useMemo, useState } from "react";
import { fetchAdminWithAuth, type ClientAuthOptions } from "@/lib/admin/client-auth";
import { loadEpisode, type DiscussionPost } from "@/lib/admin/reddit-episode-sentiment";
import { analyze } from "@/lib/admin/reddit-comment-tone";
import { LiveSnapshot } from "./RedditLiveReport";
import { BravoEpisode } from "./BravoEpisode";
import episodeStyles from "./BravoEpisode.module.css";
import { RedditSentimentReport } from "./RedditSentimentReport";

type Scope = {
  showId: string;
  showName: string;
  seasonId: string;
  seasonNumber: number;
  containerKey: string;
};
type Post = {
  reddit_post_id: string;
  title: string;
  subreddit: string;
  url: string;
  num_comments: number;
  comments: DiscussionPost["comments"];
  comment_summary: { total_comments: number };
  matches: { matched_cast_terms: string[] }[];
};
type Cast = { full_name?: string; cast_member_name?: string };
type Result = Awaited<ReturnType<typeof loadEpisode>>;

export default function RedditDiscussionAnalysis(props: Parameters<typeof StandardDiscussion>[0]) {
  if (props.post.reddit_post_id.replace(/^t3_/i, "") === "1ypsr7v") return <PotomacDiscussion />;
  return <StandardDiscussion {...props} />;
}

function PotomacDiscussion() {
  const [combined, select] = useState(false);
  return (
    <>
      <div className={episodeStyles.pilot} role="group" aria-label="Discussion scope">
        <button aria-pressed={!combined} onClick={() => select(false)}>Reddit live discussion</button>
        <button aria-pressed={combined} onClick={() => select(true)}>Episode across platforms</button>
      </div>
      <div hidden={combined}><LiveSnapshot /></div>
      <div hidden={!combined}><BravoEpisode /></div>
    </>
  );
}

function StandardDiscussion({
  context,
  post,
  user,
}: {
  context: Scope;
  post: Post;
  user: ClientAuthOptions["preferredUser"];
}) {
  const [combined, select] = useState(false);
  const [result, setResult] = useState<Result>();
  const [attempt, retry] = useState(0);
  const [names, setNames] = useState<string[]>([]);
  const { showId, seasonId, seasonNumber, containerKey } = context;
  const thread = useMemo(
    () => ({
      id: post.reddit_post_id.replace(/^t3_/i, ""),
      title: post.title,
      subreddit: post.subreddit,
      url: post.url,
      numComments: post.num_comments,
      comments: post.comments,
    }),
    [post],
  );
  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
    fetchAdminWithAuth(
      "/api/admin/trr-api/shows/" + encodeURIComponent(showId) + "/cast?limit=500&include_photos=false",
      { signal },
      { preferredUser: user },
    )
      .then(async (response) => (response.ok ? ((await response.json()).cast as Cast[]) : []))
      .then((cast) => {
        if (!signal.aborted)
          setNames(
            cast
              .map((member) => (member.full_name || member.cast_member_name || "").trim().split(/\s+/)[0])
              .filter((name) => name.length > 2),
          );
      })
      .catch(() => {
        /* Match terms remain available when the cast roster is unavailable. */
      });
    return () => controller.abort();
  }, [showId, user]);
  useEffect(() => {
    if (!combined) return;
    const controller = new AbortController();
    loadEpisode({
      showId,
      seasonId,
      seasonNumber,
      containerKey,
      signal: controller.signal,
      preferredUser: user,
    })
      .then((data) => {
        if (!controller.signal.aborted) setResult(data);
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setResult({ posts: [], issues: ["Could not load the episode discussion."] });
      });
    return () => controller.abort();
  }, [combined, showId, seasonId, seasonNumber, containerKey, user, attempt]);
  const sources = useMemo(() => (combined ? (result?.posts ?? []) : [thread]), [combined, result, thread]);
  const rows = useMemo(
    () =>
      analyze(
        sources,
        names.length ? names : post.matches.flatMap((match) => match.matched_cast_terms ?? []),
      ),
    [sources, names, post.matches],
  );
  return (
    <RedditSentimentReport
      title={context.showName}
      season={seasonNumber}
      episode={Number(containerKey.split("-")[1])}
      combined={combined}
      changeScope={(next) => {
        if (next !== combined) {
          setResult(undefined);
          select(next);
        }
      }}
      rows={rows}
      sources={sources}
      notice={
        <aside role="status">
          {combined ? (
            !result ? (
              "Loading saved posts and comments across communities…"
            ) : (
              <>
                {result.posts.length
                  ? "Includes show matches in this episode’s time window across configured communities. Some posts may cover other topics."
                  : "No matching posts loaded."}{" "}
                {result.issues.join(" ")}
                <button
                  onClick={() => {
                    setResult(undefined);
                    retry((n) => n + 1);
                  }}
                >
                  {result.issues.length ? "Retry" : "Refresh episode"}
                </button>
              </>
            )
          ) : (
            <>
              Loaded {post.comments.length} of {post.comment_summary.total_comments} saved comments. Reddit
              reported {post.num_comments}.
            </>
          )}
        </aside>
      }
    />
  );
}
