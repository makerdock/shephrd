import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import { redact } from './secrets.ts';

/**
 * The last screen a cloud Session's mirror pane showed while it was attached, kept per box (`<dataDir>/cloud/<box>/
 * last-screen.json`) so it survives a restart. A cloud Session has no transcript on this machine, only that screen
 * (the box's tmux, Claude Code's own TUI), so when the link drops (`cloud/reattach.ts`) this is what the tab can still
 * show: read-only, redacted, marked stale by the Session's link. Nothing here is ever typed anywhere.
 */
export interface LastScreen {
  text: string;
  /** When the screen was read (ms epoch). */
  at: number;
}

/** The most lines and bytes kept: a screen is a window, not a log. */
const MAX_LINES = 120;
const MAX_BYTES = 40_000;

export const trimScreen = (text: string): string => {
  const lines = text.split('\n').map((l) => l.trimEnd());
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  return redact(lines.slice(-MAX_LINES).join('\n')).slice(-MAX_BYTES);
};

export class LastScreens {
  private readonly mem = new Map<string, LastScreen>();
  private readonly root: () => string;

  constructor(root: () => string = () => path.join(config.dataDir, 'cloud')) {
    this.root = root;
  }

  private file(boxId: string) {
    return path.join(this.root(), boxId.replace(/[^A-Za-z0-9._-]/g, '_'), 'last-screen.json');
  }

  /** Keep `text` as the box's last screen; a blank or unchanged screen changes nothing. */
  note(boxId: string, text: string, at: number) {
    const clean = trimScreen(text);
    if (!clean.trim() || this.get(boxId)?.text === clean) return;
    const entry = { text: clean, at };
    this.mem.set(boxId, entry);
    try {
      const f = this.file(boxId);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(`${f}.tmp`, JSON.stringify(entry));
      fs.renameSync(`${f}.tmp`, f);
    } catch (err) {
      console.error('[cloud] last screen not saved:', redact((err as Error).message));
    }
  }

  get(boxId: string): LastScreen | null {
    const hit = this.mem.get(boxId);
    if (hit) return hit;
    try {
      const j = JSON.parse(fs.readFileSync(this.file(boxId), 'utf8')) as Partial<LastScreen>;
      if (typeof j.text !== 'string' || typeof j.at !== 'number') return null;
      const entry = { text: j.text, at: j.at };
      this.mem.set(boxId, entry);
      return entry;
    } catch {
      return null;
    }
  }

  /** The box is gone for good: forget its screen. */
  forget(boxId: string) {
    this.mem.delete(boxId);
    fs.rmSync(path.dirname(this.file(boxId)), { recursive: true, force: true });
  }
}
