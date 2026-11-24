import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IdeaEstimate } from '@shephrd/shared';

/**
 * What the idea pipeline's image work will take, shown on its card before any of it starts (pipeline.ts): the logos
 * (always 3 options) and, when you ask for them, one mockup per screen. Codex draws each image with its built-in
 * `$imagegen` tool, about 45 s apiece unattended. On the ChatGPT login (`~/.codex/auth.json` `auth_mode: "chatgpt"`)
 * that comes out of the plan's quota with no per-image charge; with an API key it is billed per image, about $0.05
 * (`usdPerImageApi` is that API price either way, for comparison).
 */

export const LOGO_OPTIONS = 3;
export const SECONDS_PER_IMAGE = 45;
export const USD_PER_IMAGE_API = 0.05;

/** `chatgpt-plan` when Codex is signed in with ChatGPT, else `api-key` (no auth file, unreadable, or another mode). */
export function codexBilling(codexHome = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex')): IdeaEstimate['billing'] {
  try {
    const auth = JSON.parse(fs.readFileSync(path.join(codexHome, 'auth.json'), 'utf8')) as { auth_mode?: unknown };
    return auth.auth_mode === 'chatgpt' ? 'chatgpt-plan' : 'api-key';
  } catch {
    return 'api-key';
  }
}

export function estimate(work: { logos: number; screens: number }, billing: IdeaEstimate['billing']): IdeaEstimate {
  const logos = Math.max(0, Math.floor(work.logos));
  const screens = Math.max(0, Math.floor(work.screens));
  return { logos, screens, images: logos + screens, secondsPerImage: SECONDS_PER_IMAGE, usdPerImageApi: USD_PER_IMAGE_API, billing };
}

/** "~45 s", "~3 min", "~1 h 15 min". */
export function duration(seconds: number): string {
  if (seconds < 60) return `~${Math.max(1, Math.round(seconds))} s`;
  const min = Math.ceil(seconds / 60);
  if (min < 60) return `~${min} min`;
  return `~${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ''}`;
}

/** One line for a card: "3 images · ~3 min · ChatGPT plan quota", or "… · ≈ $0.15 on your API key". */
export function estimateLine(e: IdeaEstimate): string {
  const images = `${e.images} image${e.images === 1 ? '' : 's'}`;
  const time = duration(e.images * e.secondsPerImage);
  const cost = e.billing === 'chatgpt-plan' ? 'ChatGPT plan quota' : `≈ $${(e.images * e.usdPerImageApi).toFixed(2)} on your API key`;
  return `${images} · ${time} · ${cost}`;
}
