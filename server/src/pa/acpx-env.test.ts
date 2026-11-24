import { test } from 'node:test';
import assert from 'node:assert/strict';
import { acpxEnv } from './acpx.ts';

// A server started inside a herdr pane passed HERDR_PANE_ID to its background Claude runs (Workspace profiles, logo
// runs), and herdr bound their headless sessions to that pane: the primary checkout's tab got capacitr-app's profile
// run, refused as headless, and was read from its screen from then on.
test('background Claude runs never carry the herdr pane identity', () => {
  const env = acpxEnv({ PATH: '/usr/bin', HOME: '/h', HERDR_PANE_ID: 'w13P:p1', HERDR_TAB_ID: 'w13P:t1', HERDR_WORKSPACE_ID: 'w13P', HERDR_ENV: '1', HERDR_SOCKET_PATH: '/s' });
  for (const k of ['HERDR_PANE_ID', 'HERDR_TAB_ID', 'HERDR_WORKSPACE_ID', 'HERDR_ENV']) assert.equal(env[k], undefined, k);
  assert.equal(env.HOME, '/h');
  assert.equal(env.HERDR_SOCKET_PATH, '/s', 'the socket stays: a run may still call herdr');
  assert.ok(env.PATH?.includes('/usr/bin'));
});
