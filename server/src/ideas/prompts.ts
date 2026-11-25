import type { IdeaItemId } from '@shephrd/shared';
import { LOGO_OPTIONS } from './estimate.ts';

/**
 * What the idea pipeline (pipeline.ts) tells each agent. PRD, user flows and screens go to the idea's planning agent
 * (Claude Code, `agent.ts`); the images go to a Codex tab, because Codex's built-in `$imagegen` tool draws them on the
 * ChatGPT login. That tool has no output-path argument: it saves under `$CODEX_HOME/generated_images/<thread>/…`, so
 * every image prompt names the exact path to copy the final image to. Agents never check items in IDEA.md: Shephrd checks
 * each one once its output is there. The checklist runs back to back with nobody to answer, so every brief tells the
 * agent to make its own calls and write them down (`DECIDE`) instead of asking.
 */

export interface PromptIdea {
  id: string;
  name: string;
  pitch: string;
}

/** One screen of docs/SCREENS.md: `## S01 — Name`. */
export interface ScreenEntry {
  /** "S01". */
  code: string;
  name: string;
  /** `design/screens/<code>-<slug>.png`, idea-relative. */
  file: string;
}

/** Nobody is waiting to answer: decide, note the decision, keep going. */
export const DECIDE =
  'Do not ask the user anything and do not wait for them: this runs unattended, back to back with the next item. Where there is a choice, make the call yourself, pick the option you would recommend, and list each call (with the alternatives you passed over) under a short "Decisions & assumptions" section at the end, so the user can change it later.';

const NOT_CHECK = `${DECIDE}\nDo not check anything in IDEA.md: Shephrd checks it off once the file is written. When the file is written, stop and say in one or two lines that it is done.`;

/** `[a-z0-9-]` of a screen name, at most 40 characters. */
export function screenSlug(name: string): string {
  return (
    name
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40)
      .replace(/-+$/g, '') || 'screen'
  );
}

/**
 * The screens in docs/SCREENS.md: every `## S<digits> — <name>` heading (an en dash, hyphen or colon also separates),
 * in order, each code once.
 */
export function parseScreens(md: string): ScreenEntry[] {
  const out: ScreenEntry[] = [];
  for (const m of md.matchAll(/^##\s+(S\d+)\s*[—–:-]\s*(.+?)\s*#*\s*$/gm)) {
    const code = m[1]!.toUpperCase();
    if (out.some((s) => s.code === code)) continue;
    const name = m[2]!.replace(/[*_`]/g, '').trim();
    out.push({ code, name, file: `design/screens/${code}-${screenSlug(name)}.png` });
  }
  return out;
}

const head = (idea: PromptIdea, label: string) => `[Shephrd · ${idea.name} · ${label}]`;

export function prdPrompt(idea: PromptIdea, file: string): string {
  return [
    `${head(idea, 'PRD')} Write the PRD for this idea into \`${file}\`, from docs/brief/ (the description and any images) and what we discussed.`,
    'Sections: Problem, Users, Goals, v1 scope, Non-goals, Success metrics, Risks. Be concrete and short; no filler.',
    NOT_CHECK,
  ].join('\n');
}

export function flowsPrompt(idea: PromptIdea, file: string, prd: string | null): string {
  return [
    `${head(idea, 'User flows')} Write every user flow of v1 into \`${file}\`${prd ? `, from the approved PRD (\`${prd}\`)` : ''}.`,
    'One `## ` section per flow: who starts it and why, then numbered steps, each naming the screen it happens on (use the same screen names everywhere). Cover first run, the core loop, empty and error paths.',
    NOT_CHECK,
  ].join('\n');
}

export function screensPrompt(idea: PromptIdea, file: string, flows: string | null): string {
  return [
    `${head(idea, 'Screens')} Break v1 down into every screen, in \`${file}\`${flows ? `, covering every screen the flows in \`${flows}\` name` : ''}.`,
    'One section per screen, headed exactly `## S01 — Name`, `## S02 — Name`… (Shephrd counts the screens by these headings). Under each: Purpose, States (empty, loading, error, filled…), Key elements, and which flows reach it.',
    NOT_CHECK,
  ].join('\n');
}

/** The prompt for an item's (re)run on the planning agent. */
export function itemPrompt(item: IdeaItemId, idea: PromptIdea, file: string, previous: string | null): string {
  if (item === 'prd') return prdPrompt(idea, file);
  if (item === 'flows') return flowsPrompt(idea, file, previous);
  return screensPrompt(idea, file, previous);
}

/** Once, to an agent that went idle without its output: decide for yourself and write it. */
export function nudgePrompt(idea: PromptIdea, label: string, output: string): string {
  return [
    `${head(idea, `${label}: keep going`)} You stopped before writing ${output}. Nobody will answer questions here: the user is not watching this run.`,
    `Make every open call yourself (note them under "Decisions & assumptions"), then write ${output} now.`,
  ].join('\n');
}

/** Your note when you send an item back ("Redirect"). */
export function redirectPrompt(idea: PromptIdea, label: string, file: string, note: string | null): string {
  return [
    `${head(idea, `${label}: changes`)} The user sent \`${file}\` back${note ? ' with this note:' : '.'}`,
    ...(note ? ['', note, ''] : []),
    `Revise \`${file}\` accordingly (keep what they did not ask to change).`,
    NOT_CHECK,
  ].join('\n');
}

const copyRule = (target: string) =>
  `$imagegen saves into $CODEX_HOME/generated_images/<thread>/…; it cannot write anywhere else. After each image, copy the final PNG to exactly \`${target}\` (make the folder) and check that the file is there.`;

/** The shape of the mockups: phone screens portrait, desktop/web screens landscape. */
export type MockupFormat = 'portrait' | 'landscape';
/** The `$imagegen` size of each format. */
export const MOCKUP_SIZE: Record<MockupFormat, string> = { portrait: '1024x1536', landscape: '1536x1024' };

const PHONE = /\b(i ?phone|ios|android|mobile|phone|smartphone|apple watch|watch ?os|tablet|ipad)\b/gi;
const DESKTOP = /\b(web ?app|website|web site|browser|desktop|mac ?os|mac app|windows|dashboard|saas|chrome extension|landing page)\b/gi;

/**
 * Whether an idea's screens are phone screens (portrait) or desktop/web screens (landscape), from SCREENS.md and the
 * PRD: whichever platform words they use more, SCREENS.md counting double (it is about the screens themselves). A tie,
 * or neither, is portrait: most ideas here are iPhone or mobile apps.
 */
export function mockupFormat(screensMd: string | null, prdMd: string | null = null): MockupFormat {
  const count = (re: RegExp, s: string | null) => (s ? (s.match(re) ?? []).length : 0);
  const phone = 2 * count(PHONE, screensMd) + count(PHONE, prdMd);
  const desktop = 2 * count(DESKTOP, screensMd) + count(DESKTOP, prdMd);
  return desktop > phone ? 'landscape' : 'portrait';
}

/** The Codex brief for one mockup per screen. `format`: phone portrait (the default) or desktop/web landscape. */
export function mockupsPrompt(idea: PromptIdea, screensFile: string, screens: readonly ScreenEntry[], brand: string | null, format: MockupFormat = 'portrait'): string {
  const size = MOCKUP_SIZE[format];
  const shape = format === 'portrait' ? `portrait ${size} (a phone screen, edge to edge)` : `landscape ${size} (a desktop or web screen)`;
  return [
    `${head(idea, 'Screen mockups')} In this folder, draw one mockup per screen of \`${screensFile}\` with $imagegen, ${shape} PNG each (ask $imagegen for size ${size}, not square), one at a time in this order:`,
    ...screens.map((s) => `- ${s.code} — ${s.name} → \`${s.file}\``),
    `Read \`${screensFile}\` for each screen's purpose, states and key elements${brand ? `, and \`${brand}\` for the brand (palette, type)` : ''}; keep one visual language across all of them. Realistic product UI, real-looking content, no lorem ipsum, no device frames.`,
    copyRule('design/screens/<code>-<slug>.png as listed above'),
    'Write nothing else. Do not edit IDEA.md or the docs. When the last one is copied, stop and say "mockups done".',
  ].join('\n');
}

/** The Codex brief for the logo & branding options (also a re-roll, and a redirect with your note). */
export function brandPrompt(idea: PromptIdea, opts: { prd: string | null; note?: string | null; reroll?: boolean } = { prd: null }): string {
  const n = LOGO_OPTIONS;
  return [
    `${head(idea, opts.reroll || opts.note ? 'Logo & branding: new options' : 'Logo & branding')} Make ${n} distinct logo & branding directions for the idea "${idea.name}": ${idea.pitch || 'see IDEA.md'}`,
    `"${idea.name}" is only a working title. Each direction proposes its own new product name: ${n} distinct, short, ownable names, one per option, none of them "${idea.name}" or a variant of it ("${idea.name} — …", "${idea.name} Pro"). Each option is that name with its own tagline, palette, type and logo.`,
    `${opts.prd ? `Read \`${opts.prd}\` and ` : 'Read '}IDEA.md for who it is for.`,
    ...(opts.reroll ? ['The user wants 3 completely new directions: do not reuse the names, palettes or marks in design/brand/ now; replace them.'] : []),
    ...(opts.note ? ['The user sent the options back with this note — follow it:', '', opts.note, ''] : []),
    `For each option N in 1..${n}, write into \`design/brand/option-N/\`:`,
    '- `brand.json`: `{"name": "…", "tagline": "…", "palette": [{"name": "…", "hex": "#RRGGBB"}, …3–5], "typography": {"display": "…", "body": "…"}, "rationale": "…", "recommended": false}` (valid JSON, nothing else in the file). `name` is the proposed product name alone: no working title, no direction label, no dash. Set `"recommended": true` on exactly one option: the one you would pick.',
    '- `brand.md`: the same direction for a human: name, tagline, palette swatches with hex, type pairing, and why it fits.',
    '- `logo.png`: the logo mark for that name drawn with $imagegen, 1024x1024 PNG, on a plain background, no mockup scene.',
    copyRule('design/brand/option-N/logo.png'),
    'Do not ask the user anything: this runs unattended. Shephrd applies your recommended option on its own and keeps the other two so the user can switch later. Do not edit IDEA.md. When all three are written, stop and say "brand options done".',
  ].join('\n');
}

type BrandPick = { n: number; name: string; tagline: string; palette: { name: string; hex: string }[] };

/**
 * The brand pick, written to design/brand/CHOSEN.md. `how`: `recommended` (applied on its own, the agent's
 * recommendation) or `picked` (you switched to it). `alternatives`: the other options, named so you can switch.
 */
export function chosenMd(option: BrandPick, opts: { how?: 'recommended' | 'picked'; alternatives?: readonly BrandPick[] } = {}): string {
  const alts = opts.alternatives ?? [];
  return [
    `# Chosen brand: ${option.name}`,
    '',
    `Option ${option.n} (\`design/brand/option-${option.n}/\`), ${opts.how === 'recommended' ? 'the recommended direction, applied automatically' : 'picked in Shephrd'}.`,
    '',
    option.tagline ? `> ${option.tagline}` : '',
    '',
    `![${option.name} logo](option-${option.n}/logo.png)`,
    '',
    ...(option.palette.length ? ['## Palette', ...option.palette.map((p) => `- ${p.name}: \`${p.hex}\``), ''] : []),
    `Details: [option-${option.n}/brand.md](option-${option.n}/brand.md)`,
    '',
    ...(alts.length
      ? ['## Alternatives', 'Switch to one of these from the idea in Shephrd:', ...alts.map((a) => `- Option ${a.n}: ${a.name}${a.tagline ? ` — ${a.tagline}` : ''} ([brand.md](option-${a.n}/brand.md))`), '']
      : []),
  ].join('\n');
}
