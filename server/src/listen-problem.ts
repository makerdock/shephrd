/**
 * What to say when the server can't take its port (index.ts): one line a person can act on, in place of Node's stack.
 * `EADDRINUSE` is another server (or the old one still going away); `EACCES` a port this user may not bind.
 */
export function listenProblem(err: NodeJS.ErrnoException, port: number, host: string): string {
  if (err.code === 'EADDRINUSE') {
    return `port ${port} on ${host} is already in use: another Shephrd server is running (or the last one is still stopping). This one is leaving; stop the other, or set SHEPHRD_PORT.`;
  }
  if (err.code === 'EACCES') return `not allowed to listen on ${host}:${port}. Pick a port above 1024 with SHEPHRD_PORT.`;
  return `couldn't listen on ${host}:${port}: ${err.message}`;
}
