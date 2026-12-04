import { defineSandbox } from 'eve/sandbox';
import { HostSandbox } from 'eve/sandbox/host';
import { shephrd, workspaceOf, workspacePath, type EveContext } from './lib/shephrd.ts';

/**
 * The orchestrator works in its Workspace's own folder on this machine, exactly like the Claude SDK and acpx drivers
 * (`cwd: ws.root`): eve's Host sandbox, no container. Only `read_file` runs here; `bash`, `write_file` and `edit_file`
 * are disabled (tools/), and shell commands go through shephrd's `run_command` tool, which enforces the shell rules
 * server-side. The environment is not inherited: only HOME and PATH, so no server secret reaches a command.
 */
export const environment = HostSandbox.environment({ inheritEnv: false });

export default defineSandbox(async ({ session }) => {
  const workspaceId = workspaceOf(session);
  const ctx = await shephrd<EveContext>('GET', workspacePath(workspaceId, '/eve/context'));
  return environment.open({ cwd: ctx.cwd, env: { HOME: process.env.HOME, PATH: process.env.PATH } });
});
