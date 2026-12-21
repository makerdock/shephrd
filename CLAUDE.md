# shephrd

Native macOS app (SwiftUI, `mac/`) + TypeScript backend (`server/`) over herdr agent fleets, plus an iPhone POC (`mobile/`, opt-in LAN listener). npm workspaces: `server`, `packages/shared`, `plugins/*`, `eve-agent` (the Workspace agent on Vercel eve).

- Before you edit a package, read its `docs/overview/STRUCTURE_*.md` (SERVER, SHARED, PLUGINS, MAC, MOBILE, EVE). Update that doc when you add files or change a pattern.
- Terms follow `CONTEXT.md`: Workspace agent → Project (agent) → Worker.
- The server runs raw `.ts` on Node 24 type stripping. Use erasable syntax only, and write imports with the `.ts` extension.
- Wire types live in `packages/shared` only, and the Swift `Codable` mirrors in `mac/` change in the same commit. Routes are documented in `docs/API.md`.
- herdr access goes through the typed helpers in `server/src/herdr/client.ts`. The protocol reference is `herdr api schema --json`.
- Never loosen `server/src/http/guard.ts`: this server can drive agents that run with bypassed permissions.
- Ports: the API is on 4848. Do not use 3000.
- Run `npm run lint` (typechecks everything) and `swift build` in `mac/` before you commit. On Linux, build on a cloud Mac: `docs/nomac.md`. To run the iPhone app (screenshots, taps), use the Linux iOS simulator first: `docs/linuxsim.md`.
- To see what past Sessions actually ran (commands, args, errors, timings), query the telemetry (`telemetry_*` MCP tools or `npm run telemetry -- actions --search …`, `docs/telemetry.md`) instead of scripting over transcripts.
