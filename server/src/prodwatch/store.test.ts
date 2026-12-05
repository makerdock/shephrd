import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PRODWATCH_DEFAULT_SETTINGS, type Anomaly, type DataSource } from '@shephrd/shared';
import {
  bumpBudget,
  deleteSource,
  getAnomaly,
  getAnomalyByFingerprint,
  getSettings,
  getSource,
  getSourceByKind,
  listAnomalies,
  listSources,
  parseSettingsPatch,
  readBudget,
  recordScan,
  saveAnomaly,
  setAnomalyState,
  setSettings,
  setSourceStatus,
  upsertSource,
} from './store.ts';

// The shared SHEPHRD_DATA_DIR is a temp dir (npm test); ids are unique to this file so parallel test files don't collide.
const WS = 'pw-test-ws';

function source(over: Partial<DataSource> = {}): DataSource {
  return {
    id: 'pw-src-1',
    workspaceId: WS,
    kind: 'sentry',
    status: 'detected',
    evidence: ['package.json: @sentry/nextjs'],
    connection: null,
    cadenceMs: 600_000,
    lastScanAt: null,
    cursor: null,
    baseline: null,
    error: null,
    createdAt: 1000,
    ...over,
  };
}

function anomaly(over: Partial<Anomaly> = {}): Anomaly {
  return {
    id: 'pw-an-1',
    workspaceId: WS,
    sourceId: 'pw-src-1',
    fingerprint: 'fp1',
    kind: 'new-error-group',
    severity: 'medium',
    firstSeen: 10,
    lastSeen: 20,
    count: 1,
    state: 'open',
    cooldownUntil: null,
    requestId: null,
    prUrl: null,
    issueUrl: null,
    cardId: null,
    summary: 'TypeError in checkout',
    evidenceRedacted: ['at pay (checkout.ts:1)'],
    ...over,
  };
}

test('settings default to detect-only and patch', () => {
  assert.equal(PRODWATCH_DEFAULT_SETTINGS.mode, 'detect-only');
  assert.deepEqual(getSettings(), PRODWATCH_DEFAULT_SETTINGS);
  const s = setSettings({ mode: 'on', caps: { researchPerDay: 1 } });
  assert.equal(s.mode, 'on');
  assert.equal(s.caps.researchPerDay, 1);
  assert.equal(s.caps.cardsPerWorkspacePerDay, 3);
  assert.deepEqual(getSettings(), s);
  setSettings({ mode: 'detect-only', caps: PRODWATCH_DEFAULT_SETTINGS.caps });
});

test('parseSettingsPatch validates', () => {
  assert.deepEqual(parseSettingsPatch({ mode: 'off' }), { mode: 'off' });
  assert.equal(parseSettingsPatch({ mode: 'sometimes' }), null);
  assert.equal(parseSettingsPatch({ caps: { researchPerDay: -1 } }), null);
  assert.equal(parseSettingsPatch({ caps: { nope: 1 } }), null);
  assert.equal(parseSettingsPatch([]), null);
});

test('sources: upsert keeps id per (workspace, kind), status and scan updates, delete', () => {
  const a = upsertSource(source());
  assert.deepEqual(getSource(a.id), a);
  const again = upsertSource(source({ id: 'other-id', status: 'connected', connection: { via: 'composio', ref: 'sentry' }, createdAt: 5000 }));
  assert.equal(again.id, 'pw-src-1');
  assert.equal(again.createdAt, 1000);
  assert.equal(listSources(WS).length, 1);
  assert.deepEqual(getSourceByKind(WS, 'sentry')?.connection, { via: 'composio', ref: 'sentry' });
  recordScan('pw-src-1', 99, 'cur', { mean: 2 });
  assert.deepEqual(getSource('pw-src-1')?.baseline, { mean: 2 });
  assert.equal(getSource('pw-src-1')?.lastScanAt, 99);
  setSourceStatus('pw-src-1', 'error', 'HTTP 500');
  assert.equal(getSource('pw-src-1')?.error, 'HTTP 500');
  assert.equal(listSources('nobody').length, 0);
  deleteSource('pw-src-1');
  assert.equal(getSource('pw-src-1'), null);
});

test('anomalies: save, lookup by fingerprint, open filter, state change', () => {
  saveAnomaly(anomaly());
  saveAnomaly(anomaly({ id: 'pw-an-2', fingerprint: 'fp2', state: 'dismissed', lastSeen: 30 }));
  assert.deepEqual(getAnomaly('pw-an-1'), anomaly());
  assert.equal(getAnomalyByFingerprint('pw-src-1', 'fp2')?.id, 'pw-an-2');
  assert.deepEqual(listAnomalies({ workspaceId: WS }).map((a) => a.id), ['pw-an-2', 'pw-an-1']);
  assert.deepEqual(listAnomalies({ workspaceId: WS, openOnly: true }).map((a) => a.id), ['pw-an-1']);
  setAnomalyState('pw-an-1', 'resolved');
  assert.equal(listAnomalies({ workspaceId: WS, openOnly: true }).length, 0);
});

test('budget counts per day', () => {
  const day1 = new Date(2030, 0, 5, 12).getTime();
  const day2 = new Date(2030, 0, 6, 12).getTime();
  assert.deepEqual(readBudget(day1), { day: '2030-01-05', researchSessions: 0, sourceCalls: 0, cards: 0 });
  bumpBudget('cards', 1, day1);
  bumpBudget('sourceCalls', 4, day1);
  assert.deepEqual(bumpBudget('cards', 1, day1), { day: '2030-01-05', researchSessions: 0, sourceCalls: 4, cards: 2 });
  assert.equal(readBudget(day2).cards, 0);
});

test('secrets bound to a column are redacted on the way in', () => {
  const key = 'sk-' + 'a'.repeat(40);
  saveAnomaly(anomaly({ id: 'pw-an-3', fingerprint: 'fp3', summary: `token ${key} leaked` }));
  assert.ok(!getAnomaly('pw-an-3')?.summary.includes(key));
});
