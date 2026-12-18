# T6 PRD: card replies to the Supervisor

## Problem
A typed reply or question on a Needs-you card goes straight to the card's own agent: the Mac sends `Re: <title> (<kind> <id>) — <text>` through `POST /workspaces/:id/agent/messages` (`Wire.swift` `ReplyDraft`). The user now talks to the Supervisor first, so card answers bypass it and it never learns what the user decided.

## Today's path (verified)
- No card-specific route: typed card replies use the Workspace agent's send route; `replyToDecision` (chat-ask.ts) resolves a decision card from the tag as the message goes through. Button picks on decision cards use the same tagged format with a choice's label/reply (`matchReply`).
- Other card buttons are routes: `POST /attention/dismiss`, `/attention/outcome`, `/attention/merge`, prompt answers.
- Supervisor-raised decisions (`ask_decision`) already return to the Supervisor via `POST /supervisor/messages`.

## Behaviour
1. **Typed reply/question** (tagged `Re:` message whose card is open in that Workspace and whose text is not a choice's label/reply) is delivered to the Supervisor as a user turn: the `Re:` line (so the chat draws the quote) plus a context block: title, summary, kind, card id, Workspace, request id, PR, Session, and a card-scoped instruction id. `replyToDecision` still runs, so a decision card is resolved as today.
2. **Fallback**: Supervisor mode is not `on` (Off or Read-only), or its `send` throws (off, daily cap): the message goes to the card's agent exactly as today. Never dropped.
3. **Button picks and approve/dismiss** resolve as today; the Supervisor then gets a short `[report]` line (pick on a decision card via the send route, `/attention/dismiss`, `/attention/outcome`). Skipped when the Supervisor is Off. Supervisor-raised cards are not reported (they already return to it).
4. **Card-scoped id**: `card-<10 hex>` hashed from card id + submit key, offered as the `requestId` for any instruction it sends; the card's own request id is never one (T8's check keys on instruction ids).
5. **Idempotent**: a submit is claimed by (card id, `clientId`), or without a client id by (card id, text) for 60 s; a repeat answers `duplicate: true` and sends nothing.
6. Existing caps (one unanswered per Workspace, per turn, per hour) and T8's reply check apply unchanged to whatever the Supervisor then instructs. `http/guard.ts` untouched.

## Wire
Optional only: send response gains `via: "supervisor"`; `duplicate` already exists. Clients may mirror `via`; old clients ignore it.

## Out of scope
iPhone/Session-pane reply paths (plain reply header carries no card id), client UI (T2, T7), voice tools.

## Acceptance
Tests for typed→Supervisor, pick→direct+report, Off/Read-only fallback, send-throws fallback, idempotency, card-scoped id. `npm run lint` and server tests green.
