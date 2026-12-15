import assert from 'node:assert/strict';
import { test } from 'node:test';
import { listenProblem } from './listen-problem.ts';

const errno = (code: string, message = 'boom') => Object.assign(new Error(message), { code }) as NodeJS.ErrnoException;

test('a taken port names the port and says another server is running', () => {
  const line = listenProblem(errno('EADDRINUSE'), 4848, '127.0.0.1');
  assert.match(line, /port 4848 on 127\.0\.0\.1 is already in use/);
  assert.match(line, /another Shephrd server is running/);
});

test('a port this user may not bind, and anything else, keep the address', () => {
  assert.match(listenProblem(errno('EACCES'), 80, '0.0.0.0'), /not allowed to listen on 0\.0\.0\.0:80/);
  assert.equal(listenProblem(errno('EADDRNOTAVAIL', 'no such address'), 4848, '10.0.0.9'), "couldn't listen on 10.0.0.9:4848: no such address");
});
