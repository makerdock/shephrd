import type { IdeaItemId } from '@shephrd/shared';
import { LOGO_OPTIONS } from './estimate.ts';
import { DESIGN_PREVIEW, previewPath } from './preview.ts';

/**
 * What the idea pipeline (pipeline.ts) tells each agent. Research, PRD, user flows, screens, the landing page (through
 * the `/awwwards` skill) and the design system go to the idea's planning agent (Claude Code, `agent.ts`); the images go
 * to a Codex tab, because Codex's built-in `$imagegen` tool draws them on the ChatGPT login. That tool has no output-path argument: it saves under `$CODEX_HOME/generated_images/<thread>/…`, so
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

/**
 * How an agent draws a step's preview image off-screen (visual proof, preview.ts): a self-contained HTML/SVG page,
 * rendered with Quick Look, never a browser window. `what`: what the image shows; `out`: where it goes.
 */
export function drawPreview(what: string, out: string): string {
  return `Then draw ${what} as an image the user sees on the idea page: write it as one self-contained HTML page (inline SVG and CSS, no network, light background, readable at a glance) in a temp folder, render it off-screen with \`qlmanage -t -s 1600 -o <tmp> <tmp>/page.html\` (Quick Look; never open a browser or app window), and copy \`<tmp>/page.html.png\` to exactly \`${out}\` (make the folder), under 8 MB. If that fails, skip it: Shephrd renders a summary card instead.`;
}

/** For the text-only steps: Shephrd renders their summary card, which reads best when the doc opens with one. */
const CARD_NOTE = 'Shephrd renders the top of this doc as a preview card on the idea page, so open it with the short summary a reader needs first.';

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

/** The first step: competitor analysis and user research, which the PRD builds on. */
export function researchPrompt(idea: PromptIdea, file: string): string {
  return [
    `${head(idea, 'Research')} Before any PRD, research this idea and write it up in \`${file}\` (make the folder), from docs/brief/ (the description and any images) and what you find on the web.`,
    'Desk research, with your web search and fetch tools: competitors and their sites, pricing pages, app store and review-site reviews, Reddit / Hacker News / forum threads where the target users talk about the problem. Cite what you rely on.',
    'Sections:',
    '- Summary: five lines a founder would act on.',
    '- Competitors: a table of the 5–10 closest (direct and indirect): name, link, what they do, who for, pricing, strengths, weaknesses.',
    '- Positioning gaps: what none of them does well, and where this idea could win.',
    '- Target users: 2–3 segments, who they are and how they get by today.',
    '- Pains: concrete pains in their own words where you found them (quoted, with the source).',
    '- Jobs to be done: "When …, I want to …, so I can …", one per job, ranked.',
    '- Implications for v1: what the PRD should take from this (must-haves, what to skip, the wedge).',
    '- Sources: every link you used.',
    'No invented quotes, numbers or companies: say when something is your estimate.',
    CARD_NOTE,
    NOT_CHECK,
  ].join('\n');
}

export function prdPrompt(idea: PromptIdea, file: string, research: string | null = null): string {
  return [
    `${head(idea, 'PRD')} Write the PRD for this idea into \`${file}\`, from docs/brief/ (the description and any images)${research ? `, the research in \`${research}\`` : ''} and what we discussed.`,
    ...(research ? [`Build on \`${research}\`: its users, pains and jobs to be done shape Problem and Users, its positioning gaps shape Goals and v1 scope, and its competitors set what v1 must beat. Link to it rather than repeat it.`] : []),
    'Sections: Problem, Users, Goals, v1 scope, Non-goals, Success metrics, Risks. Be concrete and short; no filler.',
    CARD_NOTE,
    NOT_CHECK,
  ].join('\n');
}

export function flowsPrompt(idea: PromptIdea, file: string, prd: string | null): string {
  return [
    `${head(idea, 'User flows')} Write every user flow of v1 into \`${file}\`${prd ? `, from the approved PRD (\`${prd}\`)` : ''}.`,
    'One `## ` section per flow: who starts it and why, then numbered steps, each naming the screen it happens on (use the same screen names everywhere). Cover first run, the core loop, empty and error paths.',
    drawPreview('a flow diagram of the core flows (boxes for screens, arrows for steps, one lane per flow)', previewPath(file)),
    NOT_CHECK,
  ].join('\n');
}

export function screensPrompt(idea: PromptIdea, file: string, flows: string | null): string {
  return [
    `${head(idea, 'Screens')} Break v1 down into every screen, in \`${file}\`${flows ? `, covering every screen the flows in \`${flows}\` name` : ''}.`,
    'One section per screen, headed exactly `## S01 — Name`, `## S02 — Name`… (Shephrd counts the screens by these headings). Under each: Purpose, States (empty, loading, error, filled…), Key elements, and which flows reach it.',
    drawPreview('a screen map (one labelled tile per screen with its code, arrows for how they connect)', previewPath(file)),
    NOT_CHECK,
  ].join('\n');
}

/** What the landing page is built from: the idea's earlier documents (idea-relative), when there. */
export interface LandingInputs {
  research?: string | null;
  prd?: string | null;
  flows?: string | null;
  screens?: string | null;
}

/** The landing page's files under its folder `dir` (`landing/` by default): what Shephrd waits for and shows. */
export const landingFiles = (dir: string) => {
  const d = dir.replace(/\/+$/, '');
  return { readme: `${d}/LANDING.md`, desktop: `${d}/shots/desktop.png`, mobile: `${d}/shots/mobile.png`, shots: `${d}/shots` };
};

/**
 * The landing page, built with the `/awwwards` skill (never improvised) in its own folder, with a rendered screenshot
 * Shephrd shows on the Ideas page. The shots stay small: the artifact publish has a 25 MB limit.
 */
export function landingPrompt(idea: PromptIdea, dir: string, inputs: LandingInputs = {}): string {
  const f = landingFiles(dir);
  const d = dir.replace(/\/+$/, '');
  const read = [inputs.research && `\`${inputs.research}\` (users, pains, competitors to stand apart from)`, inputs.prd && `\`${inputs.prd}\` (what v1 is)`, inputs.flows && `\`${inputs.flows}\``, inputs.screens && `\`${inputs.screens}\` (the product's real screens, to show)`].filter(Boolean);
  return [
    `${head(idea, 'Landing page')} Build this idea's landing page in \`${d}/\`. Invoke the /awwwards skill (the Skill tool, skill \`awwwards\`) and follow it end to end: concept, art direction, type, motion, real copy, accessibility, then its visual QA in a browser. Do not improvise a landing page without it.`,
    `Read ${read.length ? read.join(', ') : 'IDEA.md and docs/brief/'} first: the page sells v1 to the users the research found, in their words, against the competitors it names. Real copy, no lorem ipsum.`,
    `The product name: "${idea.name}" is a working title. Use it unless the research shows it is taken or weak; then pick a better one and use it everywhere on the page. Either way, say which name you used in LANDING.md.`,
    `Where: a self-contained project in \`${d}/\` only (this idea folder is not an app yet). Keep it static-exportable; add \`${d}/.gitignore\` for node_modules and build output. No deploy, no git push, no new git repo. Never run a dev server on port 3000: pick another free port, and stop the server when you are done.`,
    'When it is built and has passed the skill\'s QA, write:',
    `- \`${f.desktop}\`: a full-page screenshot at 1440 px wide, PNG.`,
    `- \`${f.mobile}\`: a full-page screenshot at 390 px wide, PNG.`,
    `  Each under 8 MB (cap the page height at about 8000 px, or scale it down) and nothing else in \`${f.shots}/\`: Shephrd publishes that folder, and a publish over 25 MB is refused.`,
    `- \`${f.readme}\`: the product name, the stack, how to run it, each section with its headline and purpose, the art direction (palette, type, motion), and "Decisions & assumptions".`,
    'The next step derives the brand and design system from this page, so make its colours, type, spacing, radii and motion deliberate and consistent (tokens or CSS variables, not one-off values).',
    NOT_CHECK.replace('When the file is written', 'When all three files are written'),
  ].join('\n');
}

/**
 * The brand step's first half (an idea with a landing page): the planning agent extracts the design system from the
 * landing page it built. The logos (`brandPrompt` with `system`) follow on Codex, matched to it.
 */
export function designSystemPrompt(idea: PromptIdea, landingDir: string, opts: { note?: string | null } = {}): string {
  const d = landingDir.replace(/\/+$/, '');
  const f = landingFiles(d);
  return [
    `${head(idea, opts.note ? 'Brand & design system: changes' : 'Brand & design system')} Derive this idea's brand from its landing page in \`${d}/\` and write it down as a design system in \`design/brand/\` (make the folder).`,
    `Extract, don't invent: read the page's source (CSS, CSS variables, Tailwind or theme config, the fonts it loads, its components and animation code), its copy, and \`${f.desktop}\` / \`${f.mobile}\` for how it looks. Where the page is inconsistent, pick the value it uses most and note it.`,
    ...(opts.note ? ['The user sent the brand back with this note — follow it:', '', opts.note, ''] : []),
    'Write:',
    '- `design/brand/DESIGN.md`: Name & voice (the product name the page uses, tagline, tone, words to use and avoid, sample lines from the page), Colour (each with its role and hex, contrast pairs), Typography (families, scale, weights, line heights), Spacing (the scale), Radii, Elevation, Motion (durations, easings, what moves and how), Components & patterns, Imagery, Do & don\'t, Logo direction (what a mark for it should feel like), and "Decisions & assumptions".',
    '- `design/brand/tokens.json`: valid JSON, nothing else in the file: `{"name": "…", "tagline": "…", "color": {"<role>": "#RRGGBB", …}, "font": {"display": "…", "body": "…", "mono": "…"}, "fontSize": {…}, "space": {…}, "radius": {…}, "shadow": {…}, "motion": {"duration": {…}, "easing": {…}}, "voice": {"tone": "…", "do": […], "dont": […]}}`. Values exactly as the page uses them (px, rem, ms, cubic-bezier).',
    '- `design/brand/tokens.css`: the same tokens as CSS custom properties on `:root` (`--color-<role>`, `--font-<role>`, `--space-<n>`, `--radius-<n>`, `--duration-<n>`, `--ease-<n>`).',
    'Do not change the landing page. Do not draw a logo: Codex draws three logo options from DESIGN.md next.',
    drawPreview('a one-page brand sheet (the name, the colour swatches with hex, the type specimen, spacing and radii samples) in the tokens you wrote', DESIGN_PREVIEW),
    NOT_CHECK.replace('When the file is written', 'When all three files are written'),
  ].join('\n');
}

/** The prompt for an item's (re)run on the planning agent. `previous`: the document it builds on; `inputs`: the landing page's. */
export function itemPrompt(item: IdeaItemId, idea: PromptIdea, file: string, previous: string | null, inputs: LandingInputs = {}): string {
  if (item === 'research') return researchPrompt(idea, file);
  if (item === 'prd') return prdPrompt(idea, file, previous);
  if (item === 'flows') return flowsPrompt(idea, file, previous);
  if (item === 'landing') return landingPrompt(idea, file, { screens: previous, ...inputs });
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

/**
 * The Codex brief for the logo & branding options (also a re-roll, and a redirect with your note). `system`: the design
 * system the brand step extracted from the landing page (`design/brand/DESIGN.md`): then all three options are logos
 * for that one brand (its name, palette and type), not three new directions.
 */
export function brandPrompt(idea: PromptIdea, opts: { prd: string | null; note?: string | null; reroll?: boolean; system?: string | null } = { prd: null }): string {
  const n = LOGO_OPTIONS;
  if (opts.system) return systemLogoPrompt(idea, opts.system, n, opts);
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
    `Use exactly these folder names: \`design/brand/option-1/\`, \`option-2/\`, \`option-3/\`. No other layout is accepted: no \`01-name/\` folders, no loose files or an options page in design/brand/. Each folder holds \`brand.json\`, \`brand.md\` and \`logo.png\`. A drawn SVG alone does not count: if you draw one, also export \`logo.png\` (1024x1024) into the same option folder (you may keep the SVG there as \`logo.svg\`). Before you stop run \`ls design/brand/option-*/\` and check that all three folders show brand.json and logo.png.`,
    'Do not ask the user anything: this runs unattended. Shephrd applies your recommended option on its own and keeps the other two so the user can switch later. Do not edit IDEA.md. When all three are written, stop and say "brand options done".',
  ].join('\n');
}

/** The logos for a brand already set by its design system: three marks, one name, its palette and type. */
function systemLogoPrompt(idea: PromptIdea, system: string, n: number, opts: { note?: string | null; reroll?: boolean }): string {
  const tokens = system.replace(/DESIGN\.md$/i, 'tokens.json');
  return [
    `${head(idea, opts.reroll || opts.note ? 'Logo: new options' : 'Logo')} Draw ${n} logo options for the brand in \`${system}\` (tokens in \`${tokens}\`), which was extracted from the idea's landing page in \`landing/\`.`,
    `The brand is set: use the product name, palette, type and voice that \`${system}\` names, and follow its "Logo direction". The ${n} options differ only in the mark's concept (e.g. a symbol, a monogram, a wordmark), each in that palette and type. Do not change DESIGN.md or the tokens.`,
    ...(opts.reroll ? ['The user wants 3 new marks: do not reuse the ones in design/brand/option-*/ now; replace them.'] : []),
    ...(opts.note ? ['The user sent the logos back with this note — follow it:', '', opts.note, ''] : []),
    `For each option N in 1..${n}, write into \`design/brand/option-N/\`:`,
    '- `brand.json`: `{"name": "…", "tagline": "…", "palette": [{"name": "…", "hex": "#RRGGBB"}, …3–5], "typography": {"display": "…", "body": "…"}, "rationale": "…", "recommended": false}` (valid JSON, nothing else in the file). `name` and `tagline` are the design system\'s, the same in all three; `palette` is its colours the mark uses; `rationale` says what this mark\'s concept is. Set `"recommended": true` on exactly one option: the one you would pick.',
    '- `brand.md`: the mark for a human: its concept, its colours with hex, and why it fits the brand.',
    '- `logo.png`: the logo drawn with $imagegen, 1024x1024 PNG, on a plain background in the brand\'s colours, no mockup scene.',
    copyRule('design/brand/option-N/logo.png'),
    `Use exactly these folder names: \`design/brand/option-1/\`, \`option-2/\`, \`option-3/\`. No other layout is accepted: no \`01-name/\` folders, no loose files or an options page in design/brand/. Each folder holds \`brand.json\`, \`brand.md\` and \`logo.png\`. A drawn SVG alone does not count: if you draw one, also export \`logo.png\` (1024x1024) into the same option folder (you may keep the SVG there as \`logo.svg\`). Before you stop run \`ls design/brand/option-*/\` and check that all three folders show brand.json and logo.png.`,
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
