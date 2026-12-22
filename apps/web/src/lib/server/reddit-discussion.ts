import "server-only";
import { query } from "@/lib/server/postgres";

export async function readRedditDiscussion(communityId: string, seasonId: string, postId: string) {
  const result = await query<{ report: unknown }>(
    `select a.result->'report' as report
       from social.reddit_analysis_results a
       join social.reddit_lifecycle_enrollment e on e.reddit_post_id=$3 and e.state='active'
      where a.community_id=$1::uuid and a.season_id=$2::uuid
        and a.kind='ai_analysis' and a.valid and a.source_post_ids=array[$3]::text[]
        and a.result->>'format'='reddit-discussion-v1' and a.result->>'version'='full-tree'
        and a.result->'report'->>'post_id'=$3
        and to_timestamp((a.result->'report'->'audit'->>'captured')::double precision)>now()-interval '30 days'
        and exists (select 1 from social.reddit_period_post_matches m
          where m.reddit_post_id=$3 and m.community_id=a.community_id and m.season_id=a.season_id)
      order by a.created_at desc limit 1`,
    [communityId, seasonId, postId],
  );
  return result.rows[0]?.report ?? null;
}
