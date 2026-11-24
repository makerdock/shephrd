import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import type { AttentionItem, ServerEvent } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { LanDevices } from '../lan/devices.ts';
import { Apns, collapseId, deadToken, providerToken, type ApnsResult } from './apns.ts';
import { cardsOf, Notifier } from './notifier.ts';
import { apnsPayload, NOTIFICATION_SOUND, wireNotifications } from './wire.ts';

function card(id: string, over: Partial<AttentionItem> = {}): AttentionItem {
  return {
    id,
    workspaceId: 'w1',
    kind: 'blocked',
    title: `Card ${id}`,
    summary: `Summary of ${id}`,
    at: 1,
    orchestratorId: 't1',
    paneId: 'p1',
    requestId: null,
    pr: null,
    options: [],
    actions: [],
    ...over,
  };
}

const ids = (ns: { cardId: string }[]) => ns.map((n) => n.cardId);

describe('Notifier dedupe', () => {
  it('takes the first list silently: those cards already existed', () => {
    const n = new Notifier();
    assert.deepEqual(n.observe('w1', [card('a'), card('b')]), []);
  });

  it('notifies once per new card id, never for a re-render of the same card', () => {
    const n = new Notifier();
    n.observe('w1', [card('a')]);
    assert.deepEqual(ids(n.observe('w1', [card('b'), card('a')])), ['b']);
    // The same cards again, with a rewritten summary and a new order: nothing.
    assert.deepEqual(n.observe('w1', [card('a', { summary: 'new words' }), card('b', { summary: 'other words' })]), []);
    assert.deepEqual(n.observe('w1', [card('b'), card('a')]), []);
  });

  it('notifies once even when the same id is listed twice', () => {
    const n = new Notifier();
    n.observe('w1', []);
    assert.deepEqual(ids(n.observe('w1', [card('a'), card('a')])), ['a']);
  });

  it('keeps Workspaces apart', () => {
    const n = new Notifier();
    n.observe('w1', [card('a')]);
    n.observe('w2', []);
    // w2 seeing the same id is its own card.
    assert.deepEqual(ids(n.observe('w2', [card('a', { workspaceId: 'w2' })])), ['a']);
    // A Workspace's first list is silent even after others have been seen.
    assert.deepEqual(n.observe('w3', [card('z', { workspaceId: 'w3' })]), []);
  });

  it('a card that comes back within the grace period is not new; after it, it is', () => {
    let clock = 0;
    const n = new Notifier({ now: () => clock, graceMs: 1000 });
    n.observe('w1', [card('a')]);
    clock = 100;
    assert.deepEqual(n.observe('w1', []), []);
    clock = 600;
    assert.deepEqual(n.observe('w1', [card('a')]), [], 'flapped back within the grace period');
    clock = 700;
    n.observe('w1', []);
    clock = 1800;
    assert.deepEqual(ids(n.observe('w1', [card('a')])), ['a'], 'back after the grace period: a new need');
  });

  it('notifies per answer in a grouped card, and folding or unfolding answers never notifies again', () => {
    const entry = (rid: string) => ({
      id: `outcome:${rid}`,
      requestId: rid,
      title: `Answer ${rid}`,
      summary: `It is ${rid}`,
      at: 2,
      chat: { kind: 'answer', question: `What about ${rid}?`, refs: [], anchor: null } as never,
    });
    const n = new Notifier();
    n.observe('w1', [card('outcome:r1', { kind: 'answer' })]);
    // r1 and a new r2 folded into one group card: only r2 is new.
    const grouped = card('answers:r1', { kind: 'answer', group: [entry('r2'), entry('r1')] });
    const got = n.observe('w1', [grouped]);
    assert.deepEqual(ids(got), ['outcome:r2']);
    assert.equal(got[0]!.title, 'Answer · What about r2?');
    // Ungrouped again (one card per answer): nothing new.
    assert.deepEqual(n.observe('w1', [card('outcome:r1', { kind: 'answer' }), card('outcome:r2', { kind: 'answer' })]), []);
  });
});

describe('notification text', () => {
  it('titles a card with its kind and a short subject, body on one line', () => {
    const [n] = cardsOf(card('pr:x', { kind: 'pr', title: 'Review   add\nlogin', summary: 'Open · checks passing\nmore' }));
    assert.equal(n!.title, 'PR ready · Review add login');
    assert.equal(n!.body, 'Open · checks passing more');
    assert.equal(n!.cardId, 'pr:x');
  });

  it('calls a chat decision a decision, with its question as the subject', () => {
    const [n] = cardsOf(card('ask:r1', { kind: 'approval', chat: { kind: 'decision', question: 'Postgres or SQLite?' } as never }));
    assert.equal(n!.title, 'Decision · Postgres or SQLite?');
  });

  it('cuts long text', () => {
    const [n] = cardsOf(card('a', { title: 'x'.repeat(300), summary: 'y'.repeat(500) }));
    assert.ok(n!.title.length <= 'Blocked · '.length + 80);
    assert.ok(n!.body.length <= 180 && n!.body.endsWith('…'));
  });

  it('puts the card id in the APNs payload for the deep link', () => {
    const [n] = cardsOf(card('blocked:p1'));
    const p = apnsPayload(n!) as { aps: { alert: { title: string }; category: string }; cardId: string; workspaceId: string };
    assert.equal(p.cardId, 'blocked:p1');
    assert.equal(p.aps.category, 'NEEDS_YOU', 'the phone shows "Call about this" on it');
    assert.equal(p.workspaceId, 'w1');
    assert.equal(p.aps.alert.title, n!.title);
  });

  it("plays Shephrd's own sound on every kind of card", () => {
    const kinds: AttentionItem['kind'][] = ['approval', 'blocked', 'pr', 'done', 'plan', 'ops', 'answer'];
    for (const kind of kinds) {
      const [n] = cardsOf(card(`${kind}:x`, { kind }));
      const p = apnsPayload(n!) as { aps: { sound: unknown } };
      assert.equal(p.aps.sound, 'shephrd-notify.caf', kind);
    }
    assert.equal(NOTIFICATION_SOUND, 'shephrd-notify.caf');
  });

  it('names a sound file that is in the apps: a CAF, well under the 30 s limit', () => {
    // mac/Resources/ is what bundle.sh copies into Shephrd.app and mobile/project.yml bundles into the iPhone app.
    const caf = readFileSync(new URL(`../../../mac/Resources/${NOTIFICATION_SOUND}`, import.meta.url));
    assert.equal(caf.subarray(0, 4).toString('latin1'), 'caff');
    // 16-bit mono 44.1 kHz Linear PCM: bytes / 88200 is the length in seconds (the header is a few hundred bytes).
    assert.ok(caf.length / 88_200 < 30);
  });
});

describe('APNs', () => {
  it('signs an ES256 provider token that verifies with the key', () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const jwt = providerToken({ keyId: 'KEY123', teamId: 'TEAM456' }, privateKey, 1_700_000_000_000);
    const [h, c, s] = jwt.split('.');
    assert.deepEqual(JSON.parse(Buffer.from(h!, 'base64url').toString()), { alg: 'ES256', kid: 'KEY123' });
    assert.deepEqual(JSON.parse(Buffer.from(c!, 'base64url').toString()), { iss: 'TEAM456', iat: 1_700_000_000 });
    const ok = crypto.verify('sha256', Buffer.from(`${h}.${c}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s!, 'base64url'));
    assert.ok(ok);
  });

  it('keeps collapse ids within 64 bytes', () => {
    assert.equal(collapseId('blocked:p1'), 'blocked:p1');
    assert.equal(collapseId(`pr:https://github.com/o/r/pull/${'9'.repeat(80)}`).length, 64);
  });

  it('says why when no key is configured, without throwing', async () => {
    const r = await new Apns({ config: () => null }).send('ab'.repeat(32), 'sandbox', {});
    assert.deepEqual(r, { ok: false, status: 0, reason: 'not configured' });
    assert.equal(new Apns({ config: () => null }).configured(), false);
  });

  it('knows which failures mean the token is dead', () => {
    const r = (status: number, reason: string | null): ApnsResult => ({ ok: false, status, reason });
    assert.ok(deadToken(r(410, 'Unregistered')));
    assert.ok(deadToken(r(400, 'BadDeviceToken')));
    assert.ok(!deadToken(r(403, 'InvalidProviderToken')));
    assert.ok(!deadToken(r(429, 'TooManyRequests')));
  });
});

describe('push targets', () => {
  it('pushes only to registered, unmuted, live devices; a token moves with its phone', () => {
    let clock = 1000;
    const devices = new LanDevices(new DatabaseSync(':memory:'), { now: () => clock, ttlMs: 10_000 });
    const a = devices.issue('A').device.id;
    const b = devices.issue('B').device.id;
    const c = devices.issue('C').device.id;
    assert.deepEqual(devices.pushTargets(), []);
    devices.setPush(a, { token: 'aa'.repeat(32), environment: 'sandbox' });
    devices.setPush(b, { token: 'bb'.repeat(32) });
    devices.setPush(c, { token: 'cc'.repeat(32), muted: true });
    assert.deepEqual(devices.pushTargets().map((t) => [t.deviceId, t.environment]).sort(), [[a, 'sandbox'], [b, 'production']].sort());
    assert.deepEqual(devices.push(c), { registered: true, muted: true });
    devices.revoke(b);
    assert.deepEqual(devices.pushTargets().map((t) => t.deviceId), [a]);
    // The same phone paired again: its token leaves the old pairing.
    const a2 = devices.issue('A again').device.id;
    devices.setPush(a2, { token: 'aa'.repeat(32) });
    assert.deepEqual(devices.pushTargets().map((t) => t.deviceId), [a2]);
    clock = 20_000;
    assert.deepEqual(devices.pushTargets(), [], 'expired');
  });
});

describe('wireNotifications', () => {
  it('emits one notify event per new card on the event stream', () => {
    const fleet = new EventEmitter() as unknown as Fleet;
    const devices = new LanDevices(new DatabaseSync(':memory:'));
    wireNotifications(fleet, devices, new Apns({ config: () => null }));
    const seen: ServerEvent[] = [];
    (fleet as unknown as EventEmitter).on('event', (ev: ServerEvent) => {
      if (ev.type === 'notify') seen.push(ev);
    });
    const send = (items: AttentionItem[]) => (fleet as unknown as EventEmitter).emit('event', { type: 'attention', workspaceId: 'w1', items });
    send([card('a')]);
    send([card('a'), card('b')]);
    send([card('a'), card('b')]);
    assert.deepEqual(seen.map((e) => (e.type === 'notify' ? e.notification.cardId : '')), ['b']);
  });
});

describe('Notifier and snoozed cards', () => {
  it('sends nothing while a card is snoozed and one notification when it wakes, even within the grace', () => {
    let now = 0;
    const n = new Notifier({ now: () => now });
    n.observe('w1', [card('a')]);
    now = 1000;
    assert.deepEqual(n.observe('w1', [], { snoozed: [card('a')] }), [], 'snoozed: no push');
    now = 2000;
    assert.deepEqual(n.observe('w1', [], { snoozed: [card('a')] }), []);
    now = 3000;
    assert.deepEqual(ids(n.observe('w1', [card('a')])), ['a'], 'woke: one notification');
    assert.deepEqual(n.observe('w1', [card('a')]), [], 'once');
  });

  it('an unsnoozed card (quiet) comes back without a notification', () => {
    const n = new Notifier({ now: () => 0 });
    n.observe('w1', [card('a')]);
    n.observe('w1', [], { snoozed: [card('a')] });
    assert.deepEqual(n.observe('w1', [card('a')], { quiet: ['a'] }), []);
  });
});
