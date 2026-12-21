import type { DiscussionPost } from "./reddit-episode-sentiment";

export const tones = ["Positive", "Negative", "Mixed", "Unclear"] as const;
export type Tone = (typeof tones)[number];

const positive = new Set(
  "love loved loves loving amazing brilliant great good gorgeous beautiful iconic queen excellent fabulous hilarious funny entertaining perfect best favorite favourite obsessed refreshing enjoy enjoyed enjoying fantastic stunning wonderful fun adorable awesome sweet happy impressed agree respect supportive defend defending deserved talented cute proud delightful genuine honest sensible valid fascinating interesting smart fair entertaining 🔥 ❤️ ❤ 😍 👏".split(
    " ",
  ),
);
const negative = new Set(
  "hate hated hates horrible awful worst disgusting gross boring bored annoying annoyed irritating terrible bad sad upset disappointed disappointing tired stupid dumb ridiculous absurd pathetic fake liar lying lied lies nasty vile cruel rude messy toxic wrong weird strange bizarre creepy cringe cringey awkward uncomfortable confused confusing frustrating frustrated terrible trash insufferable unwatchable unbearable annoying nonsense sucks sick hypocrite miserable dishonest embarrassing embarrassed delusional unhinged bullying bully angry mad jealous manipulative irritating desperate dislike pointless ridiculous shady exhausting lame obnoxious 🙄 🤮 👎".split(
    " ",
  ),
);
const negativeWord =
  /^(not|never|no|isn't|wasn't|don't|doesn't|didn't|can't|couldn't|wouldn't|aren't|won't)$/;

export function classify(body: string): Tone {
  body = body.replace(/\bmean (girls?|behavior)\b/gi, "cruel");
  let up = false,
    down = false,
    negate = 0;
  for (const token of body
    .toLowerCase()
    .replaceAll("’", "'")
    .replace(/https?:\/\/\S+/g, "")
    .match(/[a-z']+|[.!?,;]|🔥|❤|😍|👏|🙄|🤮|👎/gu) ?? []) {
    if (/^[.!?,;]$|^(but|and|though)$/.test(token)) {
      negate = 0;
      continue;
    }
    if (negativeWord.test(token)) {
      negate = 3;
      continue;
    }
    if (positive.has(token) || negative.has(token)) {
      if (positive.has(token) !== negate > 0) up = true;
      else down = true;
      negate = 0;
    }
    negate = Math.max(0, negate - 1);
  }
  return up && down ? "Mixed" : up ? "Positive" : down ? "Negative" : "Unclear";
}

export function analyze(posts: DiscussionPost[], terms: string[]) {
  const seen = new Set<string>();
  const names = [...new Set(terms.map((name) => name.trim()).filter(Boolean))];
  const patterns = names.map(
    (name) => new RegExp("\\b" + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b", "i"),
  );
  return posts.flatMap((post) =>
    post.comments.flatMap((comment) => {
      const id = comment.reddit_comment_id.replace(/^t1_/i, "");
      const body = comment.body?.trim();
      if (
        !id ||
        seen.has(id) ||
        !body ||
        /^\[(deleted|removed)\]$/i.test(body) ||
        /^automoderator$/i.test(comment.author ?? "")
      )
        return [];
      seen.add(id);
      const author = comment.author?.trim().toLowerCase();
      return [
        {
          id,
          postId: post.id,
          body,
          author: author && author !== "[deleted]" ? author : null,
          tone: classify(body),
          mentions: names.filter((_, i) => patterns[i].test(body)),
        },
      ];
    }),
  );
}
export type Reading = ReturnType<typeof analyze>[number];
