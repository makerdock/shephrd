---
name: plan-lens
description: Turn an engineering plan, RFC, design doc or PR proposal into one interactive HTML page in Shephrd's Aqua look. The page has a detailed architecture diagram you can walk through step by step and click into, a comparison grid, a row of small charts (sequence, decision, state, tables, cost), phase tickets, and an aqua "Needs you" band for open questions. Use when the user asks to visualise, present, publish or "make a page / artifact" from a plan, spec or proposal, or asks for "plan-lens".
---

# plan-lens

One self-contained HTML page that presents a plan so a reviewer understands it in a minute and can answer what it asks of them.
It combines four things that worked: archify's detailed, interactive architecture chart, PR Lens's lanes and change colours, diagram-design's comparison grid, and a design doc's small charts with phase tickets. The look is Shephrd's Aqua palette with system fonts.

Reference page: `examples/wallet-follow.html` (source `examples/wallet-follow.content.html`). Read it before writing your first page: every component below appears in it.

## Workflow

1. **Read the whole source plan.** Note every fact, number, decision, ticket, risk, open question and source link. You will keep all of them and invent none.
2. **Copy `assets/template.html`** to `<work>/content.html` (a working folder, not the skill folder). It holds the head, the two build markers and a commented slot for each section.
3. **Fill the sections in this order**, deleting any slot the plan has nothing for:
   1. Hero (`header.hero`): on the left the status chip, title, a status line with counts and the conclusion; on the right (`aside`) the date, the doc's location and section links. Keep it short enough that the architecture diagram starts in the first screen at 1280×800.
   2. Architecture lens (always, if the plan has any moving parts).
   3. Comparison matrix (when the plan compares options).
   4. Small charts: 3–6 cards, each one point.
   5. Phase tickets (when the plan has tickets or phases).
   6. Needs you: the aqua band of decisions and open questions.
   7. Then the supporting detail: exists vs missing, data model and touch list, risks, verification checklist, sources.
4. **Build**: `python3 <skill>/scripts/build.py content.html index.html`. It inlines the CSS and JS (and Mermaid, from `assets/vendor`, only when the page has a chart) and fails on: a missing marker, missing `claude:search` meta, lens JSON that doesn't parse, an edge or step naming an unknown node, two cards in one lane cell, or any external script, stylesheet, font or `url()` (the in-app viewer blocks the network). Fix and rerun until it prints `ok`.
5. **Look at it** in a browser at desktop width in dark and light, and at 375 px. Check that the lens has no card overlaps, no clipped label, and that clicking a step dims the rest. Check that every Mermaid chart rendered (no error text, no raw source showing).
6. **Publish** the built `index.html` (artifact `publish_files`, title = the plan's name, icon `plan`), or hand over the file if the user wants a file.

## Design rules (Shephrd Aqua)

- **One colour means "needs you".** Aqua `#85CED1` with ink `#06181A` on it is used only for the Needs-you band, its count, and its answer buttons. Never decoration, never for the recommended option, never for headings.
- **Everything else is paper and ink.** Page `#F7F9F9` / `#090C0D`, canvas `#F0F3F3` / `#101516`, lines `#DDE3E3` / `#252E2F`, strong text `#0A1112` / `#F0F4F4`, body text `#5F6A6B` / `#94A0A1`. Coloured text and links use the accent: deep aqua `#1B7B80` in light, `#85CED1` in dark. The recommended option is marked with the accent outline (`.pick`), not with the aqua field.
- **Change colours (PR Lens deltas).** New = green `#0F8A5F` / `#34D399`. Changed = amber `#B45309` / `#F59E0B`. Removed = red `#D1343A` / `#FF6467`, dashed. Exists = neutral grey outline. Later = dashed grey. Use them on lens cards, tags and Mermaid classes, and nowhere else.
- **In the lens, new is the quiet default.** A new card is a plain solid card with no badge; existing cards recede to an outline. Only exceptions carry colour or a badge: changed (amber), removed (red), later, external, a phase, and the one `gate` card, which gets the aqua outline and the heaviest weight. If most cards wear a badge, none of them means anything.
- **Type: system fonts only.** `system-ui` (SF Pro on a Mac) for everything; `ui-monospace` / SF Mono only for identifiers, code, paths and ticket ids. No web fonts, no serif, no monospace for prose or headings. The title is heavy (800) and tight (-0.045em), like the Shephrd window title.
- **Shapes.** Cards 18 px radius, small items 8–10 px, buttons and tags are capsules. Hairline 1 px borders, no shadows except under the first Needs-you card.
- **Both themes.** All tokens use `light-dark()`; the host sets `data-theme` on `<html>`. Don't add a theme switch.
- **Headings state the point.** Each section `h2` is a sentence that says what the reader should conclude ("Helius Parsed Streams is the only option that is already paid and decodes swaps"), not a label ("Providers"). The small kicker above it is the label.

## Components

### 1. Architecture lens (the centrepiece)

A `<div class="lens" id="…">` with a bar (legend, ▶ Walk through, Show all, Fit), a `.stage`, an `<ol class="steps">`, a `.detail` panel, and one `<script type="application/json" class="lens-data">`. The runtime draws the SVG from the JSON. Never hand-place coordinates.

```json
{
  "title": "…",
  "lanes": [{"id": "app", "label": "Mobile app", "sub": "what runs here"}],
  "nodes": [{"id": "x", "lane": "app", "row": 0, "title": "Short name", "sub": "one mono fact",
             "delta": "new|changed|removed|existing|later", "badge": "optional, sentence case, e.g. Phase 1",
             "gate": false, "detail": "2–4 sentences shown when clicked", "files": ["path or module"]}],
  "edges": [{"from": "x", "to": "y", "label": "what flows", "kind": "hero|normal|dashed|later", "side": "left|right"}],
  "steps": [{"title": "Verb phrase", "body": " One or two sentences.", "nodes": ["x", "y"], "edges": ["x>y"]}]
}
```

Rules:
- **Lanes follow the reader's mental model**: a runtime, a tier or a boundary (app, API, external vendor, existing module), not the folder tree. 3–5 lanes. Lanes read left to right in the order data flows.
- **Rows are the grid.** One card per lane/row cell. Put a card's neighbours in adjacent rows or lanes. Edges between lanes route through the gutters and through the empty band between rows, so they never cut a card. A same-lane edge that skips rows runs down the lane's side; pick `side` so two such edges don't share one side.
- **Include unchanged neighbours** (`existing`), so the reader sees where the new parts plug in. Mark external vendors with `"badge": "External"`. Badges and lane names are sentence case, never tracked capitals.
- **Card text is short.** Title at most 20 characters, `sub` at most 20 (the build fails past that). A card is about 160px wide at five lanes. Put the rest in `detail`.
- **Labels between neighbouring lanes are one short word** ("subscribe", "swaps"): that gutter is 60px. Longer labels go on edges with a long run.
- **Text never drops under 11px.** The runtime fits the diagram only when that keeps 11px; otherwise it scrolls at 1:1. Under 640px it draws the lanes as stacked lists instead, and the steps light cards there too.
- **One main path**, drawn as `hero` edges (aqua, with travelling pulses). Side paths (recovery, retries, later work) are `dashed` or `later`.
- **Card text**: title ≤ 22 characters, `sub` ≤ 30 characters (it is monospace). Edge labels ≤ 22 characters; use `\n` for a second line.
- **Steps**: 6–12, in reading order, headline change first when the plan ships in phases. Each step lights its nodes, the edges it lists and any edge between its nodes. Start each `body` with a space (it follows the bold title).
- Every fact in a node's `detail` comes from the plan.

### 2. Comparison matrix

`.matrix` is a CSS grid: set `grid-template-columns` inline, one track per column. The header row uses `.h` cells (ink bars; the first is `.h first`). Each body cell is `.c`, the first in a row `.c name`, with a `<small>` second line for the qualifier.
Shade **one** key column to show the deciding attribute: `.l3` (best), `.l2`, `.l1`, `.l0` (none, dashed). Mark the recommended row's name cell and key cell with `.pick`, and nowhere else. Follow it with a `.mlegend` that names the shaded column and explains each shade. Wrap in `.scroll`.

### 3. Small charts

`.charts` holds `.chart` cards (add `.wide` for a full-width one). Each card has a kicker (the chart type and scope), an `h3` that states the point, a `.fig`, and a `p.cap` with the facts the chart can't show. Pick the 3–6 that explain how the plan behaves:
- **Sequence** of one request or event end to end, including the duplicate or failure path (`sequenceDiagram`, `.wide`).
- **Decision** rules as a left-to-right `flowchart LR` (`.wide`). Use the classes `:::new`, `:::changed`, `:::removed`, `:::later`, `:::pick` (the good outcome) and `:::stop` (a dead end); the runtime defines them in the theme's colours.
- **State** of one long-lived thing (`stateDiagram-v2`).
- **Tables** (`erDiagram`). If the plan gives no SQL types, use category words (`id`, `text`, `num`, `time`, `flag`) and say so in the caption.
- **Cost or size** as HTML `.bars`: each `.bar` row is a label, a `.track` holding `.fill` with `style="width:%"`, and the value. Show an uncertainty range as a whisker: `<i class="range" style="left:<bar end>%;width:<range>%">` inside the track, with `range off` when it runs past the scale. Never a second full-height fill: it makes a small bar look as large as the biggest one. Scale from zero. Compute every percentage from the plan's numbers.

Mermaid (11.4.1) is inlined by the build, never loaded from the network, and is themed from the page tokens. Don't add `%%{init}%%` blocks, `classDef` lines, inline colours or `click` handlers. Quote any label with `( ) : / { } →` in it.

### 4. Phase tickets

A `.timeline` strip, to scale, with one `div` per phase and `style="flex:N"` in days. Only use numbers the plan gives or that follow from its sizes, and say how the strip was scaled in a `.note`. Mark the phase that ships first `.p1`, and a gate phase `.p0`.
Under it, `.phases` holds a `.phase` card per phase (`.first` for the one to ship first, `.later` for unscheduled work). Each card has a header (name, purpose), a one-line `.why`, and `.tk` rows: `<span class="id">W3</span><span>title</span><span class="sz">M</span>`. Use `.sz L` for large tickets, `.sz none` with "–" when the plan gives no size, and `.tk gate` for a go/no-go ticket.

### 5. Needs you (aqua band)

`<section class="sec needs" id="decide">` with a header (`h2` "Needs you", one line of help, and the big count `<strong data-open-count>N</strong><span>need<br>you</span>`), then an `<ol>` of `.ask` cards and a `.foot` with a `Copy answers` button (`.btn copy`).
Each `.ask` has `data-id`, a `.n` label (Plan, Q1, …), the question in `<b>`, the plan's proposal in `.prop`, and `.opts` buttons. The proposed answer is `button.yes`. A question with no proposal gets an `<input type="text">` instead. Answers persist in the viewer's browser, the count goes down as they answer, and Copy puts them on the clipboard.
The first card is the plan's main ask (approve, choose a scope). Put a link to `#decide` in the hero status line ("7 need you.").

**It decides inside the app.** The runtime adds the decision UI itself; write nothing extra for it.
- *Embedded* (the Mac or iPhone in-app browser registers `webkit.messageHandlers.shephrd`): the band hides Copy answers and shows **Approve** and **Request changes** (a note field opens first). The page posts `shephrd:ready`, then one `shephrd:decision {v, nonce, choice, answers[, note]}` and reads `shephrd:context` / `shephrd:result` from `window.shephrdHost(...)`. Every answered card travels in the note (open ones are left out). The app then asks the user to confirm natively, showing the plan title, the choice and the full note: the page alone can't decide. Keep it to 40 cards and the note plus answers under 4,000 characters. The page sends no plan id and holds no token: the host decides which plan this artifact is. Protocol, limits and trust checks: `docs/API.md` "Artifact bridge".
- *Standalone* (a browser, a saved file, or a host that never answers): the same cards plus **Copy answers**, which copies `Plan: <title>` and one `Q → answer` line per card (clipboard API, then `execCommand`, then a selectable box) to paste into chat.
- Keep the first card (`data-id="0"`, `.n` "Plan") as the plan's own ask, and give every `.ask` a short `.n` label: it becomes the answer's id. Question text is plain text in `<b>`.
- Only artifacts registered as a plan (delivered with outcome `plan`) get a decision state; on any other page the band stays copy-only.

### 6. Supporting detail

- Exists vs missing: `.grid` of `.card`s with a `.tag` (neutral for exists, `.tag new` for to build).
- Data model: `table.stack` (labels its cells on phones) with `.tag new|changed|later` beside each table name, and a touch list.
- Risks: `.risks` of `.risk` rows: a short `.tag`, the risk, and in `<small>` the plan's mitigation. Put the gating risk first as `.risk.lead`.
- Mermaid: a chart in a half-width card holds about 6 nodes with labels of 3 words or fewer. Bigger charts (ERDs especially) get `.chart.wide`. Pair half-width charts so no row has one alone.
- Verification: `ul.checks` of checkbox labels (they persist).
- Sources: `ul.sources` of plain links.

## Writing

- Conclusion first: the hero lede says what to do and what it costs.
- Use the plan's own words for decisions and numbers. Recompute anything you derive (percentages, totals, scale) and say how in a caption or note.
- When the plan leaves something open (an order, a type, a size), show it as open. Don't guess.
- Short sentences, one term per idea, no filler, no emoji, no "leverage" or "seamless".

## Limits

- The page must load under the artifact CSP: inline CSS/JS only, with Mermaid inlined by the build. The build rejects any external resource.
- Lens layout is a grid, not a force layout. If an edge still looks tangled, move a card to another row or lane before adding labels or offsets (`dx`, `dy` on an edge nudge its label).
- Don't edit `assets/` per page. Page-specific CSS goes in a small `<style>` after the CSS marker.
