import test from 'node:test';
import assert from 'node:assert/strict';
import { TickHealthTracker, isTickProbeLine } from '../dist/src/core/tick-health.js';

const tps = 'TPS from last 1m, 5m, 15m: 2.0, 3.0, 4.0';
const prefix = '[12:00:00] [Server thread/INFO]: ';
test('player chat quoting Paper TPS is not hidden as a probe reply', () => {
  assert.equal(isTickProbeLine(prefix + '<Alex> ' + tps), false);
  assert.equal(isTickProbeLine(prefix + '§6' + tps), true);
});

test('quoted TPS, MSPT and overload lines in chat leave the last measurement intact', () => {
  const tracker = new TickHealthTracker();
  tracker.ingestLine(prefix + 'System chat: Average time per tick: 23.4ms', 1);
  const before = tracker.snapshot(true, 2);
  assert.equal(before.status, 'healthy');
  assert.equal(before.mspt, 23.4);
  const chat = [
    prefix + '<Alex> ' + tps,
    prefix + '[Not Secure] <Sam> Average time per tick: 999ms',
    '[12:00:00 INFO]: §a<Bob> TPS: 3 MSPT: 400',
    prefix + "<Alex> Can't keep up! Is the server overloaded? Running 6200ms or 124 ticks behind",
  ];
  for (const message of chat) {
    tracker.ingestLine(message, 2);
    assert.deepEqual(tracker.snapshot(true, 2), before, message);
  }
  tracker.ingestLine(prefix + tps, 3);
  assert.equal(tracker.snapshot(true, 3).tps1m, 2);
  tracker.ingestLine("[Server thread/WARN]: Can't keep up! Running 6200ms or 124 ticks behind", 4);
  assert.equal(tracker.snapshot(true, 4).overloadCount5m, 1);
});
