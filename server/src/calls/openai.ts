import { redact } from '../redact.ts';
import { envValue } from '../secrets/env.ts';
import { ProviderError, scrubKey, type MintInput, type MintedSecret, type RealtimeToolSchema, type VoiceProvider } from './provider.ts';

/**
 * OpenAI Realtime as the call's voice provider. One `fetch` mints a client secret
 * (`POST /v1/realtime/client_secrets`) with the whole session config baked in: model, instructions, tools, voice,
 * PCM16 24 kHz audio both ways, semantic VAD and input transcription. The device only ever gets that `ek_…` secret
 * (good for `SECRET_TTL_SEC` to connect) and opens the realtime WebSocket with it; the API key stays here.
 *
 * The key: `OPENAI_API_KEY` from the server's env, else `~/.shephrd/.env` (`secrets/env.ts`, read on every call, so a
 * key saved with `request_secret` works without a restart). No SDK; `fetch` is injectable so tests never reach OpenAI.
 */

export const OPENAI_BASE_URL = 'https://api.openai.com';
export const REALTIME_MODEL = 'gpt-realtime-2.1';
export const REALTIME_VOICE = 'marin';
export const TRANSCRIBE_MODEL = 'gpt-4o-mini-transcribe';
/** How long the client secret works for connecting (the session itself then runs up to the call's cap). */
export const SECRET_TTL_SEC = 600;
/** A mint that takes longer than this fails as a provider error. */
const MINT_TIMEOUT_MS = 15_000;

/** `OPENAI_API_KEY`, or null. Never logged. */
export const openaiKey = (env: NodeJS.ProcessEnv = process.env): string | null => envValue('OPENAI_API_KEY', env).value;

/** The `client_secrets` request body: the realtime session the secret is scoped to. */
export function mintBody(instructions: string, tools: RealtimeToolSchema[], model = REALTIME_MODEL, voice = REALTIME_VOICE) {
  const pcm = { type: 'audio/pcm', rate: 24000 };
  return {
    expires_after: { anchor: 'created_at', seconds: SECRET_TTL_SEC },
    session: {
      type: 'realtime',
      model,
      instructions,
      tools,
      tool_choice: 'auto',
      audio: {
        input: { format: pcm, transcription: { model: TRANSCRIBE_MODEL }, turn_detection: { type: 'semantic_vad' } },
        output: { format: pcm, voice },
      },
    },
  };
}

/** The provider's own words from an error body (`{error: {message}}`), else the raw text, clipped. */
function errorText(raw: string): string {
  try {
    const j = JSON.parse(raw) as { error?: { message?: unknown } | string };
    const m = typeof j.error === 'string' ? j.error : j.error?.message;
    if (typeof m === 'string' && m.trim()) return m.trim();
  } catch {
    // not JSON
  }
  return raw.trim();
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
/** A message safe to return or log: the key removed verbatim, then every secret shape (`redact.ts`), then clipped. */
const safe = (s: string, key: string) => clip(redact(scrubKey(s, key)), 300);

export function openaiProvider(opts: { fetch?: typeof fetch; baseUrl?: string; model?: string; voice?: string } = {}): VoiceProvider {
  const doFetch = opts.fetch ?? fetch;
  const base = (opts.baseUrl ?? process.env.OPENAI_BASE_URL ?? OPENAI_BASE_URL).replace(/\/+$/, '');
  const model = opts.model ?? REALTIME_MODEL;
  const voice = opts.voice ?? REALTIME_VOICE;
  const ws = base.replace(/^http/, 'ws');
  return {
    id: 'openai',
    model,
    voice,
    url: `${ws}/v1/realtime?model=${encodeURIComponent(model)}`,
    async mint(input: MintInput): Promise<MintedSecret> {
      let res: Response;
      try {
        res = await doFetch(`${base}/v1/realtime/client_secrets`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${input.apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(mintBody(input.instructions, input.tools, model, voice)),
          signal: AbortSignal.timeout(MINT_TIMEOUT_MS),
        });
      } catch (err) {
        throw new ProviderError(`Couldn't reach OpenAI: ${safe((err as Error).message ?? String(err), input.apiKey)}`);
      }
      const raw = await res.text().catch(() => '');
      if (!res.ok) throw new ProviderError(`OpenAI refused the call (${res.status}): ${safe(errorText(raw) || res.statusText, input.apiKey)}`, res.status);
      let j: { value?: unknown; expires_at?: unknown; client_secret?: { value?: unknown; expires_at?: unknown } };
      try {
        j = JSON.parse(raw);
      } catch {
        throw new ProviderError('OpenAI answered with something that is not JSON', res.status);
      }
      // GA shape: `{value, expires_at, session}`; the beta answered `{client_secret: {value, expires_at}}`.
      const value = j.value ?? j.client_secret?.value;
      const expires = j.expires_at ?? j.client_secret?.expires_at;
      if (typeof value !== 'string' || !value) throw new ProviderError('OpenAI answered without a client secret', res.status);
      if (value === input.apiKey) throw new ProviderError('OpenAI answered with the API key instead of a client secret', res.status);
      const expiresAt = typeof expires === 'number' && expires > 0 ? expires * 1000 : Date.now() + SECRET_TTL_SEC * 1000;
      return { clientSecret: value, expiresAt };
    },
  };
}
