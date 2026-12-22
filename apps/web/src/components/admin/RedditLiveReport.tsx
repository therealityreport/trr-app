"use client";
import { useState } from "react";
import s from "./RedditLiveReport.module.css";
import portraits from "./RedditBravoPortraits.json";

function Portrait({ subject, size }: { subject: string; size: number }) {
  const photo = Object.hasOwn(portraits, subject)
    ? portraits[subject as keyof typeof portraits]
    : null;
  const [failed, setFailed] = useState("");
  if (!photo || failed === subject) return null;
  return (
    // The static report runs without a Next.js image server.
    // eslint-disable-next-line @next/next/no-img-element
    <img
      className={s.portrait}
      width={size}
      height={size}
      alt=""
      src={photo.profileImage.url}
      referrerPolicy="no-referrer"
      onError={() => setFailed(subject)}
    />
  );
}
function ProfileHeading({ subject }: { subject: string }) {
  const photo = Object.hasOwn(portraits, subject)
    ? portraits[subject as keyof typeof portraits]
    : null;
  return (
    <div className={s.identity}>
      <Portrait subject={subject} size={96} />
      <div>
        <small>Subject profile</small>
        <h2>{photo?.name ?? subject}</h2>
        {photo && (
          <a
            className={s.original}
            href={photo.original.url}
            target="_blank"
            rel="noreferrer"
          >
            Bravo original · {photo.original.width} × {photo.original.height} ↗
          </a>
        )}
      </div>
    </div>
  );
}

type Mode = "raw" | "weighted" | "equal_authors";
type Scores = {
  stance_counts: Record<string, number>;
  defense_rate_all: number | null;
  defense_rate_sides: number | null;
  aspects: Record<
    string,
    {
      mean: number | null;
      distribution: Record<string, number>;
      known_authors: number;
    }
  >;
  volume_composite: number | null;
  balanced_composite: number | null;
};
type Summary = Record<Mode, Scores> & {
  mentions: number;
  known_authors: number;
  rejected_mentions: number;
};
type Subject = { direct: Summary; inclusive: Summary };
type Row = {
  author?: string | null;
  comment_id: string;
  parent_comment_id: string | null;
  post_id: string;
  created_at_utc: string;
  text: string;
  score: number | null;
  skip: string;
  period: string;
  weight: number;
  percentile: number | null;
};
type Judgment = {
  comment_id: string;
  target: string;
  attribution: string;
  stance: string;
  emotions: string[];
  role: string;
  aspects: Record<string, number>;
  mixed_aspects: string[];
  scene: string;
  topic: string;
  conflict: string;
  conversation: string;
  perception: string;
  sarcasm: string;
  evidence: string;
  confidence: number;
  review: boolean;
  revision?: Judgment;
  candidate_only?: boolean;
  note?: string;
};
type Report = {
  post_id: string;
  comments: Row[];
  judgments: Judgment[];
  metrics: Record<string, Record<string, Subject>>;
  audit: {
    captured: number;
    reported: number;
    start: string;
    requests: number;
    returned: number;
    cost: string;
    model: string;
    pending: number;
    continuations: number;
    orphans: number;
    recovered: number;
  };
};
const pct = (x?: number | null) =>
  x == null ? "—" : (100 * x).toFixed(1) + "%";
const signed = (x?: number | null) =>
  x == null ? "—" : (x > 0 ? "+" : "") + x.toFixed(1);
const clean = (x: string) => x.replaceAll("_", " ");
const time = (d: string | number) =>
  new Date(d).toLocaleString("en-US", {
    timeZone: "America/New_York",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
const stance = (j: Judgment) =>
  j.attribution === "unresolved" ? "unresolved" : j.stance;
const labels: Record<string, string> = {
  defend: "Support",
  criticize: "Criticism",
  mixed: "Mixed",
  neutral: "Neutral",
  unclear: "Unclear",
  unresolved: "Mention only",
};
const modes: Record<Mode, string> = {
  raw: "Each comment",
  weighted: "Vote weighted",
  equal_authors: "Equal authors",
};
const modesList = Object.keys(modes) as Mode[];
const source = "https://www.reddit.com/r/BravoRealHousewives/comments/1ypsr7v/";
function tally(values: string[]) {
  const counts = new Map<string, number>();
  for (const x of values) counts.set(x, (counts.get(x) || 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1]);
}
function Bar({ scores }: { scores: Scores }) {
  const c = scores.stance_counts,
    total = Object.values(c).reduce((a, b) => a + b, 0) || 1;
  return (
    <span className={s.bar} aria-hidden>
      <i style={{ width: pct(c.defend / total) }} />
      <i style={{ width: pct(c.mixed / total) }} />
      <i style={{ width: pct(c.criticize / total) }} />
    </span>
  );
}
function Rates({ subject }: { subject: Subject }) {
  return (
    <div className={s.rateGrid}>
      {(["direct", "inclusive"] as const).map((scope) => (
        <table key={scope}>
          <caption>
            {scope === "direct" ? "Named directly" : "Named or implied"}
          </caption>
          <thead>
            <tr>
              <th>Weighting</th>
              <th>All mentions</th>
              <th>Clear sides</th>
            </tr>
          </thead>
          <tbody>
            {modesList.map((k) => (
              <tr key={k}>
                <th scope="row">{modes[k]}</th>
                <td>{pct(subject[scope][k].defense_rate_all)}</td>
                <td>{pct(subject[scope][k].defense_rate_sides)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ))}
    </div>
  );
}
const titleCase = (key: string) =>
  clean(key).replace(/^./, (c) => c.toUpperCase());
const authors = (n: number) => n + " " + (n === 1 ? "author" : "authors");
function AspectRows({ score, mode }: { score: Scores; mode: Mode }) {
  const entries = Object.entries(score.aspects).sort(
    (a, b) => b[1].known_authors - a[1].known_authors,
  );
  return (
    <>
      {entries.length === 0 && <p>No aspect ratings in this period.</p>}
      {entries.map(([k, d]) => {
        const mean = d.mean ?? 0;
        return (
          <details key={k}>
            <summary className={s.aspect}>
              <span>
                {titleCase(k)}
                <span className={s.sample}>{authors(d.known_authors)}</span>
              </span>
              {d.mean === null ? (
                <span className={s.sample}>Too few ratings</span>
              ) : (
                <span className={s.axis}>
                  <i
                    style={{
                      left: 50 + Math.min(0, mean) / 2 + "%",
                      width: Math.abs(mean) / 2 + "%",
                      background: mean < 0 ? "#ce5c4b" : "#087768",
                    }}
                  />
                </span>
              )}
              <b
                className={
                  mean < 0 ? s.criticize : mean > 0 ? s.defend : undefined
                }
              >
                {signed(d.mean)}
              </b>
            </summary>
            <div className={s.distribution}>
              <b>Rating</b>
              <b>
                {mode === "raw"
                  ? "Comments"
                  : mode === "weighted"
                    ? "Vote weight"
                    : "Author weight"}
              </b>
            </div>
            {Object.entries(d.distribution)
              .sort(([a], [b]) => Number(a) - Number(b))
              .map(([x, num]) => (
                <div className={s.distribution} key={x}>
                  <span>
                    {Number(x) > 0 ? "+" : ""}
                    {x}
                  </span>
                  <strong>{+num.toFixed(2)}</strong>
                </div>
              ))}
          </details>
        );
      })}
    </>
  );
}
const minute = 60_000;
const clock = (at: number) =>
  new Date(at).toLocaleTimeString("en-US", {
    timeZone: "America/New_York",
    hour: "numeric",
    minute: "2-digit",
  });
type WindowRange = { start: number; end: number };
const scopes = {
  "": "Combined",
  top_: "Top-level comments",
  replies_: "Replies",
};
type Scope = keyof typeof scopes;
const inScope = (c: Row, key: Scope) =>
  key === "" || Boolean(c.parent_comment_id) === (key === "replies_");
const topicNames = (judgments: Judgment[]) => [
  ...new Set(
    judgments
      .flatMap((j) => [j.scene, j.topic])
      .filter((k) => k && k !== "other" && k !== "unresolved"),
  ),
];
function TopicLines({
  rows,
  get,
  air,
  captured,
  select,
}: {
  rows: Row[];
  get: (c: Row) => Judgment[];
  air: number;
  captured: number;
  select: (topic: string, range: WindowRange) => void;
}) {
  const [view, switchTo] = useState(0);
  const ranges = [
    { label: "Live episode", start: air, end: air + 75 * minute, step: 5 },
    {
      label: "Premiere night",
      start: air - 30 * minute,
      end: air + 240 * minute,
      step: 10,
    },
    {
      label: "Next day",
      start: air + 240 * minute,
      end: air + 1680 * minute,
      step: 60,
    },
  ];
  const { start, end, step } = ranges[view];
  const width = step * minute;
  const grouped = new Map<string, number[]>();
  for (const c of rows) {
    const at = Date.parse(c.created_at_utc);
    if (c.skip || at < start || at >= end || at > captured) continue;
    for (const tag of topicNames(get(c))) {
      const stamps = grouped.get(tag) ?? [];
      stamps.push(at);
      grouped.set(tag, stamps);
    }
  }
  const topics = [...grouped.entries()].sort(
    (a, b) => b[1].length - a[1].length,
  );
  return (
    <div className={s.lines}>
      <h4>When viewers discussed each scene or topic</h4>
      <div className={s.controls}>
        {ranges.map((r, i) => (
          <button
            key={r.label}
            aria-pressed={view === i}
            onClick={() => switchTo(i)}
          >
            {r.label}
          </button>
        ))}
      </div>
      <p>
        Each line joins consecutive {step}-minute intervals with discussion.
        Gaps mean no matching text was found. Times show viewer activity, not
        scene timecodes. Select a line to read the comments.
      </p>
      {captured < end && (
        <p>Striped time after {time(captured)} ET was not collected.</p>
      )}
      <div className={s.ticks}>
        {[0, 1, 2, 3].map((i) => (
          <span key={i}>
            {clock(start + Math.round(((end - start) * i) / 3))}
          </span>
        ))}
      </div>
      {!topics.length && (
        <p>No identifiable scenes or topics in this selection.</p>
      )}
      {topics.map(([tag, stamps], i) => {
        const segments: { start: number; end: number; count: number }[] = [];
        for (const t of [...stamps].sort((a, b) => a - b)) {
          const from = start + Math.floor((t - start) / width) * width;
          const last = segments.at(-1);
          if (last && from <= last.end) {
            last.end = Math.max(last.end, from + width);
            last.count++;
          } else segments.push({ start: from, end: from + width, count: 1 });
        }
        return (
          <div key={tag} className={s.lane}>
            <button
              onClick={() =>
                select(tag, { start, end: Math.min(end, captured) })
              }
            >
              {titleCase(tag)} · {stamps.length} ↗
            </button>
            <span>
              {clock(Math.min(...stamps))}
              {stamps.length > 1 ? " – " + clock(Math.max(...stamps)) : ""}
            </span>
            <div className={s.track}>
              {captured < end && (
                <i
                  style={{
                    width: pct(Math.min(1, (end - captured) / (end - start))),
                  }}
                />
              )}
              {segments.map((seg) => {
                const range = {
                  start: seg.start,
                  end: Math.min(seg.end, captured),
                };
                const label =
                  titleCase(tag) +
                  " · " +
                  clock(range.start) +
                  " – " +
                  clock(range.end) +
                  " · " +
                  seg.count +
                  " comments";
                return (
                  <button
                    key={seg.start}
                    title={label}
                    aria-label={label}
                    onClick={() => select(tag, range)}
                    style={{
                      left: pct((seg.start - start) / (end - start)),
                      width: pct((seg.end - seg.start) / (end - start)),
                      color: [
                        "#087768",
                        "#5255ac",
                        "#a44e31",
                        "#2775a0",
                        "#914372",
                        "#88620b",
                      ][i % 6],
                    }}
                  />
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}
function Conversation({
  current,
  texts,
  childrenById,
  get,
}: {
  current: Row;
  texts: Map<string, Row>;
  childrenById: Map<string, Row[]>;
  get: (c: Row) => Judgment[];
}) {
  const [open, toggle] = useState(false);
  if (!current.parent_comment_id && !childrenById.has(current.comment_id))
    return null;
  const visited = new Set<string>();
  let root = current;
  while (root.parent_comment_id && !visited.has(root.comment_id)) {
    visited.add(root.comment_id);
    const parent = texts.get(root.parent_comment_id);
    if (!parent) break;
    root = parent;
  }
  const people = new Map<string, number>();
  const seen = new Set<string>();
  function branch(row: Row, depth: number): React.ReactNode {
    if (seen.has(row.comment_id)) return null;
    seen.add(row.comment_id);
    if (row.author && !people.has(row.author))
      people.set(row.author, people.size + 1);
    const judgments = get(row);
    return (
      <li key={row.comment_id}>
        <div
          className={row.comment_id === current.comment_id ? s.current : s.node}
        >
          <b>
            {row.author ? "Viewer " + people.get(row.author) : "Unknown viewer"}{" "}
            · {depth ? "Reply " + depth : "Top-level"}
            {row.comment_id === current.comment_id ? " · Selected" : ""}
          </b>{" "}
          · {time(row.created_at_utc)}
          <p>{row.skip || row.text}</p>
          {judgments.map((j) => (
            <div key={j.target}>
              <strong>{j.target === "General" ? "Thread" : j.target}</strong> ·{" "}
              {labels[stance(j)]}
              {depth && j.conversation !== "none"
                ? " · " + clean(j.conversation)
                : ""}
              {j.emotions.length ? " · " + j.emotions.join(", ") : ""}
            </div>
          ))}
        </div>
        {childrenById.has(row.comment_id) && (
          <ul>
            {childrenById
              .get(row.comment_id)
              ?.map((child) => branch(child, depth + 1))}
          </ul>
        )}
      </li>
    );
  }
  return (
    <details className={s.tree} onToggle={(e) => toggle(e.currentTarget.open)}>
      <summary>
        Full conversation ·{" "}
        {visited.size ? "Reply depth " + visited.size : "Original comment"}
      </summary>
      {open && (
        <>
          <p>
            All branches are shown for context. Only the selected comment counts
            toward this result. Viewer numbers apply within this conversation.
          </p>
          <ul>{branch(root, 0)}</ul>
        </>
      )}
    </details>
  );
}
function DiscussionWindows({
  comments,
  air,
  captured,
  onSelect,
}: {
  comments: Row[];
  air: number;
  captured: number;
  onSelect: (range: WindowRange) => void;
}) {
  const [hover, setHover] = useState<string | null>(null);
  const stamps = comments
    .filter((c) => !c.skip)
    .map((c) => Date.parse(c.created_at_utc));
  // This S11E11 premiere runs 8–9 pm ET, four hours before local midnight.
  const windows = [
    {
      title: "Live episode",
      offset: 0,
      length: 75,
      step: 5,
      labels: ["8 pm", "8:15", "8:30", "8:45", "9 pm", "9:15"],
      description: "Broadcast and the first 15 minutes after it ends",
    },
    {
      title: "Premiere night",
      offset: -30,
      length: 270,
      step: 10,
      labels: ["7:30 pm", "9 pm", "10:30 pm", "Midnight"],
      description: "From the pre-show discussion to midnight",
    },
    {
      title: "Peacock Watchers",
      offset: 240,
      length: 1440,
      step: 60,
      labels: ["12 am", "6 am", "Noon", "6 pm", "12 am"],
      description:
        "Next-day comments. Reddit does not identify the viewing platform.",
    },
  ];
  return (
    <div className={s.windows}>
      <p>
        These views use the selected comment type in each time window,
        regardless of the period filter. Times are Eastern. The live episode is
        part of premiere night.
      </p>
      {windows.map((w) => {
        const start = air + w.offset * minute,
          end = start + w.length * minute;
        const bars = Array.from({ length: w.length / w.step }, (_, i) => {
          const from = start + i * w.step * minute,
            to = from + w.step * minute;
          const count = stamps.filter(
            (t) => t >= from && t < to && t <= captured,
          ).length;
          return {
            from,
            to,
            count,
            missing: from >= captured,
            partial: from < captured && to > captured,
          };
        });
        const peak = bars.reduce((best, b) =>
          b.count > best.count ? b : best,
        );
        const total = bars.reduce((sum, b) => sum + b.count, 0);
        const selected = bars.find((b) => w.title + b.from === hover) ?? peak;
        const label = (b: typeof peak) =>
          clock(b.from) +
          " – " +
          clock(b.partial ? captured : b.to) +
          " · " +
          (b.missing
            ? "Not collected"
            : b.count +
              " " +
              (b.count === 1 ? "comment" : "comments") +
              (b.partial ? " (partial)" : ""));
        return (
          <div className={s.window} key={w.title}>
            <div className={s.headline}>
              <h4>{w.title}</h4>
              <button
                disabled={!total}
                onClick={() =>
                  onSelect({ start, end: Math.min(end, captured) })
                }
              >
                {total} comments →
              </button>
            </div>
            <p>
              {time(start)} – {clock(end)} ·{" "}
              {w.step === 60 ? "Hourly" : w.step + "-minute"} counts
            </p>
            <p>{w.description}</p>
            <div
              className={s.plot}
              onMouseLeave={() => setHover(null)}
              onBlur={() => setHover(null)}
            >
              {bars.map((b) => (
                <button
                  key={b.from}
                  className={
                    b.missing ? s.unseen : b.partial ? s.partial : undefined
                  }
                  aria-label={label(b)}
                  title={label(b)}
                  aria-disabled={!b.count}
                  onFocus={() => setHover(w.title + b.from)}
                  onMouseEnter={() => setHover(w.title + b.from)}
                  onClick={() => {
                    if (b.count)
                      onSelect({
                        start: b.from,
                        end: Math.min(b.to, captured),
                      });
                  }}
                >
                  {!b.missing && (
                    <span
                      style={{
                        height: b.count
                          ? Math.max(
                              3,
                              (b.count / Math.max(1, peak.count)) * 100,
                            ) + "%"
                          : "0",
                        background:
                          b.from >= air && b.from < air + 60 * minute
                            ? "#087768"
                            : "#8497ac",
                      }}
                    />
                  )}
                </button>
              ))}
            </div>
            <div className={s.ticks}>
              {w.labels.map((x, i) => (
                <span key={i}>{x}</span>
              ))}
            </div>
            <div className={s.readout} aria-live="polite">
              {selected === peak && peak.count > 0 ? "Peak · " : ""}
              {label(selected)}
            </div>
            {w.offset <= 0 && (
              <p>
                <span className={s.liveKey} /> On air · 8–9 pm ET
              </p>
            )}
            {captured < end && (
              <p>
                {captured <= start
                  ? "This period was not collected."
                  : "Partial coverage through " +
                    time(captured) +
                    " ET. Stripes mark uncollected time."}
              </p>
            )}
          </div>
        );
      })}
    </div>
  );
}
export function RedditLiveReport({ data }: { data: Report }) {
  const [period, periodTo] = useState("main"),
    [review, reviewTo] = useState(false),
    [mode, modeTo] = useState<Mode>("raw"),
    [person, choose] = useState("Stacey"),
    [query, search] = useState(""),
    [who, filter] = useState(""),
    [side, pick] = useState(""),
    [scene, sceneTo] = useState(""),
    [interval, focusTime] = useState(""),
    [windowRange, setWindowRange] = useState<WindowRange | null>(null),
    [limit, more] = useState(15),
    [sort, sortBy] = useState("best"),
    [wide, expand] = useState(false);
  const [scope, setScope] = useState<Scope>("");
  const a = data.audit;
  const [openedAt] = useState(() => Date.now());
  if (openedAt >= (a.captured + 30 * 86400) * 1000)
    return (
      <p>
        This snapshot has expired. Refresh the live discussion before viewing it
        again.
      </p>
    );
  const scoped = data.comments.filter((c) => inScope(c, scope));
  const periodRows = data.comments.filter(
    (c) => !c.skip && (period === "all" || c.period === period),
  );
  const childrenById = new Map<string, Row[]>();
  for (const c of data.comments) {
    if (!c.parent_comment_id) continue;
    const siblings = childrenById.get(c.parent_comment_id) ?? [];
    siblings.push(c);
    childrenById.set(c.parent_comment_id, siblings);
  }
  const all = scoped.filter((c) => period === "all" || c.period === period);
  const rows = all.filter((c) => !c.skip);
  const texts = new Map(data.comments.map((c) => [c.comment_id, c]));
  const groups = new Map<string, Judgment[]>();
  for (const j of data.judgments) {
    const list = groups.get(j.comment_id) || [];
    list.push(j);
    groups.set(j.comment_id, list);
  }
  const active = (j: Judgment) => (review && j.revision ? j.revision : j);
  const get = (c: Row) =>
    (groups.get(c.comment_id) || [])
      .map(active)
      .filter((j) => !j.candidate_only);
  const stats = data.metrics[scope + period + (review ? "_review" : "_model")];
  const names = Object.keys(stats).sort(
    (x, y) => stats[y].inclusive.mentions - stats[x].inclusive.mentions,
  );
  const name = stats[person] ? person : names[0],
    target = stats[name],
    v = target?.inclusive,
    score = v?.[mode];
  const bucket = (c: Row) =>
    String(Math.floor(Date.parse(c.created_at_utc) / 600000) * 600000);
  const bins = tally(rows.map(bucket)).sort(
    ([x], [y]) => Number(x) - Number(y),
  );
  const peak = Math.max(...bins.map((b) => b[1]), 1);
  const topics = tally(
    rows.flatMap((c) => [...new Set(get(c).map((j) => j.scene))]),
  );
  const paired = (c: Row, subject: string) => {
    const list = get(c);
    return (
      list.some(
        (j) =>
          (!subject || j.target === subject) &&
          stance(j) === "defend" &&
          j.target !== "General",
      ) && list.some((j) => stance(j) === "criticize" && j.target !== "General")
    );
  };
  const matches = (
    windowRange
      ? scoped.filter(
          (c) =>
            !c.skip &&
            Date.parse(c.created_at_utc) >= windowRange.start &&
            Date.parse(c.created_at_utc) < windowRange.end,
        )
      : rows
  )
    .filter(
      (c) =>
        (!interval || bucket(c) === interval) &&
        (!scene ||
          get(c).some((j) => j.scene === scene) ||
          (windowRange && topicNames(get(c)).includes(scene))) &&
        (!query || c.text.toLowerCase().includes(query.toLowerCase())) &&
        (side === "paired"
          ? paired(c, who)
          : (!who && !side) ||
            (groups.get(c.comment_id) || []).some((original) => {
              const j = active(original);
              return (
                (!who || j.target === who) &&
                (side === "changed"
                  ? !!original.revision
                  : !j.candidate_only && (!side || stance(j) === side))
              );
            })),
    )
    .sort((x, y) =>
      sort === "best"
        ? (y.score ?? -Infinity) - (x.score ?? -Infinity)
        : sort === "low"
          ? (x.score ?? Infinity) - (y.score ?? Infinity)
          : 0,
    );
  function reset() {
    search("");
    filter("");
    pick("");
    focusTime("");
    setWindowRange(null);
    sceneTo("");
    more(15);
  }
  function evidence(
    subject = "",
    position = "",
    bin = "",
    topic = "",
    phrase = "",
  ) {
    reset();
    filter(subject);
    pick(position);
    focusTime(bin);
    sceneTo(topic);
    search(phrase);
    document.getElementById("comments")?.scrollIntoView();
  }
  const about = rows.flatMap((c) => get(c).filter((j) => j.target === name));
  const counter = tally(
    rows
      .filter((c) =>
        get(c).some((j) => j.target === name && stance(j) === "defend"),
      )
      .flatMap((c) =>
        get(c)
          .filter((j) => stance(j) === "criticize" && j.target !== "General")
          .map((j) => j.target),
      ),
  );
  const changes = data.judgments.filter(
    (j) => j.revision && rows.some((c) => c.comment_id === j.comment_id),
  ).length;
  const first = data.metrics[scope + period + "_model"].Stacey?.inclusive,
    second = data.metrics[scope + period + "_review"].Stacey?.inclusive;
  return (
    <div className={s.report}>
      <header>
        <a href={source} target="_blank" rel="noreferrer">
          r/BravoRealHousewives ↗
        </a>
        <span>Live discussion · S11 E11</span>
      </header>
      <h1>The Real Housewives of Potomac</h1>
      <div className={s.controls}>
        <strong>Glitch, Please</strong>
        <select
          aria-label="Period"
          value={period}
          onChange={(e) => {
            reset();
            periodTo(e.target.value);
          }}
        >
          <option value="main">From premiere</option>
          <option value="pre">Before premiere</option>
          <option value="all">Entire thread</option>
        </select>
        <select
          aria-label="Analysis"
          value={review ? "review" : "model"}
          onChange={(e) => reviewTo(e.target.value === "review")}
        >
          <option value="model">Jev · full conversation</option>
          <option value="review">Stacey corrections</option>
        </select>
        <span>{rows.length} text comments · Provisional</span>
      </div>
      <div className={s.scope} role="group" aria-label="Discussion type">
        {(Object.keys(scopes) as Scope[]).map((k) => (
          <button
            key={k}
            aria-pressed={scope === k}
            onClick={() => {
              reset();
              setScope(k);
            }}
          >
            {scopes[k]} · {periodRows.filter((c) => inScope(c, k)).length}
          </button>
        ))}
      </div>
      <nav>
        {["Summary", "Cast", "Timeline", "Comments", "Method"].map((t) => (
          <a key={t} href={"#" + t.toLowerCase()}>
            {t}
          </a>
        ))}
      </nav>
      <section id="summary">
        <small>01 / Audience read</small>
        {first && second ? (
          <>
            <h2>Stacey · {scopes[scope]}</h2>
            <div className={s.grid}>
              {[first, second].map((x, i) => (
                <article key={i}>
                  <strong>
                    {i
                      ? "After targeted corrections"
                      : "Jev · full conversation"}
                  </strong>
                  <h3>
                    {pct(x.raw.defense_rate_sides)} <span>of clear sides</span>
                  </h3>
                  <Bar scores={x.raw} />
                  <p>
                    {x.raw.stance_counts.defend} supportive ·{" "}
                    {x.raw.stance_counts.criticize} critical · {x.mentions}{" "}
                    total mentions
                  </p>
                  <p>
                    {pct(x.raw.defense_rate_all)} of all mentions express
                    support. With votes, support reaches{" "}
                    {pct(x.weighted.defense_rate_sides)} among clear sides.
                  </p>
                </article>
              ))}
            </div>
            <p>
              Support includes praise and defense. A viewer can defend Stacey in
              a dispute while disliking her behavior. The corrections address
              sarcasm, mistaken targets and unclear replies in Stacey’s results
              only.
            </p>
            <p>
              <button onClick={() => evidence("Stacey", "paired")}>
                Read {rows.filter((c) => paired(c, "Stacey")).length} comments
                supporting Stacey while criticizing others →
              </button>
            </p>
            <button onClick={() => evidence("Stacey", "changed")}>
              Inspect {changes} changes →
            </button>{" "}
            {rows.some((c) => c.text.includes("lapdog")) && (
              <button onClick={() => evidence("", "", "", "", "lapdog")}>
                Tia &amp; Gizelle example →
              </button>
            )}
          </>
        ) : (
          <h2>
            {rows.length} comments · {scopes[scope]}
          </h2>
        )}
      </section>
      <section id="cast">
        <small>02 / Cast &amp; other subjects · {scopes[scope]}</small>
        <h2>Who earned support?</h2>
        <div className={s.controls}>
          {modesList.map((k) => (
            <button key={k} aria-pressed={mode === k} onClick={() => modeTo(k)}>
              {modes[k]}
            </button>
          ))}
        </div>
        <p className={s.legend}>
          ● Support　 <b>● Criticism</b>　 ◆ Mixed　 ○ Neutral or uncertain
        </p>
        <div className={s.scroll}>
          <table>
            <thead>
              <tr>
                <th>Subject</th>
                <th>Mentions</th>
                <th>Reaction mix</th>
                <th>All mentions</th>
                <th>Clear sides</th>
                <th>Personal</th>
                <th>By volume</th>
                <th>Balanced</th>
              </tr>
            </thead>
            <tbody>
              {names.slice(0, wide ? undefined : 10).map((n) => {
                const x = stats[n].inclusive,
                  d = x[mode];
                return (
                  <tr key={n} className={name === n ? s.selected : ""}>
                    <th>
                      <button
                        onClick={() => {
                          choose(n);
                          document.getElementById("detail")?.scrollIntoView();
                        }}
                      >
                        <Portrait subject={n} size={36} /> {n} ↘
                      </button>
                    </th>
                    <td>{x.mentions}</td>
                    <td>
                      <Bar scores={d} />
                    </td>
                    <td>{pct(d.defense_rate_all)}</td>
                    <td>{pct(d.defense_rate_sides)}</td>
                    <td>{signed(d.aspects.personal_favorability?.mean)}</td>
                    <td>{signed(d.volume_composite)}</td>
                    <td>{signed(d.balanced_composite)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {names.length > 10 && (
          <button onClick={() => expand(!wide)}>
            {wide ? "Show fewer" : "All " + names.length + " subjects"}
          </button>
        )}
        <p>
          Support percentages use all mentions and clear sides respectively.
          Personal liking and overall reception range from −100 to +100. Dashes
          indicate insufficient evidence. Select a subject for detail.
        </p>
      </section>
      {target && (
        <section id="detail" className={s.profile}>
          <div className={s.headline}>
            <ProfileHeading subject={name} />
            <select
              aria-label="Profile subject"
              value={name}
              onChange={(e) => choose(e.target.value)}
            >
              {names.map((n) => (
                <option key={n}>{n}</option>
              ))}
            </select>
          </div>
          <p>
            {v.mentions} mentions · {v.known_authors} known authors ·{" "}
            {v.rejected_mentions} comments below zero
          </p>
          <div className={s.headline}>
            <h4>Support for {name}</h4>
            <select
              aria-label="Profile weighting"
              value={mode}
              onChange={(e) => modeTo(e.target.value as Mode)}
            >
              {modesList.map((k) => (
                <option key={k} value={k}>
                  {modes[k]}
                </option>
              ))}
            </select>
          </div>
          <div className={s.rates}>
            {[false, true].map((sides) => (
              <div key={String(sides)}>
                <strong>
                  {pct(
                    sides ? score.defense_rate_sides : score.defense_rate_all,
                  )}
                </strong>
                <span>{sides ? "of clear positions" : "of all mentions"}</span>
                {mode === "raw" && (
                  <span>
                    {score.stance_counts.defend} of{" "}
                    {sides
                      ? score.stance_counts.defend +
                        score.stance_counts.criticize
                      : v.mentions}{" "}
                    comments
                  </span>
                )}
              </div>
            ))}
          </div>
          <p>
            Includes named and implied mentions. Clear positions count only
            support and criticism.
          </p>
          <details className={s.compare}>
            <summary>Compare all weights and mention types</summary>
            <Rates subject={target} />
          </details>
          <div className={s.stances}>
            {Object.entries(v.raw.stance_counts).map(([k, num]) => (
              <button key={k} onClick={() => evidence(name, k)}>
                <span>{labels[k]}</span>
                <strong>{num}</strong>
              </button>
            ))}
          </div>
          <div className={s.columns}>
            <div>
              <h4>What viewers judged</h4>
              <p>−100 to +100 · {modes[mode]} · 5 authors minimum</p>
              <AspectRows key={name + mode} score={score} mode={mode} />
            </div>
            <div>
              <h4>Who drew criticism?</h4>
              {counter.length ? (
                <>
                  <p>
                    In comments supporting {name}. One comment can criticize
                    several subjects.
                  </p>
                  {counter.slice(0, 5).map(([n, count]) => (
                    <div className={s.rank} key={n}>
                      <span>{n === "Group" ? "The group" : n}</span>
                      <span>
                        <i style={{ width: pct(count / counter[0][1]) }} />
                      </span>
                      <b>{count}</b>
                    </div>
                  ))}
                  {counter.length > 5 && (
                    <details>
                      <summary>Show {counter.length - 5} more</summary>
                      {counter.slice(5).map(([n, count]) => (
                        <div className={s.distribution} key={n}>
                          <span>{n}</span>
                          <b>{count}</b>
                        </div>
                      ))}
                    </details>
                  )}
                  <button onClick={() => evidence(name, "paired")}>
                    Read paired comments →
                  </button>
                </>
              ) : (
                <p>No paired support and criticism found.</p>
              )}
              <h4>How viewers reacted</h4>
              {(
                [
                  "emotions",
                  "perception",
                  "role",
                  "conflict",
                  "conversation",
                ] as const
              ).map((k) => {
                const values = tally(
                  about
                    .filter((j) => j.attribution !== "unresolved")
                    .flatMap((j) => j[k])
                    .filter(
                      (x) =>
                        !["other", "none", "subject", "unclear"].includes(x),
                    ),
                );
                return values.length ? (
                  <details key={k} className={s.reaction}>
                    <summary>
                      <span>{titleCase(k)}</span>
                      <b>
                        {titleCase(values[0][0])} · {values[0][1]}
                      </b>
                    </summary>
                    {values.map(([x, n]) => (
                      <div className={s.distribution} key={x}>
                        <span>{titleCase(x)}</span>
                        <b>{n}</b>
                      </div>
                    ))}
                  </details>
                ) : null;
              })}
            </div>
          </div>
          <button onClick={() => evidence(name)}>Read {name} comments →</button>
        </section>
      )}
      <section id="timeline">
        <small>03 / Episode timeline · {scopes[scope]}</small>
        <h2>When the thread lit up</h2>
        <p>
          Ten-minute intervals with comments, Eastern time. Select a bar to read
          that interval. Scene matches are estimates from the discussion.
        </p>
        <h4>
          Discussion overview ·{" "}
          {period === "all"
            ? "Entire thread"
            : period === "pre"
              ? "Before premiere"
              : "From premiere"}
        </h4>
        <div className={s.chart}>
          {bins.map(([x, count]) => (
            <button
              key={x}
              title={time(+x) + " · " + count}
              aria-label={time(+x) + " · " + count}
              onClick={() => evidence("", "", x)}
              style={{ height: Math.max(5, (count / peak) * 100) + "%" }}
            />
          ))}
        </div>
        {!!bins.length && (
          <p>
            {time(+bins[0][0])}　 /　 Peak of {peak} at{" "}
            {time(+bins.find((b) => b[1] === peak)![0])}　 /　{" "}
            {time(+bins[bins.length - 1][0])}
          </p>
        )}
        <DiscussionWindows
          comments={scoped}
          air={Date.parse(a.start)}
          captured={a.captured * 1000}
          onSelect={(range) => {
            evidence();
            setWindowRange(range);
            sortBy("time");
          }}
        />
        <TopicLines
          rows={scoped}
          get={get}
          air={Date.parse(a.start)}
          captured={a.captured * 1000}
          select={(tag, range) => {
            evidence("", "", "", tag);
            setWindowRange(range);
            sortBy("time");
          }}
        />
        <h4>Scene labels · selected period</h4>
        <div className={s.controls}>
          {topics.map(([x, num]) => (
            <button key={x} onClick={() => evidence("", "", "", x)}>
              {clean(x)} · {num}
            </button>
          ))}
        </div>
      </section>
      <section id="comments">
        <small>04 / Evidence · {scopes[scope]}</small>
        <h2>{matches.length} comments</h2>
        <div className={s.controls}>
          <input
            placeholder="Search comments"
            aria-label="Search comments"
            value={query}
            onChange={(e) => search(e.target.value)}
          />
          <select
            aria-label="Subject"
            value={who}
            onChange={(e) => filter(e.target.value)}
          >
            <option value="">All subjects</option>
            {(windowRange
              ? Object.keys(
                  data.metrics[scope + (review ? "all_review" : "all_model")],
                )
              : names
            ).map((n) => (
              <option key={n}>{n}</option>
            ))}
          </select>
          <select
            aria-label="Position"
            value={side}
            onChange={(e) => pick(e.target.value)}
          >
            <option value="">All positions</option>
            {Object.entries({
              ...labels,
              changed: "Corrected",
              paired: "Support with criticism of others",
            }).map(([x, l]) => (
              <option key={x} value={x}>
                {l}
              </option>
            ))}
          </select>
          <select
            aria-label="Order"
            value={sort}
            onChange={(e) => sortBy(e.target.value)}
          >
            <option value="best">Top score</option>
            <option value="time">Earliest</option>
            <option value="low">Lowest score</option>
          </select>
          <button onClick={reset}>Clear filters</button>
        </div>
        {windowRange && (
          <p>
            {time(windowRange.start)} – {time(windowRange.end)} ET ·{" "}
            <a href="#timeline">Back to timeline ↑</a>
          </p>
        )}
        {interval && time(+interval)} {clean(scene)}
        {matches.slice(0, limit).map((c) => {
          const parent = c.parent_comment_id && texts.get(c.parent_comment_id);
          return (
            <article key={c.comment_id}>
              <strong>
                {c.parent_comment_id ? "Reply" : "Top-level comment"}
              </strong>{" "}
              ·{" "}
              <a
                href={source + "comment/" + c.comment_id + "/"}
                rel="noreferrer"
                target="_blank"
              >
                {time(c.created_at_utc)} ↗
              </a>{" "}
              · {c.score ?? "Hidden"} points · {c.weight.toFixed(2)}×{" "}
              {c.percentile != null ? "· " + c.percentile + " percentile" : ""}
              {parent && (
                <details>
                  <summary>Parent comment</summary>
                  {parent.text || parent.skip}
                </details>
              )}
              <blockquote>{c.text}</blockquote>
              <Conversation
                current={c}
                texts={texts}
                childrenById={childrenById}
                get={get}
              />
              {(groups.get(c.comment_id) || []).map((o) => {
                const j = active(o);
                return (
                  <details key={j.target}>
                    <summary>
                      <Portrait subject={j.target} size={28} />
                      <b>{j.target === "General" ? "Thread" : j.target}</b>　
                      <em className={j.candidate_only ? "" : s[stance(j)]}>
                        {j.candidate_only
                          ? "Unconfirmed subject"
                          : labels[stance(j)]}
                      </em>
                      　{j.emotions.join(", ")}　
                      {Object.entries(j.aspects)
                        .map(([x, y]) => clean(x) + " " + signed(y))
                        .join(" · ")}{" "}
                      {j.mixed_aspects.map(clean).join(" · ")}{" "}
                    </summary>
                    {o.revision && (
                      <p>
                        <b>
                          Jev {labels[stance(o)]} →{" "}
                          {o.revision.candidate_only
                            ? "Excluded"
                            : labels[stance(o.revision)]}
                          .
                        </b>{" "}
                        {o.revision.note}
                      </p>
                    )}
                    <p>
                      {j.evidence
                        ? "“" + j.evidence + "”"
                        : "No attributable evidence."}
                    </p>
                    <p>
                      {j.attribution} · {clean(j.role)} · Jev confidence{" "}
                      {pct(o.confidence)} ·{" "}
                      {o.review ? "needs review" : "provisional"} · sarcasm{" "}
                      {j.sarcasm}
                    </p>
                    <p>
                      Scene {clean(j.scene)} · Topic {clean(j.topic)} · Conflict{" "}
                      {clean(j.conflict)} · Perception {clean(j.perception)} ·
                      Reply {j.conversation}
                    </p>
                  </details>
                );
              })}
            </article>
          );
        })}
        {matches.length > limit && (
          <button onClick={() => more(limit + 25)}>Show more comments</button>
        )}
      </section>
      <section id="method">
        <small>05 / Method &amp; coverage</small>
        <h2>One live discussion</h2>
        <p>
          Full snapshot ·{" "}
          {data.comments.filter((c) => !c.skip && !c.parent_comment_id).length}{" "}
          top-level comments ·{" "}
          {data.comments.filter((c) => !c.skip && c.parent_comment_id).length}{" "}
          replies. Jev received the complete captured branch structure for each
          conversation, including siblings and descendants. Missing text is
          marked unavailable. Each judgment scores only the selected writer.
          Branches remain visible when filtered.
        </p>
        <p>
          At {time(a.captured * 1000)} ET, Reddit displayed {a.reported}{" "}
          comments. The tree contained {data.comments.length} distinct IDs
          including {a.recovered} recovered replies. {a.pending} pending
          replies, {a.continuations} pending branches, {a.orphans} missing
          parents.{" "}
          {tally(data.comments.map((c) => c.skip || "text"))
            .map(([k, n]) => n + " " + k)
            .join(" · ")}
          . Premiere {time(a.start)} ET. This snapshot excludes future comments.
        </p>
        <p>
          {a.model} · {a.returned}/{a.requests} subject checks · USD{" "}
          {Number(a.cost).toFixed(4)} including calibration. No independent
          verification. The separate assistant review addresses Stacey only.
          Alias and reply matching can miss indirect references. A mention alone
          does not establish an opinion.
        </p>
        <p>
          Clear sides include support and criticism. Equal authors splits one
          vote across each known author’s comments per subject. Positive Reddit
          scores receive 1 + log₁₀(score) per judgment. Negative scores receive
          1 ÷ (1 + log₁₀(1 + magnitude)). Hidden and zero scores count once.
          Percentiles compare visible scores within this thread. Votes apply to
          the whole comment and cannot prove agreement with each part.
        </p>
        <p>
          Reception averages eligible aspect scores by volume or gives every
          aspect equal weight. Means require five known authors. Mixed aspects
          remain separate. Subject counts, labels and timeline always use
          individual comments. Scenes can overlap. Review changes remove
          invalidated dimensions without guessing replacements.
        </p>
      </section>
    </div>
  );
}
export function LiveSnapshot() {
  const [data, set] = useState<Report>(),
    [error, fail] = useState(false);
  if (data) return <RedditLiveReport data={data} />;
  return (
    <div className={s.report}>
      <h2>Live discussion · Potomac S11 E11</h2>
      <p>
        Open the private Jev conversation-report.json for this thread. It stays
        on this device.
      </p>
      <input
        type="file"
        accept=".json"
        aria-label="Open live discussion report"
        onChange={async (e) => {
          const file = e.target.files?.[0];
          if (!file) return;
          try {
            const d = JSON.parse(await file.text());
            if (
              d.post_id !== "1ypsr7v" ||
              !d.metrics?.main_model ||
              !d.metrics?.main_review ||
              !d.metrics?.top_main_model ||
              !d.metrics?.replies_main_review ||
              !d.audit?.captured ||
              !Array.isArray(d.judgments) ||
              !d.comments?.every((c: Row) => c.post_id === d.post_id)
            )
              throw Error();
            set(d);
          } catch {
            fail(true);
          }
        }}
      />
      {error && (
        <p role="alert">
          Choose a valid live discussion report for this episode.
        </p>
      )}
    </div>
  );
}
