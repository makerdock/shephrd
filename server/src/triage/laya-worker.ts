import { parentPort } from 'node:worker_threads';
import type { Laya, NoulQuestion } from '@receptron/laya';
import { PHRASINGS, type PhrasingId } from './questions.ts';
import { ask } from './laya.ts';

/**
 * Laya's own thread. Loading the model makes ONNX Runtime map ~1.6 GB of weights, which blocks the thread doing
 * it for ~7 s; on the server's main thread that stalled herdr refreshes and the API (#22). The main thread talks
 * to this worker through `LayaRunner` in `laya.ts`, one request at a time.
 */

type Request =
  | { id: number; type: 'load'; modelDir: string }
  | { id: number; type: 'ask'; state: Record<string, string>; phrasing: PhrasingId }
  | { id: number; type: 'noul'; state: Record<string, string>; questions: Record<string, NoulQuestion> };

let laya: Laya | null = null;

parentPort!.on('message', async (req: Request) => {
  try {
    if (req.type === 'load') {
      const { Laya } = await import('@receptron/laya');
      const started = Date.now();
      laya = await Laya.load({ modelDir: req.modelDir });
      parentPort!.postMessage({ id: req.id, ok: true, value: Date.now() - started });
    } else if (req.type === 'noul') {
      if (!laya) throw new Error('Laya is not loaded');
      const r = await laya.systemOne(req.state, req.questions);
      const value: Record<string, number> = {};
      for (const key of Object.keys(req.questions)) value[key] = (r.answers[key] as { noul: number }).noul;
      parentPort!.postMessage({ id: req.id, ok: true, value });
    } else {
      if (!laya) throw new Error('Laya is not loaded');
      parentPort!.postMessage({ id: req.id, ok: true, value: await ask(laya, req.state, PHRASINGS[req.phrasing]) });
    }
  } catch (err) {
    parentPort!.postMessage({ id: req.id, ok: false, error: (err as Error).message });
  }
});
