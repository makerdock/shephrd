import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { wrapLanguageModel } from 'ai';
import { defineAgent } from 'eve';
import { modelGuard } from './lib/model-guard.ts';
import { env } from './lib/shephrd.ts';

/**
 * The model, called directly (no AI Gateway, no Vercel login): any OpenAI Chat Completions endpoint through the AI SDK's
 * OpenAI-compatible provider. Default SubQ (`https://api.subq.ai/v1`, `subq-savant-1.4`). The server passes the values
 * from its settings and env file (server/src/eve/settings.ts); `eve dev` reads the same variables, so a model can be tried
 * by exporting them and restarting.
 *
 * SubQ specifics the defaults respect: temperature is fixed at 1 (eve sends none), `tool_choice` is `auto` only (eve's
 * default), and the window is 4M tokens. `SHEPHRD_EVE_CONTEXT_TOKENS` is where eve compacts, kept well below the
 * window: every turn resends the history, so a smaller working window is cheaper and faster.
 */
const provider = createOpenAICompatible({
  name: 'shephrd-eve',
  baseURL: env('SHEPHRD_EVE_BASE_URL') ?? 'https://api.subq.ai/v1',
  apiKey: env('SHEPHRD_EVE_API_KEY'),
  includeUsage: true,
});

const contextTokens = Number(env('SHEPHRD_EVE_CONTEXT_TOKENS') ?? '');

export default defineAgent({
  // modelGuard: one retry of an early-ended stream or transient failure, and a usage line per call (lib/model-guard.ts).
  model: wrapLanguageModel({ model: provider(env('SHEPHRD_EVE_MODEL') ?? 'subq-savant-1.4'), middleware: modelGuard() }),
  modelContextWindowTokens: Number.isInteger(contextTokens) && contextTokens >= 16_000 ? contextTokens : 400_000,
});
