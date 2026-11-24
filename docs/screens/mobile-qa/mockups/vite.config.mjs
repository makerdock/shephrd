// Dev server for the iPhone QA mockups. Nothing is installed in this repo: the stageshow skill's kit and
// node_modules are borrowed by path (read only), and the redesign's parts and tokens come from
// design/stageshow/mobile/src.
//   node ~/.claude/skills/stageshow/node_modules/vite/bin/vite.js docs/screens/mobile-qa/mockups \
//     --config docs/screens/mobile-qa/mockups/vite.config.mjs --port 5198
import { homedir, tmpdir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const design = resolve(here, '../../../../design/stageshow/mobile/src')
const skill = process.env.STAGESHOW ?? resolve(homedir(), '.claude/skills/stageshow')
const mod = (name) => resolve(skill, 'node_modules', name)
const { default: react } = await import(resolve(mod('@vitejs/plugin-react'), 'dist/index.js'))

export default {
  root: here,
  cacheDir: resolve(tmpdir(), 'shephrd-mobile-qa-vite'),
  plugins: [react()],
  server: { host: '127.0.0.1', fs: { allow: [here, design, skill] } },
  resolve: {
    dedupe: ['react', 'react-dom'],
    alias: [
      { find: /^kit$/, replacement: resolve(skill, 'kit/index.ts') },
      { find: /^design\//, replacement: design + '/' },
      { find: /^react-dom(\/.*)?$/, replacement: mod('react-dom') + '$1' },
      { find: /^react(\/.*)?$/, replacement: mod('react') + '$1' },
      { find: /^lucide-react$/, replacement: mod('lucide-react') },
    ],
  },
}
