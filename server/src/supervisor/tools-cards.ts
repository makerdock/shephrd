import { z } from 'zod';
import { SUPERVISOR_ID, SUPERVISOR_PANE_ID } from '@shephrd/shared';
import { recordAnswer, recordDecision } from '../workspace-agent/chat-ask.ts';
import { def, text, type OrchestratorToolDef } from '../workspace-agent/orchestrator-tools.ts';
import type { SupervisorToolBuilder, SupervisorToolContext } from './tools.ts';

/**
 * The Supervisor's Needs-you tools (T9, #266): `ask_decision` and `answer_question`, the Workspace agent's own helpers
 * (chat-ask.ts) under the pseudo-workspace `supervisor`. Their cards are the "Supervisor" group in the Mac dock and the
 * phone deck. The user's pick comes back as a chat message to the Supervisor, `Re: <question> (approval ask:<id>) — <choice>`
 * (supervisor/routes.ts resolves the card as it arrives), never through a Workspace agent. They only add cards to the user's
 * own list, so they run in every mode but `off`; there is no tool to resolve a card.
 */

const refs = z.array(z.object({ kind: z.enum(['pr', 'session', 'artifact', 'link']), label: z.string(), url: z.string().optional(), id: z.string().optional() })).optional();

export const cardTools: SupervisorToolBuilder = (ctx: SupervisorToolContext): OrchestratorToolDef[] => {
  const guard = async (run: () => Promise<unknown>) => {
    if (ctx.mode() === 'off') return text('The Supervisor is switched off; no card was added.');
    try {
      return text(JSON.stringify(await run()));
    } catch (err) {
      return text((err as Error).message);
    }
  };
  return [
    def(
      'ask_decision',
      'Put a decision you need from the user on a "Needs you" card under "Supervisor" ("Clone makerdock/foo and start it?", "Which of these two repos?"), with quick-reply buttons when the choices are clear. Call it whenever your reply asks the user to decide something, in the same turn. The button sends its `reply` (or label) to you as a chat message tagged with the card (`Re: <question> (approval ask:<id>) — <choice>`); act on it then. The same question asked again updates its open card in place; `list_open_cards` shows what is open; pass `updates` / `supersedes` to choose yourself.',
      {
        question: z.string().describe('What to decide, in a line: "Clone makerdock/foo?"'),
        context: z.string().optional().describe('One or two lines the user needs to decide.'),
        headline: z.string().optional().describe('The card headline: one or two short sentences (≤ 140 chars) a busy person can act on.'),
        choices: z
          .array(
            z.object({
              label: z.string().describe('Button text, 1–3 words.'),
              reply: z.string().optional().describe('What the button sends you, when the label alone is ambiguous.'),
              description: z.string().optional().describe('One line; for the recommended choice, why.'),
              recommended: z.boolean().optional().describe('Your pick (one at most); shown first.'),
            }),
          )
          .max(4)
          .optional()
          .describe('2–4 options, the recommended one first. Leave it out when the answer is open-ended.'),
        refs,
        updates: z.string().optional().describe('An open decision card (`ask:req_…`) to update in place instead of adding one.'),
        supersedes: z.array(z.string()).optional().describe('Open cards this one covers: dismissed as "superseded by" this card.'),
      },
      (a) => guard(() => recordDecision(ctx.fleet, SUPERVISOR_ID, a, SUPERVISOR_PANE_ID)),
    ),
    def(
      'answer_question',
      'Track a question the user asked you that you answered with facts across Workspaces ("which Workspaces are blocked?"), so the answer shows on a "Needs you" card under "Supervisor" instead of scrolling away in chat. Once per answered question, in the same turn as your reply. Not for small talk or reports of what you just did.',
      {
        question: z.string().describe("The user's question, in a line, in their words."),
        answer: z.string().describe('The answer in 1–4 plain sentences: the card summary.'),
        refs,
      },
      (a) => guard(() => recordAnswer(ctx.fleet, SUPERVISOR_ID, a, SUPERVISOR_PANE_ID)),
    ),
  ];
};

