import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AgenticHelper } from '../dist/src/core/agentic-helper.js';
import { readManagedText } from '../dist/src/core/server-files.js';

export const inspect = (name, args = {}) => ({ type: 'function', function: { name, arguments: JSON.stringify(args) } });
export const config = filename => inspect('read_config_file', { filename });
export async function fixture(t, calls = []) {
  const root = await mkdtemp(path.join(tmpdir(), 'engineer-context-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = 'e'.repeat(32);
  const serverDir = path.join(root, 'managed', 'servers', id);
  await mkdir(serverDir, { recursive: true });
  const server = { id, name: 'River', serverDir, ownership: { state: 'owned', owner: 'local' }, snapshotId: 'a'.repeat(64), game: 'minecraft', state: 'offline',
    profile: { executable: 'fixture', args: [] } };
  const requests = [], logs = [];
  const app = { getState: async () => ({ server, logs, deviceId: 'local', system: { totalMemoryMiB: 8192 } }),
    readServerFile: async (world, file, options) => { assert.equal(world, id); return readManagedText(root, serverDir, file, false, options); } };
  const premium = { accountGeneration: 1, async chatAgent(request) {
    requests.push(structuredClone(request));
    const first = requests.length === 1;
    return { model: 'fixture', quota: null, content: first && calls.length ? null : 'Checked.',
      toolCalls: first ? calls.map((c, i) => ({ ...c, id: `step-${i}` })) : [] };
  } };
  const helper = new AgenticHelper(app, premium);
  const ask = async (prompt = 'Inspect settings') => {
    const { reply } = await helper.sendUserMessage(prompt);
    return { reply, tools: requests.at(-1).messages.filter(m => m.role === 'tool').map(m => m.content) };
  };
  const put = async (file, text) => {
    const target = path.join(serverDir, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, text);
  };
  return { root, server, serverDir, app, helper, requests, logs, premium, ask, put };
}
