import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { startupAnswer, trustNamesPath } from '../workspace-agent/sessions.ts';
import { inputFor, parseScreen, screenPromptId } from './screen.ts';
import { ScreenPromptError, StuckPrompts, type StuckIo } from './stuck.ts';

/**
 * Screen prompts (screen.ts, stuck.ts): real screens recorded from a throwaway herdr pane (`fixtures/screens/`): Claude
 * Code 2.1.331's folder trust and Bash permission menus, Codex 0.160's trust and hook review, Devin's folder trust and
 * permission scope menus, npx's and a shell's y/n questions, a free-text prompt nothing recognises, and an idle Claude
 * Code that is not a prompt at all.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const screen = (name: string) => readFileSync(path.join(here, 'fixtures', 'screens', name), 'utf8');

describe('parseScreen: recorded screens', () => {
  it("Claude Code's folder trust: unnumbered, \"No, exit\" first, the cursor on it", () => {
    const p = parseScreen(screen('claude-trust.txt'));
    assert.equal(p.kind, 'menu');
    assert.equal(p.known, 'trust');
    assert.equal(p.question, 'Trust this folder so Claude Code can work in it?');
    assert.equal(p.detail, '/Users/me/Documents/code/expeiremnts/adhd-cooking-assist');
    assert.deepEqual(p.options.map((o) => o.label), ['No, exit', 'Yes, I trust this folder']);
    assert.equal(p.cursor, 0);
    assert.equal(p.destructive, true, 'trusting a folder lets the agent run files: never a default');
    assert.deepEqual(inputFor(p, { option: 1 }), [{ keys: ['down', 'enter'] }]);
    assert.deepEqual(inputFor(p, { option: 0 }), [{ keys: ['enter'] }]);
  });

  it("regression: the idea agent's startup answer finds Claude Code's unnumbered trust menu (it returned null)", () => {
    // This is what left "adhd cooking assist" stuck on the trust screen while its PRD showed "Working".
    assert.deepEqual(startupAnswer(screen('claude-trust.txt')), { prompt: 'trust', keys: ['down', 'enter'] });
    // With the cursor already on "Yes": just Enter.
    const onYes = screen('claude-trust.txt').replace(' ❯ No, exit\n   Yes, I trust this folder', '   No, exit\n ❯ Yes, I trust this folder');
    assert.deepEqual(startupAnswer(onYes), { prompt: 'trust', keys: ['enter'] });
  });

  it("Codex's folder trust and hook review", () => {
    const t = parseScreen(screen('codex-trust.txt'));
    assert.equal(t.known, 'trust');
    assert.equal(t.question, 'Trust this folder so Codex can work in it?');
    assert.deepEqual(t.options.map((o) => [o.key, o.label]), [
      ['1', 'Trust and continue'],
      ['2', 'Quit'],
    ]);
    assert.deepEqual(inputFor(t, { option: 1 }), [{ keys: ['down', 'enter'] }]);

    const h = parseScreen(screen('codex-hooks.txt'));
    assert.equal(h.known, 'hooks');
    assert.equal(h.question, 'Codex found 4 new or changed hooks. Trust them so they can run?');
    assert.deepEqual(h.options.map((o) => o.label), ['Review hooks', 'Trust all and continue', "Continue without trusting (hooks won't run)"]);
    assert.equal(h.destructive, true);
    assert.deepEqual(inputFor(h, { option: 2 }), [{ keys: ['down', 'down', 'enter'] }]);
    // The startup answer still never trusts hooks.
    assert.deepEqual(startupAnswer(screen('codex-hooks.txt')), { prompt: 'hooks', keys: ['down', 'down', 'enter'] });
  });

  it("Claude Code's permission menu (not hook-held): the summary as the question, the command as detail, destructive", () => {
    const p = parseScreen(screen('claude-permission-bash.txt'));
    assert.equal(p.kind, 'menu');
    assert.equal(p.known, 'permission');
    assert.equal(p.question, 'Delete build cache and force-push current branch?');
    assert.equal(p.detail, 'rm -rf ./build-cache && git push --force origin HEAD');
    assert.deepEqual(p.options.map((o) => o.key), ['1', '2', '3', '4']);
    assert.equal(p.options[3]!.label, 'No');
    // A wrapped option keeps its second row.
    assert.equal(p.options[1]!.description, '/Users/me/code/app');
    assert.equal(p.destructive, true);
    assert.equal(p.reason, 'Deletes files');
    assert.deepEqual(inputFor(p, { option: 3 }), [{ keys: ['down', 'down', 'down', 'enter'] }]);
    // Never something the startup auto-answer touches.
    assert.equal(startupAnswer(screen('claude-permission-bash.txt')), null);
  });

  it("Devin's folder trust: ❭ cursor, `1 label` without the dot, and the startup answer trusts it", () => {
    const p = parseScreen(screen('devin-trust.txt'));
    assert.equal(p.kind, 'menu');
    assert.equal(p.known, 'trust');
    assert.equal(p.question, 'Trust this folder so Devin can work in it?');
    assert.equal(p.detail, '/Users/me/code/shephrd/fix-fix-iphone-issue-afab');
    assert.deepEqual(p.options.map((o) => o.label), ['Yes, trust', 'No, exit']);
    assert.equal(p.cursor, 0);
    assert.equal(p.destructive, true);
    assert.deepEqual(inputFor(p, { option: 0 }), [{ keys: ['enter'] }]);
    assert.deepEqual(inputFor(p, { option: 1 }), [{ keys: ['down', 'enter'] }]);
    assert.deepEqual(startupAnswer(screen('devin-trust.txt')), { prompt: 'trust', keys: ['enter'] });
  });

  it("Devin's permission menu: the scope row is a grid — ←→ between Allow/Once/Exec on it, ↑↓ to Bypass/Deny", () => {
    const p = parseScreen(screen('devin-permission.txt'));
    assert.equal(p.kind, 'menu');
    assert.equal(p.known, 'permission');
    assert.equal(p.question, 'Run this command?');
    assert.equal(p.detail, 'gh issue list --state open --limit 30 2>/dev/null; echo "───"; gh repo view --json nameWithOwner -q .nameWithOwner 2>/dev/null');
    assert.deepEqual(p.options.map((o) => o.label), ['Allow', 'Once', 'Exec(gh issue)', 'Bypass mode', 'Deny']);
    assert.equal(p.cursor, 0);
    assert.equal(p.destructive, true);
    assert.equal(p.reason, 'Lets the agent run a command');
    assert.deepEqual(inputFor(p, { option: 0 }), [{ keys: ['enter'] }]);
    assert.deepEqual(inputFor(p, { option: 1 }), [{ keys: ['right', 'enter'] }]);
    assert.deepEqual(inputFor(p, { option: 2 }), [{ keys: ['right', 'right', 'enter'] }]);
    assert.deepEqual(inputFor(p, { option: 3 }), [{ keys: ['down', 'enter'] }]);
    assert.deepEqual(inputFor(p, { option: 4 }), [{ keys: ['down', 'down', 'enter'] }]);
    assert.equal(startupAnswer(screen('devin-permission.txt')), null);
  });

  it("the own-worktree trust check reads Devin's `~/…` spelling of a path under home", () => {
    const wt = `${os.homedir()}/.shephrd/worktrees/shephrd/fix-fix-iphone-issue-afab`;
    const tilde = `~/.shephrd/worktrees/shephrd/fix-fix-iphone-issue-afab`;
    assert.equal(trustNamesPath(`Trust ${tilde}?\n ❭ 1 Yes, trust\n   2 No, exit`, wt), true);
    assert.equal(trustNamesPath(`Trust ${wt}?`, wt), true);
    assert.equal(trustNamesPath(`Trust ~/.shephrd/worktrees/shephrd/other-branch?`, wt), false);
    assert.equal(trustNamesPath(`Trust /somewhere/else/fix-fix-iphone-issue-afab?`, wt), false);
  });

  it('y/n questions: npx "(y)" and a shell "[y/N]", answered with the letter and Enter', () => {
    const npx = parseScreen(screen('npx-yn.txt'));
    assert.equal(npx.kind, 'yesno');
    assert.equal(npx.question, 'Ok to proceed?');
    assert.equal(npx.detail, 'Need to install the following packages:\ncowsay@1.6.0');
    assert.deepEqual(npx.options.map((o) => [o.key, o.label]), [
      ['y', 'Yes'],
      ['n', 'No'],
    ]);
    assert.equal(npx.destructive, false);
    assert.deepEqual(inputFor(npx, { option: 0 }), [{ text: 'y' }, { keys: ['enter'] }]);

    const sh = parseScreen(screen('shell-yn.txt'));
    assert.equal(sh.kind, 'yesno');
    assert.equal(sh.question, 'Overwrite existing migrations?');
    assert.equal(sh.destructive, true);
    assert.equal(sh.reason, 'Overwrites something');
    assert.deepEqual(inputFor(sh, { option: 1 }), [{ text: 'n' }, { keys: ['enter'] }]);
  });

  it('an unknown screen: no options, its last lines, and a reply typed with Enter', () => {
    const p = parseScreen(screen('unknown-pairing.txt'));
    assert.equal(p.kind, 'unknown');
    assert.equal(p.question, null);
    assert.deepEqual(p.options, []);
    assert.equal(p.freeText, true);
    assert.match(p.screen, /Type the 6-digit code shown on the TV:/);
    assert.deepEqual(inputFor(p, { text: '482913' }), [{ text: '482913' }, { keys: ['enter'] }]);
    assert.throws(() => inputFor(p, { option: 0 }), /no such option/);
  });

  it("an idle Claude Code (its input box's ❯) is not a menu", () => {
    const p = parseScreen(screen('claude-idle.txt'));
    assert.equal(p.kind, 'unknown');
    assert.deepEqual(p.options, []);
  });

  it('a menu takes one of its options, never text', () => {
    assert.throws(() => inputFor(parseScreen(screen('claude-trust.txt')), { text: 'yes' }), /one of its options/);
    assert.throws(() => inputFor(parseScreen(screen('claude-trust.txt')), { option: 2 }), /no such option/);
  });

  it('one prompt, one id: moving the cursor keeps it, another prompt or pane changes it', () => {
    const a = parseScreen(screen('claude-trust.txt'));
    const moved = parseScreen(screen('claude-trust.txt').replace(' ❯ No, exit\n   Yes, I trust this folder', '   No, exit\n ❯ Yes, I trust this folder'));
    assert.equal(moved.cursor, 1);
    assert.equal(moved.fingerprint, a.fingerprint);
    assert.equal(screenPromptId('p1', a.fingerprint), screenPromptId('p1', moved.fingerprint));
    assert.notEqual(screenPromptId('p1', a.fingerprint), screenPromptId('p2', a.fingerprint));
    assert.notEqual(parseScreen(screen('codex-trust.txt')).fingerprint, a.fingerprint);
    assert.match(screenPromptId('p1', a.fingerprint), /^sp_[0-9a-f]{12}$/);
  });
});

/** A pane whose screen the test sets, recording what was typed. */
class FakePane implements StuckIo {
  screen: string;
  typed: (string | string[])[] = [];
  /** What the screen becomes once something is typed (null: it stays). */
  after: string | null;
  t = 0;
  constructor(screen: string, after: string | null) {
    this.screen = screen;
    this.after = after;
  }
  read = async () => this.screen;
  keys = async (_p: string, keys: string[]) => {
    this.typed.push(keys);
    if (this.after !== null && keys.includes('enter')) this.screen = this.after;
  };
  text = async (_p: string, text: string) => {
    this.typed.push(text);
  };
  now = () => this.t;
  sleep = async (ms: number) => {
    this.t += ms;
  };
}

describe('StuckPrompts: answering from a card', () => {
  it('types the answer, re-reads the screen, and drops the card once the agent moved on', async () => {
    const pane = new FakePane(screen('claude-trust.txt'), 'Claude Code v2.1.331\n\n❯ \n');
    const stuck = new StuckPrompts(pane);
    const changes: string[] = [];
    stuck.onChange((p) => changes.push(p));
    const sp = await stuck.observe('w1:p1', 'Planning agent · adhd cooking assist');
    assert.equal(sp.question, 'Trust this folder so Claude Code can work in it?');
    assert.equal(sp.agent, 'Planning agent · adhd cooking assist');
    assert.equal(stuck.get(sp.id)?.paneId, 'w1:p1');
    const out = await stuck.answer(sp.id, { option: 1 });
    assert.deepEqual(pane.typed, [['down', 'enter']]);
    assert.equal(out.movedOn, true);
    assert.equal(out.prompt, null);
    assert.equal(stuck.current('w1:p1'), null, 'the card goes');
    assert.deepEqual(changes, ['w1:p1', 'w1:p1']);
  });

  it('says when the keys went in but the prompt is still there', async () => {
    const pane = new FakePane(screen('npx-yn.txt'), null);
    const stuck = new StuckPrompts(pane);
    const sp = await stuck.observe('p', null);
    const out = await stuck.answer(sp.id, { option: 1 });
    assert.deepEqual(pane.typed, ['n', ['enter']]);
    assert.equal(out.movedOn, false);
    assert.equal(out.prompt?.id, sp.id);
  });

  it('refuses a prompt that changed on screen, an unknown id, and an answer that does not fit', async () => {
    const pane = new FakePane(screen('claude-trust.txt'), null);
    const stuck = new StuckPrompts(pane);
    const sp = await stuck.observe('p', null);
    await assert.rejects(stuck.answer(sp.id, { text: 'yes' }), (e: ScreenPromptError) => e.status === 400);
    pane.screen = screen('claude-permission-bash.txt');
    await assert.rejects(stuck.answer(sp.id, { option: 1 }), (e: ScreenPromptError) => e.status === 409 && /changed/.test(e.message));
    assert.deepEqual(pane.typed, [], 'nothing typed into a different prompt');
    // The new prompt is what the pane shows now; the old id is gone.
    assert.equal(stuck.current('p')?.question, 'Delete build cache and force-push current branch?');
    await assert.rejects(stuck.answer(sp.id, { option: 1 }), (e: ScreenPromptError) => e.status === 409);
    await assert.rejects(stuck.answer('sp_000000000000', { option: 0 }), (e: ScreenPromptError) => e.status === 409);
  });

  it('an unknown screen takes text then Enter', async () => {
    const pane = new FakePane(screen('unknown-pairing.txt'), 'Paired.\n');
    const stuck = new StuckPrompts(pane);
    const sp = await stuck.observe('p', null);
    assert.equal(sp.kind, 'unknown');
    const out = await stuck.answer(sp.id, { text: '482913' });
    assert.deepEqual(pane.typed, ['482913', ['enter']]);
    assert.equal(out.movedOn, true);
  });

  it('keeps when it was first seen while it is the same prompt', async () => {
    const pane = new FakePane(screen('claude-trust.txt'), null);
    const stuck = new StuckPrompts(pane);
    pane.t = 1000;
    const a = await stuck.observe('p', null);
    pane.t = 9000;
    pane.screen = screen('claude-trust.txt').replace(' ❯ No, exit\n   Yes, I trust this folder', '   No, exit\n ❯ Yes, I trust this folder');
    const b = await stuck.observe('p', null);
    assert.equal(b.id, a.id);
    assert.equal(b.at, 1000);
    stuck.retain(() => false);
    assert.equal(stuck.current('p'), null);
  });
});

describe('parseScreen: a working or finished Claude Code pane is not a prompt (liveness false alarms)', () => {
  for (const name of ['claude-working-after-notice.txt', 'claude-working-after-workspace-msg.txt', 'claude-turn-done.txt']) {
    it(`${name} parses as no prompt`, () => {
      const p = parseScreen(screen(name));
      assert.equal(p.kind, 'unknown');
      assert.deepEqual(p.options, []);
      assert.equal(p.known, null);
      assert.equal(p.destructive, false, 'a command the agent is running is not a risk to decide');
    });
  }

  it('the working screens are busy; the finished turn is not', () => {
    assert.equal(parseScreen(screen('claude-working-after-notice.txt')).busy, true);
    assert.equal(parseScreen(screen('claude-working-after-workspace-msg.txt')).busy, true);
    assert.equal(parseScreen(screen('claude-turn-done.txt')).busy, false);
  });

  it('an injected input line is never a menu row, even above real-looking rows', () => {
    for (const lead of ['[shephrd] The Mac is overloaded', '[from the Workspace agent] go on', '[from the Supervisor] go on']) {
      const p = parseScreen(`❯ ${lead}\n  Opened the PR\n  Next step\n\n  ⏵⏵ auto mode on (shift+tab to cycle)\n`);
      assert.equal(p.kind, 'unknown', lead);
    }
  });

  it('real prompts are still found: a permission menu and a numbered choice', () => {
    const perm = parseScreen(screen('claude-permission-bash.txt'));
    assert.equal(perm.kind, 'menu');
    assert.equal(perm.known, 'permission');
    assert.equal(perm.busy, false);
    const choice = parseScreen('Which database should I use?\n\n ❯ 1. Postgres\n   2. SQLite\n   3. Type something else\n\n Enter to select · Esc to cancel\n');
    assert.equal(choice.kind, 'menu');
    assert.deepEqual(choice.options.map((o) => o.label), ['Postgres', 'SQLite', 'Type something else']);
  });

  it('a typed [shephrd] line above a real permission menu does not hide the menu', () => {
    const p = parseScreen(`❯ [shephrd] heads up\n${screen('claude-permission-bash.txt')}`);
    assert.equal(p.known, 'permission');
  });
});
