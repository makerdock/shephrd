import { runCli } from '../src/telemetry/cli.ts';

process.exitCode = runCli(process.argv.slice(2));
