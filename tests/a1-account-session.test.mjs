import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { AccountIntegration } from '../dist/src/core/account-integration.js';
import { AccountService } from '../dist/src/core/accounts.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';

async function directory(t) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'signup-write-'));
  const server = await createIdentity(), pc = await createIdentity();
  const service = new AccountService(path.join(root, 'directory'), server);
  const clients = [];
  t.after(async () => {
    for (const client of clients) client.close();
    await service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  await service.listen({ host: '127.0.0.1', port: 0 });
  const endpoint = { ...service.endpoint, fingerprint: server.fingerprint };
  const vault = { encrypt: value => Buffer.from(value), decrypt: data => data.toString() };
  const reopen = () => {
    const app = new AccountIntegration(path.join(root, 'profile'), pc, vault, {}, endpoint);
    clients.push(app.client);
    return app;
  };
  return { service, vault, reopen };
}
const credentials = { username: 'signup_marker', password: 'disposable fixture pass' };

for (const action of ['register', 'login', 'recover']) {
  test(`${action}: local session save failure explains how to resume the committed action`, async t => {
    const { reopen, vault } = await directory(t);
    const app = reopen();
    const previous = action === 'register' ? null : await app.authenticate('register', credentials);
    const password = action === 'recover' ? 'replacement fixture pass' : credentials.password;
    const { encrypt } = vault;
    vault.encrypt = () => { throw new Error('fixture vault unavailable'); };
    const error = await (action === 'recover'
      ? app.recover({ username: credentials.username, code: previous.recoveryCode, password })
      : app.authenticate(action, credentials)).then(() => null, err => err);
    assert.ok(error, 'the session write failed');
    vault.encrypt = encrypt;
    const retry = reopen();
    assert.equal((await retry.authenticate('login', { ...credentials, password })).signedIn, true);
    assert.equal((await reopen().status()).username, credentials.username);
    assert.match(error.message, /log in/i);
    assert.match(error.message, /this PC/i);
    if (action === 'register') assert.match(error.message, /account.*created/i);
    if (action === 'recover') assert.match(error.message, /new password/i);
    assert.ok(!error.message.includes(password));
  });
}

test('a dropped password reset reply directs the user to Log in, without replaying a used code', async t => {
  const { service, reopen } = await directory(t);
  const app = reopen();
  const { recoveryCode } = await app.authenticate('register', credentials);
  const password = 'new fixture password';
  let connection, resets = 0;
  const exchange = app.client.exchange.bind(app.client), perform = service.perform.bind(service);
  t.mock.method(app.client, 'exchange', (socket, op, ...args) => {
    if (op === 'recover') { resets++; connection = socket; }
    return exchange(socket, op, ...args);
  });
  t.mock.method(service, 'perform', async (op, ...args) => {
    const result = await perform(op, ...args);
    if (op === 'recover') connection.destroy();
    return result;
  });
  const error = await app.recover({ username: credentials.username, password, code: recoveryCode }).catch(err => err);
  assert.equal(resets, 1);
  assert.equal((await reopen().authenticate('login', { ...credentials, password })).signedIn, true);
  assert.match(error.message, /may have changed/i);
  assert.match(error.message, /log in.*new password/i);
});

for (const action of ['register', 'login']) {
  test(`${action}: directory session insert failure preserves the previous account state`, async t => {
    const { service, reopen } = await directory(t);
    const app = reopen();
    if (action === 'login') await app.authenticate('register', credentials);
    // Reject only the final INSERT after reservation (signup) or removing this PC's session (login).
    service.db.exec(`CREATE TEMP TRIGGER fail_signin BEFORE INSERT ON sessions
      BEGIN SELECT RAISE(ABORT, 'session write interrupted'); END`);
    await assert.rejects(app.authenticate(action, credentials), /session write interrupted/);
    service.db.exec('DROP TRIGGER fail_signin');
    if (action === 'login') assert.equal((await reopen().status()).signedIn, true, 'the original session still works');
    const retry = await reopen().authenticate(action, credentials);
    assert.equal(retry.username, credentials.username);
    assert.equal((await reopen().status()).signedIn, true);
    await assert.rejects(app.authenticate('register', credentials), /username is taken/);
  });
}

test('an invalidated session cannot resolve signup as a successful signed-out status', async t => {
  const { service, reopen } = await directory(t);
  const app = reopen();
  const perform = service.perform.bind(service);
  t.mock.method(service, 'perform', async (op, ...args) => {
    const result = await perform(op, ...args);
    if (op === 'register') service.db.exec('DELETE FROM sessions');
    return result;
  });
  await assert.rejects(app.authenticate('register', credentials), /account.*created.*log in/i);
  assert.equal((await reopen().status()).signedIn, false);
  assert.equal((await reopen().authenticate('login', credentials)).signedIn, true);
});
