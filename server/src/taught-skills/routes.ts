import express from 'express';
import type { ServerEvent, TaughtSkillDetail, TaughtSkillSummary, TaughtSkillVersion } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { getRequest, saveRequest } from '../workspace-agent/ledger.ts';
import { resolveDecision } from '../workspace-agent/chat-cards.ts';
import { approveVersion, liveOf, listSkills, OWNER, pendingOf, readSkill, rejectVersion, SkillError, type SkillVersion } from './store.ts';

/**
 * Taught skills for the clients (docs/API.md "Taught skills"), mounted on the API router at `/api`:
 * `GET /workspaces/:id/taught-skills` (also on the phone allowlist), `GET /workspaces/:id/taught-skills/:name`, and
 * `POST …/versions/:version/approve|reject` (localhost). The Workspace is the URL's, so another Workspace's skills are as
 * unknown as a made-up name; the owner's are listed and readable but never approved here (the agent cannot draft them).
 */

type TaughtSkillsFleet = Pick<Fleet, 'state' | 'emit'>;

const scopeName = (scope: string) => (scope === OWNER ? 'owner' : 'workspace');

const wire = (v: SkillVersion): TaughtSkillVersion => ({
  version: v.version, description: v.description, body: v.body, status: v.status, createdAt: v.createdAt, updatedAt: v.updatedAt,
  createdBy: v.createdBy, approvedBy: v.approvedBy, approvedAt: v.approvedAt, approvalRequest: v.approvalRequest,
});

export function taughtSkillList(workspaceId: string): TaughtSkillSummary[] {
  return listSkills(workspaceId).map((s) => ({ ...s, scope: scopeName(s.scope) }));
}

export function taughtSkillDetail(workspaceId: string, name: string): TaughtSkillDetail | null {
  const found = readSkill(workspaceId, name);
  if (!found) return null;
  return {
    id: found.versions[0]!.id,
    scope: scopeName(found.scope),
    name: found.name,
    live: liveOf(found.versions)?.version ?? null,
    draft: pendingOf(found.versions)?.version ?? null,
    versions: found.versions.map(wire),
  };
}

/** The user decided on the Skills page: close the "Needs you" card the agent raised, as if they had picked it there. */
function closeCard(fleet: TaughtSkillsFleet, requestId: string | null, label: 'Approve' | 'Reject') {
  const r = requestId ? getRequest(requestId) : null;
  const key = r?.chat?.choices?.find((c) => c.label === label)?.key;
  if (!r || !key) return;
  saveRequest(resolveDecision(r, key));
  fleet.emit('event', { type: 'request', request: r } satisfies ServerEvent);
}

export function taughtSkillsRouter(fleet: TaughtSkillsFleet) {
  const r = express.Router();
  const known = (id: string) => fleet.state.workspaces.some((w) => w.id === id);

  r.get('/workspaces/:id/taught-skills', (req, res) => {
    if (!known(req.params.id)) return void res.status(404).json({ error: 'no such Workspace' });
    res.json(taughtSkillList(req.params.id));
  });

  r.get('/workspaces/:id/taught-skills/:name', (req, res) => {
    if (!known(req.params.id)) return void res.status(404).json({ error: 'no such Workspace' });
    const d = taughtSkillDetail(req.params.id, req.params.name);
    if (!d) return void res.status(404).json({ error: 'no such skill' });
    res.json(d);
  });

  const decide = (approve: boolean) => (req: express.Request, res: express.Response) => {
    const id = String(req.params.id);
    if (!known(id)) return void res.status(404).json({ error: 'no such Workspace' });
    const found = readSkill(id, String(req.params.name));
    // Only this Workspace's own drafts: the owner's skills and other Workspaces' are not decided from here.
    if (!found || found.scope !== id) return void res.status(404).json({ error: 'no such skill' });
    const version = Number(req.params.version);
    const v = found.versions.find((x) => x.version === version);
    if (!v) return void res.status(404).json({ error: 'no such version' });
    try {
      const request = v.approvalRequest;
      const done = approve ? approveVersion(found.scope, found.name, version, 'user') : rejectVersion(found.scope, found.name, version);
      closeCard(fleet, request, approve ? 'Approve' : 'Reject');
      res.json(wire(done));
    } catch (err) {
      if (err instanceof SkillError) return void res.status(409).json({ error: err.message });
      throw err;
    }
  };
  r.post('/workspaces/:id/taught-skills/:name/versions/:version/approve', decide(true));
  r.post('/workspaces/:id/taught-skills/:name/versions/:version/reject', decide(false));
  return r;
}
