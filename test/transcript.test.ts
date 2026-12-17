/** Session labels/child session directories, chunked core file.read transcript parsing, and agents read. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentLabels } from '../src/family-core.ts';
import { registerAgentsTool } from '../src/agents-tool.ts';
import { buildLaunchParts } from '../src/subagent-spawn.ts';
import {
  SESSION_FILE_LABEL_KEY,
  SESSION_ID_LABEL_KEY,
  childSessionDir,
  readTranscript,
  sessionSlug,
} from '../src/transcript-core.ts';
import { assertStructured, fakeCore, fakePi, terminalInfo } from './test-utils.ts';

function withRoot(t: { after(fn: () => void): void }): string {
  const root = mkdtempSync(join(tmpdir(), 'pi-hc-transcript-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('childSessionDir: default workspace nesting, custom session dir, and already-nested child dir', () => {
  assert.equal(sessionSlug('/repo'), '--repo--');
  assert.equal(sessionSlug('C:/Users/dev/repo'), '--C--Users-dev-repo--');
  assert.equal(childSessionDir('', '/repo', '/repo/sub'), undefined);
  assert.equal(
    childSessionDir('/agents/sessions/--repo--', '/repo', '/repo/sub'),
    join('/agents/sessions/--repo-sub--', 'hc-children'),
  );
  assert.equal(
    childSessionDir('/custom/sessions', '/repo', '/other'),
    join('/custom/sessions', 'hc-children'),
  );
  assert.equal(
    childSessionDir('/agents/sessions/--repo--/hc-children', '/repo', '/repo/sub'),
    join('/agents/sessions', '--repo-sub--', 'hc-children'),
  );
});

test('buildLaunchParts passes --session-dir only when requested', () => {
  const runtime = { nodePath: '/usr/bin/node', cliPath: '/cli.js', extPath: '/ext/index.ts' };
  const plain = buildLaunchParts(runtime, {}, { PI_HC_TUI: 'regular' });
  assert.equal(plain.includes('--session-dir'), false);
  const withDir = buildLaunchParts(runtime, { sessionDir: '/sessions/hc-children' }, { PI_HC_TUI: 'regular' });
  const index = withDir.indexOf('--session-dir');
  assert.ok(index >= 0);
  assert.equal(withDir[index + 1], '/sessions/hc-children');
});

function lineReader(lines: string[], maxChunk = 2) {
  const calls: Array<{ path: string; offset?: number; limit?: number }> = [];
  const client = {
    fileRead: async (path: string, opts: { offset?: number; limit?: number } = {}) => {
      calls.push({ path, offset: opts.offset, limit: opts.limit });
      const offset = Math.max(1, opts.offset ?? 1);
      const end = Math.min(lines.length, offset - 1 + Math.min(opts.limit ?? lines.length, maxChunk));
      const slice = lines.slice(offset - 1, end);
      return {
        text: slice.length ? slice.join('\n') + '\n' : '',
        first: offset,
        last: offset + slice.length - 1,
        lines: lines.length,
      };
    },
  };
  return { client, calls };
}

test('readTranscript validates the header, walks the current branch, skips tool content, and truncates messages', async () => {
  const header = { type: 'session', id: 'sess-1', timestamp: '2026-01-01T00:00:00Z', cwd: '/repo' };
  const user = { type: 'message', id: 'e1', parentId: null, timestamp: 't1', message: { role: 'user', content: 'hello' } };
  const assistant = {
    type: 'message', id: 'e2', parentId: 'e1', timestamp: 't2',
    message: { role: 'assistant', content: [{ type: 'text', text: 'working' }, { type: 'toolCall', name: 'x' }, { type: 'text', text: 'done' }] },
  };
  const abandoned = { type: 'message', id: 'e4', parentId: 'e1', timestamp: 't4', message: { role: 'assistant', content: 'abandoned branch' } };
  const latest = {
    type: 'message', id: 'e3', parentId: 'e2', timestamp: 't3',
    message: { role: 'user', content: '<hc from="t1">\nplease check\n</hc>' },
  };
  const lines = [header, user, assistant, abandoned, latest].map((line) => JSON.stringify(line));
  const reader = lineReader(lines);
  const result = await readTranscript(reader.client, '/sessions/s1.jsonl', 'sess-1', 10);
  assert.equal(result.session_file, '/sessions/s1.jsonl');
  assert.deepEqual(result.messages.map((m) => m.role), ['user', 'assistant', 'user']);
  assert.deepEqual(result.messages.map((m) => m.text), ['hello', 'working\ndone', '<hc from="t1">\nplease check\n</hc>']);
  assert.equal(result.messages[0]?.timestamp, 't1');
  assert.deepEqual(reader.calls[0], { path: '/sessions/s1.jsonl', offset: 1, limit: 1 }, 'header is read first with offset/limit');
  assert.ok(reader.calls.some((call) => (call.limit ?? 0) > 1), 'the tail is read in ranges');
  assert.ok(reader.calls.every((call) => call.offset !== undefined && call.limit !== undefined && call.limit <= 4));
  assert.ok(reader.calls.some((call) => call.offset === 2), 'tail range starts after the header');
  assert.ok(reader.calls.some((call) => call.offset === 4), 'a range larger than the chunk size continues at the next offset');

  const limited = await readTranscript(lineReader(lines).client, '/sessions/s1.jsonl', 'sess-1', 2);
  assert.equal(limited.messages.length, 2);
  assert.deepEqual(limited.messages.map((m) => m.role), ['assistant', 'user']);

  const longLines = [
    JSON.stringify(header),
    JSON.stringify({ type: 'message', id: 'e1', parentId: null, message: { role: 'assistant', content: 'x'.repeat(4001) } }),
  ];
  const long = await readTranscript(lineReader(longLines).client, '/sessions/s1.jsonl', 'sess-1', 10);
  assert.equal(long.messages[0]?.truncated, true);
  assert.equal(long.messages[0]?.text.length, 4000);
});

test('readTranscript rejects empty, malformed and wrong-session headers', async () => {
  await assert.rejects(readTranscript(lineReader([]).client, 'f.jsonl', 's1', 5), /empty/);
  await assert.rejects(readTranscript(lineReader(['not-json']).client, 'f.jsonl', 's1', 5), /header/);
  await assert.rejects(
    readTranscript(lineReader([JSON.stringify({ type: 'session', id: 'other' })]).client, 'f.jsonl', 's1', 5),
    /does not hold/,
  );
});

test('hc_agents action read uses chunked file.read for transcript, screen, and auto fallback', async (t) => {
  const root = withRoot(t);
  const sessionFile = join(root, 's2.jsonl');
  const header = { type: 'session', id: 'sess-child' };
  const user = { type: 'message', id: 'e1', parentId: null, message: { role: 'user', content: 'find bug' } };
  const answer = { type: 'message', id: 'e2', parentId: 'e1', message: { role: 'assistant', content: 'found it' } };
  writeFileSync(sessionFile, [header, user, answer].map((x) => JSON.stringify(x)).join('\n') + '\n');
  const fileReadCalls: Array<{ offset?: number; limit?: number }> = [];

  const parent = terminalInfo({
    id: 't0', createdMs: 1, status: 'idle', statusApp: 'pi', labels: agentLabels(true),
  });
  const child = terminalInfo({
    id: 't2', createdMs: 2, parent: 't0', status: 'idle', statusApp: 'pi', labels: {
      ...agentLabels(false),
      [SESSION_ID_LABEL_KEY]: 'sess-child',
      [SESSION_FILE_LABEL_KEY]: sessionFile,
    },
  });
  const badChild = terminalInfo({
    id: 't3', createdMs: 3, parent: 't0', status: 'blocked', statusApp: 'pi', labels: {
      ...agentLabels(false),
      [SESSION_ID_LABEL_KEY]: 'wrong-id',
      [SESSION_FILE_LABEL_KEY]: sessionFile,
    },
  });
  const peer = terminalInfo({ id: 't9', createdMs: 9, status: 'idle', statusApp: 'pi', labels: agentLabels(true) });
  const terminals = [parent, child, badChild, peer];
  const client = fakeCore({
    getTerminal: async (id) => terminals.find((item) => item.id === id) ?? null,
    listTerminals: async () => terminals,
    read: async () => ({ text: 'visible screen text', complete: true }),
    fileRead: async (path, opts = {}) => {
      fileReadCalls.push({ offset: opts.offset, limit: opts.limit });
      const contents = readFileSync(path, 'utf8').replace(/\n$/, '').split('\n');
      const offset = Math.max(1, opts.offset ?? 1);
      const count = opts.limit ?? contents.length;
      const slice = contents.slice(offset - 1, offset - 1 + count);
      return {
        text: slice.length ? slice.join('\n') + '\n' : '',
        first: offset,
        last: offset + slice.length - 1,
        lines: contents.length,
      };
    },
  });
  const pi = fakePi();
  registerAgentsTool(pi as never, {
    client,
    env: { socketPath: '/tmp/hc.sock', terminalId: 't0' },
  });
  const execute = pi.tools.get('hc_agents')!.execute!;

  const transcript = await execute('tc', { action: 'read', target: 't2', source: 'transcript', limit: 1 }, undefined, undefined, {}) as {
    details: { source: string; session_file: string; messages: Array<{ role: string; text: string }> };
  };
  assert.equal(transcript.details.source, 'transcript');
  assert.equal(transcript.details.session_file, sessionFile);
  assert.deepEqual(transcript.details.messages, [{ role: 'assistant', text: 'found it' }]);
  assertStructured(pi.tools.get('hc_agents')!, transcript);
  assert.deepEqual(fileReadCalls[0], { offset: 1, limit: 1 });
  assert.ok(fileReadCalls.some((call) => call.offset === 2), 'transcript tail requested through file.read offset');

  const auto = await execute('tc', { action: 'read', target: 't3' }, undefined, undefined, {}) as {
    details: { source: string; fallback_reason: string; text: string; hint: string; status: string };
  };
  assert.equal(auto.details.source, 'screen');
  assert.match(auto.details.fallback_reason, /does not hold/);
  assert.equal(auto.details.text, 'visible screen text');
  assert.equal(auto.details.status, 'blocked');
  assert.match(auto.details.hint, /screen/);
  assertStructured(pi.tools.get('hc_agents')!, auto);

  const screen = await execute('tc', { action: 'read', target: 't2', source: 'screen' }, undefined, undefined, {}) as {
    details: { source: string; text: string };
  };
  assert.equal(screen.details.source, 'screen');
  assert.equal(screen.details.text, 'visible screen text');
  assertStructured(pi.tools.get('hc_agents')!, screen);

  await assert.rejects(
    execute('tc', { action: 'read', target: 't3', source: 'transcript' }, undefined, undefined, {}) as Promise<unknown>,
    /does not hold/,
  );
  await assert.rejects(
    execute('tc', { action: 'read', target: 't0' }, undefined, undefined, {}) as Promise<unknown>,
    /not a managed direct child or a peer/,
  );
});
