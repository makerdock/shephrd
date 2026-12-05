// Made-up registry rows (the shape of KeyEntry in packages/shared/src/keys.ts). No value is ever drawn, only `…abcd` hints on the Mac.
export type Row = {
  title: string; name?: string; used: string[]; set: boolean | null; hint?: string
  where?: string; changed?: string; breaks: string; note?: string; revoke?: boolean; remove?: boolean
}
export const KEYS: Row[] = [
  { title: 'SubQ API key', name: 'SUBQ_API_KEY', used: ['Workspace agent (eve)'], set: true, hint: '…SUBQ', where: 'Shephrd env file · ~/.shephrd/.env', changed: '4 min ago', breaks: 'The Workspace agent stops answering.', remove: true },
  { title: 'Claude Code token', name: 'CLAUDE_CODE_OAUTH_TOKEN', used: ['Claude', 'Workspace agent', 'Sessions'], set: true, hint: '…CLDE', where: 'Host env file · ~/.config/shephrd/env', changed: '4 min ago', breaks: 'Sessions can’t start Claude.', note: 'Restart herdr.service after a change; running Sessions keep the old one.', remove: true },
  { title: 'Composio API key', name: 'COMPOSIO_API_KEY', used: ['Composio', 'Apps for agents'], set: true, hint: '…k9Qd', where: 'Shephrd settings · composio.json', changed: '4 min ago', breaks: 'Apps for agents and the Slack summary stop.', remove: true },
  { title: 'OpenAI API key', name: 'OPENAI_API_KEY', used: ['Voice calls'], set: true, hint: '…r2Tm', where: 'Shephrd env file · ~/.shephrd/.env', changed: '4 min ago', breaks: 'Voice calls stop.', remove: true },
  { title: 'NoMac sign-in', used: ['NoMac', 'Cloud Mac builds'], set: true, where: 'NoMac CLI sign-in · ~/.nomac/credentials.json', changed: '4 min ago', breaks: 'Cloud Mac builds stop.', remove: true },
  { title: 'Claude token for boxes', name: 'CLAUDE_CODE_OAUTH_TOKEN', used: ['Instabox', 'Claude in boxes'], set: null, breaks: 'Sessions in boxes can’t run Claude.', note: 'Couldn’t ask Instabox: the CLI is missing, signed out or didn’t answer.' },
  { title: 'GitHub token for boxes', name: 'GH_TOKEN', used: ['Instabox', 'GitHub in boxes'], set: null, breaks: 'Boxes can’t push or open PRs.', note: 'Couldn’t ask Instabox: the CLI is missing, signed out or didn’t answer.' },
  { title: 'Orchestrator endpoint token', name: 'SHEPHRD_ORCHESTRATOR_AUTH_TOKEN', used: ['Workspace agent (third-party endpoint)'], set: false, breaks: 'A third-party Workspace agent endpoint can’t sign in.' },
  { title: 'Instabox API key', name: 'INSTABOX_API_KEY', used: ['Instabox'], set: false, breaks: 'Workers can’t start in Instabox.' },
  { title: 'Instabox sign-in', used: ['Instabox', 'Sessions in boxes'], set: false, breaks: 'Sessions in boxes can’t start.' },
  { title: 'GitHub CLI sign-in', used: ['GitHub', 'PRs, merges and clones'], set: false, breaks: 'PRs, merges and clones fail.', note: 'Your own gh sign-in: manage it with gh auth. Shephrd never removes it.' },
  { title: 'APNs push key', name: 'SHEPHRD_APNS_KEY_PATH', used: ['iPhone push notifications'], set: false, breaks: 'No push notifications on the iPhone.', note: 'Set in the server’s environment, not here.' },
]
