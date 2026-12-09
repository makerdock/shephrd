/**
 * A cloud Session whose mirror tab is not attached to its box (`SessionInfo.cloud.link`, `reattach.ts`) never gets a
 * "Needs you" card of its own: the user can't act on connection plumbing, and Shephrd puts the tab back by itself. A
 * deleted box or a tab that stays down is reported to the Workspace agent instead (`MirrorReattach` `onEscalate`).
 * What this file keeps is `screenIsStale`: after a drop the tab shows this Mac's shell, so nothing read off its screen
 * is the agent's prompt. A prompt the agent's hooks captured still gets its card (`attention.ts`), which is how a
 * Session that was waiting on the user while its box paused keeps the real question.
 */
import type { Orchestrator } from '@shephrd/shared';

/** True while a cloud Session's tab shows this Mac's shell instead of the agent: nothing read off that screen is a prompt. */
export const screenIsStale = (o: Orchestrator): boolean => !!o.session?.cloud?.link;
