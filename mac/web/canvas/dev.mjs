// Dev harness: `npm run dev` serves index.html + a live-rebuilt canvas.js on http://localhost:4950 (PORT overrides) with a
// stand-in for the Mac host (dev-host.js: logs every page → host message, shows the saved scene, loads a sample).
import * as esbuild from 'esbuild';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';

const port = Number(process.env.PORT || 4950);
const ctx = await esbuild.context({ entryPoints: ['src/main.js'], bundle: true, format: 'iife', target: ['safari16'], outfile: 'dev-out/canvas.js', sourcemap: 'inline', logLevel: 'info' });
await ctx.rebuild();
await ctx.watch();
const csp = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'";
createServer((req, res) => {
  const path = new URL(req.url, 'http://x').pathname;
  const send = (type, body) => { res.writeHead(200, { 'content-type': type, 'content-security-policy': csp, 'cache-control': 'no-store' }); res.end(body); };
  if (path === '/' || path === '/index.html') send('text/html', readFileSync('index.html', 'utf8').replace('<script src="canvas.js">', '<script src="dev-host.js"></script>\n<script src="canvas.js">'));
  else if (path === '/canvas.js') send('text/javascript', readFileSync('dev-out/canvas.js'));
  else if (path === '/dev-host.js') send('text/javascript', readFileSync('dev-host.js'));
  else { res.writeHead(404); res.end(); }
}).listen(port, () => console.log(`canvas dev harness: http://localhost:${port}/ (?sample=1 loads a sample scene, ?empty=1 none, ?stress=1000 nodes)`));
