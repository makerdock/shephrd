import Foundation

/// Rich agent UI fixtures for `--demo` and `--render-rich`. They are written as the server's wire JSON and decoded with
/// the app's own `RichSegment` decoder, so the demo also exercises decoding. `mark` / `changed` are already filled the
/// way the server fills them (server/src/rich-ui/).
/// - `example`: the Workspace agent's real reply about a prod DB change (before/after diff, table, stat, status list).
/// - `gallery`: one of each catalog component, plus an invalid block, a pending block and an unknown node type.
enum RichDemo {
    static let exampleText = """
    Done. I applied the RSS feed change in **prod** and re-read `rss_feeds` to check it.
    """

    static let exampleJSON = #"""
    [
      {"kind": "markdown", "text": "Done. I applied the RSS feed change in **prod** and re-read `rss_feeds` to check it.\n\n"},
      {"kind": "ui", "source": "block", "nodes": [
        {"type": "BeforeAfter", "props": {
          "title": "rss_feeds in prod", "rowKey": "id",
          "before": {"label": "Before", "note": "No Bloomberg Markets or U.Today rows.", "table": {
            "columns": [
              {"key": "id", "kind": "id"}, {"key": "label"}, {"key": "enabled", "kind": "bool"},
              {"key": "tags", "kind": "tags"}, {"key": "pack"}
            ],
            "rows": [
              {"cells": {"id": "fd5409e8-7c1b-4a8e-9d2f-1b3c5e7a9f10", "label": "CoinDesk Test", "enabled": false, "tags": "{}", "pack": "Crypto"}}
            ]}},
          "after": {"label": "After", "table": {
            "columns": [
              {"key": "id", "kind": "id"}, {"key": "label"}, {"key": "enabled", "kind": "bool"},
              {"key": "tags", "kind": "tags"}, {"key": "pack"}
            ],
            "rows": [
              {"cells": {"id": "fd5409e8-7c1b-4a8e-9d2f-1b3c5e7a9f10", "label": "CoinDesk", "enabled": "t", "tags": "{picks_only}", "pack": "Crypto"},
               "mark": "changed", "changed": ["label", "enabled", "tags"]},
              {"cells": {"id": "3b9e21c4-58d0-4f6a-b1e7-0c2d4a6e8f21", "label": "Bloomberg Markets", "enabled": "t", "tags": "{picks_only}", "pack": "Markets & Macro"},
               "mark": "added"},
              {"cells": {"id": "a72c5e19-0d3b-4c8f-9e61-5f4b2d7c3a88", "label": "U.Today", "enabled": "t", "tags": "{picks_only}", "pack": "Crypto"},
               "mark": "added"}
            ]}}
        }}
      ]},
      {"kind": "markdown", "text": "\nThe new rows as they are now:\n"},
      {"kind": "ui", "source": "block", "nodes": [
        {"type": "Table", "props": {
          "title": "New and updated feeds",
          "columns": [
            {"key": "id", "label": "id", "kind": "id"}, {"key": "label", "label": "label"},
            {"key": "enabled", "label": "enabled", "kind": "bool"}, {"key": "tags", "label": "tags", "kind": "tags"},
            {"key": "pack", "label": "pack"}
          ],
          "rows": [
            {"cells": {"id": "fd5409e8-7c1b-4a8e-9d2f-1b3c5e7a9f10", "label": "CoinDesk", "enabled": "t", "tags": "{picks_only}", "pack": "Crypto"}},
            {"cells": {"id": "3b9e21c4-58d0-4f6a-b1e7-0c2d4a6e8f21", "label": "Bloomberg Markets", "enabled": "t", "tags": "{picks_only}", "pack": "Markets & Macro"}},
            {"cells": {"id": "a72c5e19-0d3b-4c8f-9e61-5f4b2d7c3a88", "label": "U.Today", "enabled": "t", "tags": "{picks_only}", "pack": "Crypto"}}
          ]}},
        {"type": "Row", "children": [
          {"type": "Stat", "props": {"label": "RSS feeds in prod", "value": 12, "unit": "feeds", "detail": "all enabled", "tone": "success"}}
        ]},
        {"type": "StatusList", "props": {"title": "Still open", "items": [
          {"text": "Monitor picks up the new feeds on its next 15-minute pass, no deploy needed", "status": "unconfirmed"},
          {"text": "rss2json only gets ~4 of 9 feeds through per pass", "status": "warning", "detail": "The rest time out; the next pass retries them."}
        ]}}
      ]}
    ]
    """#

    static let galleryJSON = #"""
    [
      {"kind": "markdown", "text": "Every rich block the catalog has, for checking the renderers.\n"},
      {"kind": "ui", "source": "block", "nodes": [
        {"type": "Table", "props": {
          "title": "Table: kinds, marks, fold after 12 rows",
          "columns": [
            {"key": "id", "kind": "id"}, {"key": "name"}, {"key": "ok", "label": "ok", "kind": "bool"},
            {"key": "tags", "kind": "tags"}, {"key": "count", "kind": "number"}, {"key": "at", "label": "updated", "kind": "date"},
            {"key": "state", "kind": "status"}, {"key": "sha", "kind": "mono"}
          ],
          "rows": [
            {"cells": {"id": "9f1c2d3e-aaaa-4bbb-8ccc-0d1e2f3a4b5c", "name": "signals", "ok": true, "tags": ["core", "hot"], "count": 41208, "at": "2026-11-22", "state": "done", "sha": "0834ea1"}, "mark": "changed", "changed": ["count"]},
            {"cells": {"id": "1a2b3c4d-bbbb-4ccc-8ddd-5e6f7a8b9c0d", "name": "alerts", "ok": "yes", "tags": "{beta}", "count": 12, "at": "2026-11-21", "state": "running", "sha": "24eb866"}, "mark": "added"},
            {"cells": {"id": "7e8f9a0b-cccc-4ddd-8eee-1f2a3b4c5d6e", "name": "legacy_feed", "ok": "f", "tags": [], "count": 0, "at": null, "state": "failed", "sha": "cb74f13"}, "mark": "removed"},
            {"cells": {"id": "r4", "name": "share_links", "ok": "t", "tags": "{}", "count": 3.5, "at": "2026-11-20", "state": "pending", "sha": "d9f3aaf"}},
            {"cells": {"id": "r5", "name": "feed_rank", "ok": true, "tags": ["v2"], "count": 7, "at": "2026-11-19", "state": "open", "sha": "c3a8303"}},
            {"cells": {"id": "r6", "name": "users", "ok": true, "tags": [], "count": 1940, "at": "2026-11-18", "state": "done", "sha": "aa11bb2"}},
            {"cells": {"id": "r7", "name": "packs", "ok": true, "tags": [], "count": 9, "at": "2026-11-17", "state": "done", "sha": "cc33dd4"}},
            {"cells": {"id": "r8", "name": "picks", "ok": false, "tags": [], "count": 88, "at": "2026-11-16", "state": "warning", "sha": "ee55ff6"}},
            {"cells": {"id": "r9", "name": "rss_feeds", "ok": true, "tags": ["picks_only"], "count": 12, "at": "2026-11-15", "state": "done", "sha": "0011223"}},
            {"cells": {"id": "r10", "name": "jobs", "ok": true, "tags": [], "count": 300, "at": "2026-11-14", "state": "done", "sha": "4455667"}},
            {"cells": {"id": "r11", "name": "events", "ok": true, "tags": [], "count": 120000, "at": "2026-11-13", "state": "done", "sha": "8899aab"}},
            {"cells": {"id": "r12", "name": "audit", "ok": true, "tags": [], "count": 5, "at": "2026-11-12", "state": "done", "sha": "ccddeef"}},
            {"cells": {"id": "r13", "name": "tokens", "ok": true, "tags": [], "count": 2, "at": "2026-11-11", "state": "done", "sha": "f00ba47"}},
            {"cells": {"id": "r14", "name": "sessions", "ok": true, "tags": [], "count": 64, "at": "2026-11-10", "state": "done", "sha": "deadbee"}}
          ],
          "note": "Ids copy on click; `count` is trailing-aligned."}},
        {"type": "BeforeAfter", "props": {"title": "BeforeAfter with key-value sides",
          "before": {"label": "Staging", "items": [{"key": "replicas", "value": 2, "kind": "number"}, {"key": "flag", "value": "f", "kind": "bool"}]},
          "after": {"label": "Prod", "items": [{"key": "replicas", "value": 4, "kind": "number", "tone": "success"}, {"key": "flag", "value": "t", "kind": "bool"}]}}},
        {"type": "KeyValue", "props": {"title": "KeyValue", "items": [
          {"key": "Branch", "value": "fleet/price-alerts", "kind": "mono"},
          {"key": "Run id", "value": "fd5409e8-7c1b-4a8e-9d2f-1b3c5e7a9f10", "kind": "id"},
          {"key": "Green", "value": true, "kind": "bool"},
          {"key": "Labels", "value": ["infra", "db"], "kind": "tags"},
          {"key": "Health", "value": "degraded", "kind": "status", "tone": "warning"},
          {"key": "Owner", "value": null}
        ]}},
        {"type": "Row", "children": [
          {"type": "Stat", "props": {"label": "Open PRs", "value": 7, "delta": "+2", "tone": "info"}},
          {"type": "Stat", "props": {"label": "p95 latency", "value": "184", "unit": "ms", "delta": "−12%", "detail": "last 24 h", "tone": "success"}},
          {"type": "Stat", "props": {"label": "Failed jobs", "value": 3, "tone": "error", "detail": "since 09:00"}},
          {"type": "Stat", "props": {"label": "Queue", "value": "1.2k"}}
        ]},
        {"type": "StatusList", "props": {"title": "StatusList: every status", "items": [
          {"text": "Migrations applied", "status": "done"},
          {"text": "Write the backfill", "status": "todo"},
          {"text": "Smoke test on staging", "status": "running"},
          {"text": "Waiting for review", "status": "pending"},
          {"text": "Monitor picks up the change", "status": "unconfirmed"},
          {"text": "Rate limit close", "status": "warning", "detail": "92% of quota"},
          {"text": "Deploy failed", "status": "error", "detail": "exit 137 (OOM)"},
          {"text": "Docs are on the wiki", "status": "info"},
          {"text": "Old cron cleanup", "status": "skipped"}
        ]}},
        {"type": "Callout", "props": {"tone": "warning", "title": "Prod write", "text": "This ran against **prod**. Roll back with `DELETE FROM rss_feeds WHERE id = …`."}},
        {"type": "Callout", "props": {"tone": "info", "text": "Callouts take markdown, with `code` and **bold**."}},
        {"type": "Callout", "props": {"tone": "error", "title": "Error", "text": "The backfill stopped at row 18,402."}},
        {"type": "Card", "props": {"title": "Card", "subtitle": "A container with a header", "tone": "success"}, "children": [
          {"type": "Markdown", "props": {"text": "Cards hold any nodes. This one has markdown, a PR and a session."}},
          {"type": "PRRef", "props": {"url": "https://github.com/capacitr/capacitr-app/pull/2477", "title": "Feed ranking v2", "state": "open", "additions": 1240, "deletions": 318}},
          {"type": "SessionRef", "props": {"name": "Share links staging", "branch": "fleet/share-links", "tabId": "wA:share", "status": "working"}}
        ]},
        {"type": "Code", "props": {"language": "diff", "path": "server/src/feeds.ts", "code": "@@ -12,7 +12,8 @@ export function feeds() {\n   const rows = db.select('rss_feeds');\n-  return rows.filter(r => r.enabled);\n+  return rows\n+    .filter(r => r.enabled)\n+    .filter(r => !r.tags.includes('picks_only') || picks);\n }\n"}},
        {"type": "Code", "props": {"language": "sql", "title": "Code", "code": "UPDATE rss_feeds SET enabled = true, tags = '{picks_only}' WHERE label = 'CoinDesk';"}},
        {"type": "Markdown", "props": {"text": "A **Markdown** node with a link to https://json-render.dev and a path `server/src/rich-ui/parse.ts`."}},
        {"type": "PRRef", "props": {"url": "https://github.com/capacitr/capacitr-app/pull/2471", "title": "Price alerts: schema", "state": "merged", "additions": 86, "deletions": 4}},
        {"type": "PRRef", "props": {"url": "https://github.com/capacitr/capacitr-app/pull/2470", "state": "draft"}},
        {"type": "SessionRef", "props": {"name": "Coinbase schema fix", "branch": "fix/coinbase-schema", "status": "blocked"}},
        {"type": "Chart", "props": {"series": [1, 2, 3]}}
      ]},
      {"kind": "invalid", "text": "{\"type\": \"Table\", \"props\": {\"columns\": [", "error": "Unexpected end of JSON input"},
      {"kind": "pending", "text": "{\"type\": \"Stat\", \"props\": {\"label\": \"Rows"}
    ]
    """#

    static func decode(_ json: String) -> [RichSegment] {
        (try? JSONDecoder().decode([RichSegment].self, from: Data(json.utf8))) ?? [.markdown("(rich demo fixture failed to decode)")]
    }

    static var example: [RichSegment] { decode(exampleJSON) }
    static var gallery: [RichSegment] { decode(galleryJSON) }

    /// The rich demo turns for the Workspace agent's demo transcript, ending at `ts`.
    static func messages(at ts: Double) -> [ChatMessage] {
        [
            ChatMessage(id: "rich-q", role: .user, text: "Did the RSS feed change land in prod?", ts: ts - 60_000, tools: nil, prUrl: nil),
            ChatMessage(id: "rich-a", role: .assistant, text: exampleText, ts: ts, tools: nil, prUrl: nil, rich: example),
        ]
    }
}
