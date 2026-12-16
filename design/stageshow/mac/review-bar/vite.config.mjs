// Dev server for the Shephrd Mac review bar still (design/stageshow/mac/review-bar). Nothing is installed in
// this repo: the stageshow skill's kit and node_modules are borrowed by path.
//   STAGESHOW=~/.claude/skills/stageshow \
//   node $STAGESHOW/node_modules/vite/bin/vite.js design/stageshow/mac/review-bar --config design/stageshow/mac/review-bar/vite.config.mjs --port 5231
import { homedir, tmpdir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const skill = process.env.STAGESHOW ?? resolve(homedir(), '.claude/skills/stageshow')
const mod = (name) => resolve(skill, 'node_modules', name)
const { default: react } = await import(resolve(mod('@vitejs/plugin-react'), 'dist/index.js'))

export default {
  root: here,
  // Keep Vite's dep cache out of the repo
  cacheDir: resolve(tmpdir(), 'shephrd-mac-vite'),
  plugins: [react()],
  server: { host: '127.0.0.1', fs: { allow: [here, skill] } },
  resolve: {
    dedupe: ['react', 'react-dom'],
    alias: [
      { find: /^kit$/, replacement: resolve(skill, 'kit/index.ts') },
      { find: /^react-dom(\/.*)?$/, replacement: mod('react-dom') + '$1' },
      { find: /^react(\/.*)?$/, replacement: mod('react') + '$1' },
      { find: /^lucide-react$/, replacement: mod('lucide-react') },
    ],
  },
}
