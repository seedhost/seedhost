import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { once } from 'node:events';
import { preflightMinecraftPort } from '../dist/src/core/port-preflight.js';

for (const edit of ['new port', 'last override', 'new interface', 'deleted', 'manual MOTD', 'unchanged']) {
  test(`Final port guard: ${edit} while the approved listener check finishes`, async t => {
    const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'r5a4-bind-'));
    t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
    const props = path.join(root, 'server.properties');
    const second = net.createServer(), first = net.createServer();
    for (const server of [first, second]) {
      server.listen(0, '127.0.0.1'); await once(server, 'listening');
      t.after(async () => { if (server.listening) await new Promise(done => server.close(done)); });
    }
    const approved = first.address().port, occupied = second.address().port;
    const original = `server-ip=127.0.0.1\nserver-port=${approved}\n`;
    await fs.writeFile(props, original);
    await new Promise(done => first.close(done));
    let changed = original;
    if (edit === 'new port') changed = original.replace(`port=${approved}`, `port=${occupied}`);
    if (edit === 'last override') changed += `server\\u002dport: ${occupied}\n`;
    if (edit === 'new interface') changed += 'server-ip=127.0.0.2\n';
    if (edit === 'manual MOTD') changed += 'motd=new value\n';
    const finished = Promise.withResolvers(), resume = Promise.withResolvers();
    const close = net.Server.prototype.close;
    const spy = t.mock.method(net.Server.prototype, 'close', function (callback) {
      return close.call(this, error => { finished.resolve(); resume.promise.then(() => callback(error)); });
    });
    const beforeSpawn = preflightMinecraftPort(root, undefined, approved).then(() => 'allow', e => e);
    try {
      await finished.promise;
      if (edit === 'deleted') await fs.unlink(props);
      else if (edit !== 'unchanged') await fs.writeFile(props, changed);
    } finally { spy.mock.restore(); resume.resolve(); }
    const result = await beforeSpawn;
    t.diagnostic(`approved=${approved}, second listener=${occupied}, spawn=${result === 'allow'}`);
    assert.equal(second.listening, true);
    if (edit === 'unchanged' || edit === 'manual MOTD') assert.equal(result, 'allow');
    else assert.match(String(result), /changed during startup/i);
    if (edit !== 'deleted') assert.equal(await fs.readFile(props, 'utf8'), changed);
    await fs.writeFile(props, original);
    await preflightMinecraftPort(root, undefined, approved);
  });
}
