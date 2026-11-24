import assert from 'node:assert/strict';
import net from 'node:net';
import { describe, it } from 'node:test';
import { excludeNetworkFromReports } from './node-report.ts';

describe('node report', () => {
  it('is kept off the network once the module is loaded (the Agent SDK calls getReport on Linux)', () => {
    assert.equal((process.report as { excludeNetwork?: boolean }).excludeNetwork, true);
  });

  it('still reports the header the Agent SDK reads, and resolves no socket names', async () => {
    const srv = net.createServer().listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    try {
      const r = process.report.getReport() as { header: Record<string, unknown>; libuv: { type: string }[] };
      assert.ok(r.header, 'header present');
      if (process.platform === 'linux') assert.equal(typeof r.header.glibcVersionRuntime, 'string');
      // With the network excluded, endpoints keep their numeric host: no getnameinfo was made (127.0.0.1 would
      // otherwise come back as "localhost").
      const tcp = r.libuv.filter((h) => h.type === 'tcp') as unknown as { localEndpoint?: { host?: string; ip4?: string } | null }[];
      assert.ok(tcp.length > 0);
      for (const h of tcp) if (h.localEndpoint) assert.equal(h.localEndpoint.host, h.localEndpoint.ip4);
    } finally {
      srv.close();
    }
  });

  it('is a no-op without process.report', () => {
    assert.equal(excludeNetworkFromReports(null), false);
    const fake: { excludeNetwork?: boolean } = {};
    assert.equal(excludeNetworkFromReports(fake), true);
    assert.equal(fake.excludeNetwork, true);
  });
});
