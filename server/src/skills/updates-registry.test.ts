import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { makeFixture, SKILL_MD } from './fixture.test-util.ts';
import { registryOf } from './routes.ts';
import { SkillsService } from './service.ts';
import { createUpdates } from './updates.ts';
import { readRegistry } from './registry.ts';

// T4's checker against T2's real registry (a local "GitHub" in the fixture).
const fx = makeFixture();
after(() => fx.cleanup());

test('the checker records `update` in the real registry and never touches the pin, state or hash', async () => {
  const events: string[] = [];
  const svc = new SkillsService({ paths: fx.paths, fetch: { base: fx.base }, emit: (e) => events.push(e.type) });
  const sha1 = fx.commit('acme/skills', { 'skills/demo/SKILL.md': SKILL_MD('demo') });
  const s = await svc.import({ source: { repo: 'acme/skills/demo' } }, 'user');
  const updates = createUpdates({ registry: registryOf(svc), remote: { remoteUrl: (r) => `${fx.base}/${r}.git`, allowProtocol: 'user' } });

  assert.equal((await updates.check(s.id)).update, undefined);
  fx.commit('acme/skills', { 'skills/demo/SKILL.md': SKILL_MD('demo', 'x: 2\n') });
  const out = await updates.check(s.id);
  assert.ok(out.update && out.update.ref !== sha1);

  const [stored] = readRegistry(fx.paths.registry);
  assert.deepEqual(stored!.update, out.update);
  assert.equal(stored!.source.ref, sha1);
  assert.equal(stored!.hash, s.hash);
  assert.equal(stored!.state, 'pending-review');
  assert.ok(events.includes('skills'));
  // A second check of the same commit keeps the recorded entry (same foundAt).
  assert.deepEqual((await updates.check(s.id)).update, out.update);
  await updates.checkAll();
});
