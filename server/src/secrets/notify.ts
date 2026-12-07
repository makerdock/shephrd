import type { SecretRequest } from '@shephrd/shared';
import { type SecretOutcome, toolResult } from './requests.ts';

/**
 * Tells the agent that asked for a secret how its request ended, once the user answers a card the agent no longer waits
 * on (`request_secret` returned `{pending: true, id}`): a `[report]` to the Workspace agent for its own tool, else a
 * `[shephrd]` message typed into the requesting Session's pane (`promptPane`: a local pane, or a cloud Session's mirror,
 * which goes into the box). The text is `toolResult` of the outcome, `{saved, name, path}` or `{cancelled, name}`: it
 * never carries the value, which the server never holds beyond writing the file.
 */
export interface NotifyDeps {
  /** A `[report]` into the Workspace's agent. */
  report: (workspaceId: string, text: string) => void;
  /** A message into a Session's pane. */
  prompt: (paneId: string, text: string) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
}

/** A busy or blocked agent refuses a typed message: try again a few times before handing it to the Workspace agent. */
export const RETRY_MS = [5_000, 15_000, 45_000, 120_000];

export function notifyText(req: SecretRequest, out: SecretOutcome): string {
  const r = JSON.stringify(toolResult(out));
  const where = 'saved' in out ? ` Load it from ${out.path}; never print, echo or log it.` : '';
  return `Your request_secret for ${req.name} (request ${req.id}) is answered: ${r}.${where}`;
}

export function secretNotifier(d: NotifyDeps): (req: SecretRequest, out: SecretOutcome) => void {
  const sleep = d.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms).unref()));
  return (req, out) => {
    const text = notifyText(req, out);
    // No pane: the Workspace agent's own tool.
    if (!req.paneId) return d.report(req.workspaceId, text);
    void (async () => {
      for (let i = 0; ; i++) {
        try {
          return await d.prompt(req.paneId!, `[shephrd] ${text}`);
        } catch {
          if (i >= RETRY_MS.length) break;
          await sleep(RETRY_MS[i]!);
        }
      }
      d.report(req.workspaceId, `${req.who} could not be told that its secret request for ${req.name} was answered: ${JSON.stringify(toolResult(out))}. Tell it.`);
    })();
  };
}
