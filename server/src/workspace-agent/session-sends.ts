import type { PromptDelivery } from '../herdr/client.ts';
import { HerdrError } from '../herdr/client.ts';
import { openWork, workFor, type Work } from './background-work.ts';

/**
 * Messages the Workspace agent sent to a Session and that are still being delivered. `send_to_session` answers once a
 * message is in here; delivering it (waiting out a launch, typing, proof that the agent took it) goes on behind it.
 *
 * - **One at a time per Session, in order.** A message starts only when the one before it has been delivered, so two
 *   never swap or interleave. When one fails, the ones behind it are not sent either: they were written to follow it.
 * - **Success is silent.** A failure, or a message typed but not seen picked up, is one `[report]` naming the Session and
 *   quoting the messages. A restart in between: `background-work.ts`.
 * - The same text to the same Session while it is still waiting is the same message: not sent twice.
 * - A close counts them (`pendingSends`): `close_session` and auto-close refuse while there are any; a close from the app
 *   goes ahead and what was not sent yet is reported (`sessions.ts sendInBackground`).
 */

/** Every delivery has time limits of its own, far under this. It only keeps one that hangs from holding the rest for good. */
export const DELIVERY_LIMIT_MS = 5 * 60_000;

/** Failures after which the message may still be there: herdr or the box didn't say, or the agent wasn't seen taking it. */
const MAY_HAVE_LANDED = new Set(['prompt_uncertain', 'box_unconfirmed', 'box_unreachable', 'box_error', 'timeout', 'closed']);
/** herdr was never reached, so nothing was typed. Any other socket error can come after the request went out. */
const NEVER_CONNECTED = new Set(['ENOENT', 'ECONNREFUSED', 'EACCES', 'EAGAIN']);
const mayHaveLanded = (err: Partial<HerdrError>) => MAY_HAVE_LANDED.has(err.code ?? '') || (err.code === 'socket' && !NEVER_CONNECTED.has(err.errno ?? ''));

export interface Send {
  workspaceId: string;
  sessionId: string;
  sessionName: string;
  prompt: string;
  requestId: string | null;
  /** Waited for before `deliver`; nothing is typed while it runs. */
  before?: () => Promise<void>;
  deliver: () => Promise<PromptDelivery>;
  /** The ledger, once it is known: the Session has it (or may have it), or it surely doesn't. */
  settled: (arrived: boolean) => void;
  report: (message: string) => void;
  limitMs?: number;
}

interface Item extends Send {
  work: Work;
}

const lanes = new Map<string, Item[]>();
/** Deliveries that outlived their limit, by Session. They may still type: the next message waits for them. */
const overdue = new Map<string, Promise<unknown>>();

const keyOf = (sessionId: string, prompt: string) => `send:${sessionId}:${prompt}`;
/** The message still waiting or being delivered with this very text, if any. */
export const pendingSend = (sessionId: string, prompt: string): { id: string; requestId: string | null } | null => {
  const w = workFor(keyOf(sessionId, prompt));
  return w ? { id: w.id, requestId: w.ref } : null;
};

/** How many messages to this Session are not delivered yet. */
export const pendingSends = (sessionId: string): number => lanes.get(sessionId)?.length ?? 0;

export const quote = (prompt: string) => {
  const s = prompt.replace(/\s+/g, ' ').trim();
  return `"${s.length > 160 ? `${s.slice(0, 160)}…` : s}"`;
};

/** Queue a message. Returns before anything is delivered; `ahead` is how many go first. */
export function queueSend(s: Send): { id: string; ahead: number } {
  const work = openWork({
    workspaceId: s.workspaceId,
    kind: 'send',
    key: keyOf(s.sessionId, s.prompt),
    what: `Your message to "${s.sessionName}" [${s.sessionId}], ${quote(s.prompt)}`,
    ref: s.requestId,
    running: false,
    report: s.report,
  });
  const item: Item = { ...s, work };
  const lane = lanes.get(s.sessionId);
  if (lane) {
    lane.push(item);
    return { id: work.id, ahead: lane.length - 1 };
  }
  const fresh = [item];
  lanes.set(s.sessionId, fresh);
  void drain(s.sessionId, fresh);
  return { id: work.id, ahead: 0 };
}

async function drain(sessionId: string, lane: Item[]) {
  // Not in the caller's turn of the event loop: the tool answers first.
  await new Promise((r) => setImmediate(r));
  while (lane.length) {
    const it = lane[0]!;
    it.work.running();
    let delivery: PromptDelivery;
    try {
      delivery = await within(sessionId, it);
    } catch (err) {
      const held = lane.splice(0).slice(1);
      lanes.delete(sessionId);
      failed(it, held, err as Error);
      return;
    }
    lane.shift();
    settle(it, true);
    it.work.end(
      delivery === 'unconfirmed'
        ? `${it.work.what} was typed, but its agent hasn't been seen picking it up. Don't send it again before you have looked (read_session).`
        : null,
    );
  }
  lanes.delete(sessionId);
}

function failed(it: Item, held: Item[], err: Error) {
  const maybe = mayHaveLanded(err as HerdrError);
  settle(it, maybe);
  for (const h of held) settle(h, false);
  const rest = held.length ? ` ${held.length === 1 ? 'The message' : `The ${held.length} messages`} after it ${held.length === 1 ? 'was' : 'were'} not sent either: ${held.map((h) => quote(h.prompt)).join(', ')}.` : '';
  it.work.end(
    `${it.work.what} ${maybe ? 'may not have arrived' : 'was not delivered'}: ${err.message.replace(/\.$/, '')}.${rest} ${maybe ? "Check with read_session before you send it again: it may be there." : 'Nothing retries it: send it again if it still matters.'}`,
  );
  for (const h of held) h.work.end();
}

function settle(it: Item, arrived: boolean) {
  try {
    it.settled(arrived);
  } catch (err) {
    console.error(`[send_to_session] ledger of ${it.work.id}:`, (err as Error).message);
  }
}

/** Deliver `it` within its limit. Given up on before it began, it never begins: the report says it was not sent. */
async function within(sessionId: string, it: Item): Promise<PromptDelivery> {
  const ms = it.limitMs ?? DELIVERY_LIMIT_MS;
  let typing: Promise<PromptDelivery> | null = null;
  let expired = false;
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, no) => {
    timer = setTimeout(() => {
      expired = true;
      if (typing) {
        const late = typing.catch(() => {}).finally(() => overdue.get(sessionId) === late && overdue.delete(sessionId));
        overdue.set(sessionId, late);
      }
      const s = Math.round(ms / 1000);
      no(typing ? new HerdrError('prompt_uncertain', `the delivery did not finish in ${s} s`) : new HerdrError('send_expired', `what it waited for did not end in ${s} s`));
    }, ms);
    timer.unref();
  });
  const run = async () => {
    await overdue.get(sessionId);
    await it.before?.();
    if (expired) throw new HerdrError('send_expired', 'given up on');
    return (typing = it.deliver());
  };
  try {
    return await Promise.race([run(), limit]);
  } finally {
    clearTimeout(timer);
  }
}
