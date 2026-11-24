import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { SlackSummary, SlackSummaryGroup } from '@shephrd/shared';
import {
  MIN_GAP_MS,
  READ_TOOLS,
  SlackSummaries,
  describeGroups,
  orderGroups,
  pickGroups,
  plainText,
  readWords,
  searchQuery,
  startOfLocalDay,
  windowStart,
  type SlackDeps,
  type SlackMatch,
} from './summary.ts';

// All Slack data here is made up; Composio is mocked (no network).

const HOUR = 3_600_000;
const at = (iso: string) => Date.parse(iso);
const ts = (ms: number) => (ms / 1000).toFixed(6);

describe('windowStart: the earlier of local midnight and 12 h ago', () => {
  it('in the morning it is 12 h ago (9 AM → 9 PM yesterday)', () => {
    const now = at('2026-11-24T09:00:00Z');
    assert.equal(windowStart(now, 'UTC'), at('2026-11-23T21:00:00Z'));
  });

  it('in the evening it is local midnight (6 PM → midnight)', () => {
    const now = at('2026-11-24T18:00:00Z');
    assert.equal(windowStart(now, 'UTC'), at('2026-11-24T00:00:00Z'));
  });

  it('at exactly noon both are the same', () => {
    assert.equal(windowStart(at('2026-11-24T12:00:00Z'), 'UTC'), at('2026-11-24T00:00:00Z'));
  });

  it('uses the time zone given: 9 AM in Kolkata is 03:30 UTC, so the window starts 9 PM yesterday there', () => {
    const now = at('2026-11-24T03:30:00Z'); // 09:00 IST
    assert.equal(windowStart(now, 'Asia/Kolkata'), at('2026-11-23T15:30:00Z')); // 21:00 IST on the 23rd
  });

  it('6 PM in New York is midnight New York time, not UTC midnight', () => {
    const now = at('2026-11-24T23:00:00Z'); // 18:00 EST (UTC−5)
    assert.equal(windowStart(now, 'America/New_York'), at('2026-11-24T05:00:00Z'));
  });

  it('the same instant gives different windows in different zones', () => {
    const now = at('2026-11-24T20:00:00Z');
    assert.equal(windowStart(now, 'UTC'), at('2026-11-24T00:00:00Z')); // 8 PM: midnight
    assert.equal(windowStart(now, 'Asia/Tokyo'), now - 12 * HOUR); // 5 AM next day: 12 h ago
  });

  it('local midnight is right on a DST change day (New York, spring forward on 2026-03-08)', () => {
    const now = at('2026-03-08T22:00:00Z'); // 18:00 EDT
    assert.equal(startOfLocalDay(now, 'America/New_York'), at('2026-03-08T05:00:00Z')); // midnight was still EST
    assert.equal(windowStart(now, 'America/New_York'), at('2026-03-08T05:00:00Z'));
  });

  it('searches from the day before the window, so a Slack user in another zone loses nothing', () => {
    assert.equal(searchQuery(at('2026-11-23T21:00:00Z'), 'UTC'), 'after:2026-11-22');
  });
});

const me = { userId: 'UME', name: 'me', team: 'Demo Co' };
const ch = (id: string, name: string, extra: Partial<NonNullable<SlackMatch['channel']>> = {}) => ({ id, name, ...extra });
const msg = (c: ReturnType<typeof ch>, whenMs: number, user: string, username: string, text: string, thread?: number): SlackMatch => ({
  channel: c,
  ts: ts(whenMs),
  user,
  username,
  text,
  permalink: `https://demo.slack.com/archives/${c.id}/p${Math.round(whenMs * 1000)}${thread ? `?thread_ts=${ts(thread)}` : ''}`,
});

describe('pickGroups and ordering', () => {
  const now = at('2026-11-24T18:00:00Z');
  const start = windowStart(now, 'UTC');
  const general = ch('C1', 'general');
  const design = ch('C2', 'design');
  const random = ch('C3', 'random');
  const dm = ch('D1', 'UANA', { is_im: true });
  const root = now - 5 * HOUR;
  const matches: SlackMatch[] = [
    msg(general, now - 1 * HOUR, 'UBO', 'bo', 'Deploy is done'),
    msg(general, now - 3 * HOUR, 'UCY', 'cy', 'Starting the deploy'),
    msg(dm, now - 2 * HOUR, 'UANA', 'ana', 'Can you review my PR?'),
    msg(design, root, 'UME', 'me', 'New logo ideas'),
    msg(design, now - 4 * HOUR, 'UDI', 'di', 'I like the second one', root),
    msg(random, now - 30 * 60_000, 'UEV', 'ev', 'Lunch?'), // one message from others: not "active", not shown
    msg(general, now - 26 * HOUR, 'UBO', 'bo', 'Old news'), // before the window
    msg(ch('C4', 'eng'), now - 6 * HOUR, 'UFO', 'fo', 'Hey <@UME>, take a look'),
  ];

  it('keeps DMs, mentions, the user’s threads and active channels; drops the rest and anything before the window', () => {
    const groups = pickGroups(matches, me, start);
    const byId = new Map(groups.map((g) => [g.id, g]));
    assert.deepEqual([...byId.keys()].sort(), ['C1', 'C2', 'C4', 'D1']);
    assert.deepEqual(byId.get('D1')!.reasons, ['dm']);
    assert.equal(byId.get('D1')!.channel, 'ana');
    assert.deepEqual(byId.get('C2')!.reasons, ['thread']);
    assert.deepEqual(byId.get('C4')!.reasons, ['mention']);
    assert.deepEqual(byId.get('C1')!.reasons, ['active']);
    assert.ok(!byId.get('C1')!.messages.some((m) => m.text === 'Old news'));
  });

  it('orders groups by newest activity and items newest first', () => {
    const groups = pickGroups(matches, me, start);
    assert.deepEqual(groups.map((g) => g.id), ['C1', 'D1', 'C2', 'C4']);
    const ordered = orderGroups([
      { id: 'a', channel: '#a', kind: 'channel', reasons: ['active'], lastActivityAt: 100, messages: 2, items: [item('a1', 50), item('a2', 100)] },
      { id: 'b', channel: '#b', kind: 'channel', reasons: ['active'], lastActivityAt: 300, messages: 3, items: [item('b1', 200), item('b2', 300), item('b3', 250)] },
      { id: 'c', channel: '#c', kind: 'channel', reasons: ['active'], lastActivityAt: 400, messages: 1, items: [] },
    ]);
    assert.deepEqual(ordered.map((g) => g.id), ['b', 'a']); // an empty group is left out
    assert.deepEqual(ordered[0]!.items.map((i) => i.id), ['b2', 'b3', 'b1']);
    assert.deepEqual(ordered[1]!.items.map((i) => i.id), ['a2', 'a1']);
  });

  it('turns Slack markup into plain text', () => {
    assert.equal(plainText('Hey <@UME> see <#C1|general> &amp; <https://x.dev|the doc> <!here>', new Map([['UME', 'me']])), 'Hey @me see #general & the doc @here');
  });

  it('reads the model’s refs back to messages, ignoring refs it made up', () => {
    const groups = pickGroups(matches, me, start);
    const d = describeGroups(groups);
    const mid = [...d.refs.entries()].find(([, ref]) => ref.startsWith('D1:'))![0];
    const gid = [...d.gids.entries()].find(([, id]) => id === 'D1')![0];
    const words = readWords(`Sure:\n\`\`\`json\n{"groups":[{"id":"${gid}","items":[{"ref":"${mid}","gist":"Ana wants a PR review"},{"ref":"m999","gist":"made up"}]}]}\n\`\`\``, d.refs, d.gids);
    assert.deepEqual(words!.get('D1'), [{ ref: d.refs.get(mid)!, gist: 'Ana wants a PR review' }]);
    assert.equal(readWords('no json here', d.refs, d.gids), null);
  });
});

const item = (id: string, atMs: number) => ({ id, who: 'x', gist: id, at: atMs, permalink: null, mention: false });

describe('SlackSummaries (Composio mocked)', () => {
  const now = at('2026-11-24T18:00:00Z');
  const c = ch('C1', 'general');
  const page = (matches: SlackMatch[], pages = 1) => ({ messages: { matches, paging: { page: 1, pages } } });

  function setup(over: Partial<SlackDeps> = {}, matches: SlackMatch[] = [msg(c, now - HOUR, 'UBO', 'bo', 'Shipped'), msg(c, now - 2 * HOUR, 'UCY', 'cy', 'Shipping soon')]) {
    let clock = now;
    const slugs: string[] = [];
    const emitted: SlackSummary[] = [];
    let modelCalls = 0;
    const deps: SlackDeps = {
      configured: () => true,
      connected: async () => true,
      execute: async <T,>(slug: string) => {
        slugs.push(slug);
        if (slug === 'SLACK_TEST_AUTH') return { user_id: 'UME', user: 'me', team: 'Demo Co' } as T;
        return page(matches) as T;
      },
      summarize: async (groups) => {
        modelCalls++;
        return new Map(groups.map((g) => [g.id, g.messages.map((m) => ({ ref: m.ref, gist: `gist of ${m.who}` }))]));
      },
      emit: (s) => emitted.push(s),
      now: () => clock,
      timeZone: () => 'UTC',
      ...over,
    };
    const s = new SlackSummaries(deps);
    return { s, slugs, emitted, model: () => modelCalls, tick: (ms: number) => (clock += ms) };
  }

  it('reads Slack with read tools only, newest first, with permalinks from Slack', async () => {
    const t = setup();
    const out = await t.s.refresh();
    assert.equal(out.state, 'ready');
    assert.equal(out.windowStart, at('2026-11-24T00:00:00Z'));
    assert.equal(out.team, 'Demo Co');
    assert.deepEqual(out.groups[0]!.items.map((i) => i.who), ['bo', 'cy']);
    assert.ok(out.groups[0]!.items[0]!.permalink!.startsWith('https://demo.slack.com/'));
    assert.ok(t.slugs.every((x) => READ_TOOLS.has(x)));
    assert.deepEqual(t.slugs, ['SLACK_TEST_AUTH', 'SLACK_SEARCH_MESSAGES']);
    assert.equal(t.emitted.at(-1)!.refreshing, false);
  });

  it('throttles refreshes to one per minute and reuses the words when the messages did not change', async () => {
    const t = setup();
    await t.s.refresh();
    await t.s.refresh();
    assert.equal(t.slugs.length, 2); // the second press inside a minute read nothing
    t.tick(MIN_GAP_MS);
    await t.s.refresh();
    assert.deepEqual(t.slugs, ['SLACK_TEST_AUTH', 'SLACK_SEARCH_MESSAGES', 'SLACK_SEARCH_MESSAGES']); // who-am-I is cached
    assert.equal(t.model(), 1);
  });

  it('stops paging once a page reaches the window start', async () => {
    let pages = 0;
    const t = setup({
      execute: async <T,>(slug: string) => {
        if (slug === 'SLACK_TEST_AUTH') return { user_id: 'UME' } as T;
        pages++;
        return page([msg(c, now - HOUR, 'UBO', 'bo', 'a'), msg(c, now - 30 * HOUR, 'UBO', 'bo', 'b')], 5) as T;
      },
    });
    await t.s.refresh();
    assert.equal(pages, 1);
  });

  it('falls back to the messages’ own lines when the model fails', async () => {
    const t = setup({ summarize: async () => null });
    const out = await t.s.refresh();
    assert.equal(out.source, 'facts');
    assert.deepEqual(out.groups[0]!.items.map((i) => i.gist), ['Shipped', 'Shipping soon']);
  });

  it('says not-connected when Slack is not connected, and no-composio without a key', async () => {
    const off = setup({ connected: async () => false });
    assert.equal((await off.s.refresh()).state, 'not-connected');
    assert.deepEqual(off.slugs, []);
    const none = setup({ configured: () => false });
    assert.equal(none.s.current().state, 'no-composio');
    assert.equal((await none.s.refresh()).state, 'no-composio');
  });

  it('keeps the last summary and says why when a read fails', async () => {
    let fail = false;
    const t = setup({
      execute: async <T,>(slug: string) => {
        if (fail) throw new Error('Composio 429: rate limited');
        return (slug === 'SLACK_TEST_AUTH' ? { user_id: 'UME' } : page([msg(c, now - HOUR, 'UBO', 'bo', 'x'), msg(c, now - 2 * HOUR, 'UCY', 'cy', 'y')])) as T;
      },
    });
    await t.s.refresh();
    fail = true;
    t.tick(MIN_GAP_MS);
    const out = await t.s.refresh();
    assert.equal(out.state, 'error');
    assert.match(out.error!, /rate limited/);
    assert.equal(out.groups.length, 1);
  });
});

// Keep the wire shape honest: every group the server can serve has these fields.
const _shape: SlackSummaryGroup = { id: '', channel: '', kind: 'channel', reasons: [], lastActivityAt: 0, messages: 0, items: [] };
void _shape;
