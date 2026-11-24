import { normalise } from './embed.ts';

/**
 * Optional true-semantic vectors from a local Ollama (`SHEPHRD_MEMORY_EMBEDDINGS=ollama`). Off by default.
 *
 * Loopback only: `SHEPHRD_OLLAMA_URL` (default `http://127.0.0.1:11434`) must point at this Mac, so memory never leaves it
 * through this path either. Model: `SHEPHRD_OLLAMA_EMBED_MODEL` (default `nomic-embed-text`; `ollama pull` it first).
 * Any failure (not running, model missing, timeout) returns null and recall falls back to the built-in hash vectors.
 */

export interface OllamaConfig {
  url: string;
  model: string;
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/** The configured Ollama embedder, or null when it is off or its URL isn't on this machine. */
export function ollamaConfig(env: NodeJS.ProcessEnv = process.env): OllamaConfig | null {
  if ((env.SHEPHRD_MEMORY_EMBEDDINGS ?? '').toLowerCase() !== 'ollama') return null;
  const raw = env.SHEPHRD_OLLAMA_URL || 'http://127.0.0.1:11434';
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (!LOOPBACK.has(u.hostname) || (u.protocol !== 'http:' && u.protocol !== 'https:')) return null;
  return { url: u.origin, model: env.SHEPHRD_OLLAMA_EMBED_MODEL || 'nomic-embed-text' };
}

/** The model id stored next to an Ollama vector. */
export const ollamaModelId = (c: OllamaConfig) => `ollama:${c.model}`;

let warned = false;

/** Embed a batch of texts; null when Ollama can't answer (logged once, without the texts). */
export async function ollamaEmbed(c: OllamaConfig, texts: string[], timeoutMs = 8000): Promise<Float32Array[] | null> {
  if (!texts.length) return [];
  try {
    const res = await fetch(`${c.url}/api/embed`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: c.model, input: texts.map((t) => t.slice(0, 4000)) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as { embeddings?: number[][] };
    if (!Array.isArray(body.embeddings) || body.embeddings.length !== texts.length) throw new Error('unexpected response');
    return body.embeddings.map((e) => normalise(Float32Array.from(e)));
  } catch (err) {
    if (!warned) {
      warned = true;
      console.warn(`[memory] Ollama embeddings unavailable (${(err as Error).message}); using built-in local vectors.`);
    }
    return null;
  }
}
