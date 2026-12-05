import fs from 'node:fs';
import path from 'node:path';
import type { RunnerPin } from '@shephrd/shared';
import { config } from '../config.ts';

/**
 * A Workspace's pinned runner for new Sessions (`auto` | `local` | `cloud`), kept by root path in
 * `<dataDir>/workspaces/runner-pins.json` next to the profiles. `auto` is the absence of an entry. Read on every use, so
 * a change applies to the next Session (`cloud/default-runner.ts` `chooseRunner`).
 */
const file = () => path.join(config.dataDir, 'workspaces', 'runner-pins.json');

export const isRunnerPin = (v: unknown): v is RunnerPin => v === 'auto' || v === 'local' || v === 'cloud';

function readAll(): Record<string, RunnerPin> {
  try {
    const raw = JSON.parse(fs.readFileSync(file(), 'utf8')) as Record<string, unknown> | null;
    return Object.fromEntries(Object.entries(raw ?? {}).filter(([, v]) => v === 'local' || v === 'cloud')) as Record<string, RunnerPin>;
  } catch {
    return {};
  }
}

export function readRunnerPin(root: string | null | undefined): RunnerPin {
  return (root && readAll()[root]) || 'auto';
}

export function writeRunnerPin(root: string, pin: RunnerPin): void {
  const all = readAll();
  if (pin === 'auto') delete all[root];
  else all[root] = pin;
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  const tmp = `${file()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(all, null, 2)}\n`);
  fs.renameSync(tmp, file());
}
