/** Per-subagent context window override: parsing, env and worker model override. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CONTEXT_WINDOW_ENV,
  contextWindowFromEnv,
  parseContextWindow,
  registerContextWindowOverride,
} from '../src/context-window.ts';

type Handler = (...args: unknown[]) => unknown;

function harness(
  setModel?: (model: Record<string, unknown>) => Promise<boolean>,
  thinking?: { get: () => string; set: (level: string) => void },
) {
  const listeners = new Map<string, Handler[]>();
  const models: Array<Record<string, unknown>> = [];
  const pi = {
    on(event: string, handler: Handler) {
      listeners.set(event, [...(listeners.get(event) ?? []), handler]);
      return () => undefined;
    },
    async setModel(model: Record<string, unknown>) {
      models.push(model);
      return setModel ? setModel(model) : true;
    },
    ...(thinking ? { getThinkingLevel: thinking.get, setThinkingLevel: thinking.set } : {}),
  };
  return {
    pi,
    models,
    async fireSessionStart(ctx: { model?: Record<string, unknown> }) {
      for (const handler of listeners.get('session_start') ?? []) await handler({}, ctx);
    },
  };
}

test('parseContextWindow/contextWindowFromEnv accept positive safe integers only', () => {
  assert.equal(parseContextWindow(200_000), 200_000);
  assert.equal(parseContextWindow('200000'), 200_000);
  assert.equal(parseContextWindow(1), 1);
  assert.equal(parseContextWindow(0), null);
  assert.equal(parseContextWindow(-1), null);
  assert.equal(parseContextWindow(1.5), null);
  assert.equal(parseContextWindow('1.5'), null);
  assert.equal(parseContextWindow('abc'), null);
  assert.equal(parseContextWindow(''), null);
  assert.equal(parseContextWindow(undefined), null);
  assert.equal(parseContextWindow(Number.MAX_SAFE_INTEGER + 1), null);
  assert.equal(contextWindowFromEnv({ [CONTEXT_WINDOW_ENV]: '128000' } as NodeJS.ProcessEnv), 128_000);
  assert.equal(contextWindowFromEnv({} as NodeJS.ProcessEnv), null);
});

test('registerContextWindowOverride clones the active model at session_start and skips no-op cases', async () => {
  const original = Object.freeze({
    provider: 'magpie',
    id: 'auto/deepseek-v4.1-flash',
    name: 'DeepSeek V4.1 Flash',
    reasoning: true,
    contextWindow: 384_000,
  });
  const h = harness();
  registerContextWindowOverride(h.pi as never, { env: { [CONTEXT_WINDOW_ENV]: '200000' } as NodeJS.ProcessEnv });
  await h.fireSessionStart({ model: original });
  assert.equal(h.models.length, 1);
  assert.deepEqual(h.models[0], { ...original, contextWindow: 200_000 });
  assert.equal(original.contextWindow, 384_000, 'the catalog model object is not mutated');

  await h.fireSessionStart({ model: h.models[0] });
  assert.equal(h.models.length, 1, 'same context window is a no-op');

  const noEnv = harness();
  registerContextWindowOverride(noEnv.pi as never, { env: {} as NodeJS.ProcessEnv });
  await noEnv.fireSessionStart({ model: original });
  assert.equal(noEnv.models.length, 0);

  const invalidEnv = harness();
  registerContextWindowOverride(invalidEnv.pi as never, { env: { [CONTEXT_WINDOW_ENV]: 'nope' } as NodeJS.ProcessEnv });
  await invalidEnv.fireSessionStart({ model: original });
  assert.equal(invalidEnv.models.length, 0);

  const noModel = harness();
  registerContextWindowOverride(noModel.pi as never, { env: { [CONTEXT_WINDOW_ENV]: '200000' } as NodeJS.ProcessEnv });
  await noModel.fireSessionStart({});
  assert.equal(noModel.models.length, 0);
});

test('registerContextWindowOverride swallows host setModel failures', async () => {
  const h = harness(async () => { throw new Error('no auth'); });
  registerContextWindowOverride(h.pi as never, { env: { [CONTEXT_WINDOW_ENV]: '200000' } as NodeJS.ProcessEnv });
  await assert.doesNotReject(h.fireSessionStart({ model: { provider: 'magpie', id: 'm', contextWindow: 128_000 } }));
  assert.equal(h.models.length, 1);
});

test('registerContextWindowOverride restores the explicit thinking level after setModel resets it', async () => {
  let thinking = 'high';
  const calls: string[] = [];
  const h = harness(async (model) => {
    calls.push(`setModel:${String(model.contextWindow)}`);
    thinking = 'max'; // Pi's setModel falls back to defaultThinkingLevel when the model has no override.
    return true;
  }, {
    get: () => {
      calls.push(`getThinking:${thinking}`);
      return thinking;
    },
    set: (level) => {
      calls.push(`setThinking:${level}`);
      thinking = level;
    },
  });
  registerContextWindowOverride(h.pi as never, { env: { [CONTEXT_WINDOW_ENV]: '262144' } as NodeJS.ProcessEnv });
  await h.fireSessionStart({ model: { provider: 'magpie', id: 'auto/deepseek-v4.1-flash', contextWindow: 384_000 } });
  assert.equal(thinking, 'high');
  assert.deepEqual(calls, ['getThinking:high', 'setModel:262144', 'setThinking:high']);
});

test('registerContextWindowOverride no-op paths never read or write thinking', async () => {
  const calls: string[] = [];
  const h = harness(async () => { calls.push('setModel'); return true; }, {
    get: () => { calls.push('getThinking'); return 'high'; },
    set: (level) => { calls.push(`setThinking:${level}`); },
  });
  registerContextWindowOverride(h.pi as never, { env: { [CONTEXT_WINDOW_ENV]: '262144' } as NodeJS.ProcessEnv });
  await h.fireSessionStart({ model: { provider: 'magpie', id: 'auto/deepseek-v4.1-flash', contextWindow: 262_144 } });
  await h.fireSessionStart({});
  assert.deepEqual(calls, []);
  assert.equal(h.models.length, 0);
});

test('registerContextWindowOverride still applies the model clone on hosts without thinking APIs', async () => {
  const h = harness();
  registerContextWindowOverride(h.pi as never, { env: { [CONTEXT_WINDOW_ENV]: '262144' } as NodeJS.ProcessEnv });
  await assert.doesNotReject(h.fireSessionStart({
    model: { provider: 'magpie', id: 'auto/deepseek-v4.1-flash', contextWindow: 384_000 },
  }));
  assert.equal(h.models.length, 1);
  assert.equal(h.models[0]?.contextWindow, 262_144);
});
