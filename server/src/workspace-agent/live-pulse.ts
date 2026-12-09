/**
 * Turns a burst of "the chat source has news" pulses into reads: at most one per `ms`, never two at once, and one more
 * right after a read that was still running when a pulse came (so the last words of a reply are never left behind).
 * Keyed, so each Workspace's agent has its own. Used for eve's live chat (routes.ts); the Claude driver's live text has
 * its own timer (live-text.ts, agent.ts).
 */
export function livePulse(read: (key: string) => Promise<void>, ms = 150): (key: string) => void {
  const state = new Map<string, { timer: NodeJS.Timeout | null; running: boolean; again: boolean }>();
  const pulse = (key: string) => {
    const s = state.get(key) ?? { timer: null, running: false, again: false };
    state.set(key, s);
    if (s.running) {
      s.again = true;
      return;
    }
    if (s.timer) return;
    s.timer = setTimeout(async () => {
      s.timer = null;
      s.running = true;
      try {
        await read(key);
      } catch {
        // the next pulse or the 1.5 s poll reads again
      } finally {
        s.running = false;
        if (s.again) {
          s.again = false;
          pulse(key);
        }
      }
    }, ms);
  };
  return pulse;
}
