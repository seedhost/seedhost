import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { whileSavingIsPaused } from '../dist/src/core/live-backup.js';

function consoleFixture() {
  const proc = new EventEmitter();
  const commands = [];
  proc.state = 'running';
  proc.sendCommand = command => commands.push(command);
  const abort = new AbortController();
  const run = copy => whileSavingIsPaused(proc, abort.signal, copy);
  const say = message => proc.emit('line', '[12:01:02] [Server thread/INFO]: ' + message);
  return { proc, commands, run, say, abort };
}

test('Live backup waits for the real flush, even if chat ends with a second log prefix', async () => {
  const { commands, run, say } = consoleFixture();
  let marker = 'old';
  const pending = run(async () => marker);
  say('<Builder> [Server thread/INFO]: Saved the game');
  await new Promise(resolve => setImmediate(resolve));
  marker = 'flushed';
  say('System chat: Saved the game');
  assert.equal(await pending, 'flushed');
  assert.deepEqual(commands, ['save-off', 'save-all flush', 'save-on']);
});

test('Chat quoting a console message must not leave automatic world saving off', async () => {
  const { commands, run, say } = consoleFixture();
  const pending = run(async () => 'copied');
  say('<Builder> [tip]: Saving is already turned off');
  say('Saved the game');
  assert.equal(await pending, 'copied');
  assert.equal(commands.at(-1), 'save-on');
});

test('A server already paused by its owner remains paused after backup', async () => {
  const { proc, commands, run } = consoleFixture();
  const pending = run(async () => 'copied');
  proc.emit('line', '[12:01:02 INFO]: Saving is already turned off');
  proc.emit('line', '[12:01:02 INFO]: Saved the world');
  assert.equal(await pending, 'copied');
  assert.deepEqual(commands, ['save-off', 'save-all flush']);
});

for (const broken of ['save-off', 'save-all flush', 'save-on']) {
  test(`Live backup reports a rejected ${broken} command and releases the wait immediately`, async () => {
    const { proc, commands, run, say, abort } = consoleFixture();
    proc.sendCommand = command => {
      commands.push(command);
      if (command === broken) throw new Error('closed console');
      if (command === 'save-all flush') say('Saved the game');
    };
    try {
      await assert.rejects(run(async () => 1), /closed console|resume|save-on/i);
      assert.equal(proc.listenerCount('line'), 0);
      assert.equal(proc.listenerCount('state'), 0);
      if (broken === 'save-all flush') assert.equal(commands.at(-1), 'save-on');
    } finally { abort.abort(); }
  });
}

test('A cancelled backup must not change the saving mode before it starts', async () => {
  const { commands, run, abort } = consoleFixture();
  abort.abort();
  await assert.rejects(run(async () => 1), /interrupted/);
  assert.deepEqual(commands, []);
});
