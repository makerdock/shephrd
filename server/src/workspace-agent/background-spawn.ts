import { randomUUID } from 'node:crypto';

/**
 * A cloud `spawn_session` makes a box (and enriches the brief) before it can answer: minutes, in the Workspace agent's turn,
 * while every report waits behind it. So the tool answers at once with `{accepted, id}` and the start runs here; how it ended
 * comes back as a `[report]` (the Session, or why nothing started).
 *
 * One start per `key` at a time: the agent that re-calls the tool for a Session still being made gets the same id back
 * instead of a second box.
 */
const inFlight = new Map<string, string>();

export interface BackgroundSpawnDeps<T> {
  /** Same Workspace + title = the same start. */
  key: string;
  title: string;
  /** The real start (`spawnSession` with `runner: 'cloud'`). */
  run: () => Promise<T>;
  report: (message: string) => void;
}

export function spawnInBackground<T>(d: BackgroundSpawnDeps<T>): { accepted: true; id: string; runner: 'cloud'; note: string; duplicate?: true } {
  const note = 'The box is being made in the background. Its Session id, branch and PR arrive as a [report], or why it failed; do not call spawn_session again for it.';
  const running = inFlight.get(d.key);
  if (running) return { accepted: true, id: running, runner: 'cloud', note, duplicate: true };
  const id = `spawn_${randomUUID().slice(0, 8)}`;
  inFlight.set(d.key, id);
  const say = (m: string) => {
    try {
      d.report(m);
    } catch (e) {
      console.error('[spawn_session] report failed:', (e as Error).message);
    }
  };
  void (async () => {
    try {
      const out = await d.run();
      say(`Session "${d.title}" (${id}) started in a cloud box: ${JSON.stringify(out)}`);
    } catch (err) {
      say(`Session "${d.title}" (${id}) could not start in a cloud box: ${(err as Error).message}. Nothing was started; spawn it again, or with runner: local.`);
    } finally {
      inFlight.delete(d.key);
    }
  })();
  return { accepted: true, id, runner: 'cloud', note };
}
