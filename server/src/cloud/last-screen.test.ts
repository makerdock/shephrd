import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { CloudLink } from '@shephrd/shared';
import { Fleet } from '../fleet.ts';
import type { PaneProcessInfo } from '../herdr/client.ts';
import { LastScreens, trimScreen } from './last-screen.ts';
import { FakeProvider } from './provider.ts';
import { MirrorReattach } from './reattach.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'last-screen-'));

test('the last screen is kept per box, redacted, trimmed, and survives a restart', () => {
  const root = tmp();
  const a = new LastScreens(() => root);
  assert.equal(a.get('box-1'), null);
  const long = Array.from({ length: 300 }, (_, i) => `line ${i}`).join('\n');
  a.note('box-1', `${long}\n\n\n`, 1000);
  const kept = a.get('box-1')!;
  assert.equal(kept.at, 1000);
  assert.equal(kept.text.split('\n').length, 120);
  assert.ok(kept.text.endsWith('line 299'));
  // A blank or unchanged screen changes nothing, and the time stays the first one for the same text.
  a.note('box-1', '   \n', 2000);
  a.note('box-1', long, 3000);
  assert.equal(a.get('box-1')!.at, 1000);
  // A new process reads it back from disk.
  assert.equal(new LastScreens(() => root).get('box-1')!.text, kept.text);
  a.forget('box-1');
  assert.equal(new LastScreens(() => root).get('box-1'), null);
  // No path escapes through a box id.
  a.note('../../evil', 'x', 1);
  assert.ok(fs.existsSync(path.join(root, '.._.._evil', 'last-screen.json')));
  assert.equal(trimScreen('a  \nb   \n\n'), 'a\nb');
});

test('a dropped cloud Session serves its cached screen as terminal content, read-only', async () => {
  const fleet = Object.create(Fleet.prototype) as Fleet;
  let link: CloudLink | null = null;
  fleet.cloudLink = () => link;
  fleet.cloudLastScreen = () => ({ text: '● I pushed the branch.\n  PR #12 is open', at: 1 });
  link = { state: 'detached', detail: 'x', canReconnect: true, since: 5 };
  assert.deepEqual(await fleet.content('w1:p1'), { mode: 'terminal', text: '● I pushed the branch.\n  PR #12 is open' });
  fleet.cloudLastScreen = () => null;
  assert.deepEqual(await fleet.content('w1:p1'), { mode: 'terminal', text: '', offline: true });
  link = { state: 'paused', detail: 'x', canReconnect: false, since: 5 };
  assert.deepEqual(await fleet.content('w1:p1'), { mode: 'terminal', text: '', offline: true });
});

test('the reattach watcher hands an attached pane screen to onScreen, never a dropped one', async () => {
  const BOX = 'box-1';
  const PANE = 'w1:p9';
  const SH = 68100;
  const shell: PaneProcessInfo = { pane_id: PANE, shell_pid: SH, foreground_process_group_id: SH, foreground_processes: [{ pid: SH, name: 'zsh', argv0: 'zsh', cmdline: '-zsh' }] };
  const ssh: PaneProcessInfo = { pane_id: PANE, shell_pid: SH, foreground_process_group_id: 9, foreground_processes: [{ pid: 9, name: 'ssh', argv0: 'ssh', cmdline: `ssh ${BOX}@ssh.instabox.sh -t tmux` }] };
  const p = new FakeProvider();
  p.boxes.set(BOX, { id: BOX, name: 'x', state: 'running', meta: { shephrd: '1' } });
  let info = ssh;
  let screen = 'Claude: all done, PR is open';
  let now = 0;
  const seen: string[] = [];
  const w = new MirrorReattach({
    herdr: { processInfo: async () => info, readScreen: async () => screen, sendText: async () => {}, sendKeys: async () => {} },
    provider: p,
    panes: () => [{ paneId: PANE, boxId: BOX }],
    attachLine: () => 'attach',
    onScreen: (_b, t) => void seen.push(t),
    now: () => now,
  });
  await w.tick();
  assert.deepEqual(seen, ['Claude: all done, PR is open']);
  // Inside the window nothing more is read; after it, the changed screen is.
  now += 5000;
  screen = 'Claude: still going';
  await w.tick();
  assert.equal(seen.length, 1);
  now += 20_000;
  await w.tick();
  assert.deepEqual(seen.at(-1), 'Claude: still going');
  // Dropped: the pane now shows the Mac's shell, which must never become the cached screen.
  info = shell;
  screen = 'Connection to ssh.instabox.sh closed.\n(main) shephrd ✖';
  now += 60_000;
  await w.tick();
  now += 60_000;
  await w.tick();
  assert.equal(seen.length, 2);
});

test('input for a detached cloud tab reconnects it first, waits for the link, and never goes on when it cannot', async () => {
  const { reconnectBeforeInput } = await import('./session.ts');
  type L = ReturnType<MirrorReattach['link']>;
  const mk = (initial: L, onReconnect: () => void | Promise<void>) => {
    let link = initial;
    const calls: string[] = [];
    return {
      calls,
      set: (l: L) => (link = l),
      w: {
        link: () => link,
        reconnect: async () => {
          calls.push('reconnect');
          await onReconnect();
          return { ok: true as const, already: false };
        },
      },
    };
  };
  const detached = { state: 'detached', detail: 'x', canReconnect: true, since: 1 } as const;
  // Attached (no link): nothing to do.
  assert.equal(await reconnectBeforeInput('p', 0, mk(null, () => {}).w), true);
  // Detached: reconnect once; the link clears while it waits.
  const a = mk(detached, () => {});
  setTimeout(() => a.set(null), 50);
  assert.equal(await reconnectBeforeInput('p', 2000, a.w), true);
  assert.deepEqual(a.calls, ['reconnect']);
  // Without a wait it kicks the reconnect off and says the tab isn't back yet.
  const b = mk(detached, () => {});
  assert.equal(await reconnectBeforeInput('p', 0, b.w), false);
  assert.deepEqual(b.calls, ['reconnect']);
  // Refused (paused box, busy tab): false, input must not follow.
  const c = mk(detached, () => Promise.reject(new Error('paused')));
  assert.equal(await reconnectBeforeInput('p', 0, c.w), false);
  // Paused or deleted: no reconnect attempt at all.
  const d = mk({ state: 'paused', detail: 'x', canReconnect: false, since: 1 }, () => {});
  assert.equal(await reconnectBeforeInput('p', 0, d.w), false);
  assert.deepEqual(d.calls, []);
  // Already reconnecting: just waits.
  const e = mk({ state: 'reconnecting', detail: 'x', canReconnect: false, since: 1 }, () => {});
  setTimeout(() => e.set(null), 50);
  assert.equal(await reconnectBeforeInput('p', 2000, e.w), true);
  assert.deepEqual(e.calls, []);
});
