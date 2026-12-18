/** Session metrics: incremental chunked file.read scan, footer stats and time formatting. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { FileReadOptions, FileReadResult } from '../src/core-client.ts';
import {
  SessionMetricsReader,
  baseAgentMetrics,
  formatAgentTokenStats,
  formatElapsed,
  formatTokens,
} from '../src/agent-metrics.ts';

function header(id = 'sess-1', timestamp = '2026-12-17T07:04:05.000Z'): Record<string, unknown> {
  return { type: 'session', version: 3, id, timestamp, cwd: '/repo' };
}

function entryLine(entry: Record<string, unknown>): string {
  return JSON.stringify(entry);
}

function fakeLines(lines: string[], maxChunk = Infinity) {
  const calls: Array<{ path: string; offset: number; limit: number }> = [];
  const client = {
    fileRead: async (path: string, opts: FileReadOptions = {}): Promise<FileReadResult> => {
      const offset = Math.max(1, opts.offset ?? 1);
      const limit = opts.limit ?? Math.max(0, lines.length);
      calls.push({ path, offset, limit });
      const total = lines.length;
      if (total === 0) return { text: '', first: 1, last: 0, lines: 0 };
      if (offset > total && offset > 1) throw new Error(`offset ${offset}: the file has ${total} lines`);
      const count = Math.min(limit, maxChunk, total - offset + 1);
      const slice = lines.slice(offset - 1, offset - 1 + count);
      return {
        text: slice.length ? slice.map((line) => `${line}\n`).join('') : '',
        first: offset,
        last: offset + slice.length - 1,
        lines: total,
      };
    },
  };
  return { client, calls };
}

const assistantEntry = (id: string, parentId: string | null, over: {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  model?: string;
  provider?: string;
  stopReason?: string;
  type?: 'message' | 'custom';
  toolCalls?: number;
} = {}) => ({
  type: over.type ?? 'message',
  id,
  parentId,
  timestamp: '2026-12-17T07:05:00.000Z',
  message: {
    role: 'assistant',
    provider: over.provider ?? 'magpie',
    model: over.model ?? 'auto/deepseek-v4.1-flash',
    stopReason: over.stopReason ?? 'stop',
    usage: {
      input: over.input ?? 0,
      output: over.output ?? 0,
      cacheRead: over.cacheRead ?? 0,
      cacheWrite: over.cacheWrite ?? 0,
      totalTokens: (over.input ?? 0) + (over.output ?? 0) + (over.cacheRead ?? 0) + (over.cacheWrite ?? 0),
    },
    content: over.toolCalls === undefined
      ? 'done'
      : Array.from({ length: over.toolCalls }, (_, index) => ({ type: 'toolCall', id: `tc${index}`, name: 'read' })),
  },
});

const userEntry = (id: string, parentId: string | null) => ({
  type: 'message',
  id,
  parentId,
  timestamp: '2026-12-17T07:04:10.000Z',
  message: { role: 'user', content: 'do it' },
});

test('formatTokens and footer-style token stats match Pi main footer shapes', () => {
  assert.equal(formatTokens(0), '0');
  assert.equal(formatTokens(999), '999');
  assert.equal(formatTokens(1_200), '1.2k');
  assert.equal(formatTokens(34_200), '34k');
  assert.equal(formatTokens(384_000), '384k');
  assert.equal(formatTokens(3_200_000), '3.2M');
  assert.equal(formatTokens(58_000_000), '58M');
  const stats = formatAgentTokenStats({
    createdAtMs: 0,
    turns: 3,
    steps: 12,
    model: 'auto/deepseek-v4.1-flash',
    contextWindow: 384_000,
    contextTokens: 329_088,
    contextPercent: 85.7,
    usage: { input: 3_200_000, output: 477_000, cacheRead: 58_000_000, cacheWrite: 0 },
    cacheHitRate: 99.7,
  });
  assert.equal(stats, '↑3.2M ↓477k R58M CH99.7% 85.7%/384k (auto)');
  assert.equal(
    formatAgentTokenStats({
      createdAtMs: 0,
      turns: 0,
      steps: 0,
      model: null,
      contextWindow: 384_000,
      contextTokens: null,
      contextPercent: null,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      cacheHitRate: null,
    }),
    '?/384k (auto)',
  );
  assert.equal(
    formatAgentTokenStats({
      createdAtMs: 0,
      turns: 0,
      steps: 0,
      model: null,
      contextWindow: null,
      contextTokens: null,
      contextPercent: null,
      usage: { input: 1200, output: 0, cacheRead: 0, cacheWrite: 50 },
      cacheHitRate: 0,
    }),
    '↑1.2k W50 CH0.0%',
  );
});

test('elapsed formatting', () => {
  assert.equal(formatElapsed(0), '0s');
  assert.equal(formatElapsed(59_999), '59s');
  assert.equal(formatElapsed(65_000), '1m05s');
  assert.equal(formatElapsed(3_725_000), '1h02m');
  assert.equal(formatElapsed(90_061_000), '1d01h');
});

test('SessionMetricsReader reads incrementally via chunked file.read, follows the branch, and keeps footer totals', async () => {
  const lines = [
    entryLine(header()),
    entryLine({ type: 'model_change', id: 'm1', parentId: null, provider: 'magpie', modelId: 'auto/deepseek-v4.1-flash' }),
    entryLine(userEntry('u1', 'm1')),
    entryLine(assistantEntry('a1', 'u1', { input: 1_000, output: 200, cacheRead: 9_000, toolCalls: 2 })),
    entryLine({ type: 'message', id: 'tr1', parentId: 'a1', message: { role: 'toolResult', content: 'ok' } }),
    entryLine(userEntry('u2', 'tr1')),
    entryLine(assistantEntry('a2', 'u2', { input: 500, output: 77, cacheRead: 197_000, toolCalls: 1 })),
  ];
  const { client, calls } = fakeLines(lines, 2);
  const reader = new SessionMetricsReader(client, {
    chunkLines: 2,
    maxChunksPerRead: 20,
    resolveContextWindow: (provider, model) => provider === 'magpie' && model === 'auto/deepseek-v4.1-flash' ? 384_000 : null,
  });
  const target = {
    sessionFile: '/sessions/s1.jsonl',
    sessionId: 'sess-1',
    createdMs: new Date(2026, 11, 17, 15, 4, 5).getTime(),
    turn: 99,
  };
  const first = await reader.read(target);
  assert.equal(first.createdAtMs, target.createdMs);
  assert.equal(first.turns, 2, 'turns count user prompts, not assistant/tool-call messages');
  assert.equal(first.steps, 3, 'steps count assistant toolCall blocks');
  assert.equal(first.model, 'auto/deepseek-v4.1-flash');
  assert.equal(first.contextWindow, 384_000);
  assert.deepEqual(first.usage, { input: 1_500, output: 277, cacheRead: 206_000, cacheWrite: 0 });
  assert.equal(first.cacheHitRate, (197_000 / 197_500) * 100);
  assert.equal(first.contextTokens, 197_577);
  assert.ok(Math.abs((first.contextPercent ?? 0) - (197_577 / 384_000) * 100) < 1e-9);
  assert.ok(calls.every((call) => call.path === '/sessions/s1.jsonl'));
  assert.ok(calls.every((call) => call.offset >= 1 && call.limit >= 1 && call.limit <= 3), 'chunked offset/limit only');
  assert.deepEqual(calls[0], { path: '/sessions/s1.jsonl', offset: 1, limit: 1 }, 'header read first');

  // Append two entries; the next read must only scan from the previous boundary, not whole-file.
  lines.push(entryLine(userEntry('u3', 'a2')));
  lines.push(entryLine(assistantEntry('a3', 'u3', { input: 100, output: 10, cacheRead: 3_000, toolCalls: 3 })));
  const before = calls.length;
  const second = await reader.read(target);
  assert.equal(second.turns, 3);
  assert.equal(second.steps, 6);
  assert.deepEqual(second.usage, { input: 1_600, output: 287, cacheRead: 209_000, cacheWrite: 0 });
  assert.equal(second.cacheHitRate, (3_000 / 3_100) * 100);
  assert.equal(second.contextTokens, 3_110);
  const appended = calls.slice(before);
  assert.ok(appended.length > 0);
  assert.ok(appended.every((call) => call.offset >= 7), 'resume from the last scanned line, not line 1');
  assert.ok(appended.every((call) => call.limit <= 3));

  // No new lines: one duplicate-boundary read confirms EOF and keeps totals intact.
  const beforeIdle = calls.length;
  const idle = await reader.read(target);
  assert.deepEqual(idle.usage, second.usage);
  assert.equal(idle.turns, 3);
  assert.equal(idle.steps, 6);
  assert.equal(calls.length - beforeIdle, 1);
  assert.equal(calls.at(-1)?.offset, lines.length, 'probe the last scanned line to confirm EOF');
});

test('SessionMetricsReader falls back to the session header timestamp and handles compaction/context and model changes', async () => {
  const lines = [
    entryLine(header()),
    entryLine({ type: 'model_change', id: 'm1', parentId: null, provider: 'magpie', modelId: 'auto/deepseek-v4.1-flash' }),
    entryLine(userEntry('u1', 'm1')),
    entryLine(assistantEntry('a1', 'u1', { input: 3_000, output: 100, cacheRead: 0 })),
    entryLine({
      type: 'compaction', id: 'c1', parentId: 'a1', timestamp: '2026-12-17T07:06:00.000Z',
      summary: 'summary', firstKeptEntryId: 'u1',
      usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120 },
    }),
  ];
  const { client } = fakeLines(lines);
  const windows: Record<string, number> = {
    'magpie/auto/deepseek-v4.1-flash': 384_000,
    'other/model-x': 200_000,
  };
  const reader = new SessionMetricsReader(client, {
    chunkLines: 50,
    resolveContextWindow: (provider, model) => windows[`${provider}/${model}`] ?? null,
  });
  const target = { sessionFile: '/sessions/s2.jsonl', sessionId: 'sess-1', createdMs: null, turn: 0 };
  const compacted = await reader.read(target);
  assert.equal(compacted.createdAtMs, Date.parse('2026-12-17T07:04:05.000Z'));
  assert.equal(compacted.contextWindow, 384_000);
  assert.equal(compacted.contextTokens, null, 'pre-compaction usage is not trusted');
  assert.equal(compacted.contextPercent, null);
  assert.deepEqual(compacted.usage, { input: 3_100, output: 120, cacheRead: 0, cacheWrite: 0 }, 'compaction usage is billed');

  lines.push(entryLine(assistantEntry('a2', 'c1', { input: 500, output: 50, cacheRead: 49_450 })));
  const after = await reader.read(target);
  assert.equal(after.contextTokens, 50_000);
  assert.ok(Math.abs((after.contextPercent ?? 0) - (50_000 / 384_000) * 100) < 1e-9);

  lines.push(entryLine({ type: 'model_change', id: 'm2', parentId: 'a2', provider: 'other', modelId: 'model-x' }));
  const changed = await reader.read(target);
  assert.equal(changed.model, 'model-x');
  assert.equal(changed.contextWindow, 200_000);
  assert.equal(changed.contextTokens, 50_000, 'branch walk keeps the latest assistant usage');
});

test('SessionMetricsReader uses a per-target contextWindow override instead of the model registry', async () => {
  const lines = [
    entryLine(header()),
    entryLine({ type: 'model_change', id: 'm1', parentId: null, provider: 'magpie', modelId: 'auto/deepseek-v4.1-flash' }),
    entryLine(userEntry('u1', 'm1')),
    entryLine(assistantEntry('a1', 'u1', { input: 1_000, output: 100, cacheRead: 99_000 })),
  ];
  const { client } = fakeLines(lines);
  const reader = new SessionMetricsReader(client, { resolveContextWindow: () => 384_000 });
  const target = {
    sessionFile: '/sessions/s1.jsonl',
    sessionId: 'sess-1',
    createdMs: null,
    turn: 0,
    contextWindow: 256_000,
  };
  const override = await reader.read(target);
  assert.equal(override.contextWindow, 256_000);
  assert.equal(override.contextTokens, 100_100);
  assert.equal(override.contextPercent, (100_100 / 256_000) * 100);
  assert.equal(baseAgentMetrics(target).contextWindow, 256_000);
  const fallback = await reader.read({ ...target, contextWindow: null });
  assert.equal(fallback.contextWindow, 384_000, 'without an override the model registry still supplies the window');
});

test('SessionMetricsReader validates headers, resets invalid state, and returns base metrics without labels', async () => {
  const lines = [entryLine(header('sess-1')), entryLine(userEntry('u1', null))];
  const { client } = fakeLines(lines);
  const reader = new SessionMetricsReader(client);
  assert.deepEqual(
    await reader.read({ sessionFile: null, sessionId: null, createdMs: 123, turn: 4 }),
    baseAgentMetrics({ sessionFile: null, sessionId: null, createdMs: 123, turn: 4 }),
  );
  await assert.rejects(
    reader.read({ sessionFile: '/sessions/wrong.jsonl', sessionId: 'other', createdMs: null, turn: 0 }),
    /does not hold/,
  );
  lines[0] = entryLine(header('other'));
  const ok = await reader.read({ sessionFile: '/sessions/wrong.jsonl', sessionId: 'other', createdMs: null, turn: 0 });
  assert.equal(ok.turns, 1, 'invalid header does not poison the retry');
  await assert.rejects(
    reader.read({ sessionFile: 'relative.jsonl', sessionId: 'sess-1', createdMs: null, turn: 0 }),
    /not a Pi session file/,
  );
});

test('metrics report own usage per model and ignore mirrored subagent usage entries', async () => {
  const withCost = (entry: ReturnType<typeof assistantEntry>, cost: Record<string, number>) => {
    const message = entry.message as Record<string, unknown>;
    (message.usage as Record<string, unknown>).cost = cost;
    return entryLine(entry);
  };
  const lines = [
    entryLine(header('sess-usage')),
    withCost(
      assistantEntry('a1', null, { input: 100, output: 50, cacheRead: 1_000, provider: 'magpie', model: 'm1' }),
      { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0, total: 0.6 },
    ),
    withCost(
      assistantEntry('a2', 'a1', { input: 10, output: 5, provider: 'other', model: 'm2' }),
      { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0, total: 0.3 },
    ),
    entryLine({
      type: 'usage',
      id: 'u1',
      parentId: 'a2',
      timestamp: '2026-12-17T07:06:00.000Z',
      kind: 'subagent',
      provider: 'magpie',
      model: 'm1',
      usage: {
        input: 9_999, output: 9_999, cacheRead: 9_999, cacheWrite: 0, totalTokens: 29_997,
        cost: { input: 9, output: 9, cacheRead: 9, cacheWrite: 0, total: 27 },
      },
    }),
    entryLine({
      type: 'usage',
      id: 'u2',
      parentId: 'u1',
      timestamp: '2026-12-17T07:06:05.000Z',
      kind: 'cache_warm',
      provider: 'magpie',
      model: 'm1',
      usage: {
        input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
        cost: { input: 0.001, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.002 },
      },
    }),
  ];
  const { client } = fakeLines(lines);
  const reader = new SessionMetricsReader(client);
  const metrics = await reader.read({ sessionFile: '/sessions/usage.jsonl', sessionId: 'sess-usage', createdMs: null, turn: 0 });
  assert.deepEqual(metrics.usage, { input: 111, output: 56, cacheRead: 1_000, cacheWrite: 0 }, 'subagent ledger entries are not counted as own usage');
  assert.ok(Math.abs((metrics.cost ?? 0) - 0.902) < 1e-12, `cost ${metrics.cost}`);
  assert.deepEqual(metrics.usageByModel, [
    {
      provider: 'magpie',
      model: 'm1',
      usage: {
        input: 101, output: 51, cacheRead: 1_000, cacheWrite: 0, totalTokens: 1_152,
        cost: { input: 0.101, output: 0.201, cacheRead: 0.3, cacheWrite: 0, total: 0.602 },
      },
    },
    {
      provider: 'other',
      model: 'm2',
      usage: {
        input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
        cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0, total: 0.3 },
      },
    },
  ].map((model) => {
    for (const key of Object.keys(model.usage.cost) as Array<keyof typeof model.usage.cost>) {
      model.usage.cost[key] = Math.round(model.usage.cost[key] * 1e9) / 1e9;
    }
    return model;
  }));
});

test('fork sessions exclude inherited pre-header entries from own turns, steps and usage but keep context', async () => {
  const forkHeader = {
    type: 'session',
    version: 3,
    id: 'sess-fork',
    timestamp: '2026-12-17T08:00:00.000Z',
    cwd: '/repo',
    parentSession: '/sessions/parent.jsonl',
  };
  const oldUser = { ...userEntry('u-old', null), timestamp: '2026-12-17T07:04:10.000Z' };
  const oldAssistant = assistantEntry('a-old', 'u-old', {
    input: 9_000, output: 9_000, model: 'm1', provider: 'magpie', toolCalls: 2,
  });
  oldAssistant.timestamp = '2026-12-17T07:05:00.000Z';
  (oldAssistant.message.usage as Record<string, unknown>).cost = { input: 9, output: 9, cacheRead: 0, cacheWrite: 0, total: 18 };
  const newUser = { ...userEntry('u-new', 'a-old'), timestamp: '2026-12-17T08:00:01.000Z' };
  const newAssistant = assistantEntry('a-new', 'u-new', {
    input: 100, output: 50, model: 'm1', provider: 'magpie', toolCalls: 1,
  });
  newAssistant.timestamp = '2026-12-17T08:00:02.000Z';
  (newAssistant.message.usage as Record<string, unknown>).cost = { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 };
  const lines = [
    entryLine(forkHeader),
    entryLine(oldUser),
    entryLine(oldAssistant),
    entryLine(newUser),
    entryLine(newAssistant),
  ];
  const { client } = fakeLines(lines);
  const reader = new SessionMetricsReader(client);
  const metrics = await reader.read({ sessionFile: '/sessions/fork.jsonl', sessionId: 'sess-fork', createdMs: null, turn: 0 });
  assert.equal(metrics.turns, 1, 'inherited user prompts are not this child\'s turns');
  assert.equal(metrics.steps, 1, 'inherited tool calls are not this child\'s steps');
  assert.deepEqual(metrics.usage, { input: 100, output: 50, cacheRead: 0, cacheWrite: 0 });
  assert.ok(Math.abs((metrics.cost ?? 0) - 0.03) < 1e-12);
  assert.equal(metrics.usageByModel?.length, 1);
  assert.deepEqual(metrics.usageByModel?.[0]?.usage, {
    input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150,
    cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 },
  });
  assert.notEqual(metrics.contextTokens, null, 'inherited conversation still occupies context');
  assert.equal(reader.scannedLines({ sessionFile: '/sessions/fork.jsonl', sessionId: 'sess-fork' }), 5);
});
