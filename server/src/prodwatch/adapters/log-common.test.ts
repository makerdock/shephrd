import '../test-isolate.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClean, stripPersonal } from './log-common.ts';

test('emails and IPv4/IPv6 addresses are stripped, times and versions are not', () => {
  const t = stripPersonal('user a.b+c@sub.example.co.uk from 192.168.0.1, 8.8.8.8:443, ::1, fe80::1ff:fe23:4567:890a, 2001:0db8:85a3:0000:0000:8a2e:0370:7334 and ::ffff:10.0.0.1 at 10:00:00 on v1.2.3 build 12:30:45.123');
  assert.equal(t, 'user [email] from [ip], [ip]:443, [ip], [ip], [ip] and [ip] at 10:00:00 on v1.2.3 build 12:30:45.123');
  assert.equal(stripPersonal('999.1.1.1 and 1.2.3.4.5'), '999.1.1.1 and 1.2.3.4.5');
});

test('clean removes the literal keys (any shape), secrets by shape, and caps the length on one line', () => {
  const clean = createClean(['plainKEY-123', 'other_secret_value']);
  const out = clean('x plainKEY-123\nGITHUB_TOKEN=abcdef123456 other_secret_value mail me@x.io', 40);
  assert.equal(out.includes('plainKEY'), false);
  assert.equal(out.includes('other_secret'), false);
  assert.equal(out.includes('\n'), false);
  assert.ok(out.length <= 40);
  assert.equal(clean(undefined, 10), '');
  assert.equal(clean('a'.repeat(500), 100).length, 100);
});
