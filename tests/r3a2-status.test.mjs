import test from 'node:test';
import assert from 'node:assert/strict';
import { queryLocalMinecraft } from '../dist/src/core/minecraft-status.js';
import { frameOf, readHandshake, serverFixture, string, varInt } from './fixtures/minecraft-status-fixtures.mjs';

const empty = JSON.stringify({ players: { online: 0, max: 20 }, description: '夜' });
const body = Buffer.concat([Buffer.from([0]), string(empty)]);
const invalidUtf8 = Buffer.from(body);
invalidUtf8[invalidUtf8.indexOf(Buffer.from('夜'))] = 0xff;
const biggerThanUint32 = Buffer.from([0x80, 0x80, 0x80, 0x80, 0x10]);
for (const [name, packet] of [
  ['extra bytes inside packet', frameOf(Buffer.concat([body, Buffer.from('ignored')]))],
  ['packet id overflowing to zero', frameOf(Buffer.concat([biggerThanUint32, string(empty)]))],
  ['invalid UTF-8 inside a string', frameOf(invalidUtf8)],
  ['declared frame length overflowing to the actual length', Buffer.concat([Buffer.from([body.length | 128, 128, 128, 128, 16]), body])],
]) test(`unknown is not empty: ${name}`, async t => {
  const peer = await serverFixture(t, (socket, request) => { if (readHandshake(request)) socket.end(packet); });
  const result = await queryLocalMinecraft(peer.port);
  assert.equal(result.online, null);
  assert.equal(result.max, null);
  assert.ok(result.error);
});

test('a valid empty server with a multibyte description is still an empty reading', async t => {
  const peer = await serverFixture(t, (socket, request) => { if (readHandshake(request)) socket.end(frameOf(body)); });
  assert.deepEqual(await queryLocalMinecraft(peer.port), { online: 0, max: 20, sample: [], error: null });
});

test('a fragmented status reply does not recopy all preceding bytes for every chunk', async t => {
  const json = JSON.stringify({ players: { online: 2, max: 20, sample: [{ name: 'Łukasz' }] }, description: '晴'.repeat(30000) });
  const frame = frameOf(Buffer.concat([varInt(0), string(json)]));
  const peer = await serverFixture(t, (socket, request) => {
    if (!readHandshake(request)) return;
    const send = offset => {
      if (socket.destroyed) return;
      if (offset >= frame.length) { socket.end(); return; }
      const next = offset < 3 ? offset + 1 : offset + 850;
      socket.write(frame.subarray(offset, next), () => setImmediate(send, next));
    };
    send(0);
  }, { allowHalfOpen: true });
  let copied = 0;
  const original = Buffer.concat;
  const count = t.mock.method(Buffer, 'concat', (...args) => {
    const output = original(...args);
    copied += output.length;
    return output;
  });
  const result = await queryLocalMinecraft(peer.port, 3000);
  count.mock.restore();
  assert.equal(result.online, 2);
  assert.equal(result.sample[0].name, 'Łukasz');
  assert.ok(copied <= frame.length * 3, `copied ${copied} bytes for a ${frame.length}-byte frame`);
});
