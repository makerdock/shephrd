import { query } from '@anthropic-ai/claude-agent-sdk';
import { headlessEnv } from './scope.ts';

/**
 * The cheapest model run that works: one tool-less Haiku turn on your Claude Code login, not persisted, with no
 * settings loaded. Used by routines' yes/no checks, the close button's summary and artifact quick actions (which pin
 * `claude-haiku-5-5`). Resolves to the reply text ('' when
 * the turn ends without a successful result) and throws when the run itself fails. A cold call takes ~10 s (the CLI
 * starts), a warm one ~2 s.
 */
export async function askHaiku(prompt: string, model = 'haiku'): Promise<string> {
  const q = query({ prompt, options: { model, maxTurns: 1, tools: [], persistSession: false, settingSources: [], env: headlessEnv() } });
  let out = '';
  for await (const m of q) if (m.type === 'result' && m.subtype === 'success') out = m.result;
  return out;
}
