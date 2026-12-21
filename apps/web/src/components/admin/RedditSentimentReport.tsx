"use client";

import { useMemo, useState } from "react";
import { ArrowUpRight, MessagesSquare, Layers, Search } from "lucide-react";
import { tones, type Reading, type Tone } from "@/lib/admin/reddit-comment-tone";
import type { DiscussionPost } from "@/lib/admin/reddit-episode-sentiment";
import s from "./RedditSentimentReport.module.css";

type Source = Omit<DiscussionPost, "comments">;
type Props = {
  title: string;
  season: number;
  episode: number;
  sources: Source[];
  rows: Reading[];
  combined: boolean;
  changeScope: (combined: boolean) => void;
  preview?: boolean;
  notice?: React.ReactNode;
};
const format = (n: number) => n.toLocaleString("en-US");
const share = (n: number, total: number) => (total ? Math.round((100 * n) / total) + "%" : "—");
const distribution = (rows: Reading[]) => tones.map((t) => rows.filter((r) => r.tone === t).length);
const summary = (counts: number[]) => tones.map((t, i) => counts[i] + " " + t.toLowerCase()).join(", ");
const community = (p: Source) => "r/" + p.subreddit.replace(/^r\//i, "");
const link = (id: string) =>
  "https://www.reddit.com/comments/" + encodeURIComponent(id.replace(/^t3_/, "")) + "/";

function Strip({ rows }: { rows: Reading[] }) {
  const counts = distribution(rows);
  return (
    <span className={s.strip} title={summary(counts)} role="img" aria-label={summary(counts)}>
      {tones.map((t, i) => (
        <span key={t} data-tone={t} style={{ flex: counts[i] }} />
      ))}
    </span>
  );
}

export function RedditSentimentReport({
  title,
  season,
  episode,
  combined,
  changeScope,
  sources,
  rows,
  preview,
  notice,
}: Props) {
  return (
    <section className={s.report} aria-label="Reddit sentiment analysis">
      <header className={s.top}>
        <span className={s.brand}>
          <MessagesSquare size={19} /> Reddit sentiment
        </span>
        <div className={s.switch} role="group" aria-label="Analysis scope">
          <button aria-pressed={!combined} onClick={() => changeScope(false)}>
            <MessagesSquare size={15} /> This thread
          </button>
          <button aria-pressed={combined} onClick={() => changeScope(true)}>
            <Layers size={15} /> Entire episode
          </button>
        </div>
      </header>
      <div className={s.heading}>
        <div className={s.label}>
          Season {season} <span>/</span> Episode {episode} {preview && " · Public sample"}
        </div>
        <h2>{title}</h2>
        {combined ? (
          <p>
            {sources.length
              ? `Episode discussion across ${sources.length} ${sources.length === 1 ? "post" : "posts"} in ${new Set(sources.map(community)).size} ${new Set(sources.map(community)).size === 1 ? "community" : "communities"}`
              : "Episode discussion"}
          </p>
        ) : (
          <p>
            {sources[0] && (
              <a href={link(sources[0].id)} target="_blank" rel="noreferrer">
                {community(sources[0])} <ArrowUpRight size={14} />
              </a>
            )}{" "}
            · {sources[0]?.title}
          </p>
        )}
      </div>
      {notice}
      {sources.length > 0 && (
        <Results key={String(combined)} sources={sources} rows={rows} preview={preview} />
      )}
    </section>
  );
}

function Results({ sources, rows, preview }: Pick<Props, "sources" | "rows" | "preview">) {
  const [source, select] = useState("");
  const [tone, setTone] = useState<Tone | "">("");
  const [name, setName] = useState("");
  const [query, search] = useState("");
  const [limit, show] = useState(6);
  const byPost = useMemo(() => {
    const map = new Map<string, Reading[]>();
    for (const r of rows) {
      const group = map.get(r.postId) ?? [];
      group.push(r);
      map.set(r.postId, group);
    }
    return map;
  }, [rows]);
  const groups = useMemo(() => {
    const map = new Map<string, Reading[]>();
    for (const p of sources) {
      const key = community(p);
      const group = map.get(key) ?? [];
      for (const row of byPost.get(p.id) ?? []) group.push(row);
      map.set(key, group);
    }
    return [...map.entries()].sort((a, b) => b[1].length - a[1].length);
  }, [sources, byPost]);
  const sample = useMemo(
    () => (source ? (groups.find(([key]) => key === source)?.[1] ?? byPost.get(source) ?? []) : rows),
    [source, groups, byPost, rows],
  );
  const counts = distribution(sample);
  const known = new Set(sample.map((r) => r.author).filter(Boolean)).size;
  const names = useMemo(() => {
    const map = new Map<string, Reading[]>();
    for (const row of sample)
      for (const term of row.mentions) {
        const group = map.get(term) ?? [];
        group.push(row);
        map.set(term, group);
      }
    return [...map.entries()].sort((a, b) => b[1].length - a[1].length).slice(0, 6);
  }, [sample]);
  const evidence = sample.filter(
    (r) =>
      r.body &&
      (!tone || r.tone === tone) &&
      (!name || r.mentions.includes(name)) &&
      r.body.toLowerCase().includes(query.trim().toLowerCase()),
  );
  const total = sample.length;
  const clear = () => {
    setTone("");
    setName("");
    search("");
    show(6);
  };
  return (
    <>
      <div className={s.stats}>
        <div>
          <b>{format(total)}</b> Comments analyzed
        </div>
        <div>
          <b>{format(known)}</b> Known authors
        </div>
        <div>
          <b>{share(total - counts[3], total)}</b> With tone signals
        </div>
        <div>
          <b>{share(counts[3], total)}</b> Unclear
        </div>
      </div>
      {preview && (
        <p className={s.note}>
          Visible text comments only. Collapsed replies and other posts may be missing. Only selected excerpts
          appear below.
        </p>
      )}
      {sources.length > 1 && (
        <div className={s.filter}>
          <label>
            Compare sources{" "}
            <select
              value={source}
              onChange={(e) => {
                select(e.target.value);
                clear();
              }}
            >
              <option value="">All posts ({sources.length})</option>
              <optgroup label="Communities">
                {groups.map(([key]) => (
                  <option key={key} value={key}>
                    {key}
                  </option>
                ))}
              </optgroup>
              <optgroup label="Posts">
                {sources.map((p) => (
                  <option key={p.id} value={p.id}>
                    {community(p)} · {p.title}
                  </option>
                ))}
              </optgroup>
            </select>
          </label>
        </div>
      )}
      {!total ? (
        <p role="status" className={s.note}>
          No readable comments for this selection. Check capture status or choose another post.
        </p>
      ) : (
        <div className={s.split}>
          <article>
            <h3>Comment tone</h3>
            <p>Share of all analyzed comments</p>
            <div className={s.chart}>
              <svg viewBox="0 0 120 120" aria-label={summary(counts)} role="img">
                {counts.map((n, i) => {
                  const previous = counts.slice(0, i).reduce((sum, count) => sum + count, 0);
                  const start = (100 * previous) / total;
                  const length = (100 * n) / total;
                  return n ? (
                    <circle
                      key={i}
                      cx="60"
                      cy="60"
                      r="50"
                      fill="none"
                      strokeWidth="16"
                      pathLength="100"
                      transform="rotate(-90 60 60)"
                      data-tone={tones[i]}
                      strokeDasharray={length - (n === total ? 0 : Math.min(0.45, length / 5)) + " 100"}
                      strokeDashoffset={-start}
                    />
                  ) : null;
                })}
                <text x="60" y="60" textAnchor="middle" fontSize="20" fontWeight="600">
                  {format(total)}
                </text>
                <text x="60" y="73" textAnchor="middle" fontSize="8">
                  comments
                </text>
              </svg>
              <div>
                {tones.map((t, i) => (
                  <button
                    key={t}
                    aria-pressed={tone === t}
                    onClick={() => {
                      setTone(tone === t ? "" : t);
                      show(6);
                    }}
                  >
                    <i data-tone={t} />
                    {t}
                    <span>{format(counts[i])}</span>
                    <strong>{share(counts[i], total)}</strong>
                  </button>
                ))}
              </div>
            </div>
          </article>
          <article>
            <h3>Who came up most?</h3>
            <p>Tone of comments mentioning each name</p>
            {names.length === 0 && <p className={s.note}>No matching names. Search the comments below.</p>}
            {names.map(([term, items]) => (
              <button
                className={s.rank}
                key={term}
                aria-pressed={name === term}
                onClick={() => {
                  setName(name === term ? "" : term);
                  show(6);
                }}
              >
                <span>{term}</span>
                <span style={{ width: (100 * items.length) / names[0][1].length + "%" }}>
                  <Strip rows={items} />
                </span>
                <strong>{items.length}</strong>
              </button>
            ))}
          </article>
        </div>
      )}
      <details className={s.method}>
        <summary>How to read these results</summary>
        Each unique text comment counts once. Percentages are rounded independently. Deleted, removed and
        AutoModerator comments are excluded. English words, nearby negation and emoji provide rough tone
        signals. Mixed means both signals occurred. Unclear means neither was detected. Sarcasm, quotes and
        context can change the meaning. Names can overlap. A comment’s tone does not establish how the writer
        feels about a named person.{" "}
        {preview
          ? "Authors are anonymized. This sample uses visible page entries and can miss replies."
          : "Only saved comments returned by TRR are included."}
      </details>
      {sources.length > 1 && (
        <article className={s.sources}>
          <h3>Across Reddit</h3>
          <p>All communities, by comment count</p>
          {groups.map(([key, items]) => (
            <div key={key}>
              <button
                aria-pressed={source === key}
                onClick={() => {
                  select(source === key ? "" : key);
                  clear();
                }}
              >
                {key}
                <small>
                  {sources.filter((p) => community(p) === key).length}{" "}
                  {sources.filter((p) => community(p) === key).length === 1 ? "post" : "posts"}
                </small>
              </button>
              <Strip rows={items} />
              <strong>{format(items.length)}</strong>
            </div>
          ))}
          <h3>Source posts</h3>
          <p>Open a discussion on Reddit</p>
          {sources
            .slice()
            .sort((a, b) => (byPost.get(b.id)?.length ?? 0) - (byPost.get(a.id)?.length ?? 0))
            .map((p) => {
              const group = byPost.get(p.id) ?? [];
              return (
                <div key={p.id}>
                  <a href={link(p.id)} target="_blank" rel="noreferrer">
                    {p.title} <ArrowUpRight size={14} />
                    <small>{community(p)}</small>
                  </a>
                  <Strip rows={group} />
                  <strong>{format(group.length)}</strong>
                </div>
              );
            })}
        </article>
      )}
      <article className={s.evidence}>
        <div className={s.tools}>
          <h3>{preview ? "Selected excerpts" : "Comment evidence"}</h3>
          <label>
            <Search size={16} />
            <input
              type="search"
              aria-label="Search comments"
              placeholder="Search comments"
              value={query}
              onChange={(e) => {
                search(e.target.value);
                show(6);
              }}
            />
          </label>
        </div>
        <p aria-live="polite">
          {format(evidence.length)} {preview ? "excerpts" : "comments"} {tone && " · " + tone}{" "}
          {name && " · " + name} {(tone || name || query) && <button onClick={clear}>Clear filters</button>}
        </p>
        {evidence.slice(0, limit).map((r) => (
          <blockquote key={r.id}>
            <div>
              <i data-tone={r.tone} />
              {r.tone} ·{" "}
              <a
                href={link(r.postId) + (preview ? "" : "_/" + encodeURIComponent(r.id) + "/")}
                target="_blank"
                rel="noreferrer"
              >
                {community(sources.find((p) => p.id === r.postId)!)} <ArrowUpRight size={12} />
              </a>
            </div>
            {r.body}
          </blockquote>
        ))}
        {evidence.length > limit && <button onClick={() => show(limit + 12)}>Show more comments</button>}
      </article>
    </>
  );
}
