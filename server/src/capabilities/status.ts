import type { AgentCapabilities, AgentMcp, AgentSkill, CapabilityHarness, CapabilityInventory } from '@shephrd/shared';
import type { ResolvedCapabilities } from './policy.ts';

/**
 * What each running orchestrator has of its MCP servers and skills, in memory, keyed by pane id (a Session's lead pane,
 * or `workspace-agent:<workspaceId>`). An entry is `source: 'live'` when the agent reported it, or `config` when Shephrd
 * resolved it at launch (`configuredCapabilities`). Listeners (the SSE `capabilities` event) hear every set.
 */

type Listener = (agent: AgentCapabilities) => void;

const agents = new Map<string, AgentCapabilities>();
const listeners = new Set<Listener>();

/** Store one agent's capabilities (replacing what was there) and tell every listener. */
export function setAgentCapabilities(agent: AgentCapabilities) {
  agents.set(agent.paneId, agent);
  for (const l of listeners) {
    try {
      l(agent);
    } catch {
      // One listener's failure must not stop the others, or the set.
    }
  }
}

export function getAgentCapabilities(paneId: string): AgentCapabilities | null {
  return agents.get(paneId) ?? null;
}

/** Forget an agent (its pane closed). */
export function clearAgentCapabilities(paneId: string) {
  agents.delete(paneId);
}

/** Hear every `setAgentCapabilities`. Returns the unsubscribe. */
export function onCapabilities(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * A Session's `source: 'config'` entry: the MCP servers and skills its harness's config lists, as the policy left them.
 * An MCP the harness lists but switches off itself is left out (it won't load); one the policy hides is `denied`
 * (`sensitive` when only its sensitivity hid it), the rest `configured`. A skill the policy hides is `enabled: false`.
 */
export function configuredCapabilities(
  paneId: string,
  workspaceId: string,
  harness: CapabilityHarness,
  inventory: CapabilityInventory,
  resolved: ResolvedCapabilities,
  now: number = Date.now(),
): AgentCapabilities {
  const denied = new Set(resolved.deniedMcps);
  const sensitive = new Set(resolved.sensitiveDenied);
  const hiddenSkills = new Set(resolved.deniedSkills);
  const mcps: AgentMcp[] = [];
  for (const m of inventory.mcps) {
    const h = m.harnesses[harness];
    if (!h?.present || !h.enabled) continue;
    const entry: AgentMcp = { name: m.name, status: denied.has(m.name) ? 'denied' : 'configured', scope: h.scope };
    if (sensitive.has(m.name)) entry.sensitive = true;
    mcps.push(entry);
  }
  const skills: AgentSkill[] = [];
  for (const s of inventory.skills) {
    const scope = s.harnesses[harness];
    if (!scope) continue;
    skills.push({ name: s.name, scope, enabled: !hiddenSkills.has(s.name) });
  }
  return { paneId, workspaceId, harness, mcps, skills, pluginErrors: [], observedAt: now, source: 'config' };
}
