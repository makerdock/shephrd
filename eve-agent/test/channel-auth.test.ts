import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shephrdServer } from '../agent/channels/eve.ts';

process.env.SHEPHRD_EVE_SECRET = 'secret-for-test';
const call = async (headers: Record<string, string>) => shephrdServer()(new Request('http://x/eve/v1/info', { headers }));

test('a wrong or missing bearer is not accepted', async () => {
  assert.equal(await call({}), null);
  assert.equal(await call({ authorization: 'Bearer nope', 'x-shephrd-workspace': 'w1' }), null);
});

test('the right bearer with a Workspace is that Workspace\'s principal', async () => {
  const id = (await call({ authorization: 'Bearer secret-for-test', 'x-shephrd-workspace': 'w1' })) as unknown as { principalId: string; attributes: { workspaceId: string } };
  assert.equal(id.principalId, 'workspace:w1');
  assert.equal(id.attributes.workspaceId, 'w1');
});

test('the right bearer without the header is the control caller, with no Workspace', async () => {
  const id = (await call({ authorization: 'Bearer secret-for-test' })) as unknown as { principalId: string; attributes?: unknown };
  assert.equal(id.principalId, 'shephrd:control');
  assert.deepEqual(id.attributes, {});
});

test('an invalid Workspace header and any browser request are refused', async () => {
  await assert.rejects(call({ authorization: 'Bearer secret-for-test', 'x-shephrd-workspace': '../etc' }));
  await assert.rejects(call({ authorization: 'Bearer secret-for-test', 'x-shephrd-workspace': 'w1', origin: 'http://evil' }));
});
