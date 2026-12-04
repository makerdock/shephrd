import { defineDynamic, defineTool } from 'eve/tools';
import { shephrd, workspaceOf, workspacePath } from '../lib/shephrd.ts';

/**
 * shephrd's orchestrator tools (server/src/workspace-agent/orchestrator-tools.ts: list_sessions, spawn_session,
 * ask_decision, run_command, …) as eve tools. The catalog is read from the server once per turn, so a policy change
 * reaches the next turn; each call goes back to the server, which validates it against the tool's own schema and runs
 * it in the Workspace agent's context — the same two routes the acpx driver's stdio bridge uses. No tool is
 * re-implemented here.
 */
type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

interface CatalogTool {
  name: string;
  description: string;
  /** The tool's JSON Schema (the server's `toolJsonSchema`): plain JSON, which eve validates calls against. */
  inputSchema: { [key: string]: Json };
}

interface McpResult {
  content?: { type: string; text?: string }[];
  isError?: boolean;
}

/** An MCP tool result as the text the model reads; non-text parts are named, not dropped silently. */
export function resultText(result: McpResult | null | undefined): string {
  const parts = (result?.content ?? []).map((p) => (p.type === 'text' ? (p.text ?? '') : `[${p.type} omitted]`));
  return parts.join('\n').trim() || '(no output)';
}

const NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

export default defineDynamic(async (ctx) => {
  const workspaceId = workspaceOf(ctx.session);
  const catalog = await ctx.memo(['shephrd-tools', ctx.turn?.id ?? null], async ({ abortSignal }) => {
    const out = await shephrd<{ tools: CatalogTool[] }>('GET', workspacePath(workspaceId, '/tools'), undefined, abortSignal);
    return out.tools.filter((t) => NAME.test(t.name) && !t.name.startsWith('eve'));
  });
  return Object.fromEntries(
    catalog.map((t) => [
      t.name,
      defineTool({
        description: t.description,
        inputSchema: t.inputSchema,
        async execute(input, toolCtx) {
          const out = await shephrd<{ result: McpResult }>('POST', workspacePath(workspaceId, '/tools/call'), { name: t.name, arguments: input }, toolCtx.abortSignal);
          const text = resultText(out.result);
          // A tool error is the model's to read and correct, as on every driver.
          if (out.result?.isError) throw new Error(text);
          return text;
        },
      }),
    ]),
  );
});
