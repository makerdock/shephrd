# iPhone composer: clear on send (November 2026)

iPhone 17 Pro simulator, software keyboard on, paired to the fixture LAN server
(`design/stageshow/mobile/fixture-server/`, `SEND_DELAY_MS=2000`; never the real server).

- `before-return-stuck.png` (main `42b41a9`): "ship it" typed, then Return. The multi-line field types a newline instead of
  sending: the message stays in the field and the keyboard stays up.
- `after-send-cleared.png`: 0.7 s after tapping send, while the server is still answering: the field is empty, the
  keyboard is down, and the message shows as a pending bubble.
- `after-return-sends.png`: Return (now labelled send) sends the same way.
- `after-failed-restored.png`: a send the server refuses ("fail send" → 409): the words are back in the field, with
  "Not sent · The Workspace agent isn't running." and Retry above it.
