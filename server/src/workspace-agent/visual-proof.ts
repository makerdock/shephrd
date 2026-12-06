import type { SessionOutcome, WorkKind } from '@shephrd/shared';

/**
 * Visual proof: every feature or bug a Session or Worker builds ends with media the user can see and verify — screenshots,
 * a short screen recording or a GIF of the change working (before/after for a bug) — on its `pr-opened` report and in its
 * PR body. Shephrd shows that media in chat and on the "Needs you" card (`report_to_workspace` `media`, PR body images:
 * media.ts, chat-media.ts, github-media.ts), so the user can QA from the card, often on their phone.
 *
 * - `visualProofBrief(kind)`: the rule a `pr` Session's brief carries (sessions.ts `briefFor`), with how to capture each
 *   surface. Plan, ops and answer Sessions are exempt: what they deliver is a document or a result, not a change.
 * - `WORKER_VISUAL_PROOF`: the same rule in one line, for a Worker (fleet-task) the SessionStart hook greets, and for the
 *   briefs a Project agent writes its Workers.
 * - `mediaWarning(...)`: the soft check on `report_to_workspace`. A `pr-opened` (or `delivered`) report from a `pr`
 *   Session with no media on it or on any earlier report of the same request is still recorded, but the tool result
 *   carries a warning asking for media. A warning, not a refusal: refusing would drop the PR link the Workspace agent
 *   needs, and the PR body's screenshots (which the card picks up on its own) may already be there.
 */

/** How to capture visual proof, per surface. Shared by the Session brief, the shephrd-project skill and the docs. */
export const CAPTURE_HOW = [
  'Mac app: render the view off-screen (the app\'s `--render-*` snapshot flags or a TestWindow), never an on-screen window.',
  'iPhone: one slim simulator held under `/tmp/shephrd-sim.lock` (`/bin/mkdir` it; release it after), never pointed at the live server on 4848.',
  'Web: the /browse skill (headless screenshots, a GIF of the flow).',
  'CLI or server-only: a terminal capture or the rendered output (a screenshot of the command and its result, a rendered response), so there is still something to look at.',
].join(' ');

/**
 * Media is copied when the report arrives, not looked up later. Said in the brief, the tool's description and the skill,
 * so a Session stops trusting a box path, a shell variable or a blob URL in a private repo to still resolve.
 */
export const CAPTURED_AT_REPORT =
  'Media is captured at report time: Shephrd copies each `media` file (from a cloud box too: under your home, /tmp, $TMPDIR or the checkout) the moment `report_to_workspace` runs, so report it before the box closes; a file it can\'t copy shows on the card as "Image not kept" and comes back in `mediaSkipped`. In the PR body use real repo paths with the files committed (`![x](docs/media/x.png)`), never a shell variable like `$R/x.png`, a box path, or a GitHub blob URL.';

/** The rule for a `pr` Session (feature or bug), appended to its brief. */
export function visualProofBrief(kind: WorkKind): string {
  return [
    `Visual proof is required: finish with media the user can see and verify — screenshots, a short screen recording or a GIF of the change working${kind === 'bug' ? ', with a before (the bug) and an after (fixed), in that order' : ''}.`,
    'Attach it as `media` on your `report_to_workspace` `pr-opened` report (files in your checkout or scratch dir; captions say what to look at) and embed it in the PR body, so it shows in Shephrd chat and on the "Needs you" card.',
    `How to capture: ${CAPTURE_HOW} This overrides any "no visual QA" rule in a skill you use (fleet-task): capture the proof yourself, off-screen.`,
    CAPTURED_AT_REPORT,
    'If you dispatch Workers, put the same rule in each Worker\'s brief: its PR body carries its media.',
  ].join(' ');
}

/** One line for a Worker (fleet-task): its PR carries the proof. */
export const WORKER_VISUAL_PROOF =
  'Shephrd: visual proof is required for any feature or bug fix. Put screenshots, a short screen recording or a GIF of the change working (before/after for a bug) in your PR body, captioned, and give the paths to your orchestrator with your report. Capture off-screen: Mac views via the render flags or a TestWindow, iPhone on one slim simulator under /tmp/shephrd-sim.lock (never the live 4848), web with /browse, CLI or server output as a terminal capture. This overrides any "no visual QA" line in your skill: capture the proof yourself, off-screen.';

/** Statuses a report must carry media on, for a `pr` Session. */
const NEEDS_MEDIA = new Set(['pr-opened', 'delivered']);

/**
 * The warning a `report_to_workspace` result carries when a feature/bug report arrives without visual proof, or null.
 * `outcome`: the Session's (plan, ops and answer are exempt). `media`: entries accepted on this report.
 * `earlier`: media its request already holds from earlier reports.
 */
export function mediaWarning(status: unknown, outcome: SessionOutcome, media: number, earlier: number): string | null {
  if (typeof status !== 'string' || !NEEDS_MEDIA.has(status)) return null;
  if (outcome !== 'pr') return null;
  if (media > 0 || earlier > 0) return null;
  return 'No visual proof attached. Feature and bug work needs media the user can see and verify: call report_to_workspace again with `media` (screenshots, a short recording or a GIF of the change working; before/after for a bug), and embed the same in the PR body. Your report was recorded.';
}
