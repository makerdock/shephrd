import express from 'express';
import type { AgentSkillSource } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { agentInstructions, agentSkillContent, agentSkills } from './read.ts';

/**
 * Read-only views of what a Workspace's agents are told and can use (docs/API.md "Agent instructions"), mounted on the API
 * router at `/api`: `GET /workspaces/:id/agent-instructions`, `…/agent-skills`, `…/agent-skills/:source/:name`. No writes.
 */
const SOURCES = new Set<string>(['project', 'user', 'plugin', 'builtin', 'taught']);

export function agentInstructionsRouter(fleet: Pick<Fleet, 'state'>) {
  const r = express.Router();
  const find = (id: string) => fleet.state.workspaces.find((w) => w.id === id);

  r.get('/workspaces/:id/agent-instructions', (req, res) => {
    const ws = find(req.params.id);
    if (!ws) return void res.status(404).json({ error: 'no such Workspace' });
    try {
      res.json(agentInstructions(ws));
    } catch {
      res.status(500).json({ error: 'could not read this Workspace’s instructions' });
    }
  });

  r.get('/workspaces/:id/agent-skills', (req, res) => {
    const ws = find(req.params.id);
    if (!ws) return void res.status(404).json({ error: 'no such Workspace' });
    try {
      res.json(agentSkills(ws));
    } catch {
      res.status(500).json({ error: 'could not read this Workspace’s skills' });
    }
  });

  r.get('/workspaces/:id/agent-skills/:source/:name', (req, res) => {
    const ws = find(req.params.id);
    if (!ws) return void res.status(404).json({ error: 'no such Workspace' });
    const source = req.params.source;
    if (!SOURCES.has(source)) return void res.status(404).json({ error: 'no such skill' });
    const found = agentSkillContent(ws, source as AgentSkillSource, req.params.name);
    if (!found) return void res.status(404).json({ error: 'no such skill' });
    res.json(found);
  });

  return r;
}
