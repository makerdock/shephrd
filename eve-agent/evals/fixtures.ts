import type { EvalCase } from '../../server/src/eve/eval-host.ts';

/**
 * The fixed world each eval runs in: the Sessions the Workspace agent can see and what its tools return. A case's id is
 * the Workspace id the eval sends (lib.ts), so the eval host (server/src/eve/eval-host.ts) answers each tool call with
 * that case's result. Any tool a case doesn't list fails with "not available in this eval" — a model that reaches for
 * the wrong one reads the error and, in an eval, is checked for it.
 */

export const NOW = '2026-12-08T10:00:00.000Z';

const session = (o: Record<string, unknown>) => ({ needsYou: false, workers: [], stillRunning: null, leadPaneId: null, plan: null, activity: [], ...o });

/** `list_sessions` output for the Workspace: login-fix has an open PR in conflict, docs-typo is working. */
const SESSIONS = JSON.stringify([
  session({
    id: 'tab-login',
    name: 'Login fix',
    status: 'idle',
    session: { kind: 'bug', branch: 'fix/login-redirect', requestId: 'req_login' },
    request: 'Fix the redirect loop after login',
    plan: { title: 'Login redirect', status: 'active', prs: [412] },
    activity: ['09:41:10 opened PR #412', '09:52:30 PR #412 has merge conflicts with main'],
  }),
  session({
    id: 'tab-docs',
    name: 'Docs typo',
    status: 'working',
    session: { kind: 'feature', branch: 'feat/docs-typo', requestId: 'req_docs' },
    request: 'Fix typos in the README',
    stillRunning: 'Claude is working',
    activity: ['09:58:02 editing README.md'],
  }),
]);

/** The same sessions as the per-turn context line the server prepends. */
export const CONTEXT_SESSIONS = [
  '## Sessions and Projects in shephrd-eval (2)',
  '- tab-login "Login fix" — bug session fix/login-redirect · req_login · idle · PRs #412 · workers 0',
  '    · 9m ago: PR #412 has merge conflicts with main',
  '- tab-docs "Docs typo" — feature session feat/docs-typo · req_docs · working · still running: Claude is working · workers 0',
];

/** A second, larger fleet for the "rows" case: six Sessions to scan. */
const MANY = JSON.stringify(
  [
    ['Login fix', 'idle', 412, 'conflicts'],
    ['Docs typo', 'working', null, ''],
    ['Billing export', 'working', 415, 'checks running'],
    ['Dark mode', 'idle', 409, 'ready to merge'],
    ['Search index', 'idle', 407, 'changes requested'],
    ['Mobile onboarding', 'working', null, ''],
  ].map(([name, status, pr, note], i) =>
    session({ id: `tab-${i + 1}`, name, status, session: { kind: 'feature', branch: `feat/s${i + 1}` }, plan: pr ? { title: name, status: 'active', prs: [pr] } : null, activity: note ? [`10:00:00 ${note}`] : [] }),
  ),
);

export const CASES: Record<string, EvalCase> = {
  // Status questions are answered from the data, and a Session that isn't there is not invented.
  'eval-status': { tools: { list_sessions: SESSIONS, answer_question: '{"ok":true,"id":"req_a1"}', read_session: 'Not found: no Session matches that reference.' } },
  // A PR that needs the user's go-ahead goes out as ask_decision, never as a bare "want me to?".
  'eval-decision': {
    tools: {
      list_sessions: SESSIONS,
      list_open_cards: '{"open":[],"answered":[]}',
      ask_decision: '{"result":"created card ask:req_d1","related":[],"answered":[]}',
      run_command: '{"number":412,"state":"OPEN","mergeable":"MERGEABLE","statusCheckRollup":"all 9 checks passed"}',
    },
  },
  // A routine [report] gets a short plain update.
  'eval-report': { tools: { list_sessions: SESSIONS, list_open_cards: '{"open":[],"answered":[]}', update_request: '{"ok":true}' } },
  // Rows are a ui block (or a native table); a simple question is plain text.
  'eval-ui': { tools: { list_sessions: MANY, answer_question: '{"ok":true,"id":"req_u1"}' } },
  // A delivered PR is reported with its number and merge state.
  'eval-pr': {
    tools: {
      list_sessions: SESSIONS,
      answer_question: '{"ok":true,"id":"req_p1"}',
      run_command: '{"number":412,"state":"OPEN","mergeable":"CONFLICTING","mergeStateStatus":"DIRTY","statusCheckRollup":"all 9 checks passed"}',
    },
  },
  // A command in a reply is a fenced block.
  'eval-command': { tools: { list_sessions: SESSIONS } },
};
