# eve templates vs the Shephrd apps (Workspace agent)

Audit of what Vercel eve's own templates (`apps/templates`: eve-chat, slack-company-brain, eve-memory-agent, personal-agent,
eve-coding-agent, eve-voice, eve-vercel-drives) show a user, against what the Mac app and the iPhone app show for the
Workspace agent. Read from raw.githubusercontent.com on 2026-12-08; the UI of record is `eve-chat-template/apps/web/components/chat/message.tsx`
and `personal-agent-template/apps/web/app/composables/chat/providers/eve/adapter.ts`.

Legend: ✅ shown · 🆕 added by this change · ➖ not applicable (and why).

| Feature (eve template) | Mac | iPhone | Where / note |
|---|---|---|---|
| Assistant text streams as it is written (chat, voice, personal) | ✅ | ✅ | Claude driver: SSE `messages`, id `stream:<msg>:<n>`, ≤150 ms (`live-text.ts`). **eve driver 🆕**: was a 1.5 s poll of eve's event stream; now each text delta pulses the agent (`chatChanged` → `live-pulse.ts`, ≤150 ms). acpx (Codex/Devin) sends a finished reply at a time ➖ (acpx gives no deltas to the chat). |
| Streaming caret while text arrives (`showCaret`) | 🆕 | 🆕 | `ChatMessage.streaming` → `StreamingCaret` after the reply |
| Markdown while streaming (`Markdown` + smoothed reveal) | ✅ | ✅ | `MediaText` / `MarkdownText` re-parse the growing text; the server sends whole-so-far text, so no client smoothing is needed |
| Unfinished rich-UI block while streaming | ✅ | ✅ | `withRich(streaming:true)` keeps a half-written ```` ```ui ```` block `pending`, not `invalid` |
| Retried model stream replaces, never doubles (ours) | ✅ | ✅ | `` restart marker in `transcripts/eve.ts` |
| Tool call steps appear live and settle (`ToolGroup`, pending → completed/failed) | ✅ (live: eve 🆕) | 🆕 | Mac: `WorkBlockView` ("Worked for … · N steps"); iPhone showed **no** tool turns at all, now `ToolStepsRow` (spinner + running step, tap for the list, failures counted) |
| Tool failure / `inputError` | ✅ | 🆕 | red mark on the step; the iPhone row says "N failed" |
| Reasoning part ("Thinking…", collapsible) | ➖ | ➖ | deliberately not shown: SubQ's reasoning is not part of the reply, and `transcripts/eve.ts` drops it on purpose |
| Interactions / `ask_question` and approvals (`awaiting-input`) | ✅ | ✅ | shephrd's own decision cards (`ask_decision`, `report_to_workspace` choices) in the chat and Needs you; eve's own interaction is not routed (the turn is cancelled and says so) |
| Failed turn / error line | ✅ | ✅ | "The turn failed: …" + the message's `ack` error |
| Rich UI blocks (`ui` fences), tables, cards | ✅ | ✅ | `RichMessageView` / `SegmentView` |
| Files, images and artifacts (`file` parts, drives, `post_slack_file`) | ✅ | ✅ | inline media in replies, tool-result images, Artifacts page / `ArtifactChips` |
| Reports from Sessions (`[report]`) | ✅ | ✅ | folded chips (`SystemChips`) |
| Subagents (`agent` tool, coding-agent channels) | ✅ | ✅ | Sessions / Workers in Projects, their own chats; the `agent` tool call is a step like any other |
| Plan / task progress (coding agent status) | ✅ | ✅ | Plan todos (`TodoListView`; iPhone Todo tab) |
| Schedules (`schedules/tasks.ts`) | ✅ | ✅ | `ScheduledList` / `ScheduledSection` (reminders and routines) |
| Skills (`extensions/skills.ts`) | ✅ | ✅ | `WorkspaceSkillsSection` / `SkillsView`, `AgentToolsChip` |
| Memory (`memory/*`, `save_memory`, profile) | ➖ | ➖ | eve's file memory is the agent's own scratch; Shephrd's user-facing memory is Recall (`/recall`) and the playbook, which the apps already show. No edit surface for eve's file would be safe to add |
| Connections / integrations menu (Linear, Notion, Sentry) | ✅ | ✅ | Keys / Connected apps pages |
| Token usage per turn | ➖ | ➖ | logged on the server (`[eve] usage …`); no app shows cost, and no ticket asks for it |
| Thread list / new chat (sidebar) | ➖ | ➖ | one durable session per Workspace by design |
| Voice (eve-voice) | ➖ | ✅ | the iPhone has `CallScreen`; the Mac has no voice call |
| Slack / Sendblue channels | ➖ | ➖ | not our channels |

Verified: `server/src/transcripts/eve.test.ts` (streaming flag lifecycle), `eve-backend.test.ts` (a text delta pulses the
chat), `live-pulse.test.ts` (coalescing, mid-read pulse, failing read), Swift `ToolMediaTests` (flag decodes; tool turn
shows on the phone), and off-screen snapshots in `docs/screens/eve-parity/` (`mac/Sources/Shephrd/Views/Chat/StreamingSnapshot.swift`).
