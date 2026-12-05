import type { DataSourceKind } from '@shephrd/shared';

/**
 * The detector's signature table (docs/plans/prod-watch.md §1): data source kind → weighted signals. Pure data, no I/O.
 *
 * A signal watches one channel of what `detect.ts` collected from a repo:
 * - list channels (`npm`, `env`, `file`): each item is one string (a dependency name, an env variable NAME, a repo-relative
 *   path; directories end in `/`). The regex is tested against every item.
 * - text channels (`npm-lock`, `py`, `apple`, `workflow`, `fastfile`): the regex runs over the file's text (size-capped).
 * - `repo`: a flag the detector sets (the Shephrd repo itself); its regex is tested against the string `shephrd`.
 *
 * Score: each signal counts ONCE (its weight), however many files match it. A kind is detected when its score reaches
 * `DETECT_THRESHOLD`. Weights: STRONG alone is enough (a dedicated dependency or config file); MEDIUM needs company
 * (an env variable name, a workflow step); WEAK is only a hint (a lockfile entry, which may be transitive).
 */

export type SignalChannel = 'npm' | 'npm-lock' | 'env' | 'file' | 'py' | 'apple' | 'workflow' | 'fastfile' | 'repo';

export const STRONG = 3;
export const MEDIUM = 2;
export const WEAK = 1;

/** A kind is detected when its weighted score is at least this. Two MEDIUM signals, or one STRONG one, reach it. */
export const DETECT_THRESHOLD = 3;

export interface Signal {
  channel: SignalChannel;
  match: RegExp;
  weight: number;
}

export interface Signature {
  /** Minimum time between scans of a connected source (ms); the plan's cadence table. */
  cadenceMs: number;
  signals: Signal[];
}

const MIN = 60_000;
const HOUR = 60 * MIN;

/** An npm dependency (package.json, STRONG-ish) plus the same name showing up in a lockfile (WEAK). */
function npm(name: RegExp, weight: number = STRONG): Signal[] {
  const body = name.source.replace(/^\^/, '').replace(/\$$/, '');
  return [
    { channel: 'npm', match: name, weight },
    // Lockfile formats differ (package-lock "node_modules/x", yarn "x@", pnpm "/x@"): a name not glued to another word.
    { channel: 'npm-lock', match: new RegExp(`(?<![\\w@/.-])(${body})(?![\\w-])`), weight: WEAK },
  ];
}

const env = (match: RegExp, weight: number = MEDIUM): Signal => ({ channel: 'env', match, weight });
const file = (match: RegExp, weight: number = STRONG): Signal => ({ channel: 'file', match, weight });
const py = (match: RegExp, weight: number = STRONG): Signal => ({ channel: 'py', match, weight });
const apple = (match: RegExp, weight: number = STRONG): Signal => ({ channel: 'apple', match, weight });
const workflow = (match: RegExp, weight: number = MEDIUM): Signal => ({ channel: 'workflow', match, weight });

export const SIGNATURES: Record<DataSourceKind, Signature> = {
  vercel: {
    cadenceMs: 5 * MIN,
    signals: [
      file(/(^|\/)vercel\.json$/),
      file(/(^|\/)\.vercel\/$/),
      ...npm(/^@vercel\/[\w.-]+$/, MEDIUM),
      workflow(/amondnet\/vercel-action|(?:^|[\s;&|])(?:npx\s+|pnpx\s+|bunx\s+)?vercel\s+(?:deploy|pull|build|env|link|--prod)/m),
      env(/^VERCEL_/, WEAK),
    ],
  },
  posthog: {
    cadenceMs: 30 * MIN,
    signals: [
      ...npm(/^(posthog-js|posthog-node|posthog-react-native|@posthog\/[\w.-]+)$/),
      py(/(?<![\w.-])posthog(?![\w-])/im),
      apple(/posthog-ios|['"]PostHog['"]/),
      env(/(^|_)POSTHOG_/),
    ],
  },
  sentry: {
    cadenceMs: 10 * MIN,
    signals: [
      ...npm(/^@sentry\/[\w.-]+$/),
      file(/(^|\/)sentry\.[\w.-]+\.config\.\w+$/),
      file(/(^|\/)\.sentryclirc$/),
      apple(/sentry-cocoa|['"]Sentry(?:SwiftUI)?['"]|^\s*-\s*Sentry(?:SwiftUI)?\b/m),
      py(/(?<![\w.-])sentry-sdk(?![\w-])/im),
      env(/(^|_)SENTRY_/),
      workflow(/sentry-cli|getsentry\/action-[\w-]+/),
    ],
  },
  datadog: {
    cadenceMs: 10 * MIN,
    signals: [
      ...npm(/^(dd-trace|@datadog\/[\w.-]+)$/),
      py(/(?<![\w.-])(ddtrace|datadog)(?![\w-])/im),
      apple(/dd-sdk-ios|DatadogCore/),
      env(/^(DD_API_KEY|DD_APP_KEY|DD_SITE|DD_SERVICE|DD_ENV)$|^DATADOG_/),
    ],
  },
  betterstack: {
    cadenceMs: 10 * MIN,
    signals: [
      ...npm(/^(@logtail\/[\w.-]+|@betterstack\/[\w.-]+)$/),
      py(/(?<![\w.-])logtail(?:-python)?(?![\w-])/im),
      env(/^(LOGTAIL_|BETTERSTACK_|BETTER_STACK_)/),
    ],
  },
  axiom: {
    cadenceMs: 10 * MIN,
    signals: [
      ...npm(/^(@axiomhq\/[\w.-]+|next-axiom)$/),
      py(/(?<![\w.-])axiom-py(?![\w-])/im),
      env(/^AXIOM_/),
    ],
  },
  supabase: {
    cadenceMs: 15 * MIN,
    signals: [
      ...npm(/^@supabase\/[\w.-]+$/),
      file(/(^|\/)supabase\/config\.toml$/),
      py(/(?<![\w.-])supabase(?![\w-])/im),
      apple(/supabase-swift/),
      env(/(^|_)SUPABASE_/),
      workflow(/supabase\/setup-cli/),
    ],
  },
  'firebase-crashlytics': {
    cadenceMs: 6 * HOUR,
    signals: [
      ...npm(/^@react-native-firebase\/crashlytics$/),
      apple(/FirebaseCrashlytics|Firebase\/Crashlytics/),
      file(/(^|\/)google-services\.json$/, MEDIUM),
      file(/(^|\/)GoogleService-Info\.plist$/, WEAK),
      file(/(^|\/)firebase\.json$/, WEAK),
      apple(/firebase-ios-sdk/, WEAK),
    ],
  },
  appstore: {
    cadenceMs: 6 * HOUR,
    signals: [
      file(/\.xcodeproj\/$/, MEDIUM),
      file(/(^|\/)fastlane\/(Fastfile|Appfile)$/, MEDIUM),
      { channel: 'fastfile', match: /upload_to_testflight|\bpilot\b|upload_to_app_store|\bdeliver\b/, weight: STRONG },
      workflow(/testflight|upload_to_testflight|altool|app-store-connect|fastlane/i),
      env(/^(APP_STORE_CONNECT_|ASC_)/),
    ],
  },
  cloudflare: {
    cadenceMs: 15 * MIN,
    signals: [
      file(/(^|\/)wrangler\.(toml|json|jsonc)$/),
      ...npm(/^(wrangler|@cloudflare\/[\w.-]+)$/, MEDIUM),
      env(/^CLOUDFLARE_/),
      workflow(/cloudflare\/wrangler-action|wrangler\s+(?:deploy|publish|pages)/),
    ],
  },
  // Only the Shephrd repo itself (detect.ts decides); reads the local prod journal.
  'shephrd-journal': {
    cadenceMs: 2 * MIN,
    signals: [{ channel: 'repo', match: /^shephrd$/, weight: STRONG }],
  },
};
