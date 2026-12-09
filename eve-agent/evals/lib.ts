import type { EveEvalContext } from 'eve/evals';
import { NOW } from './fixtures.ts';

/**
 * A new session for one fixture case (fixtures.ts): the case id is the Workspace the agent runs for, which is how the
 * eval host knows which fixed tool results to answer with (agent/channels/eve.ts reads `X-Shephrd-Workspace`).
 */
export async function openCase(t: EveEvalContext, caseId: string) {
  const headers = { 'x-shephrd-workspace': caseId };
  const session = await t.session({ headers });
  // Every request carries it: eve records the principal of whichever call opens the session.
  return { send: (message: string) => session.send(message, { headers }) };
}

/**
 * One user turn as the Workspace agent receives it: the per-turn `<shephrd-context>` block the server prepends
 * (server/src/workspace-agent/turn-context.ts), then the message.
 */
export function turn(context: string[], message: string): string {
  return [`<shephrd-context now="${NOW}">`, ...context, '</shephrd-context>', '', message].join('\n');
}
