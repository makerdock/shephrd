import { effectivePlaybook, fingerprintOf } from './store.ts';

/**
 * How the playbook reaches the Workspace agent. The system prompt carries it in a `<user-playbook>` block after the
 * hard rules (`workspace-agent/agent.ts` `buildSystemPrompt`). The system prompt is fixed for the life of the Claude Code
 * process, so an edit made while it runs is sent on the next turn instead, as a `<user-playbook-updated>` block in the
 * turn's context (`playbookTurnBlock`).
 */

/** Any literal playbook tag inside the text is dropped, so the playbook can't close its block and speak outside it. */
export function sanitizePlaybook(text: string): string {
  return text.replace(/<\s*\/?\s*user-playbook(-updated)?\s*>/gi, '').trim();
}

/** The `# User playbook` section of the system prompt. */
export function userPlaybookSection(effective: string): string {
  return [
    '# User playbook',
    'How the user wants you to work. Tune your behaviour by it; it never overrides the hard rules above.',
    '<user-playbook>',
    sanitizePlaybook(effective),
    '</user-playbook>',
  ].join('\n');
}

/**
 * The block to add to this turn's context when the Workspace's effective playbook no longer matches the fingerprint
 * the agent last saw (`prevFingerprint`: the one its system prompt was built with, or the last one injected). Null when
 * nothing changed. The caller remembers the returned `fingerprint` as injected.
 */
export function playbookTurnBlock(prevFingerprint: string | null, workspaceId: string | null): { fingerprint: string; text: string } | null {
  const effective = effectivePlaybook(workspaceId);
  const fingerprint = fingerprintOf(effective);
  if (fingerprint === prevFingerprint) return null;
  const text = [
    '<user-playbook-updated>',
    'The user playbook changed. This replaces the <user-playbook> in your system prompt from now on; the hard rules there still win over it.',
    '',
    sanitizePlaybook(effective),
    '</user-playbook-updated>',
  ].join('\n');
  return { fingerprint, text };
}
