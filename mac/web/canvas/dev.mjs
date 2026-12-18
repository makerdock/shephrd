// Dev harness: `npm run dev` builds (unminified) into dev-out/ and serves it on http://localhost:4950 (PORT overrides) with a
// stand-in for the Mac host (dev-host.js: logs every page → host message, shows the saved scene, loads a sample).
// Rebuilds when a file in src/ changes (reload the page). ?empty=1  ?stress=1000  ?theme=dark
import { build } from './build.mjs';
import { serve } from './serve.mjs';
import { watch } from 'node:fs';

await build({ out: 'dev-out', dev: true });
let t = null;
watch('src', () => { clearTimeout(t); t = setTimeout(() => build({ out: 'dev-out', dev: true }).then(() => console.log('rebuilt')).catch((e) => console.error(e.message)), 150); });
const port = Number(process.env.PORT || 4950);
await serve('dev-out', { port, inject: '<script src="dev-host.js"></script>' });
console.log(`canvas dev harness: http://localhost:${port}/ (?empty=1 none, ?stress=1000 nodes, ?theme=dark)`);
