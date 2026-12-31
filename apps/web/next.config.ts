import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";
import { withSentryConfig } from "@sentry/nextjs";
import { sentryEnvironment } from "./src/lib/observability/sentry-options";

const IS_DEV = process.env.NODE_ENV === "development";
const DIST_DIR = process.env.NEXT_DIST_DIR?.trim() || ".next";
// Next.js 16.1.x route type generation can hang indefinitely in this app during
// the "Running TypeScript" build phase. Keep typed routes opt-in so production
// builds complete, while still allowing targeted investigation via env override.
const TYPED_ROUTES_ENABLED = process.env.NEXT_TYPED_ROUTES === "true";
const APP_ROOT = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(APP_ROOT, "..", "..");
const parsePositiveInteger = (value: string | undefined): number | undefined => {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
};

const BUILD_WORKER_COUNT = parsePositiveInteger(process.env.TRR_NEXT_BUILD_CPUS);

// Force all @firebase internal packages to resolve to a single copy so the
// component service registry is shared between firebase/app and firebase/firestore.
// Without this, pnpm can hoist different versions of @firebase/component and the
// Firestore service factory registers on a different container than the one the
// app instance uses, causing "Service firestore is not available".
const firebaseInternals = [
  "@firebase/app",
  "@firebase/component",
  "@firebase/firestore",
  "@firebase/util",
  "@firebase/logger",
] as const;
const resolveExistingFirebaseAliasPath = (pkg: string): string | null => {
  for (const candidate of [
    path.resolve(APP_ROOT, "node_modules", pkg),
    path.resolve(REPO_ROOT, "node_modules", pkg),
  ]) {
    if (fs.existsSync(candidate)) {
      if (pkg === "@firebase/firestore") {
        return path.resolve(candidate, "dist", "index.esm.js");
      }
      return candidate;
    }
  }
  return null;
};
const firebaseAliases = Object.fromEntries(
  firebaseInternals.flatMap((pkg) => {
    const aliasPath = resolveExistingFirebaseAliasPath(pkg);
    return aliasPath ? [[pkg, aliasPath]] : [];
  }),
);

const nextConfig: NextConfig = {
  // Only public metadata is projected here. Upload credentials stay server-only.
  env: {
    NEXT_PUBLIC_SENTRY_ENVIRONMENT: sentryEnvironment(
      process.env.VERCEL_ENV,
      process.env.NEXT_PUBLIC_TRR_ENV || process.env.TRR_ENV || process.env.APP_ENV,
      process.env.NODE_ENV,
    ),
    NEXT_PUBLIC_SENTRY_RELEASE: process.env.SENTRY_RELEASE || process.env.VERCEL_GIT_COMMIT_SHA || "",
  },
  // Preserve RSC cache keys through canonical admin redirects and rewrites.
  skipProxyUrlNormalize: true,
  reactStrictMode: true,
  typedRoutes: TYPED_ROUTES_ENABLED,
  // Web Tests runs next typegen and the production tsconfig in parallel with
  // each disposable build. All other builds retain Next's built-in check.
  ...(process.env.GITHUB_ACTIONS === "true" &&
    process.env.GITHUB_WORKFLOW === "Web Tests" &&
    (process.env.GITHUB_JOB === "build" || process.env.GITHUB_JOB === "node-26-build") &&
    process.env.TRR_CI_SEPARATE_TYPECHECK === "1" && {
      typescript: { ignoreBuildErrors: true },
    }),
  distDir: DIST_DIR,
  outputFileTracingIncludes: {
    "/api/admin/design-docs/nyt-homepage-preview": [
      "./data/nyt-homepage-2026-04-21/generated-preview/**/*",
    ],
  },
  allowedDevOrigins: IS_DEV
    ? ["admin.trr.localhost", "trr.localhost", "api.trr.localhost", "localhost"]
    : undefined,
  experimental: {
    ...(BUILD_WORKER_COUNT && {
      cpus: BUILD_WORKER_COUNT,
      staticGenerationMaxConcurrency: BUILD_WORKER_COUNT,
    }),
    ...(process.env.GITHUB_ACTIONS === "true" && process.env.TRR_CI_PARALLEL_WEBPACK === "1" && {
      webpackBuildWorker: true,
      parallelServerCompiles: true,
      parallelServerBuildTraces: true,
    }),
  },
  webpack(config) {
    config.resolve = config.resolve ?? {};
    config.resolve.alias = { ...config.resolve.alias, ...firebaseAliases };
    return config;
  },
  onDemandEntries: IS_DEV
    ? {
        // Keep a wider set of admin routes warm in dev so multiple open tabs do
        // not constantly fall out of Next's page buffer and trigger cold recompiles.
        maxInactiveAge: 10 * 60 * 1000,
        pagesBufferLength: 25,
      }
    : undefined,
  turbopack: {
    // `next` resolves from the repo-level pnpm installation, so Turbopack needs
    // the repo root rather than `apps/web` to see both the app and Next itself.
    root: REPO_ROOT,
  },
  images: {
    // Next.js 16.1.x image optimization has been observed to hang in this workspace
    // (requests to `/_next/image` never return), which makes the app appear to
    // "load forever" in dev. Disable optimization only in development.
    unoptimized: IS_DEV,
    remotePatterns: [
      {
        protocol: "https",
        hostname: "lh3.googleusercontent.com",
      },
      {
        protocol: "https",
        hostname: "image.tmdb.org",
      },
      {
        protocol: "https",
        hostname: "pub-a3c452f3df0d40319f7c585253a4776c.r2.dev",
      },
      {
        protocol: "https",
        hostname: "deadline.com",
      },
      {
        protocol: "https",
        hostname: "lightbox-thumbnails.s3.us-west-2.amazonaws.com",
      },
    ],
  },
  async redirects() {
    return [
      // Old form /:showId/s:season/social/w:week → new /:showId/social/s:season/w:week
      {
        source: "/:showId/s:seasonNumber(\\d+)/social/w:weekIndex(\\d+)",
        destination: "/:showId/social/s:seasonNumber/w:weekIndex",
        permanent: false,
      },
      {
        source: "/:showId/s:seasonNumber(\\d+)/social/w:weekIndex(\\d+)/:platform",
        destination: "/:showId/social/s:seasonNumber/w:weekIndex/:platform",
        permanent: false,
      },
      {
        source: "/:showId/s:seasonNumber(\\d+)/social/w:weekIndex(\\d+)/overview",
        destination: "/:showId/social/s:seasonNumber/w:weekIndex",
        permanent: false,
      },
      {
        source: "/:showId/s:seasonNumber(\\d+)/social/w:weekIndex(\\d+)/details",
        destination: "/:showId/social/s:seasonNumber/w:weekIndex",
        permanent: false,
      },
      // Long form /social/week/:weekIndex → canonical
      {
        source: "/:showId/s:seasonNumber(\\d+)/social/week/:weekIndex(\\d+)",
        destination: "/:showId/social/s:seasonNumber/w:weekIndex",
        permanent: false,
      },
      {
        source: "/:showId/s:seasonNumber(\\d+)/social/week/:weekIndex(\\d+)/:platform",
        destination: "/:showId/social/s:seasonNumber/w:weekIndex/:platform",
        permanent: false,
      },
      // Overview/details sub-tabs → base
      {
        source: "/:showId/social/s:seasonNumber(\\d+)/w:weekIndex(\\d+)/overview",
        destination: "/:showId/social/s:seasonNumber/w:weekIndex",
        permanent: false,
      },
      {
        source: "/:showId/social/s:seasonNumber(\\d+)/w:weekIndex(\\d+)/details",
        destination: "/:showId/social/s:seasonNumber/w:weekIndex",
        permanent: false,
      },
    ];
  },
  async rewrites() {
    return {
      beforeFiles: [
        // Root-scoped season routes (canonical URL shape)
        // Canonical reddit community routes are handled by app aliases so
        // show slug + optional season stay in pathname params.
        // Community + window URLs under /:showId/social/reddit/:communitySlug/*
        // are handled by App Router aliases in src/app/[showId]/social/reddit/*
        // so route params stay available to the page layer.
        {
          source: "/:showId/social/official/reddit/:communitySlug/s:seasonNumber(\\d+)",
          destination: "/:showId/social/reddit/:communitySlug/s:seasonNumber",
        },
        {
          source: "/:showId/social/official/reddit/:communitySlug",
          destination: "/:showId/social/reddit/:communitySlug",
        },
        {
          source: "/:showId/s:seasonNumber(\\d+)/social/reddit/:communitySlug",
          destination: "/:showId/social/reddit/:communitySlug/s:seasonNumber",
        },
        {
          source: "/:showId/s:seasonNumber(\\d+)/social/official/reddit/:communitySlug",
          destination: "/:showId/social/reddit/:communitySlug/s:seasonNumber",
        },
        // Canonical shows routes
        { source: "/shows/:showId/overview", destination: "/shows/:showId?tab=details" },
        { source: "/shows/:showId/details", destination: "/shows/:showId?tab=details" },
        { source: "/shows/:showId/settings", destination: "/shows/:showId?tab=settings" },
        { source: "/shows/:showId/seasons", destination: "/shows/:showId?tab=seasons" },
        { source: "/shows/:showId/news", destination: "/shows/:showId?tab=news" },
        { source: "/shows/:showId/cast", destination: "/shows/:showId?tab=cast" },
        { source: "/shows/:showId/surveys", destination: "/shows/:showId?tab=surveys" },
        { source: "/shows/:showId/media", destination: "/shows/:showId?tab=assets&assets=images" },
        { source: "/shows/:showId/media/images", destination: "/shows/:showId?tab=assets&assets=images" },
        { source: "/shows/:showId/media/videos", destination: "/shows/:showId?tab=assets&assets=videos" },
        { source: "/shows/:showId/media/brand", destination: "/shows/:showId?tab=assets&assets=branding" },
        { source: "/shows/:showId/social", destination: "/shows/:showId?tab=social&social_view=official" },
        { source: "/shows/:showId/social/:network", destination: "/shows/:showId?tab=social&social_view=:network" },
        { source: "/shows/:showId/social/:network/:rest*", destination: "/shows/:showId?tab=social&social_view=:network" },

        // Canonical season routes
        { source: "/shows/:showId/s:seasonNumber", destination: "/shows/:showId/seasons/:seasonNumber" },
        { source: "/shows/:showId/s:seasonNumber/overview", destination: "/shows/:showId/seasons/:seasonNumber?tab=overview" },
        { source: "/shows/:showId/s:seasonNumber/details", destination: "/shows/:showId/seasons/:seasonNumber?tab=overview" },
        { source: "/shows/:showId/s:seasonNumber/episodes", destination: "/shows/:showId/seasons/:seasonNumber?tab=episodes" },
        { source: "/shows/:showId/s:seasonNumber/media", destination: "/shows/:showId/seasons/:seasonNumber?tab=assets&assets=images" },
        { source: "/shows/:showId/s:seasonNumber/media/brand", destination: "/shows/:showId/seasons/:seasonNumber?tab=assets&assets=branding" },
        { source: "/shows/:showId/s:seasonNumber/videos", destination: "/shows/:showId/seasons/:seasonNumber?tab=assets&assets=videos" },
        { source: "/shows/:showId/s:seasonNumber/news", destination: "/shows/:showId/seasons/:seasonNumber?tab=news" },
        { source: "/shows/:showId/s:seasonNumber/fandom", destination: "/shows/:showId/seasons/:seasonNumber?tab=fandom" },
        { source: "/shows/:showId/s:seasonNumber/cast", destination: "/shows/:showId/seasons/:seasonNumber?tab=cast" },
        { source: "/shows/:showId/s:seasonNumber/surveys", destination: "/shows/:showId/seasons/:seasonNumber?tab=surveys" },
        { source: "/shows/:showId/s:seasonNumber/social", destination: "/shows/:showId/seasons/:seasonNumber?tab=social&social_view=official" },
        { source: "/shows/:showId/s:seasonNumber/social/:network", destination: "/shows/:showId/seasons/:seasonNumber?tab=social&social_view=:network" },
        { source: "/shows/:showId/s:seasonNumber/social/:network/:rest*", destination: "/shows/:showId/seasons/:seasonNumber?tab=social&social_view=:network" },
        { source: "/shows/:showId/s:seasonNumber/social/week/:weekIndex", destination: "/shows/:showId/seasons/:seasonNumber/social/week/:weekIndex" },
        {
          source: "/shows/:showId/s:seasonNumber/social/week/:weekIndex/:platform",
          destination: "/shows/:showId/seasons/:seasonNumber/social/week/:weekIndex/:platform",
        },

        // Show tabs (path-based UI state -> canonical page renderer)
        { source: "/admin/trr-shows/:showId/overview", destination: "/admin/trr-shows/:showId?tab=details" },
        { source: "/admin/trr-shows/:showId/details", destination: "/admin/trr-shows/:showId?tab=details" },
        { source: "/admin/trr-shows/:showId/settings", destination: "/admin/trr-shows/:showId?tab=settings" },
        { source: "/admin/trr-shows/:showId/seasons", destination: "/admin/trr-shows/:showId?tab=seasons" },
        { source: "/admin/trr-shows/:showId/news", destination: "/admin/trr-shows/:showId?tab=news" },
        { source: "/admin/trr-shows/:showId/cast", destination: "/admin/trr-shows/:showId?tab=cast" },
        { source: "/admin/trr-shows/:showId/surveys", destination: "/admin/trr-shows/:showId?tab=surveys" },
        { source: "/admin/trr-shows/:showId/social", destination: "/admin/trr-shows/:showId?tab=social" },
        { source: "/admin/trr-shows/:showId/assets", destination: "/admin/trr-shows/:showId?tab=assets&assets=images" },
        { source: "/admin/trr-shows/:showId/assets/images", destination: "/admin/trr-shows/:showId?tab=assets&assets=images" },
        { source: "/admin/trr-shows/:showId/assets/videos", destination: "/admin/trr-shows/:showId?tab=assets&assets=videos" },
        { source: "/admin/trr-shows/:showId/assets/brand", destination: "/admin/trr-shows/:showId?tab=assets&assets=branding" },
        { source: "/admin/trr-shows/:showId/assets/branding", destination: "/admin/trr-shows/:showId?tab=assets&assets=branding" },

        // Season tabs
        {
          source: "/admin/trr-shows/:showId/seasons/:seasonNumber/episodes",
          destination: "/admin/trr-shows/:showId/seasons/:seasonNumber?tab=episodes",
        },
        {
          source: "/admin/trr-shows/:showId/seasons/:seasonNumber/assets",
          destination: "/admin/trr-shows/:showId/seasons/:seasonNumber?tab=assets&assets=images",
        },
        {
          source: "/admin/trr-shows/:showId/seasons/:seasonNumber/assets/media",
          destination: "/admin/trr-shows/:showId/seasons/:seasonNumber?tab=assets&assets=images",
        },
        {
          source: "/admin/trr-shows/:showId/seasons/:seasonNumber/assets/brand",
          destination: "/admin/trr-shows/:showId/seasons/:seasonNumber?tab=assets&assets=branding",
        },
        {
          source: "/admin/trr-shows/:showId/seasons/:seasonNumber/assets/videos",
          destination: "/admin/trr-shows/:showId/seasons/:seasonNumber?tab=assets&assets=videos",
        },
        {
          source: "/admin/trr-shows/:showId/seasons/:seasonNumber/assets/branding",
          destination: "/admin/trr-shows/:showId/seasons/:seasonNumber?tab=assets&assets=branding",
        },
        {
          source: "/admin/trr-shows/:showId/seasons/:seasonNumber/videos",
          destination: "/admin/trr-shows/:showId/seasons/:seasonNumber?tab=assets&assets=videos",
        },
        {
          source: "/admin/trr-shows/:showId/seasons/:seasonNumber/news",
          destination: "/admin/trr-shows/:showId/seasons/:seasonNumber?tab=news",
        },
        {
          source: "/admin/trr-shows/:showId/seasons/:seasonNumber/cast",
          destination: "/admin/trr-shows/:showId/seasons/:seasonNumber?tab=cast",
        },
        {
          source: "/admin/trr-shows/:showId/seasons/:seasonNumber/surveys",
          destination: "/admin/trr-shows/:showId/seasons/:seasonNumber?tab=surveys",
        },
        {
          source: "/admin/trr-shows/:showId/seasons/:seasonNumber/social",
          destination: "/admin/trr-shows/:showId/seasons/:seasonNumber?tab=social",
        },
        {
          source: "/admin/trr-shows/:showId/seasons/:seasonNumber/details",
          destination: "/admin/trr-shows/:showId/seasons/:seasonNumber?tab=details",
        },
      ],
    };
  },
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          {
            key: 'Cross-Origin-Opener-Policy',
            value: 'same-origin-allow-popups',
          },
          {
            key: 'Cross-Origin-Embedder-Policy',
            value: 'unsafe-none',
          },
        ],
      },
    ];
  },
};

// Sentry build-time wrapping is fully env-gated. With no `SENTRY_DSN` set we
// export the plain `nextConfig` untouched so the build/runtime is unchanged and
// the Sentry webpack/turbopack plugin never runs. Source map upload only happens
// when an auth token + org/project are provided; otherwise it is skipped.
const SENTRY_DSN = process.env.SENTRY_DSN || process.env.NEXT_PUBLIC_SENTRY_DSN || process.env.NEXT_PUBLIC_TRR_SENTRY_VIA_VERCEL_SENTRY_DSN;
const SENTRY_ORG = process.env.SENTRY_ORG || process.env.TRR_SENTRY_VIA_VERCEL_SENTRY_ORG;
const SENTRY_PROJECT = process.env.SENTRY_PROJECT || process.env.TRR_SENTRY_VIA_VERCEL_SENTRY_PROJECT;
const SENTRY_AUTH_TOKEN = process.env.SENTRY_AUTH_TOKEN || process.env.TRR_SENTRY_VIA_VERCEL_SENTRY_AUTH_TOKEN;

const config: NextConfig = SENTRY_DSN
  ? withSentryConfig(nextConfig, {
      // Only pass org/project/authToken when present so a DSN-only setup builds
      // without failing on missing source-map-upload credentials.
      org: SENTRY_ORG,
      project: SENTRY_PROJECT,
      authToken: SENTRY_AUTH_TOKEN,
      silent: false,
      telemetry: false,
      release: { name: process.env.SENTRY_RELEASE || process.env.VERCEL_GIT_COMMIT_SHA },
      // Keep the app available while making upload failures visible to operators.
      errorHandler: () => { console.warn("[Sentry] Source-map upload failed. Check the Sentry integration and upload credentials."); },
      // Skip source map upload entirely unless full upload creds are present.
      sourcemaps: {
        disable: !(SENTRY_AUTH_TOKEN && SENTRY_ORG && SENTRY_PROJECT),
        deleteSourcemapsAfterUpload: true,
      },
      // Avoid extra route handlers/work when not explicitly enabled.
      disableLogger: true,
      automaticVercelMonitors: false,
      widenClientFileUpload: false,
    })
  : nextConfig;

export default config;
