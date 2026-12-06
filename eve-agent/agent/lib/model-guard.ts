import type { LanguageModelMiddleware } from 'ai';

/**
 * A middleware around the model call (wired in agent.ts) that does two things eve does not:
 *
 * - **Retries a call that failed in a way that is worth repeating, once.** SubQ's stream sometimes ends without a finish
 *   reason (the provider turns that into an `InvalidResponseDataError` error chunk, and the turn failed). The same goes
 *   for a 5xx / 408 / 429 and a dropped connection. The retry waits a short backoff first. If it fails too, the call
 *   throws `MODEL_STOPPED`, which the chat shows as the turn's error ("the model stopped mid-reply, retry?").
 * - **Logs the call's token usage** (`[eve-agent] usage …` in eve.log). eve records the same numbers per turn in its
 *   `usage.recorded` events, which the server folds (transcripts/eve.ts); this line is the per-call view.
 *
 * The stream is buffered until it finishes, so a failed first try is never shown: nothing of it reaches eve. The cost is
 * that text appears when the call ends instead of token by token; replies here are short and tool-call heavy.
 * A failure that is not transient (a 4xx, a bad key) passes through untouched and is not retried.
 */

export const MODEL_STOPPED = 'The model stopped mid-reply, retry?';
export const RETRY_BACKOFF_MS = 1500;

interface Part {
  type: string;
  error?: unknown;
  usage?: { inputTokens?: { total?: number }; outputTokens?: { total?: number } };
}

const NETWORK = /fetch failed|network|socket|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|terminated|aborted|UND_ERR/i;

/** Worth another try: a stream that ended early, a 5xx/408/429, or a network drop. Pure. */
export function isTransient(err: unknown): boolean {
  const e = err as { name?: string; message?: string; statusCode?: number; status?: number; cause?: unknown; isRetryable?: boolean } | null;
  if (!e || typeof e !== 'object') return false;
  if (e.name === 'AbortError') return false;
  if (e.name === 'InvalidResponseDataError' || /without a finish reason/i.test(e.message ?? '')) return true;
  const status = e.statusCode ?? e.status;
  if (typeof status === 'number') return status >= 500 || status === 408 || status === 429;
  if (NETWORK.test(`${e.name ?? ''} ${e.message ?? ''}`)) return true;
  return e.cause !== undefined && e.cause !== err ? isTransient(e.cause) : false;
}

export interface GuardOptions {
  backoffMs?: number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}

type StreamResult = { stream: ReadableStream<Part> } & Record<string, unknown>;

/** What one attempt produced: its chunks, and the transient failure if it had one. */
async function attempt(doStream: () => PromiseLike<StreamResult>): Promise<{ result?: StreamResult; parts: Part[]; failure?: unknown }> {
  let result: StreamResult;
  try {
    result = await doStream();
  } catch (err) {
    return { parts: [], failure: err };
  }
  const parts: Part[] = [];
  let finished = false;
  try {
    const reader = result.stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.type === 'finish') finished = true;
      parts.push(value);
    }
  } catch (err) {
    return { result, parts, failure: err };
  }
  const errorPart = parts.find((p) => p.type === 'error');
  if (errorPart) return { result, parts, failure: errorPart.error };
  if (!finished) return { result, parts, failure: new Error('Response stream ended without a finish reason.') };
  return { result, parts };
}

export function modelGuard(opts: GuardOptions = {}): LanguageModelMiddleware {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const log = opts.log ?? ((line: string) => console.log(line));
  return {
    specificationVersion: 'v4',
    wrapStream: async ({ doStream }) => {
      let last: unknown;
      for (let n = 0; n < 2; n++) {
        if (n > 0) {
          log(`[eve-agent] model call failed (${(last as Error)?.message ?? last}); retrying once`);
          await sleep(opts.backoffMs ?? RETRY_BACKOFF_MS);
        }
        const r = await attempt(doStream as () => PromiseLike<StreamResult>);
        if (!r.failure) {
          const usage = r.parts.find((p) => p.type === 'finish')?.usage;
          log(`[eve-agent] usage input=${usage?.inputTokens?.total ?? 0} output=${usage?.outputTokens?.total ?? 0} attempt=${n + 1}`);
          return { ...r.result!, stream: new ReadableStream<Part>({ start(c) { for (const p of r.parts) c.enqueue(p); c.close(); } }) } as never;
        }
        last = r.failure;
        // Not transient: hand the failed stream (or error) back as it was, once, for eve to report.
        if (!isTransient(last)) {
          if (!r.result) throw last;
          return { ...r.result, stream: new ReadableStream<Part>({ start(c) { for (const p of r.parts) c.enqueue(p); c.close(); } }) } as never;
        }
      }
      log(`[eve-agent] model call failed again (${(last as Error)?.message ?? last}); giving up`);
      throw new Error(MODEL_STOPPED, { cause: last });
    },
  };
}
