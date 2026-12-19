Figma API fixtures for the mapper, importer and canary tests.

These were written by hand from the documented shapes of `GET /v1/files/:key?depth=1`, `/meta`, `/nodes?geometry=paths`,
`/files/:key/images` and `/images/:key` (there was no token when F2 was built). They include one made-up node type
(`HOLOGRAM`) so the canary's "unknown type" path is exercised.

When a real token exists, record the same five calls for a small real file, strip personal data, and add them next to these:
`figma.test.ts`'s "canary" test runs every `nodes-*.json` in this folder through the mapper and fails on an unknown node type
(except the one named in the test), a node over the id or name limits, or a scene the store would refuse.
