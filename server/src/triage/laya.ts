import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import type { LayaAnswer, LayaStatus, VerdictName } from '@shephrd/shared';
import type { Laya, NoulQuestion } from '@receptron/laya';
import { CHOICE_KEYS, PHRASINGS, VERDICT_OF, type Phrasing, type PhrasingId } from './questions.ts';

/**
 * Laya (convaiinnovations/laya on ONNX Runtime, via `@receptron/laya`) run in-process. It is loaded
 * lazily on the first Status check, kept warm, and asked one question pair at a time. Loading takes
 * ~7 s and ~2 GB of RAM, so it is never reloaded per check. When it can't load, `status()` says why
 * and `classify()` returns null, so Status checks fall back to facts only.
 */

/** Files of the exported ONNX bundle (the package's `BUNDLE_FILES`), relative to the bundle dir. */
const BUNDLE_FILES = ['laya.onnx', 'laya.onnx.data', 'laya_config.json', 'tokenizer/tokenizer.json', 'tokenizer/tokenizer_config.json'];

/** Below this much RAM the ~2 GB model is not worth risking. */
const MIN_TOTAL_MEM = 6 * 1024 ** 3;

/**
 * `LAYA_MODEL_DIR`, or the package's default cache path for `receptron/laya-onnx@main`. The weights are
 * never downloaded by Shephrd: the package's own download is 1.7 GB over Node's fetch, which times out
 * on some machines, so a missing bundle is reported with the path to put it at instead.
 */
export function layaModelDir(): string {
  if (process.env.LAYA_MODEL_DIR) return process.env.LAYA_MODEL_DIR;
  const cache = process.env.LAYA_CACHE ?? path.join(process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), '.cache'), 'receptron-laya');
  return path.join(cache, 'receptron--laya-onnx', 'main');
}

function missingFiles(dir: string): string[] {
  return BUNDLE_FILES.filter((f) => !fs.existsSync(path.join(dir, f)));
}

function missingWeightsProblem(dir: string, missing: string[]): string {
  return (
    `Laya's weights aren't at ${dir} (missing ${missing.join(', ')}). Download the receptron/laya-onnx bundle ` +
    `(about 1.7 GB) into that folder, for example with \`hf download receptron/laya-onnx --local-dir ${dir}\`, ` +
    'or point LAYA_MODEL_DIR at a copy. Status checks use facts only until then.'
  );
}

/** Talks to Laya's worker thread (`laya-worker.ts`): one request, one reply. */
class LayaWorker {
  private readonly worker = new Worker(new URL('./laya-worker.ts', import.meta.url));
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private seq = 0;

  constructor() {
    this.worker.on('message', (m: { id: number; ok: boolean; value?: unknown; error?: string }) => {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (m.ok) p.resolve(m.value);
      else p.reject(new Error(m.error));
    });
    this.worker.on('error', (err) => this.failAll(err));
    this.worker.on('exit', (code) => this.failAll(new Error(`Laya's worker exited (code ${code})`)));
    // Never keep the server alive just for Laya.
    this.worker.unref();
  }

  private failAll(err: Error) {
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }

  call<T>(msg: Record<string, unknown>): Promise<T> {
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.worker.postMessage({ ...msg, id });
    });
  }

  terminate() {
    void this.worker.terminate();
  }
}

export class LayaRunner {
  private laya: LayaWorker | null = null;
  private loading: Promise<LayaWorker | null> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private current: LayaStatus;
  private readonly onStatus: (s: LayaStatus) => void;

  constructor(onStatus: (s: LayaStatus) => void = () => {}) {
    this.onStatus = onStatus;
    this.current = { state: 'idle', problem: null, modelDir: layaModelDir() };
  }

  status(): LayaStatus {
    return this.current;
  }

  private setStatus(s: LayaStatus) {
    this.current = s;
    this.onStatus(s);
  }

  /** Load once. A failed load is retried on the next call, so weights dropped in later are picked up. */
  private load(): Promise<LayaWorker | null> {
    if (this.laya) return Promise.resolve(this.laya);
    this.loading ??= this.tryLoad().finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  private async tryLoad(): Promise<LayaWorker | null> {
    const modelDir = layaModelDir();
    const missing = missingFiles(modelDir);
    if (missing.length) {
      this.setStatus({ state: 'unavailable', problem: missingWeightsProblem(modelDir, missing), modelDir });
      return null;
    }
    if (os.totalmem() < MIN_TOTAL_MEM) {
      this.setStatus({
        state: 'unavailable',
        problem: `Laya needs about 2 GB of RAM and this machine has ${(os.totalmem() / 1024 ** 3).toFixed(1)} GB in total. Status checks use facts only.`,
        modelDir,
      });
      return null;
    }
    this.setStatus({ state: 'loading', problem: null, modelDir });
    try {
      // Loaded in a worker thread (#22): the model load blocks its thread for seconds. The package is imported
      // there, not here, so a missing onnxruntime binary can't stop the server booting either.
      const worker = new LayaWorker();
      try {
        const ms = await worker.call<number>({ type: 'load', modelDir });
        console.log(`[triage] Laya loaded from ${modelDir} in ${ms} ms (worker thread)`);
      } catch (err) {
        worker.terminate();
        throw err;
      }
      this.laya = worker;
      this.setStatus({ state: 'ready', problem: null, modelDir });
      return this.laya;
    } catch (err) {
      this.setStatus({
        state: 'unavailable',
        problem: `Laya couldn't load from ${modelDir}: ${(err as Error).message}. Status checks use facts only.`,
        modelDir,
      });
      return null;
    }
  }

  /**
   * Ask the Verdict and "asking you" questions about one digest. Calls run one at a time. Returns null
   * when Laya is unavailable or this call failed.
   */
  classify(state: Record<string, string>, phrasing: PhrasingId): Promise<LayaAnswer | null> {
    const run = this.queue.then(async () => {
      const laya = await this.load();
      if (!laya) return null;
      try {
        return await laya.call<LayaAnswer>({ type: 'ask', state, phrasing });
      } catch (err) {
        console.error('[triage] Laya call failed:', (err as Error).message);
        return null;
      }
    });
    this.queue = run.catch(() => {});
    return run;
  }

  /**
   * Ask yes/no questions about any state object (the Close check, `tabs/close-check.ts`): P(yes) per question key.
   * Queued behind Status checks like `classify`. Null when Laya is unavailable or the call failed.
   */
  noul<K extends string>(state: Record<string, string>, questions: Record<K, NoulQuestion>): Promise<Record<K, number> | null> {
    const run = this.queue.then(async () => {
      const laya = await this.load();
      if (!laya) return null;
      try {
        return await laya.call<Record<K, number>>({ type: 'noul', state, questions });
      } catch (err) {
        console.error('[laya] yes/no call failed:', (err as Error).message);
        return null;
      }
    });
    this.queue = run.catch(() => {});
    return run;
  }
}

/** One forward pass over both questions. Exported for `eval.ts`, which drives a loaded model directly. */
export async function ask(laya: Laya, state: Record<string, string>, phrasing: Phrasing): Promise<LayaAnswer> {
  const r = await laya.systemOne(state, { verdict: phrasing.verdict, asks: phrasing.asks });
  const probabilities = {} as Record<VerdictName, number>;
  for (const key of CHOICE_KEYS) probabilities[VERDICT_OF[key]] = r.answers.verdict.probabilities[key] ?? 0;
  return {
    verdict: VERDICT_OF[r.answers.verdict.choice as keyof typeof VERDICT_OF],
    probabilities,
    asksYou: r.answers.asks.noul,
  };
}
