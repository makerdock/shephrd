import { orchestratorModelEnv } from './model.ts';

/**
 * Images a user attaches reach the Workspace agent as base64 image blocks (`tabs/new-tab.ts` `imageBlocks`). A
 * text-only orchestrator model (a DeepSeek Flash on Baseten, say) answers the whole turn with a 400 before it
 * can think, so the blocks can't be sent at all. Instead this module describes them — one cheap vision call on
 * the orchestrator's own configured endpoint — and `send()` swaps the blocks for the descriptions. When the
 * describe fails, the image paths in the message text still go through: a turn never hard-fails on an image.
 */

/** The vision model a describe runs on: the cheapest sighted slug the orchestrator endpoint is expected to serve. */
const DESCRIBER_MODEL = 'zai-org/GLM-5.3-Flash';

const PROMPT =
  'These images came with a message to a coding agent that cannot see them. Describe each one faithfully: ' +
  'what it shows and any readable text in it, error messages verbatim. Answer one line per image: `Image N: <description>`.';

/** Model ids (or distinctive parts) an orchestrator may be set to that reject image input. */
const NO_VISION = /deepseek-v4-flash-0731|deepseek-v4-pro|nemotron-3-ultra|gpt-oss-120b|beam-1\.0/i;

/**
 * Whether the orchestrator's configured model takes image blocks. `null` is the Anthropic default, which does.
 * Unknown ids pass the images through: a new text-only slug costs one failed turn to discover rather than a
 * describe call for every image meanwhile.
 */
export function supportsImages(model: string | null): boolean {
  return model === null || !NO_VISION.test(model);
}

interface ImageBlock {
  type: 'image';
  source: { type: 'base64'; media_type: string; data: string };
}

/**
 * `Image N: <description>` lines for the blocks, or null when the describe couldn't run (no third-party
 * endpoint configured, the call failed, or it answered nothing). One call describes every image in the message.
 */
export async function describeImages(
  blocks: ImageBlock[],
  env: Record<string, string | undefined> = orchestratorModelEnv().env,
): Promise<string | null> {
  const base = env.ANTHROPIC_BASE_URL?.replace(/\/+$/, '');
  if (!base) return null; // the default Anthropic endpoint never runs a text-only model here
  const token = env.ANTHROPIC_AUTH_TOKEN;
  const res = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'anthropic-version': '2023-06-01',
      ...(token ? { authorization: `Bearer ${token}`, 'x-api-key': token } : {}),
    },
    body: JSON.stringify({
      model: DESCRIBER_MODEL,
      max_tokens: 1024,
      messages: [{ role: 'user', content: [...blocks, { type: 'text', text: PROMPT }] }],
    }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) return null;
  const body = (await res.json()) as { content?: { type?: string; text?: string }[] };
  const text = (body.content ?? [])
    .filter((b) => b.type === 'text' && b.text?.trim())
    .map((b) => b.text!.trim())
    .join('\n');
  return text || null;
}
