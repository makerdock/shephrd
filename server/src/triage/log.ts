import fs from 'node:fs';
import path from 'node:path';
import type { Verdict, VerdictName } from '@shephrd/shared';
import { config } from '../config.ts';
import type { DigestFacts } from './digest.ts';
import type { PhrasingId } from './questions.ts';

/**
 * The Status check log, kept as JSONL in `<dataDir>/triage/` so Laya's real accuracy can be measured
 * (and Laya trained) later:
 *
 * - `checks.jsonl`: one line per check: the digest facts, the state Laya read, the phrasing, and the Verdict.
 * - `corrections.jsonl`: one line per "wrong" from the Verdict chip.
 */

const dir = path.join(config.dataDir, 'triage');
export const CHECKS_FILE = path.join(dir, 'checks.jsonl');
export const CORRECTIONS_FILE = path.join(dir, 'corrections.jsonl');

export interface CheckRecord {
  checkId: string;
  ts: number;
  facts: DigestFacts;
  state: Record<string, string>;
  phrasing: PhrasingId;
  verdict: Verdict;
}

export interface CorrectionRecord {
  checkId: string;
  orchestratorId: string;
  ts: number;
  /** The Verdict the chip showed. */
  was: VerdictName;
  /** What you said it should have been. */
  correct: VerdictName;
}

function append(file: string, record: unknown) {
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(record)}\n`);
}

export function logCheck(record: CheckRecord): void {
  append(CHECKS_FILE, record);
}

export function logCorrection(record: CorrectionRecord): void {
  append(CORRECTIONS_FILE, record);
}

/** Every line of a JSONL log; a torn last line is skipped. */
export function readLog<T>(file: string): T[] {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const out: T[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      // torn write
    }
  }
  return out;
}
