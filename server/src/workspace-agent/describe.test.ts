import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

/**
 * Image describing for a text-only orchestrator model (describe.ts): which models are treated as sighted, and
 * the describe call's endpoint/auth/fallback behaviour with `fetch` stubbed.
 */
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-describe-')));
process.env.SHEPHRD_DATA_DIR = tmp;
process.env.SHEPHRD_ENV_FILE = path.join(tmp, 'does-not-exist.env');
const { supportsImages, describeImages } = await import('./describe.ts');

const block = { type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/png', data: 'aGk=' } };
const endpoint = { ANTHROPIC_BASE_URL: 'https://inference.baseten.co', ANTHROPIC_AUTH_TOKEN: 'k' };

describe('supportsImages', () => {
  it('passes the Anthropic default and known sighted slugs', () => {
    for (const m of [null, 'zai-org/GLM-5.3', 'zai-org/GLM-5.3-Flash', 'moonshotai/Kimi-K3.1-Pro', 'deepseek-ai/DeepSeek-V4.1-Flash'])
      assert.equal(supportsImages(m), true, String(m));
  });

  it('flags known text-only slugs', () => {
    for (const m of ['deepseek-ai/DeepSeek-V4-Flash-0731', 'deepseek-ai/DeepSeek-V4-Pro-0813', 'openai/gpt-oss-120b'])
      assert.equal(supportsImages(m), false, m);
  });
});

describe('describeImages', () => {
  it('posts the blocks to the endpoint and joins the text reply', async () => {
    let seen: { url: string; auth: string | null; model: string; images: number } | null = null;
    const orig = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(String(init?.body));
      seen = {
        url: String(url),
        auth: new Headers(init?.headers).get('authorization'),
        model: body.model,
        images: body.messages[0].content.filter((c: { type: string }) => c.type === 'image').length,
      };
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'Image 1: a chart' }] }));
    };
    try {
      const out = await describeImages([block, block], endpoint);
      assert.equal(out, 'Image 1: a chart');
      assert.deepEqual(seen, { url: 'https://inference.baseten.co/v1/messages', auth: 'Bearer k', model: 'zai-org/GLM-5.3-Flash', images: 2 });
    } finally {
      globalThis.fetch = orig;
    }
  });

  it('returns null without a third-party endpoint or on a failed call', async () => {
    assert.equal(await describeImages([block], {}), null);
    const orig = globalThis.fetch;
    globalThis.fetch = async () => new Response('nope', { status: 500 });
    try {
      assert.equal(await describeImages([block], endpoint), null);
    } finally {
      globalThis.fetch = orig;
    }
  });
});
