import type { NewTabResult, Workspace } from '@shephrd/shared';
import { readInstaboxPrefs } from '../cloud/prefs.ts';
import { CloudError } from '../cloud/lifecycle.ts';
import { spawnSession } from '../workspace-agent/sessions.ts';
import { tabLabelFrom } from './new-tab.ts';

export interface CloudTabDeps {
  enabled: () => boolean;
  spawn: typeof spawnSession;
}

const real: CloudTabDeps = { enabled: () => readInstaboxPrefs().enabled, spawn: spawnSession };

/**
 * `POST /workspaces/:id/tabs` with `runner: 'cloud'`: an Instabox Session started from the app's + menu. It is the same
 * start `start_project` and `spawn_session` use (`spawnSession` with `runner: 'cloud'`: a box on its own branch, a mirror
 * tab in herdr, a PR at the end), chosen by the user (`runnerBy: 'user'`). Errors come back as `{error}` with a status the
 * app shows as is: 409 Instabox is off, the cloud caps' own status (`CloudError`), 422 the repo can't run in a box (no
 * GitHub origin, no commits).
 */
export async function startCloudTab(ws: Workspace, prompt: string, deps: CloudTabDeps = real): Promise<{ status: number; body: NewTabResult | { error: string } }> {
  if (!deps.enabled()) return { status: 409, body: { error: 'Instabox is off. Turn it on in Settings → Instabox to start a Session in a box.' } };
  try {
    const s = await deps.spawn(ws, { title: tabLabelFrom(prompt), prompt, request: (prompt.split('\n')[0] ?? prompt).slice(0, 200), kind: 'feature', runner: 'cloud', runnerReason: 'started from the app’s + menu', runnerBy: 'user' });
    return { status: 200, body: { tabId: s.orchestratorId, paneId: s.paneId } };
  } catch (err) {
    if (err instanceof CloudError) return { status: err.status, body: { error: err.message } };
    return { status: 422, body: { error: (err as Error).message } };
  }
}
