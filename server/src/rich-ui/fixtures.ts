// The real Workspace agent reply this feature must render well (a prod DB change), as a ```ui message and as the
// same content in plain markdown (input for RUI-3's auto-upgrade). Shared by tests and any demo.

export const PROD_DB_CHANGE_UI = `Done. I enabled the CoinDesk feed and added Bloomberg Markets and U.Today.

\`\`\`ui
[
  {
    "type": "BeforeAfter",
    "props": {
      "title": "rss_feeds",
      "rowKey": "id",
      "before": {
        "label": "Before",
        "note": "No Bloomberg Markets or U.Today rows.",
        "table": {
          "columns": [
            { "key": "id", "kind": "id" },
            { "key": "label" },
            { "key": "enabled", "kind": "bool" },
            { "key": "tags", "kind": "tags" },
            { "key": "pack" }
          ],
          "rows": [
            { "cells": { "id": "fd5409e8-3c1b-4f7a-9d2e-0b6c8a51e9a1", "label": "CoinDesk Test", "enabled": false, "tags": "{}", "pack": "Crypto" } }
          ]
        }
      },
      "after": {
        "label": "After",
        "table": {
          "columns": [
            { "key": "id", "kind": "id" },
            { "key": "label" },
            { "key": "enabled", "kind": "bool" },
            { "key": "tags", "kind": "tags" },
            { "key": "pack" }
          ],
          "rows": [
            { "cells": { "id": "fd5409e8-3c1b-4f7a-9d2e-0b6c8a51e9a1", "label": "CoinDesk", "enabled": "t", "tags": "{picks_only}", "pack": "Crypto" } },
            { "cells": { "id": "2b7e0c44-91d3-4a5f-8e6b-7f1a2c3d4e5f", "label": "Bloomberg Markets", "enabled": "t", "tags": "{picks_only}", "pack": "Markets & Macro" } },
            { "cells": { "id": "9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f", "label": "U.Today", "enabled": "t", "tags": "{picks_only}", "pack": "Crypto" } }
          ]
        }
      }
    }
  },
  {
    "type": "Row",
    "children": [
      { "type": "Stat", "props": { "label": "RSS feeds in prod", "value": 12, "detail": "all enabled", "tone": "success" } }
    ]
  },
  {
    "type": "StatusList",
    "props": {
      "items": [
        { "text": "Monitor picks up the new feeds on its next 15-minute pass, no deploy needed", "status": "unconfirmed" },
        { "text": "rss2json only gets ~4 of 9 feeds through per pass", "status": "warning" }
      ]
    }
  }
]
\`\`\`

Want me to watch the next monitor pass?`;

export const PROD_DB_CHANGE_MARKDOWN = `Done. I enabled the CoinDesk feed and added Bloomberg Markets and U.Today.

**Before** (no Bloomberg Markets or U.Today rows):

| id | label | enabled | tags | pack |
|---|---|---|---|---|
| fd5409e8-3c1b-4f7a-9d2e-0b6c8a51e9a1 | CoinDesk Test | f | {} | Crypto |

**After:**

| id | label | enabled | tags | pack |
|---|---|---|---|---|
| fd5409e8-3c1b-4f7a-9d2e-0b6c8a51e9a1 | CoinDesk | t | {picks_only} | Crypto |
| 2b7e0c44-91d3-4a5f-8e6b-7f1a2c3d4e5f | Bloomberg Markets | t | {picks_only} | Markets & Macro |
| 9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f | U.Today | t | {picks_only} | Crypto |

RSS feeds in prod: 12, all enabled.

- Monitor picks up the new feeds on its next 15-minute pass, no deploy needed (unconfirmed)
- rss2json only gets ~4 of 9 feeds through per pass (warning)

Want me to watch the next monitor pass?`;
