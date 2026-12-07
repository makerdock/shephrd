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
 * Reply text still streams live: text and reasoning chunks are passed through as they arrive; everything else
 * (tool calls, finish) is held until the call finishes, so a failed try never leaks a half-made tool call.
 * - Nothing streamed yet when it failed: the retry is invisible.
 * - Text had already streamed: the partial is closed, a `RESTART` character goes out as a text delta, and the retry's
 *   text follows. eve concatenates a step's text deltas into one part, so the chat fold (transcripts/eve.ts
 *   `afterRestart`) keeps only what follows the last `RESTART`, live and in the completed part: the partial is replaced
 *   by the retried reply, never doubled. `transformParams` strips the same marker (and the partial before it) from the
 *   history eve sends back to the model on later calls.
 * A failure that is not transient (a 4xx, a bad key) passes through untouched and is not retried.
 */

export const MODEL_STOPPED = 'The model stopped mid-reply, retry?';
export const RETRY_BACKOFF_MS = 1500;
/** A private-use character in the text stream: "everything before this in this part was a failed try". */
export const RESTART = '\uE000';
/** What a reply reads as once restarts are applied: the text after the last `RESTART`. Pure. */
export const afterRestart = (text: string) => text.slice(text.lastIndexOf(RESTART) + 1);

/** Chunk types passed through live; ids are renamed on a retry so the SDK never sees one id twice. */
const LIVE = /^(text|reasoning)-(start|delta|end)$/;

interface Part {
  type: string;
  id?: string;
  delta?: string;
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

/** Drops failed-try text from the history eve resends (a part holding a `RESTART` keeps only what follows it). */
function stripRestarts(prompt: unknown): unknown {
  if (!Array.isArray(prompt)) return prompt;
  return prompt.map((m: { role?: string; content?: unknown }) =>
    m?.role === 'assistant' && Array.isArray(m.content)
      ? { ...m, content: m.content.map((p: { type?: string; text?: string }) => (p?.type === 'text' && typeof p.text === 'string' && p.text.includes(RESTART) ? { ...p, text: afterRestart(p.text) } : p)) }
      : m,
  );
}

export function modelGuard(opts: GuardOptions = {}): LanguageModelMiddleware {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const log = opts.log ?? ((line: string) => console.log(line));
  const backoff = opts.backoffMs ?? RETRY_BACKOFF_MS;
  return {
    specificationVersion: 'v4',
    transformParams: async ({ params }) => ({ ...params, prompt: stripRestarts(params.prompt) }) as never,
    wrapStream: async ({ doStream }) => {
      const open = doStream as () => PromiseLike<StreamResult>;
      let last: unknown;
      let first: StreamResult | undefined;
      // A call that throws before any stream exists is retried invisibly (nothing was shown).
      for (let n = 0; n < 2 && !first; n++) {
        try {
          first = await open();
        } catch (err) {
          last = err;
          if (!isTransient(err)) throw err;
          if (n === 1) break;
          log(`[eve-agent] model call failed (${(err as Error).message}); retrying once`);
          await sleep(backoff);
        }
      }
      if (!first) {
        log(`[eve-agent] model call failed again (${(last as Error)?.message}); giving up`);
        throw new Error(MODEL_STOPPED, { cause: last });
      }
      const head = first;
      let streamedText = false;
      const stream = new ReadableStream<Part>({
        async start(c) {
          let cur: StreamResult | undefined = head;
          for (let n = 0; n < 2; n++) {
            if (n > 0) {
              log(`[eve-agent] model reply failed (${(last as Error)?.message ?? last}); retrying once`);
              await sleep(backoff);
              try {
                cur = await open();
              } catch (err) {
                last = err;
                break;
              }
              // Something of the failed try is on screen: tell the chat to start the reply over.
              if (streamedText) {
                c.enqueue({ type: 'text-start', id: 'restart' });
                c.enqueue({ type: 'text-delta', id: 'restart', delta: RESTART });
                c.enqueue({ type: 'text-end', id: 'restart' });
              }
            }
            const held: Part[] = [];
            const opened = new Map<string, Part>();
            let finished = false;
            let failure: unknown;
            try {
              const reader = cur!.stream.getReader();
              for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                if (value.type === 'error') {
                  failure = value.error;
                  held.push(value);
                  continue;
                }
                if (value.type === 'finish') finished = true;
                if (LIVE.test(value.type)) {
                  const id = value.id === undefined ? undefined : n === 0 ? value.id : `${value.id}~r${n}`;
                  const key = `${value.type.split('-')[0]}:${id}`;
                  if (value.type.endsWith('-start')) opened.set(key, { type: `${value.type.split('-')[0]}-end`, id });
                  if (value.type.endsWith('-end')) opened.delete(key);
                  streamedText ||= value.type === 'text-delta' && !!value.delta;
                  c.enqueue(id === value.id ? value : { ...value, id });
                } else if (n === 0 || value.type !== 'stream-start') held.push(value);
              }
            } catch (err) {
              failure = err;
            }
            if (!failure && !finished) failure = new Error('Response stream ended without a finish reason.');
            if (!failure) {
              const usage = held.find((p) => p.type === 'finish')?.usage;
              log(`[eve-agent] usage input=${usage?.inputTokens?.total ?? 0} output=${usage?.outputTokens?.total ?? 0} attempt=${n + 1}`);
              for (const p of held) c.enqueue(p);
              c.close();
              return;
            }
            last = failure;
            // Close what was streamed so the SDK sees whole parts; a retry's text replaces it (RESTART).
            for (const end of opened.values()) c.enqueue(end);
            if (!isTransient(failure)) {
              for (const p of held) c.enqueue(p);
              c.close();
              return;
            }
          }
          log(`[eve-agent] model call failed again (${(last as Error)?.message ?? last}); giving up`);
          c.error(new Error(MODEL_STOPPED, { cause: last }));
        },
      });
      return { ...head, stream } as never;
    },
  };
}
