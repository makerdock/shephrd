import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PRODWATCH_DEFAULT_SETTINGS } from '@shephrd/shared';
import type { ProdWatchResponse, ShephrdEvent } from '@shephrd/shared';

// The same JSON the Swift decode tests use (mac/Tests/ShephrdTests/ProdWatchDecodingTests.swift).
const RESPONSE: ProdWatchResponse = {
  state: {
    budget: { day: '2030-01-05', researchSessions: 1, sourceCalls: 4, cards: 2 },
    sources: [
      {
        id: 's1',
        workspaceId: 'w1',
        kind: 'firebase-crashlytics',
        status: 'connected',
        evidence: ['package.json: @sentry/nextjs'],
        connection: { via: 'composio', ref: 'sentry' },
        cadenceMs: 600000,
        lastScanAt: 99,
        cursor: 'c',
        baseline: { mean: 2 },
        error: null,
        createdAt: 1000,
      },
    ],
    anomalies: [
      {
        id: 'a1',
        workspaceId: 'w1',
        sourceId: 's1',
        fingerprint: 'fp1',
        kind: 'error-spike',
        severity: 'high',
        firstSeen: 10,
        lastSeen: 20,
        count: 3,
        state: 'fix-ready',
        cooldownUntil: null,
        requestId: null,
        prUrl: 'https://github.com/o/r/pull/1',
        issueUrl: null,
        cardId: null,
        summary: 'TypeError in checkout',
        evidenceRedacted: ['at pay (checkout.ts:1)'],
      },
    ],
    lastTickAt: null,
  },
  settings: PRODWATCH_DEFAULT_SETTINGS,
};

test('prodwatch defaults', () => {
  assert.deepEqual(PRODWATCH_DEFAULT_SETTINGS, {
    mode: 'detect-only',
    caps: { researchPerDay: 3, cardsPerWorkspacePerDay: 3, sourceCallsPerDay: 500 },
  });
});

test('ProdWatchResponse and its event round-trip as JSON', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(RESPONSE)), RESPONSE);
  const ev: ShephrdEvent = { type: 'prodwatch', state: RESPONSE.state };
  assert.equal(JSON.parse(JSON.stringify(ev)).type, 'prodwatch');
});
