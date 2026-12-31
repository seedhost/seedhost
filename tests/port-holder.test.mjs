// Naming the program that holds a port, so a Start can say who took it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { findPortHolder, holderName, linuxListenerInodes, serviceUnit, windowsListenerPid } from '../dist/src/core/port-holder.js';

test('Windows: the listening row names the process, whatever language netstat prints the state in', () => {
  const output = [
    '  Proto  Local Address          Foreign Address        State           PID',
    '  TCP    127.0.0.1:50111        127.0.0.1:25565        ESTABLISHED     77',
    '  TCP    127.0.0.1:25565        127.0.0.1:50111        ESTABLISHED     78',
    '  TCP    0.0.0.0:255            0.0.0.0:0              LISTENING       79',
    '  TCP    0.0.0.0:25565          0.0.0.0:0              ABHÖREN         4321',
    '  UDP    0.0.0.0:25566          *:*                                    80',
    '  TCP    [::1]:25567            [::]:0                 LISTENING       81',
  ].join('\r\n');
  assert.equal(windowsListenerPid(output, 25565), 4321);
  assert.equal(windowsListenerPid(output, 25567), 81);
  assert.equal(windowsListenerPid(output, 25566), null, 'a UDP socket never blocks Minecraft');
  assert.equal(windowsListenerPid('', 25565), null);
});

test('Linux: only listening sockets count, not old player connections to the same port', () => {
  const table = [
    '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
    '  11: 00000000:63DE 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 2118826 1 000000009dc318ca 100 0 0 10 0',
    '  24: 0100007F:8058 0100007F:63DD 06 00000000:00000000 03:00000528 00000000     0        0 0 3 000000007e4b96c2',
    '   3: 00000000000000000000000000000000:63DD 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 2152753 1 0 100 0 0 10 0',
  ].join('\n');
  assert.deepEqual(linuxListenerInodes(table, 25566), ['2118826']);
  assert.deepEqual(linuxListenerInodes(table, 25565), ['2152753']);
  assert.deepEqual(linuxListenerInodes(table, 25567), []);
});

test('Linux: a service is named by its unit, because "node" tells nobody which program it is', () => {
  assert.equal(serviceUnit('0::/user.slice/user-1000.slice/user@1000.service/app.slice/seedhost-premium.service\n'), 'seedhost-premium');
  assert.equal(serviceUnit('0::/system.slice/minecraft.service\n'), 'minecraft');
  assert.equal(serviceUnit('0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-seedhost-2420286.scope\n'), null);
  assert.equal(serviceUnit('0::/user.slice/user-1000.slice/user@1000.service\n'), null, 'the login itself is not a program');
  assert.equal(serviceUnit(''), null);
});

test('names people recognise', () => {
  assert.equal(holderName('java.exe'), 'another Java program');
  assert.equal(holderName('javaw.exe'), 'another Java program');
  assert.equal(holderName('java'), 'another Java program');
  assert.equal(holderName('System'), 'Windows');
  assert.equal(holderName('Docker Desktop.exe'), 'Docker Desktop');
  assert.equal(holderName('bad\u0007name' + 'x'.repeat(200)).length, 60);
  assert.doesNotMatch(holderName('bad\u0007name'), /\u0007/);
});

test('the real holder of a real listening port is found, and a free port has none', { skip: !['win32', 'linux'].includes(process.platform) }, async t => {
  const listener = createServer();
  await new Promise(resolve => listener.listen({ port: 0, host: '127.0.0.1' }, resolve));
  const { port } = listener.address();
  t.after(() => listener.close());
  const holder = await findPortHolder(port);
  assert.equal(holder?.pid, process.pid);
  assert.ok(holder.name.length > 0);
  if (process.platform === 'linux') assert.equal(holder.cwd, process.cwd());
  await new Promise(resolve => listener.close(resolve));
  assert.equal(await findPortHolder(port), null);
});
