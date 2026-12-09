# eve templates vs the Shephrd apps (Workspace agent)

Every one of the 25 directories in `vercel/eve/apps/templates` was read (file trees from the GitHub API, UI files from
raw.githubusercontent.com, 2026-12-08/09), plus eve's own protocol types (`node_modules/eve/dist/src/protocol/session-events`,
`client/message-types.d.ts`), which are what every template UI is built from. A UI can only draw what eve's stream carries, so the
surface list below is the complete set: `content.delta/completed` (text, reasoning, result, file), `call.*` (input, requested,
started, progress, settled), `interaction.*`, `task.*` / `child.*` (subagents), `model.*`, `usage.recorded`, `turn.*`, `delivery.*`.

## Which template shows what

| Template(s) | UI? | What its UI adds to the list below |
|---|---|---|
| `eve-chat-template` | web chat | streaming text with caret and smoothing, reasoning fold, grouped tool steps, answer-an-interaction inputs, markdown |
| `eve-tanstack-start-template`, `eve-agent-python-template` | web chat | the above + file attachments (`AttachmentPart`), `render_ui` generated UI (json-render catalog), data tables, typed tool cards (python: tasks, stats, text analysis) |
| `personal-agent-template` | Nuxt chat | "Thinking…" indicator, sources list, `save_memory` approval card, thread list, memory page + import, connectors, stream inspector (dev) |
| `eve-voice-template` | web + realtime voice | voice call, live transcript, tool trace |
| `eve-computer-use-template`, `bell-stack` | web chat + browser preview | approval banner, live screen view / screenshots, step timeline with durations |
| `openinstinct` | web chat + dashboards | question UI, model selector, browser activity timing, eval dashboards |
| `eve-coding-agent-template`, `eve-software-factory`, `kody-eve`, `eve-sre-agent`, `eve-data-agent`, `eve-data-analyst`, `eve-content-agent`, `eve-contentful-agent`, `sanity-copilot-eve`, `marketing-team-eve`, `eve-commerce-platform` (sign-in only), `eve-memory-agent`, `eve-mem0`, `eve-vercel-drives-starter`, `slack-company-brain`, `eve-slack-agent`, `eve-discord-agent` | none (Slack / Discord / GitHub / Linear channels, schedules, memory, sandboxes; `commerce` has sign-in pages only) | nothing of their own: what they produce reaches a person as chat messages in the channel, i.e. the same text, tool and interaction parts |

## Parity table

✅ shown before this change · 🆕 added by this change · ➖ not applicable / cannot be shown safely (reason).

| Surface (templates) | Mac | iPhone | Where / note |
|---|---|---|---|
| Assistant text streams word by word (all chats, voice) | ✅ Claude · 🆕 eve | ✅ Claude · 🆕 eve | Claude driver: SSE `stream:` drafts ≤150 ms. eve: every text delta pulses the agent (`chatChanged` → `live-pulse.ts`, ≤150 ms; was a 1.5 s poll). acpx (Codex/Devin) gives no deltas ➖ |
| Streaming caret (`showCaret`) (chat, tanstack, python) | 🆕 | 🆕 | `ChatMessage.streaming` → `StreamingCaret` |
| Markdown while streaming, half-written block (chat) | ✅ | ✅ | the growing text is re-parsed; a half-written ```` ```ui ```` block stays `pending` |
| Retried model stream replaces, never doubles (ours) | ✅ | ✅ | restart marker U+E000 in `transcripts/eve.ts` |
| Reasoning part: "Thinking…" while streaming, a fold after (chat, tanstack, python, personal, openinstinct) | 🆕 | 🆕 | `ChatMessage.reasoning` (own message, text empty) → `ReasoningFold`; a blank part is dropped |
| "Thinking…" / working indicator before the first token (personal, bell-stack) | ✅ | ✅ | "Working…" with Stop (Mac `ChatView`), "Working…" row (iPhone) while the agent runs |
| Tool steps appear live and settle (chat, voice, python, tanstack, computer-use) | ✅ Claude · 🆕 eve live | 🆕 | Mac `WorkBlockView`; iPhone `ToolStepsRow` (it showed no tool turns at all) |
| A running call's own label (`call.progress`) (computer-use, personal) | 🆕 | 🆕 | becomes the step's hint while it runs |
| Tool failure / rejected / interrupted (all) | ✅ | 🆕 | red mark, "N failed" on the iPhone row |
| Streaming partial tool input (`call.input`) | ➖ | ➖ | the step appears when the call is requested (a moment later); partial JSON is not readable by a person |
| Tool input / output detail (chat `ToolDetails`, tool.tsx) | ✅ | ➖ | Mac: open a step for the command, diff, output. iPhone shows name + hint per step; raw output on a phone-size screen is a wall of text, and a shell's output can hold secrets the Mac's `redact` already handles server-side for both |
| Step timeline with durations (computer-use `TimelineBar`) | ✅ | ➖ | Mac "Worked for 2m 14s". The per-step bar is a dashboard chart; the iPhone row says running / done / failed |
| Approval or question eve opens (`interaction.opened`) (chat, tanstack, computer-use `ApprovalBanner`, personal, bell-stack, openinstinct `question`) | 🆕 shown · answered in chat | 🆕 shown · answered in chat | shown as the agent's message (title, prompt, options). shephrd's own decisions (`ask_decision`, Session choices) are buttons on both. An eve interaction ends the turn ("asked for input (shown above)…") and your typed answer continues it: eve's `respond()` would need the turn kept open across app restarts, and nothing in `eve-agent/` can raise one today (its tools and approvals are shephrd's) |
| Sign-in interaction (`kind: sign-in`) | ➖ | ➖ | no eve connection needs an OAuth sign-in here; Connections / Keys pages handle credentials |
| Free-text answer to a question (`allowFreeform`) | ✅ | ✅ | the composer |
| File parts (`AttachmentPart`: image preview, size, download) | ✅ | ✅ | eve only emits file parts on *user* messages; ours are `SentAttachmentViews` (both apps). Files an agent produces arrive as inline images / links and tool-result images; Artifacts page |
| Images and screenshots from tools (bell-stack, computer-use, voice) | ✅ | ✅ | `ToolCall.images` → inline viewer, full-screen |
| Live screen / browser view (computer-use `LiveView`, bell-stack preview) | ➖ | ➖ | needs a streamed browser; our agents' screenshots show as images above |
| `render_ui` generated UI: cards, tables, metrics, progress, steps (tanstack, python, `data-table`) | ✅ | ✅ | the ```` ```ui ```` blocks (`RichMessageView` / `SegmentView`, every `UiNode` kind) |
| Typed tool cards (python tasks / stats / text analysis, voice weather) | ➖ | ➖ | template-domain tools; ours render as steps and, for results worth drawing, `ui` blocks |
| Sources / citations list (personal `Sources.vue`) | ✅ | ✅ | links in the reply, `ArtifactChips`, PR cards |
| Errors: failed turn, model failure | ✅ | ✅ | "The turn failed: …" + `ack` error, `model-guard` retry text |
| Subagents (`task.*`, `child.*`, `agent` tool) | ✅ | ✅ | the `agent` call is a step; Sessions / Workers have their own chats |
| Plan / task progress (coding agent status, tasks page) | ✅ | ✅ | `TodoListView` / Todo tab |
| Schedules (`schedules/*`, dynamic schedules, tasks page) | ✅ | ✅ | `ScheduledList` / `ScheduledSection` |
| Memory: `save_memory` card, memory page, import (personal), file memory (memory-agent, mem0) | ➖ | ➖ | eve's file memory is private to the agent and holds no secrets-safe edit path; Recall + the playbook are Shephrd's user-visible memory (`/recall`, Playbook page) |
| Skills (`extensions/skills.ts`) | ✅ | ✅ | `WorkspaceSkillsSection` / `SkillsView`, `AgentToolsChip` |
| Connections / integrations settings (chat, personal) | ✅ | ✅ | Connected apps / Keys pages |
| Token usage / cost (`usage.recorded`) (openinstinct dashboards) | ➖ | ➖ | logged per turn on the server; no template chat shows it |
| Model selector (openinstinct) | ✅ | ➖ | Mac Settings → Orchestrator; changing the model from a phone is not offered on purpose (the key lives on the server) |
| Thread list / new chat (chat, personal, bell-stack) | ➖ | ➖ | one durable session per Workspace by design |
| Voice call + live transcript + tool trace (voice) | ✅ | ✅ | Mac `Voice/RealtimeCall`, iPhone `CallScreen` |
| Stream inspector, eval dashboards, browser timing (personal, openinstinct) | ➖ | ➖ | developer tools of those templates |
| Slack / Discord / Sendblue / GitHub / Linear channel rendering | ➖ | ➖ | not our channels |

Verified locally (no CI): `server/src/transcripts/eve.test.ts` (streaming flag, reasoning, interaction, call label),
`eve-backend.test.ts` (a text delta pulses the chat; awaiting-input), `live-pulse.test.ts`, Swift `ToolMediaTests`
(decoding, tool turns on the phone), Mac + iPhone builds on NoMac, and off-screen renders in `docs/screens/eve-parity/`
(`mac/Sources/Shephrd/Views/Chat/StreamingSnapshot.swift`).
