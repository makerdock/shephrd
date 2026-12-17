/**
 * Replays an orchestrator's transcript through the report router's rules (src/workspace-agent/report-router.ts). It only
 * reads the file and prints; it calls no model.
 *
 *   node scripts/backtest-report-router.ts <transcript.jsonl> [--quiet]
 *
 * Each `[report]` turn is split into its facts and labelled "acted" when the model called any tool before the next turn.
 * Then: the turns the rules would not have started, every acted one among them (a **false digest**, with its facts and
 * the calls, to be judged by hand), and what replacing the fixed 45 s batch saves. `--quiet` leaves the texts out.
 *
 * What a transcript can't tell is simulated, and printed as such: only a batch's delivery is recorded, not when each of its
 * facts came in (the first one exactly 45 s before; the others are drawn evenly over the window, with a fixed seed).
 */
import fs from 'node:fs';
import readline from 'node:readline';
import { DIGEST_MAX, DIGEST_MS, kindOfText, routeOf, WINDOW_MS, type Route } from '../src/workspace-agent/report-router.ts';

/** The fixed batch this router replaced (reports.ts until then). */
const OLD_BATCH_MS = 45_000;
const ROUNDS = 200;

export interface Fact {
  text: string;
  /** `own`: an agent's report, a routine, a decision: always wakes. */
  route: Route | 'own';
  kind: string;
}
export interface Turn {
  at: number;
  end: number;
  report: boolean;
  /** One entry per message the turn was started with: the SDK joins those that waited together. */
  messages: Fact[][];
  tools: string[];
}

const TAGGED = /\n(?=\[(?:report|reminder|from the Supervisor|prodwatch)\] )/;

/** The facts of one `[report]` message. A quoted reply can hold list items of its own: only a line that reads as a fact starts one. */
export function factsOf(message: string): Fact[] {
  const body = message.replace(/^\[report\] /, '');
  const batch = body.match(/^\d+ updates:\n- /);
  const texts: string[] = [];
  for (const part of batch ? body.slice(batch[0].length).split('\n- ') : [body]) {
    if (texts.length && !/^(?:(?:Session|Project) )?"[^"\n]+" |^New (?:Session|tab) opened: |^(?:A|The) .*\bworker |^Worker \S+ of |^The (?:cloud box|mirror tab) of /.test(part)) texts[texts.length - 1] += `\n- ${part}`;
    else texts.push(part);
  }
  return texts.map((text) => {
    const kind = kindOfText(text.trim());
    return { text: text.trim(), route: kind ? routeOf(kind) : 'own', kind: kind ?? 'own' };
  });
}

interface Line {
  type?: string;
  timestamp?: string;
  isSidechain?: boolean;
  isMeta?: boolean;
  message?: { content?: string | { type: string; text?: string; name?: string; input?: unknown }[] };
}

export function readTurns(lines: Iterable<Line>): Turn[] {
  const turns: Turn[] = [];
  // Workers started and not gone, per Session label: the server sees its last one go, a transcript has to count.
  const workers = new Map<string, Set<string>>();
  for (const o of lines) {
    if (o.isSidechain || o.isMeta || !o.message) continue;
    const at = Date.parse(o.timestamp ?? '');
    const content = o.message.content ?? '';
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content, name: undefined, input: undefined }] : content;
    if (o.type === 'user') {
      if (blocks.some((b) => b.type === 'tool_result')) continue;
      const messages = blocks.filter((b) => b.type === 'text').map((b) => b.text ?? '').join('\n').split(TAGGED);
      turns.push({ at, end: at, report: messages.every((m) => m.startsWith('[report] ')), messages: messages.map((m) => (m.startsWith('[report] ') ? factsOf(m) : [{ text: m, route: 'own', kind: 'own' }])), tools: [] });
      const facts = turns.at(-1)!.messages.flat();
      const closed = new Set(facts.filter((f) => f.kind === 'session-closed').map((f) => f.text.match(/\[(\w+:\w+)\]/)?.[1]));
      for (const f of facts) {
        if (f.kind === 'box-deleted' && closed.has(f.text.match(/\[(\w+:\w+)\]/)?.[1])) Object.assign(f, { kind: 'box-closed', route: routeOf('box-closed') });
        const m = f.text.match(/\b[Ww]orker (\S+) .*?of Session "([^"]+)"/s);
        if (!m || (f.kind !== 'worker-started' && f.kind !== 'worker-gone')) continue;
        const live = workers.get(m[2]!) ?? new Set();
        workers.set(m[2]!, live);
        if (f.kind === 'worker-started') live.add(m[1]!);
        else if (live.delete(m[1]!) && !live.size) Object.assign(f, { kind: 'workers-gone', route: routeOf('workers-gone') });
      }
    } else if (o.type === 'assistant' && turns.length) {
      const t = turns.at(-1)!;
      t.end = Math.max(t.end, at);
      for (const b of blocks) if (b.type === 'tool_use') t.tools.push(`${b.name} ${JSON.stringify(b.input ?? {}).slice(0, 160)}`);
    }
  }
  return turns;
}

/** The turns no message of which wakes the model. */
export const digested = (t: Turn): boolean => t.report && t.messages.flat().every((f) => f.route === 'routine');

/** Digests that would have been reported by themselves: no other turn took them within `DIGEST_MS`, or too many waited. */
export function flushes(turns: Turn[]): number {
  let n = 0;
  let held: number[] = [];
  for (const t of turns) {
    if (held.length && t.at - held[0]! >= DIGEST_MS) {
      n++;
      held = [];
    }
    if (!digested(t)) held = [];
    else {
      held.push(...t.messages.flat().map(() => t.at));
      if (held.length >= DIGEST_MAX) {
        n++;
        held = [];
      }
    }
  }
  return n + (held.length ? 1 : 0);
}

/** A small seeded generator (mulberry32), so a run repeats. */
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/**
 * Simulated: one old batch's waking facts drawn over its 45 s, then delivered with the new windows. Reports that come while
 * the model is on the previous one (`turnMs`) join into the next turn, as the SDK does. Returns the turns it would
 * take and each fact's waiting time before delivery, old and new.
 */
function redeliver(facts: Fact[], turnMs: number, rnd: () => number) {
  const came = facts.map((f, i) => ({ f, at: i === 0 ? 0 : rnd() * OLD_BATCH_MS })).sort((a, b) => a.at - b.at);
  const waits: { route: Route; old: number; now: number }[] = [];
  const sent: number[] = [];
  const pending: typeof came = [];
  let due = Infinity;
  const flush = () => {
    for (const p of pending.splice(0)) waits.push({ route: p.f.route as Route, old: OLD_BATCH_MS - p.at, now: due - p.at });
    sent.push(due);
    due = Infinity;
  };
  for (const c of came) {
    if (c.at > due) flush();
    pending.push(c);
    due = Math.min(due, c.at + WINDOW_MS[c.f.route as keyof typeof WINDOW_MS]);
  }
  flush();
  let turns = 0;
  let free = -Infinity;
  for (const at of sent) {
    if (at <= free - turnMs) continue; // joined the turn that is still to start
    turns++;
    free = Math.max(free, at) + turnMs;
  }
  return { turns, waits };
}

const median = (ns: number[]) => [...ns].sort((a, b) => a - b)[Math.floor(ns.length / 2)] ?? 0;
const sum = (ns: number[]) => ns.reduce((a, b) => a + b, 0);
const s = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

async function main() {
  const file = process.argv[2];
  const quiet = process.argv.includes('--quiet');
  if (!file || file.startsWith('--')) {
    console.error('usage: backtest-report-router.ts <transcript.jsonl> [--quiet]');
    process.exit(64);
  }
  const lines: Line[] = [];
  for await (const l of readline.createInterface({ input: fs.createReadStream(file) })) {
    try {
      lines.push(JSON.parse(l) as Line);
    } catch {
      // the line being written
    }
  }
  const turns = readTurns(lines);
  const reports = turns.filter((t) => t.report);
  const acted = reports.filter((t) => t.tools.length);
  const out = reports.filter(digested);
  const wrong = out.filter((t) => t.tools.length);
  const back = flushes(turns);
  const turnMs = median(reports.filter((t) => !t.tools.length).map((t) => t.end - t.at));

  console.log(`turns: ${turns.length}, of them [report] turns: ${reports.length} (${acted.length} acted, ${reports.length - acted.length} only wrote text)`);
  console.log('\nfacts by kind (facts / in acted turns / alone in a turn / of those acted):');
  const kinds = new Map<string, number[]>();
  for (const t of reports) {
    const facts = t.messages.flat();
    for (const f of facts) {
      const k = kinds.get(f.kind) ?? [0, 0, 0, 0];
      kinds.set(f.kind, k);
      k[0]!++;
      if (t.tools.length) k[1]!++;
      if (facts.length === 1) k[2]!++;
      if (facts.length === 1 && t.tools.length) k[3]!++;
    }
  }
  for (const [k, n] of [...kinds].sort((a, b) => b[1][0]! - a[1][0]!)) console.log(`  ${k.padEnd(15)} ${k === 'own' ? 'wakes ' : routeOf(k as never).padEnd(7)} ${n.join(' / ')}`);

  console.log(`\nturns avoided: ${out.length} of ${reports.length} (${((100 * out.length) / reports.length).toFixed(1)} %), ${s(sum(out.map((t) => t.end - t.at)))} of the orchestrator's time`);
  console.log(`less digests reported by themselves after ${DIGEST_MS / 60_000} min: ${back}, so net ${out.length - back}`);
  console.log(`false digests (avoided, but the model had called a tool): ${wrong.length}`);
  if (!quiet)
    for (const t of wrong) {
      const next = turns.find((x) => x.at > t.at && !digested(x));
      console.log(`\n  ${new Date(t.at).toISOString()}  (next turn that takes it: ${next ? `${s(next.at - t.at)} later` : 'none'})`);
      for (const f of t.messages.flat()) console.log(`    fact [${f.kind}] ${f.text.slice(0, 300).replace(/\n/g, ' ')}`);
      for (const c of t.tools) console.log(`    call ${c.replace(/\n/g, ' ')}`);
    }

  // The wait: every batch of reports.ts facts with at least one that wakes.
  const batches = reports.flatMap((t) => t.messages).map((m) => m.filter((f) => f.route !== 'own' && f.route !== 'routine')).filter((m) => m.length);
  const first = (r: Route) => batches.filter((b) => b.some((f) => f.route === r)).length;
  const rnd = random(1);
  const rounds = Array.from({ length: ROUNDS }, () => batches.map((b) => redeliver(b, turnMs, rnd)));
  const waits = rounds.flat().flatMap((r) => r.waits);
  console.log(`\nwaking batches: ${batches.length} (${first('urgent')} with an urgent fact), ${sum(batches.map((b) => b.length))} waking facts`);
  console.log(`first fact of a batch: waited ${s(OLD_BATCH_MS)}; now at most ${s(WINDOW_MS.urgent)} (urgent), ${s(WINDOW_MS.normal)} (normal) or ${s(WINDOW_MS.late)} (late)`);
  for (const r of ['urgent', 'normal', 'late'] as const) {
    const w = waits.filter((x) => x.route === r);
    if (w.length) console.log(`SIMULATED ${r} facts (${w.length / ROUNDS}): median wait ${s(median(w.map((x) => x.old)))} -> ${s(median(w.map((x) => x.now)))}, total ${s(sum(w.map((x) => x.old)) / ROUNDS)} -> ${s(sum(w.map((x) => x.now)) / ROUNDS)}`);
  }
  const extra = sum(rounds.flat().map((r) => r.turns)) / ROUNDS - batches.length;
  console.log(`SIMULATED extra turns from the shorter windows: ${extra.toFixed(1)} (a ${s(turnMs)} turn, reports that wait together joined); net turns avoided ${(out.length - back - extra).toFixed(1)}`);
}

if (import.meta.main) await main();
