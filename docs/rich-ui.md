# Rich agent UI in chat

Agent messages in the Mac chat can carry **native UI**: tables, before/after diffs, stats, status lists, callouts,
cards, code, and PR/session refs. The agent writes a JSON spec in a fenced ```` ```ui ```` block inside its normal
message text. The server parses and validates the spec against a fixed **catalog** and attaches the result to the
`ChatMessage`. The Mac app then renders each node as a SwiftUI view.

The model can only pick from the catalog and fill in props. It cannot send arbitrary views, code, actions, or
bindings. A spec that is invalid, or a component the client does not know, falls back to markdown and never crashes the
app.

## Catalog

The types are in `packages/shared/src/rich-ui.ts`, which exports `UiNode`, `UiType`, `Tone`, `Cell`, `ColumnKind`,
`RowMark`, `Status`, and the per-component props. The Swift `Codable` mirror is in `mac/`. The source of truth for the
component table is that file.

| Group | Components |
|---|---|
| Data | `Table`, `BeforeAfter`, `KeyValue`, `Stat` |
| Status | `StatusList` (alias `Checklist`), `Callout` |
| Layout | `Card` (titled container), `Row` (wrapping horizontal container) |
| Content | `Code` (`language: 'diff'` colours +/- lines), `Markdown` |
| Refs | `PRRef` (same look as `PRChip`), `SessionRef` (same look as `SessionChip`/`BranchBadge`) |

Table column kinds: `text`, `mono`, `id` (middle-truncated, copies the full value), `bool` (✓/✗, also accepts
`t`/`f`, `true`/`false`, `yes`/`no`), `tags` (chips, from `string[]` or a postgres `{a,b}` string), `number`, `date`,
`status`.

**Limits** (the validator enforces them): depth ≤ 6, ≤ 200 nodes per block, ≤ 500 table rows, ≤ 30 columns, strings
trimmed to 4000 chars, block JSON ≤ 64 KB.

## Wire format

`ChatMessage` gains an optional `rich` field. It is absent when the text contains nothing rich.

```ts
rich?: RichSegment[];
type RichSegment =
  | { kind: 'markdown'; text: string }                        // plain text between blocks
  | { kind: 'ui'; nodes: UiNode[]; source: 'block' | 'auto' }  // validated; 'auto' = upgraded from markdown
  | { kind: 'invalid'; text: string; error: string }           // a ```ui block that failed validation
  | { kind: 'pending'; text: string };                         // an unterminated ```ui block, still arriving
```

`text` keeps the original full message, so older apps, copy/paste, and search still work. When `rich` is present, a
client renders its segments in order. Otherwise it renders `text` as it does today. The server does this work while it
builds messages from transcripts (`server/src/transcripts/*.ts`), so each client gets a validated tree and none of them
re-parse it.

## How agents produce it

Write the reply as normal prose and add a ```` ```ui ```` block where structure helps. The block body is one `UiNode` or
an array of `UiNode`s, in nested form (`children` holds nodes, not ids).

**Use a block when** the content is tabular (rows × columns), compares a before and an after state, reports numbers
that are worth scanning, or tracks the status of several items. **Use plain text when** the answer is a sentence, an
explanation, or a question. Do not wrap prose in `Markdown` nodes, do not put a whole reply in a `Card`, and do not
repeat in prose what the block already shows. Keep blocks small, since a block is a summary and not a report.

Example: the Workspace agent reports a prod DB change.

````markdown
Added the two feeds and tagged all three `picks_only`.

```ui
[
  { "type": "BeforeAfter", "props": {
      "title": "rss_feeds", "rowKey": "id",
      "before": { "label": "Before", "note": "No Bloomberg Markets or U.Today rows.",
        "table": { "columns": [
            { "key": "id", "kind": "id" }, { "key": "label" }, { "key": "enabled", "kind": "bool" },
            { "key": "tags", "kind": "tags" }, { "key": "pack" } ],
          "rows": [ { "cells": { "id": "fd5409e8-3c1e-4b7a-9d2f-1a2b3c4d5ea1", "label": "CoinDesk Test",
            "enabled": false, "tags": "{}", "pack": "Crypto" } } ] } },
      "after": { "label": "After",
        "table": { "columns": [
            { "key": "id", "kind": "id" }, { "key": "label" }, { "key": "enabled", "kind": "bool" },
            { "key": "tags", "kind": "tags" }, { "key": "pack" } ],
          "rows": [
            { "cells": { "id": "fd5409e8-3c1e-4b7a-9d2f-1a2b3c4d5ea1", "label": "CoinDesk",
              "enabled": "t", "tags": "{picks_only}", "pack": "Crypto" } },
            { "cells": { "id": "7b1c90aa-52e4-4f0e-8c61-0d9e8f7a6b52", "label": "Bloomberg Markets",
              "enabled": "t", "tags": "{picks_only}", "pack": "Markets & Macro" } },
            { "cells": { "id": "c3e4d2b1-9a8f-4e7d-b6c5-a4b3c2d1e0f3", "label": "U.Today",
              "enabled": "t", "tags": "{picks_only}", "pack": "Crypto" } } ] } } } },
  { "type": "Stat", "props": { "label": "RSS feeds in prod", "value": 12, "detail": "all enabled", "tone": "success" } },
  { "type": "StatusList", "props": { "items": [
      { "text": "Monitor picks up the new feeds on its next 15-minute pass, no deploy needed", "status": "unconfirmed" },
      { "text": "rss2json only gets ~4 of 9 feeds through per pass", "status": "warning" } ] } }
]
```
````

The server fills in `mark` and `changed` on the `after` rows. CoinDesk becomes `changed` on `label`, `enabled`, and
`tags`. Bloomberg and U.Today become `added`.

## Fallback rules

1. If a block's JSON does not parse, or its root is not a node or an array of nodes, the segment becomes `invalid`.
   The client shows the original text as a code block with a faint note.
2. Inside a valid tree, a node with an unknown `type` or invalid props becomes a `Markdown` node. Its text is the
   node's `text` or `title` prop when it has one, otherwise a fenced JSON dump. The rest of the block still renders.
3. Values over the limits are trimmed (strings, rows, columns), not rejected. A block over 64 KB becomes `invalid`.
4. The Swift decoder never throws. An unknown `type` decodes to `.unknown` and renders as monospace text, so a newer
   server can add components without breaking older apps.

## Auto-upgrade (`source: 'auto'`)

Agents that have not been prompted for ```` ```ui ```` blocks still write markdown tables. In assistant messages,
outside code fences, the server (`server/src/rich-ui/upgrade.ts`) upgrades:

- a GFM pipe table (header row, `|---|` delimiter row with the same cell count, at least one body row) to a `Table`.
  Column kinds are inferred from the non-empty values: all `t`/`f`/`true`/`false`/`yes`/`no`/`✓`/`✗` → `bool`; all
  numeric → `number` (aligned trailing); all uuid-like, hex of 8+ chars with a letter, or a hex prefix ending in `…` →
  `id`; all `{a,b}` → `tags`; otherwise text. Alignment colons are kept (`---:` trailing, `:---` leading). `**`,
  backticks and `~~` are stripped from header and body cells; `\|` is a literal pipe.
- a `Before` label line (`Before`, `Before:`, `**Before**`, `**Before:**`, `### Before`, optionally with a
  `(note)` or a note after the colon) followed by a table, then at most one short note line, then an `After` label and
  a table, to one `BeforeAfter`. Kinds are inferred over both tables together, the row key is the first column, and
  the diff (`mark` / `changed`) is filled exactly as for a ```` ```ui ```` block.

The upgrade is conservative. A table missing its delimiter row, with a mismatched delimiter, with no body rows, in a
blockquote or indented as code stays markdown. When the Before/After shape is not clear (more than one line between the
before table and `After`, or "Before" used as a word), the tables are upgraded one by one and every other line stays
markdown. A wrong guess is worse than a plain table. Stats and status lines written as prose are not upgraded.

## Streaming

Only the OpenCode transport can show a message that is still arriving. What we found per transport:

- **Claude Code** (Project agents in `fleet.ts`, and the Workspace agent on pane `agent:<ws>`, which reads its own
  Claude transcript through the same `TranscriptTracker`): each JSONL line holds complete content blocks, never a
  partial text block. A message with several text blocks grows by whole blocks, so a ```` ```ui ```` fence can't be cut
  mid-block. `withRich` is called with `streaming: false`; `rich` is recomputed whenever a block is appended.
- **OpenCode**: parts are rewritten in place while the model streams, and an assistant message has no
  `data.time.completed` until it finishes (both DB layouts). While that field is missing, `toChat` passes
  `streaming: true`, so an unterminated ```` ```ui ```` block at the end becomes `pending` (text before the fence still
  renders). When the fence closes, or the message completes, the next refresh replaces it with `ui` or `invalid`.
- **PA chat** (`pa-message` / `pa-delta`): streams deltas, but it carries `PaMessage`, not `ChatMessage`, and gets no
  `rich` today.

We do not render partial trees: a block is small and arrives within seconds, so partial rendering would cost more
than it gains.

## What we took from json-render and T3 Code

From **json-render** ([json-render.dev](https://json-render.dev/), [vercel-labs/json-render](https://github.com/vercel-labs/json-render)):

- **The guardrailed catalog.** The model can use only the listed components, and each one has a props schema. This
  is the core idea.
- **The catalog doubles as the prompt.** json-render generates the system prompt from the catalog with
  `catalog.prompt()`. We keep the prompt text and the type file next to each other so they can't drift.
- **Inline mode.** Prose and UI share one message, and a text-only reply is still valid.
- **Lenient rendering.** In json-render an unknown component type is dropped or sent to a `fallback`, never thrown.
  Its Swift renderer also enforces depth and node budgets.

From **T3 Code** ([pingdotgg/t3code](https://github.com/pingdotgg/t3code), `apps/web/src/components/chat/`):

- **Every block can be copied.** Code blocks have a copy button, and tables have "Copy as Markdown / CSV / HTML"
  (`MarkdownTable.tsx`).
- **Long blocks fold.** A fold only appears when the content is at least twice the folded height
  (`useTallEnoughToFold.ts`), and plans collapse to a preview after 900 chars or 20 lines (`ProposedPlanCard.tsx`).
- **Wide tables scroll horizontally** inside the chat lane instead of overflowing it.
- **Streaming re-parses only the open last block** (`markdownStreamBlocks.ts`). Finished blocks are cached and stable.
- **The diff stat** is a compact `+12 −3` with k/m suffixes (`DiffStatLabel.tsx`).

## What we deliberately did not take, and why

- **json-render's flat `{root, elements}` spec and JSONL / RFC 6902 patch streaming (SpecStream).** These are built to
  stream large UIs patch by patch over a live model stream. We read finished transcript snapshots, and our blocks are
  small. A nested tree is easier for a model to write correctly and easier to validate, and the `pending` segment
  covers the streaming gap.
- **State, data binding (`$state`, `$bindState`), `$cond` / `$template` / `$computed`, visibility, watchers, and
  actions.** Our blocks are read-only reports of what an agent did. Interactivity would let model output trigger
  behaviour in an app that can drive agents with bypassed permissions. Links (`PRRef`, `SessionRef`) are as far as we
  go.
- **json-render's Swift package (`JSONRenderSwiftUI`).** It exists, but it renders the json-render spec with its own
  state store and expression engine, which is exactly the part we don't want. Our catalog is a dozen views that need to
  match the app's existing chips, and owning them costs less than adapting the package.
- **Client-side validation with zod.** The shared package is type-only, and two clients would each have to validate.
  The server validates once.
- **T3 Code's sandboxed HTML/MCP-app iframes** (`McpAppFrame.tsx`, `HtmlRenderFrame.tsx`). Arbitrary UI is what this
  feature exists to avoid.
