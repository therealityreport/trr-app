"use client";

import { useEffect, useMemo, useState } from "react";
import { fetchAdminWithAuth, type ClientAuthOptions } from "@/lib/admin/client-auth";
import { loadEpisode, type DiscussionPost } from "@/lib/admin/reddit-episode-sentiment";
import { analyze } from "@/lib/admin/reddit-comment-tone";
import { RedditLiveReport, type Report } from "./RedditLiveReport";
import { BravoEpisode } from "./BravoEpisode";
import episodeStyles from "./BravoEpisode.module.css";
import { RedditSentimentReport } from "./RedditSentimentReport";

type Scope = {
  communityId?: string;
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
  if (props.post.reddit_post_id.replace(/^t3_/i, "") === "1ypsr7v") return <PotomacDiscussion {...props} />;
  return <StandardDiscussion {...props} />;
}

function PotomacDiscussion({ context, user, post }: Parameters<typeof StandardDiscussion>[0]) {
  const [combined, select] = useState(false);
  return (
    <>
      <div className={episodeStyles.pilot} role="group" aria-label="Discussion scope">
        <button aria-pressed={!combined} onClick={() => select(false)}>Reddit live discussion</button>
        <button aria-pressed={combined} onClick={() => select(true)}>Episode across platforms</button>
      </div>
      <div hidden={combined}><StoredDiscussion context={context} user={user} post={post} /></div>
      <div hidden={!combined}><BravoEpisode /></div>
    </>
  );
}

function StoredDiscussion({ context, user, post }: Parameters<typeof StandardDiscussion>[0]) {
  const [attempt, retry] = useState(0);
  const [report, setReport] = useState<Report>();
  const [error, setError] = useState("");
  const { communityId, seasonId } = context;
  const postId = post.reddit_post_id.replace(/^t3_/i, "");
  useEffect(() => {
    if (!communityId) return;
    const controller = new AbortController();
    const url = "/api/admin/reddit/communities/" + encodeURIComponent(communityId) +
      "/posts/" + encodeURIComponent(postId) + "/details?analysis=conversation&season_id=" + encodeURIComponent(seasonId);
    fetchAdminWithAuth(url, { signal: controller.signal, cache: "no-store" }, { preferredUser: user })
      .then(async response => {
        if (!response.ok) throw new Error("Stored report unavailable");
        const data = await response.json();
        if (data.post_id !== postId || !data.metrics?.top_main_model || !data.metrics?.replies_main_review ||
          !data.audit?.captured || !Array.isArray(data.judgments) || !Array.isArray(data.comments) ||
          !data.comments.every((c: {post_id:string}) => c.post_id === postId)) throw new Error("Invalid report");
        if (!controller.signal.aborted) setReport(data);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError("Could not load this discussion from Supabase.");
      });
    return () => controller.abort();
  }, [communityId, seasonId, postId, user, attempt]);
  if (!communityId) return <p role="alert">Reddit community unavailable.</p>;
  if (error) return <div role="alert">{error} <button onClick={() => { setError(""); retry(n => n + 1); }}>Retry</button></div>;
  return report ? <RedditLiveReport data={report} /> : <p role="status">Loading saved discussion…</p>;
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
