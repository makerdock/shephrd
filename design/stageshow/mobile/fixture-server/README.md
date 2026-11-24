# Fake Shephrd LAN server (fixtures for screenshots)

- Start: `node design/stageshow/mobile/fixture-server/server.mjs` (Node 24, no deps). Listens on `http://127.0.0.1:4877` only.
- Pair the simulator app with `shephrd-mobile://pair?url=http://127.0.0.1:4877&code=DEMO` (any code works, any Bearer token is accepted).
- Serves the LAN allowlist from `docs/API.md` "Phone access (LAN)": pair, `/api/lan/me`, `/api/state`, `/api/events` (SSE), Workspace agent chat + send, plans, known/open Workspaces.
- Data lives in `fixtures/*.json`. Timestamps are relative to `meta.json`'s `anchor` and are shifted to "now" at start, so "6m ago" stays fresh.
- `ws-shephrd`'s chat ends on the reply thread from the iPhone chat-rendering bug: a decision with choices, a folded `[report]` from a Session with a long name, a `[reminder]`, two of your messages in one group, and a reply (`replyTo`) whose turn is still running (`ack: working`, "Seen"); `m7` has a done ack (👍).
- `ws-moneta`'s chat is Shephrd's own turns as chips: three `[report]`s in a row, the Session health check `[reminder]`, a context compaction summary (`notice.kind: 'compaction'`), and a decision quick reply (`replyTo.id: ask:…`), each with the `notice` / `replyTo` the server's parser writes.
- Workspaces: `ws-shephrd` (busy: 2 needs-you, 3 working, 1 review, 1 idle, 1 done, 1 closed, rich-UI chat), `ws-capacitr` (1 needs-you), `ws-sidequest`, `ws-moneta`, `ws-atlas`.
- The Overview's feeds come from `fixtures/overview.json`: "Needs you" per Workspace (`/api/workspaces/:id/attention`), `/api/standups` (one per project), and `/api/artifacts?workspace=` (an `Artifact` needs `path`, `/api/artifacts/<id>/`, or the phone's decode fails).
- `/api/media?path=` serves image and video files under a `/tmp/claude-*` scratch dir only, the real server's rule (`server/src/media/media.ts`); anything else is a 404.
- Sending a chat message echoes it over SSE, flips the agent to working, and posts a canned reply after 2.5 s. Lines of the message with a markdown image or a media path are repeated in the reply, so inline chat media can be checked on both sides.
- A chat message with "fail send" in it gets a 409 ("The Workspace agent isn't running."), for the composer's restore
  and Retry. `SEND_DELAY_MS=2000` slows every send, to check the field clears before the server answers.
- `POST /api/attention/merge` merges a card's PR after 1.5 s and drops the card (refused for a card with a `mergeBlocker`
  or another `url`, like the real route). Needs-you has a decision card with PR #433, a PR card with failing checks and a
  `ws-capacitr` card whose PR has conflicts, for the Merge button, its confirm and the not-mergeable chip.
- `POST /api/workspaces` opens any `~/code/<name>` (try `~/code/lumen`); anything else gets a 403 refusal text.
- `POST /api/workspaces/:id/uploads` (chat attachments) stores the raw bytes under `/tmp/claude-shephrd-fixture/uploads/<ws>/`, so `/api/media` serves them, and a message's `attachments` are appended as paths like the real server. `UPLOAD_DELAY_MS=1500` slows each upload (progress ring); `UPLOAD_FAIL=3` fails every 3rd with a 500 (retry).
- `media/` holds two sample images, copied at start to `/tmp/claude-shephrd-fixture/media/` (served by `/api/media`): `ws-shephrd`'s chat ends on a message showing both (the chat image viewer: zoom, paging, swipe down), and the first Needs-you card has them as `media` (the card's viewer).
- State is in memory: restart the server to reset it.
- Never point this at ports 3000, 4848 or 4849 (the real server); `PORT=` overrides 4877 and refuses those.
