"use client";
import { useMemo, useState, useRef } from "react";
import {
  ArrowUpRight,
  ChevronRight,
  ChevronDown,
  Search,
  Upload,
  X,
  MessagesSquare,
  Layers3,
} from "lucide-react";
import {
  type Episode,
  type Reaction,
  type Dimension,
  type Mode,
  type Post,
  networks,
  platforms,
  premiere,
  readEpisode,
  stance,
  stances,
  summarize,
  groupBy,
} from "@/lib/admin/bravo-episode";
import { captionMatches } from "@/lib/admin/bravo-caption-matches";
import s from "./BravoEpisode.module.css";
import portraits from "./RedditBravoPortraits.json";

function CastPortrait({ subject }: { subject: string }) {
  const [failed, setFailed] = useState("");
  const person = Object.hasOwn(portraits, subject) ? portraits[subject as keyof typeof portraits] : null;
  if (!person || failed === subject)
    return (
      <span className={s.initial} aria-hidden>
        {subject.slice(0, 1)}
      </span>
    );
  // The same private report can open locally without a Next image server.
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      className={s.portrait}
      alt=""
      width={40}
      height={40}
      src={person.profileImage.source}
      referrerPolicy="no-referrer"
      onError={() => setFailed(subject)}
    />
  );
}

const colors = ["#087766", "#c79c40", "#c34c40", "#6a7da4", "#dfe4e9"];
const fmt = (n: number) => n.toLocaleString("en-US");
const pct = (v: number) => Math.round(v * 100) + "%";
const stamp = (time: string) =>
  new Date(time).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "America/New_York",
  });
const dimensions: Dimension[] = ["Cast member", "Topic", "Platform", "Post"];
const modes: Mode[] = ["Engagement", "Comments", "Authors"];
const label = (p: Post) => p.title || p.description.slice(0, 90) || p.key;
const display = (n: string) => n.charAt(0).toUpperCase() + n.slice(1);
type Summary = ReturnType<typeof summarize>;

function Switch<T extends string>({
  options,
  value,
  set,
  name,
}: {
  options: readonly T[];
  value: T;
  set: (v: T) => void;
  name: string;
}) {
  return (
    <div className={s.switcher} role="group" aria-label={name}>
      {options.map((n) => (
        <button key={n} aria-pressed={value === n} onClick={() => set(n)}>
          {n}
        </button>
      ))}
    </div>
  );
}
function Distribution({ stats, ring = false }: { stats: Summary; ring?: boolean }) {
  let offset = 0;
  const stops = stats.shares
    .map((v, i) => {
      const left = offset;
      offset += 100 * v;
      return colors[i] + " " + left + "% " + offset + "%";
    })
    .join(",");
  const desc = stats.total
    ? stances.map((n, i) => n + " " + pct(stats.shares[i])).join(", ")
    : "No eligible data";
  return (
    <div
      className={ring ? s.ring : s.bar}
      role="img"
      aria-label={desc}
      title={desc}
      style={{
        background: !stats.total
          ? "#eef1f3"
          : (ring ? "conic" : "linear") + "-gradient(" + (ring ? "" : "to right,") + stops + ")",
      }}
    >
      {ring && (
        <div>
          <strong>{fmt(stats.volume)}</strong>
          <span>comments</span>
        </div>
      )}
    </div>
  );
}
function PostInventory({ data, inspect }: { data: Episode; inspect: (key: string) => void }) {
  const [tagged, setTagged] = useState(true),
    [platform, choose] = useState(""),
    [field, select] = useState<"title" | "description">("description");
  const social = data.posts.filter((p) => p.platform !== "Reddit");
  const hasScreening = social.some((p) => p.screened != null);
  const byPost = new Map(groupBy(data.rows, "Post"));
  const subset = useMemo(
    () => data.posts.filter((p) => p.platform !== "Reddit" && (!tagged || p.tagged)),
    [data, tagged],
  );
  const comparable = useMemo(
    () => subset.filter((p) => p[field] && !(field === "description" && p.truncated)),
    [subset, field],
  );
  const matches = useMemo(() => captionMatches(comparable, field), [comparable, field]);
  const groups = matches.filter(
    (m) => !platform || m.keys.some((k) => subset.find((p) => p.key === k)?.platform === platform),
  );
  const entries = subset.filter((p) => !platform || p.platform === platform);
  const count = new Set(groups.flatMap((m) => m.keys)).size;
  const comparableCount = comparable.filter((p) => !platform || platform === p.platform).length;
  const cross = new Set(groups.filter((g) => g.crossPlatform).flatMap((g) => g.keys)).size;
  const differentPlatforms = new Set(comparable.map((p) => p.platform)).size;
  return (
    <>
      <section className={s.pane}>
        <div className={s.heading}>
          <h2>Bravo post coverage</h2>
          <span>Since Dec 20 · Eastern time</span>
        </div>
        <div className={s.table}>
          <table>
            <thead>
              <tr>
                <th>Platform</th>
                <th>All posts</th>
                <th>#RHOP</th>
                <th>{hasScreening ? "RHOP / screened¹" : "Comments loaded¹"}</th>
                <th>Listings</th>
              </tr>
            </thead>
            <tbody>
              {networks.map((n) => {
                const list = social.filter((p) => p.platform === n),
                  state = data.coverage[n],
                  total = (v: number) => (state === "complete" ? v : !v ? "—" : v + "+");
                const comments = data.rows.filter((c) => c.platform === n).length;
                const screened = list.reduce((sum, p) => sum + (p.screened ?? 0), 0);
                return (
                  <tr key={n}>
                    <th>
                      <button
                        disabled={!state}
                        aria-pressed={platform === n}
                        onClick={() => choose(n === platform ? "" : n)}
                      >
                        {n}
                      </button>
                      <span className={s.mobileStatus}>{state ? display(state) : "Pending"}</span>
                    </th>
                    <td>{total(list.length)}</td>
                    <td>
                      {list.some((p) => p.truncated && !p.tagged) && state === "complete"
                        ? list.filter((p) => p.tagged).length + "+"
                        : total(list.filter((p) => p.tagged).length)}
                    </td>
                    <td>
                      {screened && list.every((p) => p.screened != null)
                        ? fmt(comments) + " / " + fmt(screened)
                        : comments || (state === "complete" && list.every((p) => p.reported === 0) ? 0 : "—")}
                    </td>
                    <td>{state ? display(state) : "Pending"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className={s.note}>
          ¹{" "}
          {hasScreening
            ? "The first count includes relevant comments and replies. The second counts all comments and replies returned for review, including unrelated ones."
            : "Includes relevant comments and nested replies."}{" "}
          A dash means no verified count. A plus marks a minimum. Shortened captions may omit tags. The Reddit
          discussion is separate from Bravo’s post inventory.
        </p>
      </section>
      <section className={s.pane}>
        <div className={s.heading}>
          <h2>Caption overlap</h2>
          <Switch
            options={["#RHOP", "All Bravo"]}
            value={tagged ? "#RHOP" : "All Bravo"}
            set={(v) => setTagged(v === "#RHOP")}
            name="Post scope"
          />
        </div>
        <div className={s.tools}>
          <Switch
            options={["Titles", "Descriptions"]}
            value={field === "title" ? "Titles" : "Descriptions"}
            set={(v) => select(v === "Titles" ? "title" : "description")}
            name="Compare captions"
          />
          {platform && (
            <button className={s.clear} onClick={() => choose("")}>
              {platform} <X size={14} />
            </button>
          )}
        </div>
        {entries.length ? (
          <>
            <p>
              {comparableCount ? (
                <>
                  {count} posts in {groups.length} matching {groups.length === 1 ? "group" : "groups"} ·{" "}
                  {differentPlatforms > 1
                    ? cross + " posts with cross-platform matches"
                    : "Cross-platform comparison pending"}
                </>
              ) : (
                "No complete fields to compare."
              )}
            </p>
            {groups.map((g, i) => (
              <details key={i}>
                <summary>
                  {g.kind === "exact" ? "Identical" : "Very similar"} · {g.keys.length} posts ·{" "}
                  {g.crossPlatform ? "Across platforms" : "Same platform"}
                </summary>
                {g.keys.map((k) => (
                  <p key={k}>
                    {subset.find((p) => p.key === k)?.platform} · {label(subset.find((p) => p.key === k)!)}
                  </p>
                ))}
              </details>
            ))}
            <p className={s.note}>
              {comparableCount} of {entries.length} listings have a complete {field}. Near matches require at
              least 90% similarity. Incomplete coverage can hide matches.
            </p>
          </>
        ) : (
          <p>No matching Bravo listings loaded for this selection.</p>
        )}
      </section>
      <section className={s.pane}>
        <h2>Individual posts</h2>
        {entries.map((p) => (
          <article key={p.key} className={s.entry}>
            <small>
              {p.platform} · {p.time && stamp(p.time)} ET {p.tagged && " · #RHOP"}
            </small>
            <h3>
              {label(p)}
              {!p.title && p.truncated ? "…" : ""}
            </h3>
            {p.reported != null && <p>{fmt(p.reported)} reported comments</p>}
            {p.verifiedCounts && (
              <p>
                Follow-up verified {fmt(p.verifiedCounts.comments)} top-level comments and{" "}
                {fmt(p.verifiedCounts.replies)} replies.
              </p>
            )}
            {p.screened != null && p.screened > 0 && (
              <p>
                {fmt(byPost.get(p.key)?.length ?? 0)} relevant · {fmt(p.screened)} screened
              </p>
            )}
            {p.collectionNote && <p className={s.note}>{p.collectionNote}</p>}
            <div className={s.tools}>
              {p.url && (
                <a target="_blank" rel="noreferrer" href={p.url}>
                  Source ↗
                </a>
              )}
              {byPost.has(p.key) ? (
                <button className={s.clear} onClick={() => inspect(p.key)}>
                  View discussion →
                </button>
              ) : (
                <span>
                  {p.verifiedCounts && p.verifiedCounts.comments + p.verifiedCounts.replies > 0 && !p.screened
                    ? "Verified counts only. No comment text is loaded."
                    : p.reported === 0
                      ? "No comments reported"
                      : p.screened
                        ? "No RHOP matches in this sample"
                        : p.screened === 0
                          ? "No comments retrieved"
                          : "Comments pending"}
                </span>
              )}
            </div>
          </article>
        ))}
      </section>
    </>
  );
}
function Analysis({ data }: { data: Episode }) {
  const [view, show] = useState<"Sentiment" | "Posts & captions">("Sentiment");
  const [mode, weight] = useState<Mode>("Engagement"),
    [dim, setDim] = useState<Dimension>("Cast member"),
    [filter, setFilter] = useState(""),
    [platform, setPlatform] = useState(""),
    [period, setPeriod] = useState("Since premiere"),
    [level, setLevel] = useState("All comments"),
    [direct, setDirect] = useState(false),
    [expanded, expand] = useState(false);
  const [query, search] = useState(""),
    [tone, pick] = useState(""),
    [limit, more] = useState(10);
  const postMap = new Map(data.posts.map((p) => [p.key, p]));
  const byId = new Map(data.rows.map((c) => [c.key, c]));
  const filtered = data.rows
    .filter(
      (c) =>
        (!platform || platform === c.platform) &&
        (level === "All comments" || Boolean(c.parent) === (level === "Replies only")) &&
        (period === "Full window" || Date.parse(c.time) >= premiere === (period === "Since premiere")),
    )
    .map((c) => (direct ? { ...c, opinions: c.opinions.filter((o) => !o.implied) } : c));
  const groups = groupBy(filtered, dim);
  const rows = filter ? (groups.find(([key]) => key === filter)?.[1] ?? []) : filtered;
  const stats = summarize(rows, mode);
  const name = (key: string) => (dim === "Post" ? label(postMap.get(key)!) : display(key));
  const evidence = rows
    .filter(
      (c) =>
        (!tone || stance(c.opinions) === tone) && c.text.toLowerCase().includes(query.toLowerCase().trim()),
    )
    .sort((a, b) => (b.engagement ?? 0) - (a.engagement ?? 0));
  const clearEvidence = () => {
    search("");
    pick("");
    more(10);
  };
  const select = (key = "") => {
    setFilter(key);
    clearEvidence();
  };
  const reset = () => {
    select();
    setPlatform("");
    setPeriod("Since premiere");
    setDirect(false);
    setLevel("All comments");
    expand(false);
  };
  const loaded = platforms.filter((n) => data.rows.some((c) => c.platform === n));
  const partial = platforms.some((n) => data.coverage[n] !== "complete");
  const openPost = (key: string) => {
    reset();
    setPeriod("Full window");
    setDim("Post");
    select(key);
    show("Sentiment");
  };
  return (
    <>
      <div className={s.navigation}>
        <Switch options={["Sentiment", "Posts & captions"]} value={view} set={show} name="Report view" />
        <span>{stamp(data.captured)} ET · Snapshot</span>
      </div>
      {view === "Posts & captions" ? (
        <PostInventory data={data} inspect={openPost} />
      ) : (
        <>
          <div className={s.scope} role="status">
            <Layers3 size={18} />
            <div>
              <strong>{loaded.join(" · ") || "No comments loaded"}</strong>{" "}
              {loaded.length === 1 ? "is the only source with comments. " : ""}
              {partial ? "Coverage is partial. " : ""}
              {data.socialMethod && loaded.some((n) => n !== "Reddit") ? "Social sentiment is provisional. " : ""}
              <button onClick={() => show("Posts & captions")}>
                Check post coverage <ArrowUpRight size={14} />
              </button>
            </div>
          </div>
          <div className={s.tools}>
            <select
              aria-label="Platform"
              value={platform}
              onChange={(e) => {
                setPlatform(e.target.value);
                select();
              }}
            >
              <option value="">All platforms</option>
              {platforms.map((n) => (
                <option key={n} value={n} disabled={!loaded.includes(n)}>
                  {n}
                  {!loaded.includes(n)
                    ? data.posts.some((p) => p.platform === n && p.screened)
                      ? " · no matches"
                      : data.posts.some((p) => p.platform === n && p.screened === 0)
                        ? " · unavailable"
                        : " · pending"
                    : ""}
                </option>
              ))}
            </select>
            <select
              aria-label="Period"
              value={period}
              onChange={(e) => {
                setPeriod(e.target.value);
                clearEvidence();
              }}
            >
              {["Since premiere", "Before premiere", "Full window"].map((k) => (
                <option key={k}>{k}</option>
              ))}
            </select>
            <select
              aria-label="Attribution"
              value={direct ? "direct" : "all"}
              onChange={(e) => {
                setDirect(e.target.value === "direct");
                clearEvidence();
              }}
            >
              <option value="all">Direct + implied</option>
              <option value="direct">Direct only</option>
            </select>
            <select
              aria-label="Comment level"
              value={level}
              onChange={(e) => {
                setLevel(e.target.value);
                clearEvidence();
              }}
            >
              {["All comments", "Top-level only", "Replies only"].map((k) => (
                <option key={k}>{k}</option>
              ))}
            </select>
            <button className={s.clear} onClick={reset}>
              Reset filters
            </button>
          </div>
          {filter && (
            <button className={s.chip} onClick={() => select()}>
              {dim === "Cast member" && <CastPortrait subject={filter} />}
              {name(filter)} <X size={15} />
            </button>
          )}
          <section className={s.hero}>
            <div className={s.heading}>
              <h2>{filter ? "Selected reactions" : "Audience sentiment"}</h2>
              <Switch options={modes} value={mode} set={weight} name="Weighting" />
            </div>
            <div className={s.summary}>
              <Distribution stats={stats} ring />
              <div className={s.legend}>
                {stances.map((n, i) => (
                  <button
                    key={n}
                    aria-pressed={tone === n}
                    onClick={() => {
                      pick(tone === n ? "" : n);
                      more(10);
                    }}
                  >
                    <i style={{ background: colors[i] }} />
                    {n}
                    <b>{stats.total ? pct(stats.shares[i]) : "—"}</b>
                  </button>
                ))}
              </div>
              <div className={s.numbers}>
                {[
                  [stats.authors, "Known authors"],
                  [rows.filter((c) => c.parent).length, "Replies"],
                  [rows.filter((c) => c.media).length, "Media comments"],
                  [new Set(rows.map((c) => c.post)).size, "Posts with reactions"],
                ].map(([v, n]) => (
                  <div key={n}>
                    <strong>{v}</strong>
                    {n}
                  </div>
                ))}
              </div>
            </div>
            <p className={s.note}>
              {mode === "Engagement"
                ? "Percentages adjust for likes and votes within each platform."
                : mode === "Authors"
                  ? "Each known account counts once within its platform."
                  : "Each comment counts once."}{" "}
              Counts stay unweighted. Choose a sentiment to filter the comments below.
            </p>
          </section>
          <section className={s.pane}>
            <div className={s.heading}>
              <h2>Breakdown</h2>
              <Switch
                name="Breakdown"
                options={dimensions}
                value={dim}
                set={(v) => {
                  setDim(v);
                  select();
                  expand(false);
                }}
              />
            </div>
            <div className={s.chartHead}>
              <span>{dim}</span>
              <span>Sentiment mix</span>
              <span>Comments</span>
              <span>Support</span>
            </div>
            {groups.slice(0, expanded ? undefined : 7).map(([k, items]) => {
              const stat = summarize(items, mode);
              return (
                <button
                  className={s.rank}
                  key={k}
                  aria-pressed={filter === k}
                  onClick={() => select(filter === k ? "" : k)}
                >
                  <strong className={s.person}>
                    {dim === "Cast member" && <CastPortrait subject={k} />}
                    {name(k)}
                  </strong>
                  <Distribution stats={stat} />
                  <span>{items.length}</span>
                  <span>{stat.total ? pct(stat.shares[0]) : "—"}</span>
                  <ChevronRight size={16} />
                </button>
              );
            })}
            {!groups.length && (
              <p>No {dim.toLowerCase()} data for this selection. Try a different period or source.</p>
            )}
            {groups.length > 7 && (
              <button className={s.clear} onClick={() => expand(!expanded)}>
                {expanded ? "Show fewer" : "Show all " + groups.length} <ChevronDown size={16} />
              </button>
            )}
            <p className={s.note}>
              Select a row to inspect its comments. A comment can address several people or topics. Each row
              uses the judgment about that subject.
            </p>
          </section>
          <section className={s.pane}>
            <div className={s.heading}>
              <h2>
                Comments <em>{evidence.length}</em>
              </h2>
              <label className={s.search}>
                <Search size={16} />
                <input
                  type="search"
                  placeholder="Find a comment"
                  aria-label="Search comments"
                  value={query}
                  onChange={(e) => {
                    search(e.target.value);
                    more(10);
                  }}
                />
              </label>
            </div>
            <div className={s.tools}>
              {filter && (
                <button className={s.chip} onClick={() => select()}>
                  {name(filter)} <X size={14} />
                </button>
              )}
              {tone && (
                <button className={s.chip} onClick={() => pick("")}>
                  {tone}
                  <X size={14} />
                </button>
              )}
            </div>
            {!evidence.length && (
              <p>
                No comments match.{" "}
                <button className={s.clear} onClick={reset}>
                  Clear filters
                </button>
              </p>
            )}
            {evidence.slice(0, limit).map((c) => (
              <Evidence
                key={c.key}
                row={c}
                parent={c.parent ? byId.get(c.parent) : undefined}
                post={postMap.get(c.post)!}
              />
            ))}
            {evidence.length > limit && (
              <button className={s.clear} onClick={() => more(limit + 20)}>
                Show more comments <ChevronDown size={16} />
              </button>
            )}
          </section>
          <details className={s.method}>
            <summary>Sources and scoring</summary>
            {data.socialMethod && <p>{data.socialMethod}</p>}
            <p>
              RHOP S11 E11 · December 20, 2026, 8 p.m. ET. Preliminary discussion starts at midnight Eastern.{" "}
              {data.redditCaptured && <>Reddit live discussion captured {stamp(data.redditCaptured)} ET. </>}
              {data.unavailable} unavailable entries and {data.excluded} unconfirmed or unrelated entries are
              excluded across the full window. {rows.filter((c) => c.engagement === null).length} selected
              comments have no visible engagement.
            </p>
            <p>
              {data.redditMethod || (data.redditCaptured && "Reddit uses the judgments saved in this snapshot.")}{" "}
              Each distinct platform comment counts once. Support and criticism together are mixed. Mentions
              without a clear stance stay unresolved, including ambiguous media. A direct-only view leaves
              implied judgments unscored. A reply may refer to the parent shown above it.
            </p>
            <p>
              Engagement weights positive likes and votes from 1× to 3× by rank within each platform, using
              the lower rank for ties. Zero or missing scores count once. A negative score has weight 1 ÷ (1 +
              log₁₀(1 + its magnitude)). The author view splits one vote across each known account’s comments
              in the selection. Accounts are never joined across platforms.
            </p>
          </details>
        </>
      )}
    </>
  );
}
function Evidence({ row: c, parent, post }: { row: Reaction; parent?: Reaction; post: Post }) {
  const side = stance(c.opinions);
  return (
    <article className={s.entry}>
      <div className={s.meta}>
        <strong>
          <i style={{ background: colors[stances.indexOf(side)] }} />
          {side}
        </strong>
        <span>
          {c.platform} · {stamp(c.time)} ET
        </span>
        <span>
          {c.engagement ?? "—"} {c.platform === "Reddit" ? "score" : "likes"}
        </span>
        {post.url && (
          <a
            href={
              c.platform === "Reddit" && post.key === "Reddit:1ypsr7v"
                ? post.url + "comment/" + encodeURIComponent(c.key.split(":")[1]) + "/"
                : post.url
            }
            target="_blank"
            rel="noreferrer"
          >
            Source ↗
          </a>
        )}
      </div>
      {parent && <blockquote>{parent.text || "Media comment"}</blockquote>}
      <p>{c.text || (c.media ? "Media only" : "Text unavailable")}</p>
      <div className={s.tags}>
        {c.media && <span>Media</span>}
        {c.opinions.map((j, i) => (
          <span key={i}>
            {j.subject} · {j.stance}
            {j.implied ? " (implied)" : ""}
            {!["other", "unresolved"].includes(j.topic) ? " · " + display(j.topic) : ""}
          </span>
        ))}
      </div>
    </article>
  );
}

export function BravoEpisode({ initial }: { initial?: unknown }) {
  const [first] = useState(() => {
    try {
      return initial ? readEpisode(initial) : undefined;
    } catch {
      return undefined;
    }
  });
  const [data, set] = useState(first);
  const [revision, refresh] = useState(0);
  const [error, fail] = useState(Boolean(initial && !first)),
    [loading, busy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className={s.page}>
      <header className={s.header}>
        <div>
          <small>The Real Housewives of Potomac</small>
          <h1>
            Glitch, Please<span>.</span>
          </h1>
          <p>
            Season 11 · Episode 11 <b>/</b> December 20, 2026
          </p>
        </div>
        <button className={s.load} disabled={loading} onClick={() => input.current?.click()}>
          <Upload size={16} />
          {loading ? "Reading…" : "Open snapshot"}
        </button>
        <input
          hidden
          ref={input}
          type="file"
          accept=".json"
          aria-label="Open episode snapshot"
          onChange={async (e) => {
            const file = e.target.files?.[0];
            if (!file) return;
            e.target.value = "";
            busy(true);
            fail(false);
            try {
              const next = readEpisode(JSON.parse(await file.text()));
              set(next);
              refresh((v) => v + 1);
            } catch {
              fail(true);
            } finally {
              busy(false);
            }
          }}
        />
      </header>
      {error && (
        <p role="alert">
          Choose a valid, unexpired RHOP S11 E11 JSON snapshot.{" "}
          {data ? "The current report is unchanged." : ""}
        </p>
      )}
      {data ? (
        <Analysis key={revision} data={data} />
      ) : (
        <section className={s.empty}>
          <MessagesSquare size={34} />
          <h2>Episode sentiment</h2>
          <p>
            Open the private Reddit report or a combined episode snapshot to explore reactions by platform,
            cast member, topic and post. Files stay on this device.
          </p>
        </section>
      )}
    </div>
  );
}
