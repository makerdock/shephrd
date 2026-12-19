/**
 * The NoMac cap decision: the one thing a keyless-over-the-cap box may put in front of the user, and never a key request.
 *
 * A box whose `nomac_key` ask was refused over the daily cap calls `nomac_cap_decision`. Shephrd re-checks that the cap is
 * really reached, then raises ONE decision card (the same chat-decision card a Session's `ask_decision` makes, on the first
 * Workspace): "NoMac is at $X of $Y today; raise to $Y+2 for today?" with "Raise to $Y+2 for today" and "Not today".
 * Ten waiting boxes make one card. A pick of Raise writes today's (UTC) override (`writeNomacCapToday`, which reverts at
 * 00:00 UTC and leaves the Machines page value alone) and then re-grants every box waiting for a key (`regrantWaitingBoxes`).
 *
 * The wiring (`wireNomacCapCard`, from `http/routes.ts`) hands this module the fleet's card raiser and its event stream;
 * tests wire their own. The state is one small file of ids and amounts, never a key.
 */
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import { InstaboxProvider } from './instabox.ts';
import { type GrantDeps, regrantWaitingBoxes } from './nomac-grant.ts';
import { MAX_NOMAC_DAILY_USD, describeNomacReset, liveNomacSpend, nomacWithinCap, readNomacCap, readNomacCapBase, readNomacCredit, writeNomacCapToday, type NomacSpendDeps } from './nomac.ts';
import type { BoxProvider } from './provider.ts';

/** How much "raise" adds to the cap in force now. */
export const CAP_STEP_USD = 2;

export interface CapCardWiring {
  /** The Workspace the card goes on (the first), or null when there is none. */
  workspaceId: () => string | null;
  /** Raise a decision card; returns its request id. */
  raise: (workspaceId: string, body: Record<string, unknown>) => Promise<{ requestId: string; card: string }>;
  /** Whether a request's card is still waiting for an answer. */
  pending: (requestId: string) => boolean;
  provider?: () => BoxProvider;
  /** Test seams (runner, spend, key, clock, task text) handed on to the check and the re-grant. */
  deps?: GrantDeps;
}

let wiring: CapCardWiring | null = null;
export const wireNomacCapCard = (w: CapCardWiring | null) => void (wiring = w);

type State = { requestId: string; usd: number; answered: boolean; declinedDay?: string };
const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10);
const stateFile = () => path.join(config.dataDir, 'nomac-cap-card.json');
const readState = (): State | null => {
  try {
    const v = JSON.parse(fs.readFileSync(stateFile(), 'utf8')) as Partial<State>;
    return typeof v.requestId === 'string' && typeof v.usd === 'number' ? { requestId: v.requestId, usd: v.usd, answered: v.answered === true, ...(typeof v.declinedDay === 'string' ? { declinedDay: v.declinedDay } : {}) } : null;
  } catch {
    return null;
  }
};
const writeState = (s: State) => {
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.writeFileSync(stateFile(), JSON.stringify(s), { mode: 0o600 });
};

const money = (n: number) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;

export type CapDecisionResult = { ok: true; raised: boolean; card: string | null; suggestedUsd: number } | { ok: false; reason: string };

/** `nomac_cap_decision`: raise the cap card unless it is already up. Refuses when today's cap is not what stops the box. */
export function raiseNomacCapDecision(): Promise<CapDecisionResult> {
  // Callers that arrive while one is deciding share its answer, so two keyless boxes asking at once make one card.
  inFlight ??= raiseOnce().finally(() => void (inFlight = null));
  return inFlight;
}
let inFlight: Promise<CapDecisionResult> | null = null;

async function raiseOnce(): Promise<CapDecisionResult> {
  if (!wiring) return { ok: false, reason: 'the cap decision is not available on this server' };
  const now = (wiring.deps?.now ?? Date.now)();
  const spend = wiring.deps?.spend ?? liveNomacSpend;
  // "Not today" holds until 00:00 UTC: no new card for the next keyless box.
  if (readState()?.declinedDay === utcDay(now)) return { ok: false, reason: 'user said not today: the NoMac cap stays as it is until 00:00 UTC. Do not ask again today, and do not ask for the key.' };
  const cap = await nomacWithinCap(wiring.deps?.runner, spend, now);
  if (cap.ok) return { ok: false, reason: "today's NoMac cap is not reached: ask for the key again with nomac_key" };
  if (!/daily cap/.test(cap.reason)) return { ok: false, reason: `${cap.reason} Raising the cap would not help.` };
  const capNow = spend.capUsd() ?? readNomacCap(process.env, now);
  const suggested = Math.min(MAX_NOMAC_DAILY_USD, capNow + CAP_STEP_USD);
  const prev = readState();
  if (prev && !prev.answered && wiring.pending(prev.requestId)) return { ok: true, raised: false, card: `ask:${prev.requestId}`, suggestedUsd: prev.usd };
  const ws = wiring.workspaceId();
  if (!ws) return { ok: false, reason: 'no Workspace to show the card on' };
  const credit = await readNomacCredit(wiring.deps?.runner);
  const spent = await spend.today(credit).catch(() => null);
  const r = await wiring.raise(ws, {
    question: `NoMac is at ${spent == null ? 'the cap' : money(Math.round(spent * 100) / 100)} of ${money(capNow)} today; raise to ${money(suggested)} for today?`,
    headline: `NoMac hit today's ${money(capNow)} cap, so new Swift Sessions have no Mac. Raise it to ${money(suggested)} for today?`,
    context: `Only today (UTC): the cap goes back to ${money(readNomacCapBase())} at ${describeNomacReset(now)}. Raising it also gives the NoMac key to every box waiting for it. No key is needed from you: this server already has it.`,
    choices: [
      { label: `Raise to ${money(suggested)} for today`, reply: `Raise NoMac cap to ${money(suggested)} for today`, recommended: true },
      { label: 'Not today', reply: 'Not today: keep the NoMac cap' },
    ],
  });
  writeState({ requestId: r.requestId, usd: suggested, answered: false });
  console.log(`[cloud] nomac cap card raised: ${r.card}, suggested ${money(suggested)}`);
  return { ok: true, raised: true, card: r.card, suggestedUsd: suggested };
}

/** A fleet `request` event: when our card's "Raise" is picked, raise today's cap and re-grant. Anything else is ignored. */
export async function onNomacCapEvent(requestId: string, chat: { chosen?: string | null; choices?: { key: string; label: string }[] } | undefined): Promise<void> {
  if (!chat?.chosen) return;
  const st = readState();
  if (!st || st.requestId !== requestId || st.answered) return;
  const label = chat.choices?.find((c) => c.key === chat.chosen)?.label ?? '';
  const raise = /^Raise/.test(label);
  writeState({ ...st, answered: true, ...(raise ? {} : { declinedDay: utcDay((wiring?.deps?.now ?? Date.now)()) }) });
  if (!raise) return;
  await raiseNomacCapToday(st.usd);
}

/** Raise today's cap to `usd` and give the key to the boxes waiting for it. Also what a Machines-page raise runs. */
export async function raiseNomacCapToday(usd: number): Promise<{ granted: string[]; refused: string[] }> {
  writeNomacCapToday(usd, (wiring?.deps?.now ?? Date.now)());
  console.log(`[cloud] nomac cap raised for today to ${money(usd)}`);
  return regrantWaitingBoxes(wiring?.provider?.() ?? new InstaboxProvider(), wiring?.deps ?? {});
}
