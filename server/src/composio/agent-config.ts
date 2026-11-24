import { config } from '../config.ts';
import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import { composio } from './service.ts';

/** The local URL of the Composio MCP proxy (routes.ts). Agents only ever see this, never Composio's URL or the key. */
export const composioMcpUrl = () => `http://127.0.0.1:${config.port}/api/composio/mcp`;

/**
 * The Workspace agent's `mcpServers` entry for Composio, or nothing while no key is set. `X-Shephrd` is the guard's
 * header for writes (http/guard.ts); `X-Shephrd-Agent` routes its outward calls to its own approval card.
 */
export function composioMcpServer(workspaceId: string, hasKey: () => boolean = () => !!composio.key()): Record<string, McpServerConfig> {
  if (!hasKey()) return {};
  return {
    composio: { type: 'http', url: composioMcpUrl(), headers: { 'X-Shephrd': '1', 'X-Shephrd-Agent': workspaceId } },
  };
}
