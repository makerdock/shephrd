import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { SlackSummary, SlackTriageItem } from '@shephrd/shared';
import {
  MIN_GAP_MS,
  READ_TOOLS,
  SlackSummaries,
  addressedBy,
  buildItems,
  candidates,
  describeCandidates,
  factsTriage,
  markOf,
  namesOf,
  plainText,
  readTriage,
  requestText,
  searchQuery,
  startOfLocalDay,
  windowStart,
  workPrompt,
  type SlackDeps,
  type SlackMatch,
  type TriageDraft,
  type TriageMark,
} from './summary.ts';

// All Slack data here is made up; Composio and the model are mocked (no network).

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

const me = { userId: 'UME', name: 'utk', team: 'Demo Co', names: ['utkarsh', 'utk'] };
const ch = (id: string, name: string, extra: Partial<NonNullable<SlackMatch['channel']>> = {}) => ({ id, name, ...extra });
const msg = (c: ReturnType<typeof ch>, whenMs: number, user: string, username: string, text: string, thread?: number): SlackMatch => ({
  channel: c,
  ts: ts(whenMs),
  user,
  username,
  text,
  permalink: `https://demo.slack.com/archives/${c.id}/p${Math.round(whenMs * 1000)}${thread ? `?thread_ts=${ts(thread)}` : ''}`,
});
const refOf = (m: SlackMatch) => `${m.channel!.id}:${m.ts}`;

const now = at('2026-11-24T18:00:00Z');
const start = windowStart(now, 'UTC');
const general = ch('C1', 'general');
const eng = ch('C2', 'eng');
const dm = ch('D1', 'UANA', { is_im: true });
const root = now - 5 * HOUR;
const M = {
  deploy: msg(general, now - 1 * HOUR, 'UBO', 'bo', 'Deploy is done'),
  crash: msg(general, now - 3 * HOUR, 'UCY', 'cy', 'The share sheet crashes on iOS 18'),
  crash2: msg(general, now - 2 * HOUR, 'UDI', 'di', 'Same crash here, every time I share'),
  review: msg(dm, now - 2.5 * HOUR, 'UANA', 'ana', 'Can you review my PR?'),
  mine: msg(eng, root, 'UME', 'utk', 'New logo ideas'),
  threadAsk: msg(eng, now - 4 * HOUR, 'UFO', 'fo', 'Which one should we pick?', root),
  named: msg(general, now - 30 * 60_000, 'UEV', 'ev', 'Utkarsh, could we add dark mode to the dashboard?'),
  mention: msg(eng, now - 6 * HOUR, 'UGI', 'gi', 'Hey <@UME>, take a look'),
  namedInWord: msg(general, now - 40 * 60_000, 'UHA', 'ha', 'utkarshify the build'),
  old: msg(general, now - 26 * HOUR, 'UBO', 'bo', 'Old news, broken build'),
};
const matches = Object.values(M);

describe('who the user is and what is addressed to them', () => {
  it('names come from the Slack profile: first name, display name, handle', () => {
    assert.deepEqual(namesOf({ real_name: 'Utkarsh Bhimte', profile: { display_name: 'Utkarsh' }, name: 'utkarsh' }, 'utkarsh'), ['utkarsh']);
    assert.deepEqual(namesOf(null, 'ub'), []); // too short to match safely
    assert.deepEqual(namesOf({ profile: { first_name: 'Maya', display_name: 'mchen' } }, 'maya.c'), ['maya', 'mchen', 'maya.c']);
  });

  it('a DM, an @-mention, their name as a word, and a reply in their thread are addressed; the rest is not', () => {
    const { candidates: c } = candidates(matches, me, start);
    const by = new Map(c.map((m) => [m.ref, m.addressed]));
    assert.deepEqual(by.get(refOf(M.review)), ['dm']);
    assert.deepEqual(by.get(refOf(M.mention)), ['mention']);
    assert.deepEqual(by.get(refOf(M.named)), ['name']);
    assert.deepEqual(by.get(refOf(M.threadAsk)), ['thread']);
    assert.deepEqual(by.get(refOf(M.crash)), []);
    assert.deepEqual(by.get(refOf(M.namedInWord)), []); // "utkarshify" is not their name
    assert.ok(!by.has(refOf(M.mine)), 'the user’s own messages are not candidates');
    assert.ok(!by.has(refOf(M.old)), 'nothing before the window');
  });

  it('the user’s own messages go to the model as context only', () => {
    const { candidates: c, context } = candidates(matches, me, start);
    assert.deepEqual(context.map((m) => m.ref), [refOf(M.mine)]);
    const d = describeCandidates(c, context);
    assert.match(d.text, /utk \(the user\): New logo ideas/);
    assert.match(d.text, /fo \(to the user: thread, thread reply\): Which one/);
    assert.match(d.text, /\[DM with ana\]/);
  });

  it('addressedBy matches names case-insensitively, next to punctuation', () => {
    const m = { ref: 'C:1', channelId: 'C', ts: '1', at: 1, who: 'x', userId: 'UX', text: 'thoughts, UTKARSH?', permalink: null, threadTs: null, mine: false, mention: false };
    assert.deepEqual(addressedBy(m, 'channel', me, new Set()), ['name']);
  });

  it('turns Slack markup into plain text', () => {
    assert.equal(plainText('Hey <@UME> see <#C1|general> &amp; <https://x.dev|the doc> <!here>', new Map([['UME', 'me']])), 'Hey @me see #general & the doc @here');
  });
});

describe('triage: reading the model and building items', () => {
  const { candidates: c, context } = candidates(matches, me, start);
  const d = describeCandidates(c, context);
  const mid = (m: SlackMatch) => [...d.refs.entries()].find(([, r]) => r === refOf(m))![0];

  it('reads the model’s items back to messages, dropping made-up refs and kinds', () => {
    const reply = `Here:\n\`\`\`json\n${JSON.stringify({
      items: [
        { kind: 'bug', ref: mid(M.crash), refs: [mid(M.crash), mid(M.crash2), 'm999'], summary: 'Share sheet crashes on iOS 18' },
        { kind: 'chatter', ref: mid(M.deploy), summary: 'Deploy done' },
        { kind: 'ask', ref: 'm999', summary: 'made up' },
      ],
    })}\n\`\`\``;
    const drafts = readTriage(reply, d.refs)!;
    assert.deepEqual(drafts, [{ kind: 'bug', ref: refOf(M.crash), refs: [refOf(M.crash), refOf(M.crash2)], summary: 'Share sheet crashes on iOS 18' }]);
    assert.equal(readTriage('no json here', d.refs), null);
    assert.deepEqual(readTriage('{"items": []}', d.refs), []);
  });

  it('builds items from Slack’s data, newest first; the id is the oldest message it covers', () => {
    const drafts: TriageDraft[] = [
      { kind: 'bug', ref: refOf(M.crash), refs: [refOf(M.crash), refOf(M.crash2)], summary: 'Share sheet crashes on iOS 18' },
      { kind: 'feature', ref: refOf(M.named), refs: [refOf(M.named)], summary: 'Dark mode for the dashboard' },
      { kind: 'ask', ref: refOf(M.review), refs: [refOf(M.review)], summary: 'Review Ana’s PR' },
    ];
    const items = buildItems(drafts, c);
    assert.deepEqual(items.map((i) => i.kind), ['feature', 'ask', 'bug']);
    const bug = items.find((i) => i.kind === 'bug')!;
    assert.equal(bug.id, refOf(M.crash));
    assert.equal(bug.who, 'cy');
    assert.equal(bug.channel, '#general');
    assert.equal(bug.messages, 2);
    assert.equal(bug.at, at('2026-11-24T15:00:00Z'));
    assert.ok(bug.permalink!.startsWith('https://demo.slack.com/archives/C1/'));
    assert.deepEqual(items.find((i) => i.kind === 'ask')!.channelKind, 'dm');
  });

  it('dedupes: drafts sharing a message are one item', () => {
    const items = buildItems(
      [
        { kind: 'bug', ref: refOf(M.crash), refs: [refOf(M.crash)], summary: 'Share sheet crashes' },
        { kind: 'bug', ref: refOf(M.crash2), refs: [refOf(M.crash2), refOf(M.crash)], summary: 'Crash when sharing' },
      ],
      c,
    );
    assert.equal(items.length, 1);
    assert.equal(items[0]!.summary, 'Share sheet crashes');
    assert.equal(items[0]!.messages, 2);
  });

  it('drops an ask nobody addressed to the user, and items about the user’s own messages', () => {
    const items = buildItems(
      [
        { kind: 'ask', ref: refOf(M.deploy), refs: [refOf(M.deploy)], summary: 'Deploy?' },
        { kind: 'ask', ref: refOf(M.mine), refs: [refOf(M.mine)], summary: 'Logo' },
      ],
      c,
    );
    assert.deepEqual(items, []);
  });

  it('keywords stand in when the model fails: bugs, features, and asks only when addressed', () => {
    const drafts = factsTriage(c);
    const kinds = new Map(drafts.map((x) => [x.ref, x.kind]));
    assert.equal(kinds.get(refOf(M.crash)), 'bug');
    assert.equal(kinds.get(refOf(M.named)), 'feature');
    assert.equal(kinds.get(refOf(M.review)), 'ask');
    assert.equal(kinds.get(refOf(M.threadAsk)), 'ask');
    assert.ok(!kinds.has(refOf(M.deploy)));
  });

  it('the Workspace agent gets the summary, who asked, where, the permalink and the Slack text', () => {
    const [bug] = buildItems([{ kind: 'bug', ref: refOf(M.crash), refs: [refOf(M.crash), refOf(M.crash2)], summary: 'Share sheet crashes on iOS 18' }], c);
    const p = workPrompt(bug!, 'req_1', 'UTC');
    assert.match(p, /a bug report from cy in #general/);
    assert.match(p, /passing requestId req_1/);
    assert.match(p, /Who asked: cy/);
    assert.match(p, /Slack link: https:\/\/demo\.slack\.com\/archives\/C1\//);
    assert.match(p, /> cy: The share sheet crashes on iOS 18\n> di: Same crash here/);
    assert.equal(requestText(bug!), 'Slack bug report from cy: Share sheet crashes on iOS 18');
  });

  it('a mark follows its item by id, or by a shared message', () => {
    const mark: TriageMark = { id: 'C1:1', refs: ['C1:1', 'C1:2'], dismissedAt: 1, work: null };
    assert.equal(markOf({ id: 'C1:1', refs: [] }, [mark]), mark);
    assert.equal(markOf({ id: 'C1:0', refs: ['C1:0', 'C1:2'] }, [mark]), mark);
    assert.equal(markOf({ id: 'C1:9', refs: ['C1:9'] }, [mark]), null);
  });
});

describe('SlackSummaries (Composio mocked)', () => {
  const c1 = ch('C1', 'general');
  const page = (list: SlackMatch[], pages = 1) => ({ messages: { matches: list, paging: { page: 1, pages } } });
  const bugMsg = msg(c1, now - HOUR, 'UBO', 'bo', 'Login is broken on staging');
  const askMsg = msg(c1, now - 2 * HOUR, 'UCY', 'cy', '<@UME> can you approve the release?');
  const chatter = msg(c1, now - 3 * HOUR, 'UDI', 'di', 'Lunch at 1?');

  function setup(over: Partial<SlackDeps> = {}, list: SlackMatch[] = [bugMsg, askMsg, chatter]) {
    let clock = now;
    const slugs: string[] = [];
    const emitted: SlackSummary[] = [];
    let modelCalls = 0;
    const store = new Map<string, TriageMark>();
    const deps: SlackDeps = {
      configured: () => true,
      connected: async () => true,
      execute: async <T,>(slug: string) => {
        slugs.push(slug);
        if (slug === 'SLACK_TEST_AUTH') return { user_id: 'UME', user: 'utk', team: 'Demo Co' } as T;
        if (slug === 'SLACK_RETRIEVE_DETAILED_USER_INFORMATION') return { user: { real_name: 'Utkarsh B', name: 'utk' } } as T;
        return page(list) as T;
      },
      triage: async (msgs) => {
        modelCalls++;
        return msgs
          .filter((m) => m.text !== 'Lunch at 1?')
          .map((m) => ({ kind: (m.mention ? 'ask' : 'bug') as TriageDraft['kind'], ref: m.ref, refs: [m.ref], summary: `about ${m.who}` }));
      },
      marks: { list: () => [...store.values()], save: (m) => void store.set(m.id, m) },
      request: (id) => (id === 'req_1' ? { status: 'in-progress', orchestratorId: 'w1:t2', paneId: 'p9', sessionLabel: 'Fix login' } : null),
      emit: (s) => emitted.push(s),
      now: () => clock,
      timeZone: () => 'UTC',
      ...over,
    };
    const s = new SlackSummaries(deps);
    return { s, slugs, emitted, store, model: () => modelCalls, tick: (ms: number) => (clock += ms) };
  }

  it('reads Slack with read tools only and serves actionable items, newest first', async () => {
    const t = setup();
    const out = await t.s.refresh();
    assert.equal(out.state, 'ready');
    assert.equal(out.windowStart, at('2026-11-24T00:00:00Z'));
    assert.equal(out.team, 'Demo Co');
    assert.equal(out.source, 'model');
    assert.deepEqual(out.items.map((i) => [i.kind, i.who]), [['bug', 'bo'], ['ask', 'cy']]);
    assert.ok(t.slugs.every((x) => READ_TOOLS.has(x)));
    assert.deepEqual(t.slugs, ['SLACK_TEST_AUTH', 'SLACK_RETRIEVE_DETAILED_USER_INFORMATION', 'SLACK_SEARCH_MESSAGES']);
    assert.equal(t.emitted.at(-1)!.refreshing, false);
    // Server-only fields never reach the apps.
    assert.ok(!('sources' in out.items[0]!) && !('refs' in out.items[0]!));
  });

  it('throttles refreshes to one per minute and reuses the triage when the messages did not change', async () => {
    const t = setup();
    await t.s.refresh();
    await t.s.refresh();
    assert.equal(t.slugs.length, 3); // the second press inside a minute read nothing
    t.tick(MIN_GAP_MS);
    await t.s.refresh();
    assert.deepEqual(t.slugs.slice(3), ['SLACK_SEARCH_MESSAGES']); // who-am-I is cached
    assert.equal(t.model(), 1);
  });

  it('nothing actionable is an empty list (the apps hide the card)', async () => {
    const t = setup({}, [chatter]);
    const out = await t.s.refresh();
    assert.equal(out.state, 'ready');
    assert.deepEqual(out.items, []);
  });

  it('works without the users:read scope: the handle alone names the user', async () => {
    const t = setup({
      execute: async <T,>(slug: string) => {
        if (slug === 'SLACK_TEST_AUTH') return { user_id: 'UME', user: 'utk' } as T;
        if (slug === 'SLACK_RETRIEVE_DETAILED_USER_INFORMATION') throw new Error('missing_scope');
        return page([msg(c1, now - HOUR, 'UBO', 'bo', 'utk can you look at this?')]) as T;
      },
      triage: async () => null,
    });
    const out = await t.s.refresh();
    assert.equal(out.source, 'facts');
    assert.deepEqual(out.items.map((i) => [i.kind, i.addressed]), [['ask', ['name']]]);
  });

  it('Dismiss hides an item for good, across refreshes', async () => {
    const t = setup();
    const first = await t.s.refresh();
    const bug = first.items[0]!;
    const after = t.s.dismiss(bug.id)!;
    assert.deepEqual(after.items.map((i) => i.kind), ['ask']);
    assert.deepEqual(t.emitted.at(-1)!.items.map((i) => i.kind), ['ask']);
    t.tick(MIN_GAP_MS);
    assert.deepEqual((await t.s.refresh()).items.map((i) => i.kind), ['ask']);
    assert.equal(t.s.dismiss('nope'), null);
  });

  it('"Work on it" ties the item to its request, with the request’s live status and Session', async () => {
    const t = setup();
    const first = await t.s.refresh();
    const out = t.s.worked(first.items[0]!.id, 'ws1', 'req_1')!;
    const work = out.items[0]!.work!;
    assert.deepEqual({ ...work, at: 0 }, { workspaceId: 'ws1', requestId: 'req_1', at: 0, status: 'in-progress', orchestratorId: 'w1:t2', paneId: 'p9', sessionLabel: 'Fix login' });
    assert.ok(t.s.carries('req_1'));
    assert.ok(!t.s.carries('req_2'));
    assert.equal(out.items[1]!.work, null);
    // The server keeps the Slack text for the agent, never in what it serves.
    assert.equal(t.s.item(first.items[0]!.id)!.sources[0]!.text, 'Login is broken on staging');
  });

  it('stops paging once a page reaches the window start', async () => {
    let pages = 0;
    const t = setup({
      execute: async <T,>(slug: string) => {
        if (slug === 'SLACK_TEST_AUTH') return { user_id: 'UME' } as T;
        if (slug === 'SLACK_RETRIEVE_DETAILED_USER_INFORMATION') return {} as T;
        pages++;
        return page([msg(c1, now - HOUR, 'UBO', 'bo', 'a'), msg(c1, now - 30 * HOUR, 'UBO', 'bo', 'b')], 5) as T;
      },
    });
    await t.s.refresh();
    assert.equal(pages, 1);
  });

  it('says not-connected when Slack is not connected, and no-composio without a key', async () => {
    const off = setup({ connected: async () => false });
    assert.equal((await off.s.refresh()).state, 'not-connected');
    assert.deepEqual(off.slugs, []);
    const none = setup({ configured: () => false });
    assert.equal(none.s.current().state, 'no-composio');
    assert.equal((await none.s.refresh()).state, 'no-composio');
  });

  it('keeps the last list and says why when a read fails', async () => {
    let fail = false;
    const base = setup();
    const t = setup({
      execute: async <T,>(slug: string, args: Record<string, unknown>) => {
        if (fail) throw new Error('Composio 429: rate limited');
        return (await base.s['deps'].execute<T>(slug, args)) as T;
      },
    });
    await t.s.refresh();
    fail = true;
    t.tick(MIN_GAP_MS);
    const out = await t.s.refresh();
    assert.equal(out.state, 'error');
    assert.match(out.error!, /rate limited/);
    assert.equal(out.items.length, 2);
  });
});

// Keep the wire shape honest: every item the server can serve has these fields.
const _shape: SlackTriageItem = { id: '', kind: 'bug', summary: '', who: '', channel: '', channelKind: 'channel', at: 0, permalink: null, messages: 1, addressed: [], work: null };
void _shape;
