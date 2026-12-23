/** Local OpenTelemetry telemetry: official OTel SDK/OTLP/JSON output, rotation, summary and tool wrapping. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import index from '../src/index.ts';
import {
  appendToolTelemetry,
  instrumentToolDefinition,
  readTelemetrySpans,
  type TelemetryContext,
} from '../src/telemetry-store.ts';
import {
  classifyToolError,
  parseTelemetryLine,
  parseTelemetryLines,
  summarizeTelemetrySpans,
  telemetryEnabled,
  telemetryFilePath,
  telemetryPreviousPathFor,
  toolActionFromParams,
  type TelemetryToolInput,
  type TelemetryToolSpan,
} from '../src/telemetry.ts';
import { runTelemetryCli } from '../src/telemetry-cli.ts';
import { ToolError } from '../src/tool-error.ts';
import { fakePi, withCleanup } from './test-utils.ts';

const sampleInput: TelemetryToolInput = {
  tool: 'hc_agents',
  action: 'wait',
  outcome: 'ok',
  durationMs: 1500,
  startedAtMs: 1_700_000_000_000,
  sessionKind: 'root',
  depth: 0,
};

function span(over: Partial<TelemetryToolSpan> = {}): TelemetryToolSpan {
  return {
    tool: 'hc_agents',
    action: 'send',
    outcome: 'ok',
    errorType: null,
    durationMs: 10,
    startMs: 1_700_000_000_000,
    sessionKind: 'root',
    depth: 0,
    harness: null,
    ...over,
  };
}

interface RawAttr {
  key: string;
  value: { stringValue?: string; intValue?: number | string };
}

interface RawSpan {
  traceId: string;
  spanId: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: RawAttr[];
  status: { code: number };
}

interface RawRecord {
  resourceSpans: Array<{
    resource: { attributes: RawAttr[] };
    scopeSpans: Array<{
      scope: { name: string; version: string };
      spans: RawSpan[];
    }>;
  }>;
}

function attrMap(attributes: readonly RawAttr[]): Map<string, string | number | undefined> {
  return new Map(attributes.map((attribute) => [attribute.key, attribute.value.stringValue ?? attribute.value.intValue]));
}

test('telemetry: official OTel SDK/OTLP output carries resource, scope, status and timing attributes', withCleanup(async (cleanup) => {
  const dir = cleanup.tempDir('telemetry-record');
  const filePath = join(dir.path, 'record.jsonl');
  assert.equal(appendToolTelemetry(sampleInput, {
    env: {},
    filePath,
    version: '9.9.9',
    platform: 'linux',
    arch: 'x64',
  }), true);
  assert.equal(appendToolTelemetry({
    ...sampleInput,
    tool: 'hc_agent',
    action: 'spawn',
    outcome: 'error',
    errorType: 'policy_invalid',
    harness: 'pi',
  }, {
    env: {},
    filePath,
    version: '9.9.9',
    platform: 'linux',
    arch: 'x64',
  }), true);
  const lines = readFileSync(filePath, 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  const record = JSON.parse(lines[0]!) as RawRecord;
  const resourceSpan = record.resourceSpans[0]!;
  const resourceAttrs = attrMap(resourceSpan.resource.attributes);
  assert.equal(resourceAttrs.get('service.name'), 'pi-hc');
  assert.equal(resourceAttrs.get('service.version'), '9.9.9');
  assert.equal(resourceAttrs.get('telemetry.sdk.name'), 'opentelemetry');
  assert.equal(resourceAttrs.get('telemetry.sdk.language'), 'nodejs');
  assert.match(String(resourceAttrs.get('telemetry.sdk.version')), /^\d+\.\d+\.\d+/);
  assert.equal(resourceAttrs.get('os.type'), 'linux');
  assert.equal(resourceAttrs.get('host.arch'), 'amd64');
  const scopeSpan = resourceSpan.scopeSpans[0]!;
  assert.deepEqual(scopeSpan.scope, { name: 'pi-hc.telemetry', version: '9.9.9' });
  const otlpSpan = scopeSpan.spans[0]!;
  assert.equal(otlpSpan.name, 'pi_hc.tool.hc_agents');
  assert.equal(otlpSpan.kind, 1);
  assert.match(otlpSpan.traceId, /^[0-9a-f]{32}$/);
  assert.match(otlpSpan.spanId, /^[0-9a-f]{16}$/);
  assert.equal(otlpSpan.startTimeUnixNano, '1700000000000000000');
  assert.equal(otlpSpan.endTimeUnixNano, '1700000001500000000');
  assert.deepEqual(otlpSpan.status, { code: 1 });
  const attrs = attrMap(otlpSpan.attributes);
  assert.equal(attrs.get('pi_hc.tool.name'), 'hc_agents');
  assert.equal(attrs.get('pi_hc.tool.action'), 'wait');
  assert.equal(attrs.get('pi_hc.outcome'), 'ok');
  assert.equal(attrs.get('pi_hc.session.kind'), 'root');
  assert.equal(attrs.get('pi_hc.depth'), 0);
  assert.equal(attrs.has('pi_hc.harness'), false);
  assert.equal(attrs.has('error.type'), false);
  for (const key of attrs.keys()) {
    assert.ok(key.startsWith('pi_hc.') || key === 'error.type', `unexpected attribute ${key}`);
  }

  const failedRecord = JSON.parse(lines[1]!) as RawRecord;
  const failedSpan = failedRecord.resourceSpans[0]!.scopeSpans[0]!.spans[0]!;
  assert.equal(failedSpan.status.code, 2);
  const failedAttrs = attrMap(failedSpan.attributes);
  assert.equal(failedAttrs.get('error.type'), 'policy_invalid');
  assert.equal(failedAttrs.get('pi_hc.harness'), 'pi');

  const parsed = parseTelemetryLine(lines[0]!);
  assert.ok(parsed);
  assert.equal(parsed.tool, 'hc_agents');
  assert.equal(parsed.action, 'wait');
  assert.equal(parsed.outcome, 'ok');
  assert.equal(parsed.durationMs, 1500);
  assert.equal(parsed.startMs, 1_700_000_000_000);
  assert.equal(parsed.depth, 0);
  const spans = readTelemetrySpans({ filePath });
  assert.equal(spans.length, 2);
  assert.deepEqual([spans[1]!.outcome, spans[1]!.errorType, spans[1]!.harness], ['error', 'policy_invalid', 'pi']);
}));

test('telemetry: depends on official OpenTelemetry packages rather than a local compatibility layer', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    dependencies: Record<string, string>;
  };
  for (const name of [
    '@opentelemetry/api',
    '@opentelemetry/core',
    '@opentelemetry/otlp-transformer',
    '@opentelemetry/resources',
    '@opentelemetry/sdk-trace-base',
    '@opentelemetry/semantic-conventions',
  ]) {
    assert.ok(pkg.dependencies[name], `missing dependency ${name}`);
  }
});

test('telemetry: action allowlisting and error classification never record arbitrary payloads', () => {
  assert.deepEqual(toolActionFromParams('hc_agent', {}), { action: 'spawn', harness: 'pi' });
  assert.deepEqual(toolActionFromParams('hc_agent', { action: 'resume', harness: 'codefree-o' }), { action: 'resume', harness: 'codefree-o' });
  assert.deepEqual(toolActionFromParams('hc_agent', { action: 'secret prompt', harness: 'bad harness name' }), { action: 'other', harness: 'other' });
  assert.deepEqual(toolActionFromParams('hc_agents', {}), { action: 'list', harness: null });
  assert.deepEqual(toolActionFromParams('hc_agents', { action: 'stop' }), { action: 'stop', harness: null });
  assert.deepEqual(toolActionFromParams('hc_agents', { action: 'rm -rf /' }), { action: 'other', harness: null });
  assert.deepEqual(toolActionFromParams('hc_terminal', { action: 'send' }), { action: 'send', harness: null });
  assert.deepEqual(toolActionFromParams('hc_terminal', {}), { action: 'other', harness: null });
  assert.equal(toolActionFromParams('ask_user_question', { question: 'Q' }).action, 'freeform');
  assert.equal(toolActionFromParams('ask_user_question', { question: 'Q', options: [] }).action, 'options');
  assert.equal(toolActionFromParams('ask_user_question', { questions: [] }).action, 'questions');
  assert.equal(classifyToolError(new ToolError('boom')), 'tool_error');
  assert.equal(classifyToolError({ nope: true }), 'error');
});

test('telemetry: summary computes calls, success rates, durations, actions and filters', () => {
  const spans: TelemetryToolSpan[] = [
    span({ tool: 'hc_agents', action: 'send', durationMs: 10 }),
    span({ tool: 'hc_agents', action: 'send', durationMs: 20 }),
    span({ tool: 'hc_agents', action: 'send', durationMs: 30 }),
    span({ tool: 'hc_agents', action: 'wait', outcome: 'error', errorType: 'tool_error', durationMs: 40 }),
    span({ tool: 'hc_agent', action: 'spawn', durationMs: 100, harness: 'pi' }),
    span({ tool: 'hc_agent', action: 'spawn', durationMs: 150, harness: 'pi' }),
    span({ tool: 'ask_user_question', action: 'options', outcome: 'error', errorType: 'no_ui', durationMs: 2 }),
  ];
  const summary = summarizeTelemetrySpans(spans);
  assert.equal(summary.calls, 7);
  assert.equal(summary.ok, 5);
  assert.equal(summary.errors, 2);
  assert.equal(summary.successRate, 5 / 7);
  assert.equal(summary.avgDurationMs, Math.round((352 / 7) * 1000) / 1000);
  assert.deepEqual(summary.errorTypes, { no_ui: 1, tool_error: 1 });
  assert.equal(summary.tools.hc_agents!.calls, 4);
  assert.equal(summary.tools.hc_agents!.errors, 1);
  assert.equal(summary.tools.hc_agents!.successRate, 0.75);
  assert.equal(summary.tools.hc_agents!.actions.send!.calls, 3);
  assert.equal(summary.tools.hc_agents!.actions.send!.successRate, 1);
  assert.equal(summary.tools.hc_agents!.actions.wait!.errors, 1);
  assert.equal(summary.tools.hc_agent!.actions.spawn!.avgDurationMs, 125);
  assert.deepEqual(summary.tools.ask_user_question!.errorTypes, { no_ui: 1 });

  const onlyHc = summarizeTelemetrySpans(spans, { tool: 'hc_agents' });
  assert.equal(onlyHc.calls, 4);
  assert.deepEqual(Object.keys(onlyHc.tools), ['hc_agents']);
  const recent = summarizeTelemetrySpans(spans, { sinceMs: 1_700_000_000_050 });
  assert.equal(recent.calls, 0);
  const older = summarizeTelemetrySpans(spans, { sinceMs: 1_700_000_000_000 });
  assert.equal(older.calls, 7);
});

test('telemetry: enable flag, path resolution and missing/disabled writes', withCleanup(async (cleanup) => {
  const env = cleanup.env();
  const dir = cleanup.tempDir('telemetry');
  env.set('PI_CODING_AGENT_DIR', dir.path);
  env.delete('PI_HC_TELEMETRY');
  assert.equal(telemetryEnabled(), true);
  assert.equal(telemetryEnabled({ PI_HC_TELEMETRY: 'off' }), false);
  assert.equal(telemetryEnabled({ PI_HC_TELEMETRY: '0' }), false);
  assert.equal(telemetryEnabled({ PI_HC_TELEMETRY: 'no' }), false);
  assert.equal(telemetryEnabled({ PI_HC_TELEMETRY: 'on' }), true);
  assert.equal(telemetryFilePath(), join(dir.path, 'pi-hc', 'telemetry', 'events.jsonl'));
  assert.equal(telemetryPreviousPathFor(telemetryFilePath()), telemetryFilePath().replace(/events\.jsonl$/, 'events.prev.jsonl'));
  const filePath = join(dir.path, 'events-test.jsonl');
  assert.equal(appendToolTelemetry(sampleInput, { env: { PI_HC_TELEMETRY: 'off' }, filePath }), false);
  assert.equal(existsSync(filePath), false);
}));

test('telemetry: explicit SDK config ignores external OTEL_* env and reports write failures without throwing', withCleanup(async (cleanup) => {
  const env = cleanup.env();
  const dir = cleanup.tempDir('telemetry-env');
  env.set('PI_CODING_AGENT_DIR', dir.path);
  env.set('PI_HC_TELEMETRY', 'on');
  env.set('OTEL_TRACES_SAMPLER', 'always_off');
  env.set('OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT', '1');
  env.set('OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT', '1');
  assert.equal(appendToolTelemetry(sampleInput), true);
  const spans = readTelemetrySpans();
  assert.equal(spans.length, 1);
  assert.deepEqual(
    [spans[0]!.tool, spans[0]!.action, spans[0]!.outcome, spans[0]!.sessionKind, spans[0]!.depth],
    ['hc_agents', 'wait', 'ok', 'root', 0],
  );
  const blocked = join(dir.path, 'blocked');
  writeFileSync(blocked, 'x');
  assert.equal(appendToolTelemetry(sampleInput, { env: {}, filePath: join(blocked, 'events.jsonl') }), false);
}));

test('telemetry: append writes OTLP JSONL, rotates the previous file and CLI summarizes', withCleanup(async (cleanup) => {
  const dir = cleanup.tempDir('telemetry-cli');
  const filePath = join(dir.path, 'events.jsonl');
  assert.equal(appendToolTelemetry(sampleInput, { env: {}, filePath, version: '1.2.3' }), true);
  assert.equal(appendToolTelemetry({
    ...sampleInput,
    tool: 'hc_agent',
    action: 'spawn',
    harness: 'pi',
    outcome: 'error',
    errorType: 'policy_invalid',
    durationMs: 250,
    startedAtMs: sampleInput.startedAtMs + 1000,
  }, { env: {}, filePath, version: '1.2.3' }), true);
  assert.equal(readFileSync(filePath, 'utf8').trim().split('\n').length, 2);
  assert.equal(readTelemetrySpans({ filePath }).length, 2);

  // Low maxBytes forces the existing file into `.prev` before the next append.
  const rotated = join(dir.path, 'rotated', 'events.jsonl');
  assert.equal(appendToolTelemetry(sampleInput, { env: {}, filePath: rotated, maxBytes: 10 }), true);
  assert.equal(appendToolTelemetry(sampleInput, { env: {}, filePath: rotated, maxBytes: 10 }), true);
  assert.ok(existsSync(telemetryPreviousPathFor(rotated)));
  assert.equal(readTelemetrySpans({ filePath: rotated }).length, 2);

  // Malformed lines are ignored by both reader and summary.
  const malformed = join(dir.path, 'bad.jsonl');
  writeFileSync(malformed, 'not json\n{"resourceSpans":[]}\n');
  assert.equal(readTelemetrySpans({ filePath: malformed }).length, 0);
  assert.equal(parseTelemetryLines('nope\n').length, 0);

  const out: string[] = [];
  const err: string[] = [];
  const opts = { filePath, stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t), now: 1_700_000_010_000 };
  assert.equal(runTelemetryCli(['summary'], opts), 0);
  assert.match(out.join('\n'), /hc_agents/);
  assert.match(out.join('\n'), /hc_agent/);
  assert.match(out.join('\n'), /success: 50\.0%/);
  assert.match(out.join('\n'), /policy_invalid=1/);
  assert.match(out.join('\n'), /spawn/);

  out.length = 0;
  assert.equal(runTelemetryCli(['summary', '--json', '--tool', 'hc_agent', '--since', '7d'], opts), 0);
  const json = JSON.parse(out.join('\n')) as { summary: { calls: number; tools: Record<string, unknown> } };
  assert.equal(json.summary.calls, 1);
  assert.deepEqual(Object.keys(json.summary.tools), ['hc_agent']);

  out.length = 0;
  assert.equal(runTelemetryCli(['path'], { env: { PI_CODING_AGENT_DIR: dir.path }, stdout: opts.stdout, stderr: opts.stderr }), 0);
  assert.equal(out.join('\n'), join(dir.path, 'pi-hc', 'telemetry', 'events.jsonl'));
  out.length = 0;
  assert.equal(runTelemetryCli(['help'], opts), 0);
  assert.match(out.join('\n'), /OTLP\/JSONL/);
  assert.equal(runTelemetryCli(['summary', '--bad'], opts), 1);
  assert.match(err.join('\n'), /unknown option/);
  out.length = 0;
  assert.equal(runTelemetryCli(['summary'], { ...opts, filePath: join(dir.path, 'missing.jsonl') }), 0);
  assert.match(out.join('\n'), /no tool calls recorded yet/);
}));

test('telemetry: wrapping a tool records ok/error/isError outcomes with context and never changes results', withCleanup(async (cleanup) => {
  const env = cleanup.env();
  const dir = cleanup.tempDir('telemetry-wrap');
  env.set('PI_CODING_AGENT_DIR', dir.path);
  env.delete('PI_HC_TELEMETRY');
  const context: TelemetryContext = { sessionKind: 'child', depth: 1 };
  const calls: string[] = [];
  const def = instrumentToolDefinition({
    name: 'hc_agent',
    async execute(_id: string, params: unknown) {
      const args = params as { action?: string; fail?: boolean; isError?: boolean };
      calls.push('run');
      if (args.fail) throw new ToolError('failure');
      if (args.isError) return { content: [], isError: true, structuredContent: { error: 'policy_invalid' } };
      return { content: [{ type: 'text', text: 'ok' }], details: { action: 'ok' } };
    },
  }, context);
  const execute = def.execute as (...args: unknown[]) => Promise<unknown>;
  const ok = await execute('tc', { action: 'resume', harness: 'codefree-o' }, undefined);
  assert.deepEqual(ok, { content: [{ type: 'text', text: 'ok' }], details: { action: 'ok' } });
  await assert.rejects(execute('tc', { action: 'spawn', fail: true }, undefined), /failure/);
  const isError = await execute('tc', { action: 'spawn', isError: true }, undefined);
  assert.equal((isError as { isError: boolean }).isError, true);
  assert.equal(calls.length, 3);
  const spans = readTelemetrySpans();
  assert.equal(spans.length, 3);
  assert.deepEqual(spans.map((s) => [s.tool, s.action, s.outcome, s.errorType, s.sessionKind, s.depth, s.harness]), [
    ['hc_agent', 'resume', 'ok', null, 'child', 1, 'codefree-o'],
    ['hc_agent', 'spawn', 'error', 'tool_error', 'child', 1, 'pi'],
    ['hc_agent', 'spawn', 'error', 'policy_invalid', 'child', 1, 'pi'],
  ]);
  const raw = readFileSync(join(dir.path, 'pi-hc', 'telemetry', 'events.jsonl'), 'utf8');
  assert.equal(raw.includes('failure'), false, 'thrown error messages must not be recorded');
  assert.equal(raw.includes('"message"'), false, 'OTel status must not include arbitrary messages');
  // Disabling telemetry stops new records without affecting execution.
  env.set('PI_HC_TELEMETRY', 'off');
  await execute('tc', { action: 'list' }, undefined);
  assert.equal(readTelemetrySpans().length, 3);
}));

test('telemetry: index wires ask_user_question outcomes into local telemetry', withCleanup(async (cleanup) => {
  const env = cleanup.env();
  const dir = cleanup.tempDir('telemetry-index');
  env.set('PI_CODING_AGENT_DIR', dir.path);
  env.set('PI_HC_TELEMETRY', 'local');
  env.delete('HC_TERMINAL_ID');
  env.delete('HC_TERMINAL_SOCKET');
  env.delete('PI_HC_SUBAGENT');
  env.delete('PI_HC_DELEGATION');
  const pi = fakePi();
  await index(pi as never);
  const execute = pi.tools.get('ask_user_question')!.execute!;
  const result = await execute('tc', { question: 'Proceed?', options: [{ label: 'Yes' }, { label: 'No' }] }, undefined, undefined, {});
  assert.equal((result as { isError?: boolean }).isError, true);
  const spans = readTelemetrySpans();
  assert.equal(spans.length, 1);
  assert.equal(spans[0]!.tool, 'ask_user_question');
  assert.equal(spans[0]!.action, 'options');
  assert.equal(spans[0]!.outcome, 'error');
  assert.equal(spans[0]!.errorType, 'no_ui');
  assert.equal(spans[0]!.sessionKind, 'root');
  assert.equal(spans[0]!.depth, 0);
}));
