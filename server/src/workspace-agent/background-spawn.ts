import { errorReason } from './spawn-timing.ts';
import { openWork, workFor, type Work } from './background-work.ts';

/**
 * A `spawn_session` takes from many seconds (a worktree, the brief's enrichment, the agent's launch) to minutes (a box), in
 * the Workspace agent's turn, while every report waits behind it. So the tool answers at once with `{accepted, id}` and the
 * start runs here; how it ended comes back as a `[report]` (the Session, or why nothing started).
 *
 * One start per Workspace and title at a time: the agent that re-calls the tool for a Session still being made gets the
 * same id back instead of a second Session.
 */
export interface SpawnAccepted {
  accepted: true;
  id: string;
  runner: 'cloud' | 'local';
  note: string;
  duplicate?: true;
}

export interface SpawnInput {
  workspaceId: string;
  title: string;
  report: (message: string) => void;
}

// Short: the apps cut a tool result at 600 characters, and then can't read it (transcripts/claude.ts `sessionResult`).
const NOTE = 'Started, not done. Its Session id, branch and request arrive as a [report], or why it failed. Do not call spawn_session again for it.';
const DUPLICATE = 'A Session with this title is already being started, so nothing new was. For different work, use another title.';

const keyOf = (d: Pick<SpawnInput, 'workspaceId' | 'title'>) => `spawn:${d.workspaceId}:${d.title}`;
const runners = new WeakMap<Work, 'cloud' | 'local'>();

const accepted = (work: Work, duplicate = false): SpawnAccepted => ({ accepted: true, id: work.id, runner: runners.get(work) ?? 'local', note: duplicate ? DUPLICATE : NOTE, ...(duplicate ? { duplicate: true as const } : {}) });

function open(d: SpawnInput, runner: 'cloud' | 'local'): Work {
  const work = openWork({ workspaceId: d.workspaceId, kind: 'spawn', key: keyOf(d), what: `Session "${d.title}"`, report: d.report });
  runners.set(work, runner);
  return work;
}

const started = (d: SpawnInput, work: Work, where: string, out: unknown) => work.end(`Session "${d.title}" (${work.id}) started${where}: ${JSON.stringify(out)}`);
const failed = (d: SpawnInput, work: Work, where: string, err: unknown, next: string) =>
  work.end(`Session "${d.title}" (${work.id}) could not start${where}: ${errorReason(err, 400).replace(/\.$/, '')}. Nothing was started; spawn it again${next}.`);

/** A cloud start: `run` is `spawnSession` with `runner: 'cloud'`. */
export function spawnInBackground<T>(d: SpawnInput & { run: () => Promise<T> }): SpawnAccepted {
  const running = workFor(keyOf(d));
  if (running) return accepted(running, true);
  const work = open(d, 'cloud');
  void (async () => d.run())().then(
    (out) => started(d, work, ' in a cloud box', out),
    (err) => failed(d, work, ' in a cloud box', err, ', or with runner: local and localReason: instabox-unavailable'),
  );
  return accepted(work);
}

/**
 * A local start goes through the local-agent limit and the load guard first, and the model must be told now when it is
 * queued. Both decide before they call the start, so this answers with whichever comes first: the start beginning
 * (`accepted`, the rest in the background) or what `admit` says (queued, or a box taken instead).
 *
 * `admit` gets the start to hand on; `run` is the real one. A launch that was queued starts later through the same
 * function: by then it has been answered, and the queue reports it.
 */
export async function admitInBackground<T, Q>(d: SpawnInput & { run: () => Promise<T>; admit: (start: () => Promise<T>) => Promise<Q> }): Promise<SpawnAccepted | Q> {
  const running = workFor(keyOf(d));
  if (running) return accepted(running, true);
  let answered = false;
  let work: Work | null = null;
  let begun!: (w: Work) => void;
  const beginning = new Promise<Work>((r) => (begun = r));
  const admission = d.admit(async () => {
    if (!answered && !work) begun((work = open(d, 'local')));
    if (!work) return d.run();
    const mine = work;
    try {
      const out = await d.run();
      started(d, mine, '', out);
      return out;
    } catch (err) {
      failed(d, mine, '', err, ' once that is fixed');
      throw err;
    }
  });
  // Reported above once the start has begun; until then the race below hears it.
  admission.catch(() => {});
  const first = await Promise.race([beginning.then((w) => ({ work: w })), admission.then((out) => ({ out }))]);
  answered = true;
  return 'work' in first ? accepted(first.work) : first.out;
}
