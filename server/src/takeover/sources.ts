import { getPane, readPane, request, sendKeys, sendText } from '../herdr/client.ts';
import { BOX_TOKEN, RUNNER_TOKEN } from '../herdr/model.ts';
import { TMUX_SESSION } from '../cloud/prework.ts';
import type { BoxProvider } from '../cloud/provider.ts';
import { paneActions, hexBytes } from './keys.ts';
import { toScreen, type Screen } from './screen.ts';

/** A Session's terminal: its screen now, and a way to type into it. */
export interface TerminalSource {
  readonly runner: 'local' | 'cloud';
  /** Poll interval: a box costs an exec per read. */
  readonly pollMs: number;
  read(): Promise<Screen>;
  /** Bytes exactly as typed. */
  write(bytes: Buffer): Promise<void>;
}

export class SourceError extends Error {}

/** A local pane through herdr: `pane.read` of what is visible (ANSI when herdr has it), input as keys and text. */
export class HerdrSource implements TerminalSource {
  readonly runner = 'local' as const;
  readonly pollMs = 250;
  private ansi = true;
  private readonly paneId: string;
  constructor(paneId: string) {
    this.paneId = paneId;
  }

  async read(): Promise<Screen> {
    type Read = { read: { text: string; cursor?: { x?: number; y?: number; col?: number; row?: number; visible?: boolean }; cols?: number; rows?: number } };
    const params = (format: boolean) => ({ pane_id: this.paneId, source: 'visible', lines: 200, ...(format ? { format: 'ansi' } : {}) });
    let res: Read;
    try {
      res = await request<Read>('pane.read', params(this.ansi));
    } catch (err) {
      // An older herdr that refuses `format`: plain text from then on.
      if (!this.ansi || (err as { code?: string }).code === 'socket' || (err as { code?: string }).code === 'timeout') throw err;
      this.ansi = false;
      res = await request<Read>('pane.read', params(false));
    }
    const r = res.read;
    const c = r.cursor;
    return toScreen(r.text ?? (await readPane(this.paneId, 60)), { cols: r.cols, rows: r.rows }, c ? { x: c.x ?? c.col, y: c.y ?? c.row, visible: c.visible ?? true } : undefined);
  }

  async write(bytes: Buffer): Promise<void> {
    for (const a of paneActions(bytes)) {
      if ('keys' in a) await sendKeys(this.paneId, a.keys);
      else await sendText(this.paneId, a.text);
    }
  }
}

/** A cloud Session's `tmux` pane in its box, over the provider's exec: `capture-pane -e` and `send-keys -H` (byte-exact). */
export class TmuxSource implements TerminalSource {
  readonly runner = 'cloud' as const;
  readonly pollMs = 700;
  private readonly provider: BoxProvider;
  private readonly box: string;
  constructor(provider: BoxProvider, box: string) {
    this.provider = provider;
    this.box = box;
  }

  private checkedAt = 0;

  /** A read must not wake a paused box (an exec does): the box's state is looked up (never an exec) every 30 s. */
  private async assertRunning() {
    if (Date.now() - this.checkedAt < 30_000) return;
    const box = (await this.provider.list({})).find((b) => b.id === this.box);
    if (box && box.state !== 'running') throw new SourceError(`the box is ${box.state}: resume it to see its terminal`);
    this.checkedAt = Date.now();
  }

  async read(): Promise<Screen> {
    await this.assertRunning();
    const t = `-t ${TMUX_SESSION}`;
    const script = `tmux display-message -p ${t} '#{pane_width} #{pane_height} #{cursor_x} #{cursor_y} #{cursor_flag}' && tmux capture-pane -e -p ${t}`;
    const res = await this.provider.exec(this.box, script, { timeoutMs: 15_000 });
    if (res.code !== 0) throw new SourceError(res.stderr.trim().split('\n').pop() || 'the box has no terminal session');
    const nl = res.stdout.indexOf('\n');
    const [cols, rows, cx, cy, flag] = res.stdout.slice(0, nl).split(' ').map(Number);
    return toScreen(res.stdout.slice(nl + 1), { cols, rows }, { x: cx, y: cy, visible: flag !== 0 });
  }

  async write(bytes: Buffer): Promise<void> {
    // Hex pairs only: nothing the user typed reaches the shell as text.
    const res = await this.provider.exec(this.box, `tmux send-keys -t ${TMUX_SESSION} -H ${hexBytes(bytes).join(' ')}`, { timeoutMs: 15_000 });
    if (res.code !== 0) throw new SourceError(res.stderr.trim().split('\n').pop() || 'typing into the box failed');
  }
}

/** The source for a pane: its box's tmux when it mirrors a cloud Session, else herdr. */
export async function sourceFor(paneId: string, provider: () => BoxProvider): Promise<TerminalSource> {
  const pane = await getPane(paneId);
  const t = pane.tokens ?? {};
  if (t[RUNNER_TOKEN] === 'cloud' && t[BOX_TOKEN]) return new TmuxSource(provider(), t[BOX_TOKEN]);
  return new HerdrSource(paneId);
}
