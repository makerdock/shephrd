import { CliMissingError, runCli } from '../cloud/instabox.ts';
import { realNomac } from '../cloud/nomac.ts';
import { defaultGhRunner } from '../github/gh.ts';
import { envValue } from '../secrets/env.ts';
import { NotConnectedError, type ProviderContext } from './types.ts';

/** The real world for the providers; tests build their own `ProviderContext` from fakes. */
export const liveContext = (): ProviderContext => ({
  gh: defaultGhRunner,
  nomac: realNomac,
  instabox: async (args) => {
    const r = await runCli([...args, '--json'], { timeoutMs: 20_000 }).catch((e: unknown) => {
      if (e instanceof CliMissingError) throw new NotConnectedError('Install the Instabox CLI: Settings → Instabox');
      throw e;
    });
    if (r.code === 3) throw new NotConnectedError('Sign in to Instabox: Settings → Instabox → Connect Instabox');
    if (r.code !== 0) throw new Error(`instabox ${args[0]} exited ${r.code}`);
    return JSON.parse(r.stdout) as unknown;
  },
  secret: (name) => envValue(name).value,
  fetch: (...a) => fetch(...a),
  now: () => Date.now(),
});
