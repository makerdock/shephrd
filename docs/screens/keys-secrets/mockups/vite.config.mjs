// Stageshow mockups for the Keys & secrets mockups. Reads the kit and its deps from the installed skill (read only);
// the cache goes to a temp dir so nothing is written into the skill folder.
import os from 'node:os'
import path from 'node:path'
const SK = process.env.STAGESHOW ?? path.join(os.homedir(), '.claude/skills/stageshow')
const { default: react } = await import(path.join(SK, 'node_modules/@vitejs/plugin-react/dist/index.js'))
export default ({
  root: path.dirname(new URL(import.meta.url).pathname),
  cacheDir: path.join(os.tmpdir(), 'shephrd-keys-mockups-vite'),
  plugins: [react()],
  server: { host: '127.0.0.1', port: 4871, strictPort: true, fs: { allow: [SK, '.'] } },
  resolve: {
    dedupe: ['react', 'react-dom'],
    alias: {
      '@kit': path.join(SK, 'kit'),
      react: path.join(SK, 'node_modules/react'),
      'react-dom': path.join(SK, 'node_modules/react-dom'),
      'lucide-react': path.join(SK, 'node_modules/lucide-react'),
    },
  },
})
