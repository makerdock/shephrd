import { defineDynamic, defineInstructions } from 'eve/instructions';
import { shephrd, workspaceOf, workspacePath, type EveContext } from './lib/shephrd.ts';

/**
 * The orchestrator's role, from the server: the same `buildSystemPrompt` the other drivers get (Workspace, playbook,
 * any handoff from a previous driver), plus the shell rule. Read once per turn so a playbook change or a restart lands
 * on the next turn; unchanged text keeps the prompt cache. The per-turn `<shephrd-context>` arrives with each message.
 */
export default defineDynamic(async (ctx) => {
  const workspaceId = workspaceOf(ctx.session);
  const { instructions } = await ctx.memo(['shephrd-instructions', ctx.turn?.id ?? null], ({ abortSignal }) =>
    shephrd<EveContext>('GET', workspacePath(workspaceId, '/eve/context'), undefined, abortSignal),
  );
  return defineInstructions({ content: instructions });
});
