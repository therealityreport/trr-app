import { INSTAGRAM_COUNT_LABELS, formatInstagramCount } from "@/lib/admin/instagram-counts";
import type { InstagramCatalogMetricObservation, SocialAccountCatalogPostDetail } from "@/lib/admin/social-account-profile";
import { formatDateTime } from "./profile-presentation";

type Detail = SocialAccountCatalogPostDetail;

const headingClass = "text-sm font-semibold uppercase tracking-[0.16em] text-zinc-500";
const fieldClass = "text-xs font-semibold text-zinc-600";
const INSTAGRAM_METRICS = [
  ["Likes", "likes", "likes"],
  [INSTAGRAM_COUNT_LABELS.post, "comments_count", "comments_count"],
  ["Views", "views", "views"],
  ["Video plays", "video_play_count", "video_play_count"],
  ["Instagram plays", "ig_play_count", "ig_play_count"],
  ["Reposts", "reposts", "media_repost_count"],
  ["Shares", "shares", "share_count"],
] as const;

const FACEBOOK_METRICS = [
  ["Facebook comments", "comments_count", "fb_comment_count"],
  ["Facebook likes", "likes_count", "fb_like_count"],
  ["Facebook plays", "plays_count", "fb_play_count"],
] as const;

function Metric({
  label,
  value,
  observation,
}: {
  label: string;
  value?: number | null;
  observation?: InstagramCatalogMetricObservation;
}) {
  const provenance = observation?.value === value ? observation : undefined;
  return (
    <div>
      <dt className={fieldClass}>{label}</dt>
      <dd className="mt-1 text-lg font-semibold text-zinc-900">{formatInstagramCount(value)}</dd>
      {provenance?.source || provenance?.observed_at ? (
        <dd className="mt-1 break-all text-xs text-zinc-500">
          {provenance.source}
          {provenance.observed_at ? (
            <time className="block" dateTime={provenance.observed_at}>{formatDateTime(provenance.observed_at)}</time>
          ) : null}
        </dd>
      ) : null}
    </div>
  );
}

export function InstagramCatalogMetrics({ detail }: { detail: Detail }) {
  const observations = detail.post_details?.metrics;
  return (
    <section aria-label="Instagram engagement" className="rounded-2xl border border-zinc-200 bg-zinc-50 p-4">
      <dl className="grid grid-cols-2 gap-4 sm:grid-cols-3 xl:grid-cols-4">
        {INSTAGRAM_METRICS.map(([label, key, sourceKey]) => (
          <Metric
            key={key}
            label={label}
            value={detail.saved_metrics && key in detail.saved_metrics ? detail.saved_metrics[key] : observations?.[sourceKey]?.value ??
              (key === "comments_count" ? detail.saved_metrics?.comments ?? detail.comment_counts?.post_reported_count : undefined)}
            observation={observations?.[sourceKey]}
          />
        ))}
      </dl>
    </section>
  );
}

function httpPostUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

export function InstagramCatalogFacebookCrosspost({ detail }: { detail: Detail }) {
  const crosspost = detail.facebook_crosspost;
  const observations = detail.post_details?.metrics;
  const postUrl = httpPostUrl(crosspost?.post_url);
  const counts = FACEBOOK_METRICS.map(([, key, sourceKey]) =>
    crosspost?.[key] ?? observations?.[sourceKey]?.value ??
      (key === "comments_count" ? detail.comment_counts?.facebook_count_observed_on_instagram : undefined),
  );
  return (
    <section aria-label="Facebook Crosspost" className="rounded-2xl border border-zinc-200 bg-white p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <h3 className={headingClass}>Facebook Crosspost</h3>
        <p className="text-xs text-zinc-500">
          {crosspost?.is_shared_to_fb === true
            ? "Shared to Facebook"
            : crosspost?.is_shared_to_fb === false
              ? "Not shared to Facebook"
              : "Facebook share state unknown"}
        </p>
      </div>
      <dl className="mt-3 grid gap-4 sm:grid-cols-3">
        {FACEBOOK_METRICS.map(([label, key, sourceKey], index) => (
          <Metric key={key} label={label} value={counts[index]} observation={observations?.[sourceKey]} />
        ))}
      </dl>
      <div className="mt-3 flex flex-wrap items-center gap-3 text-xs text-zinc-500">
        {postUrl ? (
          <a href={postUrl} target="_blank" rel="noreferrer" className="font-semibold text-blue-600 hover:underline">
            Open Facebook post
          </a>
        ) : null}
        {crosspost?.post_id ? <span>Facebook ID {crosspost.post_id}</span> : null}
        {crosspost?.source ? <span>{crosspost.source}</span> : null}
        {crosspost?.observed_at ? <span>Observed {formatDateTime(crosspost.observed_at)}</span> : null}
      </div>
    </section>
  );
}

function SavedValue({ value }: { value: unknown }) {
  if (value === null) return "Supplied as null";
  if (value === undefined) return "Unknown";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (Array.isArray(value)) {
    return value.length ? (
      <ul className="space-y-2">
        {value.map((item, index) => (
          <li className="border-l border-zinc-200 pl-3" key={index}><SavedValue value={item} /></li>
        ))}
      </ul>
    ) : "None";
  }
  if (typeof value === "object") {
    const entries = Object.entries(value);
    return entries.length ? (
      <dl className="space-y-2">
        {entries.map(([key, entry]) => (
          <div key={key}>
            <dt className={fieldClass}>{key.includes(".") ? key : key.replaceAll("_", " ")}</dt>
            <dd className="mt-0.5 break-words text-sm text-zinc-800"><SavedValue value={entry} /></dd>
          </div>
        ))}
      </dl>
    ) : "None";
  }
  return String(value);
}

function SavedGroup({ label, value }: { label: string; value: unknown }) {
  if (value == null) return null;
  return (
    <section aria-label={label} className="rounded-2xl border border-zinc-200 bg-white p-4">
      <h3 className={headingClass}>{label}</h3>
      <div className="mt-3 text-sm text-zinc-800"><SavedValue value={value} /></div>
    </section>
  );
}

export function InstagramCatalogSavedFields({ detail }: { detail: Detail }) {
  const saved = detail.post_details;
  return (
    <>
      <SavedGroup label="Caption details" value={saved?.caption ?? detail.caption_metadata} />
      <SavedGroup label="People" value={saved?.people ?? {
        owner: detail.owner,
        mentions: detail.mentions,
        collaborators: detail.collaborators_detail?.length ? detail.collaborators_detail : detail.collaborators,
        tags: detail.tagged_users_detail?.length ? detail.tagged_users_detail : detail.tags,
        profile_tags: detail.profile_tags,
      }} />
      <SavedGroup label="Topics" value={saved?.topics ?? { hashtags: detail.hashtags }} />
      <SavedGroup label="Labels" value={saved?.labels} />
      <SavedGroup label="Location" value={saved?.location ?? detail.location} />
      <SavedGroup label="Sponsorship" value={saved?.sponsorship} />
      <SavedGroup label="Source metadata" value={saved?.source} />
      <SavedGroup label="Source flags" value={saved?.source_flags ?? detail.flags} />
      <SavedGroup label="Source previews" value={saved?.previews} />
      <SavedGroup label="Unidentified fields" value={saved?.unknowns} />
    </>
  );
}

export function InstagramCatalogSavedMedia({ detail }: { detail: Detail }) {
  const saved = detail.post_details;
  return (
    <>
      <SavedGroup label="Media details" value={saved?.media ?? detail.media} />
      <SavedGroup label="Music" value={saved?.music} />
      <SavedGroup label="Media assets" value={saved?.assets ?? detail.media_asset_meta} />
      <SavedGroup label="File metadata" value={detail.file_metadata} />
    </>
  );
}
