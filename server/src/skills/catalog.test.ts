import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { parseSkillPage, parseCount } from './audits.ts';
import { createCatalog, parseSearch } from './catalog.ts';

const fx = (n: string) => fs.readFileSync(new URL(`./fixtures/${n}`, import.meta.url), 'utf8');
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

test('parseSearch keeps well-formed rows and drops the rest', () => {
  const r = parseSearch(JSON.parse(fx('search.json')))!;
  assert.equal(r.count, 2);
  assert.equal(r.skills[0]!.id, 'vercel-labs/agent-skills/vercel-react-best-practices');
  const bad = parseSearch({ skills: [{ source: 'a/b', skillId: 'x', name: 'x', installs: 'many' }, { source: '../x', skillId: 'y', name: 'y' }, 5, { source: 'a/b/c', skillId: 'z', name: 'z' }] })!;
  assert.deepEqual(bad.skills.map((s) => [s.id, s.installs]), [['a/b/x', 0]]);
  assert.equal(parseSearch({ nope: 1 }), null);
});

test('skill page fixture: stars, first seen, the three audits', () => {
  const f = parseSkillPage(fx('skill-page.html'), 7);
  assert.equal(f.stars, 35500);
  assert.equal(f.installs, 962900);
  assert.equal(f.firstSeen, 'Jan 19, 2026');
  assert.deepEqual(f.audits, { genTrust: { verdict: 'Pass' }, socket: { verdict: 'Pass' }, snyk: { verdict: 'Pass' }, fetchedAt: 7 });
});

test('parsing is defensive: missing fields are absent, garbage never throws', () => {
  assert.deepEqual(parseSkillPage(''), {});
  assert.deepEqual(parseSkillPage('<div>Security Audits</div><div>Snyk</div><div>3 alerts</div>', 1).audits, { snyk: { verdict: 'Alerts', alerts: 3 }, fetchedAt: 1 });
  assert.equal(parseSkillPage('<span>GitHub Stars</span><span>lots</span>').stars, undefined);
  assert.equal(parseCount('1.2M'), 1_200_000);
});

test('search: validates the host, caches 5 min, serves stale on error, empty with an error word on total failure', async () => {
  let t = 1_000_000;
  let calls = 0;
  let mode: 'ok' | 'down' | 'junk' = 'ok';
  const urls: string[] = [];
  const catalog = createCatalog({
    now: () => t,
    fetch: (async (u: string) => {
      urls.push(u);
      calls++;
      if (mode === 'down') throw new Error('offline');
      return mode === 'junk' ? new Response('<html>', { status: 200 }) : json(JSON.parse(fx('search.json')));
    }) as unknown as typeof fetch,
  });
  const a = await catalog.search('React', 5);
  assert.equal(a.count, 2);
  assert.equal(urls[0], 'https://skills.sh/api/search?q=React&limit=5');
  await catalog.search('react', 5);
  assert.equal(calls, 1, 'cached (case-insensitive key)');
  t += 6 * 60_000;
  mode = 'down';
  const stale = await catalog.search('react', 5);
  assert.equal(stale.stale, true);
  assert.equal(stale.count, 2);
  const none = await catalog.search('other', 5);
  assert.deepEqual(none, { skills: [], count: 0, error: 'unreachable' });
  mode = 'junk';
  assert.equal((await catalog.search('junk')).error, 'bad-response');
});

test('search: per-process rate limit', async () => {
  const catalog = createCatalog({ now: () => 5, fetch: (async () => json({ skills: [], count: 0 })) as unknown as typeof fetch });
  let last;
  for (let i = 0; i < 40; i++) last = await catalog.search(`q${i}`);
  assert.equal(last!.error, 'rate-limited');
});

test('never leaves skills.sh: a redirect to another host is refused', async () => {
  const hosts: string[] = [];
  const catalog = createCatalog({
    fetch: (async (u: string) => {
      hosts.push(new URL(u).hostname);
      return new Response(null, { status: 308, headers: { location: hosts.length === 1 ? 'https://www.skills.sh/api/search' : 'https://evil.example/x' } });
    }) as unknown as typeof fetch,
  });
  assert.equal((await catalog.search('x')).error, 'unreachable');
  assert.deepEqual(hosts, ['skills.sh', 'www.skills.sh']);
});

test('detail: parses the page, follows the www redirect, 404 and bad names', async () => {
  const catalog = createCatalog({
    fetch: (async (u: string) =>
      u.startsWith('https://skills.sh/')
        ? new Response(null, { status: 308, headers: { location: u.replace('https://skills.sh', 'https://www.skills.sh') } })
        : u.endsWith('/gone')
          ? new Response('', { status: 404 })
          : new Response(fx('skill-page.html'), { status: 200 })) as unknown as typeof fetch,
  });
  const d = (await catalog.detail('vercel-labs', 'agent-skills', 'vercel-react-best-practices')).detail!;
  assert.equal(d.stars, 35500);
  assert.equal(d.id, 'vercel-labs/agent-skills/vercel-react-best-practices');
  assert.equal((await catalog.detail('a', 'b', 'gone')).error, 'not-found');
  assert.equal((await catalog.detail('..', 'b', 'c')).error, 'not-found');
});
