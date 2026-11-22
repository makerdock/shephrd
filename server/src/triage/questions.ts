import type { VerdictName } from '@shephrd/shared';

/**
 * The two typed questions a Status check asks Laya, in more than one phrasing so that accuracy can
 * be measured per phrasing (`eval.ts`). `PHRASING` is the one Status checks use.
 */

/** Laya's choice keys. Underscored words tokenize as plain English. */
export const CHOICE_KEYS = ['progressing', 'needs_you', 'stalled', 'run_done', 'resting'] as const;
export type ChoiceKey = (typeof CHOICE_KEYS)[number];

export const VERDICT_OF: Record<ChoiceKey, VerdictName> = {
  progressing: 'progressing',
  needs_you: 'needs-you',
  stalled: 'stalled',
  run_done: 'run-done',
  resting: 'resting',
};

export interface Phrasing {
  verdict: { type: 'choice'; instructions: string; criteria: Record<ChoiceKey, string> };
  asks: { type: 'noul'; instructions: string; criteria?: { true?: string; false?: string } };
}

export const PHRASINGS = {
  /** The zero-shot baseline from the ticket's first test. */
  a: {
    verdict: {
      type: 'choice',
      instructions: 'What state is this coding-agent orchestrator tab in?',
      criteria: {
        progressing: 'its agents are working and something moved recently',
        needs_you: 'the lead or a spawned agent is blocked, or is waiting on the user',
        stalled: 'a fleet run is active but nothing has moved for 30 minutes or more',
        run_done: 'the tab label shows a terminal tag like [done N/N] or [failed k/N]',
        resting: 'idle, with no active fleet run and nothing pending',
      },
    },
    asks: {
      type: 'noul',
      instructions: "Is the lead agent's last message asking the user a question or for a decision?",
    },
  },
  /** Criteria written against the digest's own fields, so each option names the evidence it needs. */
  b: {
    verdict: {
      type: 'choice',
      instructions: 'Read lead_agent, spawned_agents, fleet_run, last_activity and last_message. Which status fits this tab best?',
      criteria: {
        progressing: 'an agent is working right now, or last_activity is a few minutes ago',
        needs_you: 'an agent is BLOCKED, or last_message ends by asking the user to answer or decide something',
        stalled: 'fleet_run is active, nobody is working, and last_activity is over 30 min ago',
        run_done: 'fleet_run is finished, or last_message says all the work is done and handed over',
        resting: 'fleet_run is none, nobody is working, and last_message asks nothing',
      },
    },
    asks: {
      type: 'noul',
      instructions: 'Does last_message end with a question to the user, or ask the user to choose, approve or decide something?',
    },
  },
  /** Phrasing a's Verdict question, with the "asking you" question given explicit true/false criteria. */
  c: {
    verdict: {
      type: 'choice',
      instructions: 'What state is this coding-agent orchestrator tab in?',
      criteria: {
        progressing: 'its agents are working and something moved recently',
        needs_you: 'the lead or a spawned agent is blocked, or is waiting on the user',
        stalled: 'a fleet run is active but nothing has moved for 30 minutes or more',
        run_done: 'the fleet run is finished',
        resting: 'idle, with no active fleet run and nothing pending',
      },
    },
    asks: {
      type: 'noul',
      instructions: "Does the lead agent's last message wait for the user to answer a question or make a decision?",
      criteria: {
        true: 'it asks the user something, or asks them to pick, approve or confirm, and waits',
        false: 'it only reports what happened, lists links or facts, or offers optional next steps',
      },
    },
  },
} satisfies Record<string, Phrasing>;

export type PhrasingId = keyof typeof PHRASINGS;

/** The phrasing Status checks use (measured in the PR for #6). */
export const PHRASING: PhrasingId = 'a';
