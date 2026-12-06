import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

/** Pending `request_secret` cards survive a server restart (a new `SecretRequests` on the same file); values never persist. */
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-secret-persist-')));
process.env.SHEPHRD_DATA_DIR = path.join(tmp, 'data');
fs.mkdirSync(process.env.SHEPHRD_DATA_DIR, { recursive: true });
const { SecretRequests, secretCard } = await import('./requests.ts');
const { execFileSync } = await import('node:child_process');

const repo = path.join(tmp, 'repo');
fs.mkdirSync(repo);
execFileSync('git', ['init', '-q'], { cwd: repo });
fs.writeFileSync(path.join(repo, '.gitignore'), '.env\n');
const file = path.join(tmp, 'data', 'secret-requests.json');
const workspace = { id: 'w1', name: 'shop', root: repo, orchestrators: [] } as never;
const caller = { workspace, orchestrator: null, paneId: null, level: 'workspace' as const };
const VALUE = 'sk-live-PERSIST-ME-NOT-123456';

// The service's own timers are unref'd (they never hold the server open); keep the test process alive.
const keepAlive = setInterval(() => {}, 1000);

describe('secret requests across a restart', () => {
  after(() => clearInterval(keepAlive));
  it('the card is restored, answering writes the file and the reconnecting wait resolves; the value is never on disk', async () => {
    const before = new SecretRequests(Date.now, file);
    const req = await before.open(caller, { name: 'STRIPE_KEY', why: 'billing', howTo: '1. Go.', target: path.join(repo, '.env') }, [repo, tmp]);
    const first = before.wait(req.id, 20); // the long poll that dies with the server
    assert.equal(await first, 'pending');

    const after = new SecretRequests(Date.now, file); // "restart"
    const cards = after.forWorkspace('w1').map(secretCard);
    assert.equal(cards.length, 1);
    assert.equal(cards[0]!.id, `vault:${req.id}`);
    assert.equal(cards[0]!.secret?.name, 'STRIPE_KEY');

    const waiting = after.wait(req.id, 5000); // the bridge's retried poll
    await after.answer(req.id, { value: VALUE });
    assert.deepEqual(await waiting, { saved: true, name: 'STRIPE_KEY', path: path.join(repo, '.env') });
    assert.match(fs.readFileSync(path.join(repo, '.env'), 'utf8'), /STRIPE_KEY=/);
    assert.equal(after.forWorkspace('w1').length, 0);
    assert.ok(!fs.readFileSync(file, 'utf8').includes(VALUE));
    assert.equal(new SecretRequests(Date.now, file).forWorkspace('w1').length, 0);
  });

  it('a restored card stays without a caller until it expires, and expiry clears it by itself', async () => {
    const a = new SecretRequests(Date.now, file);
    const req = await a.open(caller, { name: 'OTHER_KEY', why: 'x', howTo: '1. Go.', target: path.join(repo, '.env') }, [repo, tmp], 150);
    const b = new SecretRequests(Date.now, file);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(b.forWorkspace('w1').length, 1, 'no poll for longer than nothing, still shown');
    let changes = 0;
    b.onChange = () => changes++;
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(changes > 0, 'the timer cleared the card and told the feed');
    assert.equal(b.forWorkspace('w1').length, 0);
    assert.equal(new SecretRequests(Date.now, file).forWorkspace('w1').length, 0, 'an expired request is not restored');
  });
});
