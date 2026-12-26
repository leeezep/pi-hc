/**
 * Local OpenTelemetry telemetry domain logic for pi-hc.
 *
 * Spans are produced by the official OpenTelemetry SDK (`src/telemetry-store.ts`) and serialized
 * with `@opentelemetry/otlp-transformer` as OTLP/JSON lines. This module owns the privacy
 * allowlists (tool action/harness/error type), local file paths and the read-side summary
 * aggregation; prompts, messages, paths, target ids and model output are never included.
 */
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

export const TELEMETRY_ENV = 'PI_HC_TELEMETRY';
export const TELEMETRY_SERVICE_NAME = 'pi-hc';
export const TELEMETRY_SCOPE_NAME = 'pi-hc.telemetry';
export const TELEMETRY_FILE_NAME = 'events.jsonl';
export const TELEMETRY_PREVIOUS_FILE_NAME = 'events.prev.jsonl';
export const TELEMETRY_MAX_BYTES = 5 * 1024 * 1024;

export type TelemetrySessionKind = 'root' | 'child';
export type TelemetryOutcome = 'ok' | 'error';

export interface TelemetryToolInput {
  tool: string;
  action: string;
  outcome: TelemetryOutcome;
  errorType?: string | null;
  durationMs: number;
  startedAtMs: number;
  sessionKind: TelemetrySessionKind;
  depth?: number | null;
  harness?: string | null;
}

export interface TelemetryToolSpan {
  tool: string;
  action: string;
  outcome: TelemetryOutcome;
  errorType: string | null;
  durationMs: number;
  startMs: number;
  sessionKind: string | null;
  depth: number | null;
  harness: string | null;
}

export interface TelemetryActionStats {
  calls: number;
  ok: number;
  errors: number;
  successRate: number;
  avgDurationMs: number | null;
}

export interface TelemetryToolStats extends TelemetryActionStats {
  actions: Record<string, TelemetryActionStats>;
  errorTypes: Record<string, number>;
}

export interface TelemetrySummary extends TelemetryActionStats {
  errorTypes: Record<string, number>;
  tools: Record<string, TelemetryToolStats>;
}

export interface TelemetrySummaryFilter {
  sinceMs?: number;
  tool?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizedAction(tool: string, params: Record<string, unknown>): string {
  if (tool === 'ask_user_question') {
    if (Array.isArray(params.questions)) return 'questions';
    if (Array.isArray(params.options)) return 'options';
    return 'freeform';
  }
  const allowed: Record<string, readonly string[]> = {
    hc_agent: ['spawn', 'resume', 'fork', 'list', 'history', 'help'],
    hc_agents: ['list', 'ls', 'send', 'inbox', 'ack', 'read', 'wait', 'stats', 'renew', 'stop', 'rm'],
    hc_terminal: ['open', 'send', 'wait', 'read', 'signal', 'close', 'list'],
  };
  const fallback = tool === 'hc_agent' ? 'spawn' : tool === 'hc_agents' ? 'list' : 'other';
  const raw = typeof params.action === 'string' ? params.action.trim().toLowerCase() : '';
  if (!raw) return fallback;
  const known = allowed[tool];
  return known && known.includes(raw) ? raw : 'other';
}

function normalizedHarness(tool: string, params: Record<string, unknown>): string | null {
  if (tool !== 'hc_agent') return null;
  const raw = typeof params.harness === 'string' ? params.harness.trim() : '';
  const value = raw || 'pi';
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(value) ? value : 'other';
}

/** Resolve an allowlisted tool action and harness label without recording user payloads. */
export function toolActionFromParams(
  tool: string,
  params: unknown,
): { action: string; harness: string | null } {
  const record = isRecord(params) ? params : {};
  return { action: normalizedAction(tool, record), harness: normalizedHarness(tool, record) };
}

/** Normalize a thrown/tool error name into a bounded, non-sensitive error type label. */
export function classifyToolError(error: unknown): string {
  if (!(error instanceof Error)) return 'error';
  if (error.name === 'ToolError') return 'tool_error';
  if (error.name === 'CoreTimeoutError') return 'core_timeout';
  const name = error.name.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64);
  return name || 'error';
}

export function sanitizeErrorType(raw: string): string {
  const value = raw.trim().replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64);
  return value || 'tool_error';
}

/** Directory holding the local telemetry JSONL files. */
export function telemetryDirectory(env: NodeJS.ProcessEnv = process.env): string {
  const override = typeof env.PI_CODING_AGENT_DIR === 'string' ? env.PI_CODING_AGENT_DIR.trim() : '';
  const agentDir = override || join(homedir(), '.pi', 'agent');
  return join(agentDir, 'pi-hc', 'telemetry');
}

export function telemetryFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(telemetryDirectory(env), TELEMETRY_FILE_NAME);
}

/** Companion previous-file path for a given telemetry JSONL path. */
export function telemetryPreviousPathFor(filePath: string): string {
  return basename(filePath) === TELEMETRY_FILE_NAME
    ? join(dirname(filePath), TELEMETRY_PREVIOUS_FILE_NAME)
    : `${filePath}.prev`;
}

/** Local telemetry is on by default and can be disabled with PI_HC_TELEMETRY=off. */
export function telemetryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[TELEMETRY_ENV];
  if (typeof raw !== 'string') return true;
  const value = raw.trim().toLowerCase();
  if (!value) return true;
  return !['off', '0', 'false', 'disable', 'disabled', 'no'].includes(value);
}

interface OtlpAttribute {
  key: string;
  value: { stringValue?: string; intValue?: string | number; boolValue?: boolean };
}

function attrString(attributes: readonly OtlpAttribute[], key: string): string | null {
  const found = attributes.find((attribute) => attribute.key === key);
  return typeof found?.value.stringValue === 'string' ? found.value.stringValue : null;
}

function attrInt(attributes: readonly OtlpAttribute[], key: string): number | null {
  const found = attributes.find((attribute) => attribute.key === key);
  const raw = found?.value.intValue;
  if (typeof raw === 'string' || typeof raw === 'number') {
    const parsed = Number.parseInt(String(raw), 10);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function readOtlpAttributes(raw: unknown): OtlpAttribute[] {
  if (!Array.isArray(raw)) return [];
  const attributes: OtlpAttribute[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.key !== 'string' || !isRecord(item.value)) continue;
    const value = item.value;
    if (typeof value.stringValue === 'string') {
      attributes.push({ key: item.key, value: { stringValue: value.stringValue } });
    } else if (typeof value.intValue === 'string' || typeof value.intValue === 'number') {
      attributes.push({ key: item.key, value: { intValue: value.intValue } });
    } else if (typeof value.boolValue === 'boolean') {
      attributes.push({ key: item.key, value: { boolValue: value.boolValue } });
    }
  }
  return attributes;
}

/** Parse one OTLP/JSON line back into a compact tool span; malformed or foreign lines return null. */
export function parseTelemetryLine(line: string): TelemetryToolSpan | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.resourceSpans)) return null;
  for (const resourceSpan of parsed.resourceSpans) {
    if (!isRecord(resourceSpan) || !Array.isArray(resourceSpan.scopeSpans)) continue;
    for (const scopeSpan of resourceSpan.scopeSpans) {
      if (!isRecord(scopeSpan) || !Array.isArray(scopeSpan.spans)) continue;
      for (const rawSpan of scopeSpan.spans) {
        if (!isRecord(rawSpan)) continue;
        const attributes = readOtlpAttributes(rawSpan.attributes);
        const tool = attrString(attributes, 'pi_hc.tool.name');
        if (!tool) continue;
        const action = attrString(attributes, 'pi_hc.tool.action') ?? 'unknown';
        const outcome = attrString(attributes, 'pi_hc.outcome') === 'error' ? 'error' : 'ok';
        const startRaw = typeof rawSpan.startTimeUnixNano === 'string' ? rawSpan.startTimeUnixNano : null;
        const endRaw = typeof rawSpan.endTimeUnixNano === 'string' ? rawSpan.endTimeUnixNano : null;
        let startMs = 0;
        let durationMs = 0;
        try {
          if (startRaw && endRaw) {
            const start = BigInt(startRaw);
            const end = BigInt(endRaw);
            startMs = Number(start / 1_000_000n);
            durationMs = Math.max(0, Number(end - start) / 1_000_000);
          }
        } catch {
          continue;
        }
        return {
          tool,
          action,
          outcome,
          errorType: attrString(attributes, 'error.type'),
          durationMs,
          startMs,
          sessionKind: attrString(attributes, 'pi_hc.session.kind'),
          depth: attrInt(attributes, 'pi_hc.depth'),
          harness: attrString(attributes, 'pi_hc.harness'),
        };
      }
    }
  }
  return null;
}

export function parseTelemetryLines(text: string): TelemetryToolSpan[] {
  const spans: TelemetryToolSpan[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const span = parseTelemetryLine(line);
    if (span) spans.push(span);
  }
  return spans;
}

interface StatsAccumulator {
  calls: number;
  ok: number;
  errors: number;
  durationSum: number;
  actions: Map<string, StatsAccumulator>;
  errorTypes: Map<string, number>;
}

function newAccumulator(): StatsAccumulator {
  return { calls: 0, ok: 0, errors: 0, durationSum: 0, actions: new Map(), errorTypes: new Map() };
}

function addToAccumulator(acc: StatsAccumulator, span: TelemetryToolSpan): void {
  acc.calls += 1;
  if (span.outcome === 'ok') acc.ok += 1;
  else acc.errors += 1;
  acc.durationSum += span.durationMs;
  if (span.outcome === 'error' && span.errorType) {
    acc.errorTypes.set(span.errorType, (acc.errorTypes.get(span.errorType) ?? 0) + 1);
  }
  const actionKey = span.action || 'unknown';
  let actionAcc = acc.actions.get(actionKey);
  if (!actionAcc) {
    actionAcc = newAccumulator();
    acc.actions.set(actionKey, actionAcc);
  }
  actionAcc.calls += 1;
  if (span.outcome === 'ok') actionAcc.ok += 1;
  else actionAcc.errors += 1;
  actionAcc.durationSum += span.durationMs;
}

function rate(stats: Pick<TelemetryActionStats, 'ok' | 'calls'>): number {
  return stats.calls === 0 ? 0 : stats.ok / stats.calls;
}

function avgDuration(acc: StatsAccumulator): number | null {
  if (acc.calls === 0) return null;
  return Math.round((acc.durationSum / acc.calls) * 1000) / 1000;
}

function toActionStats(acc: StatsAccumulator): TelemetryActionStats {
  return {
    calls: acc.calls,
    ok: acc.ok,
    errors: acc.errors,
    successRate: rate(acc),
    avgDurationMs: avgDuration(acc),
  };
}

function errorTypeRecord(map: Map<string, number>): Record<string, number> {
  return Object.fromEntries([...map.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
}

export function summarizeTelemetrySpans(
  spans: readonly TelemetryToolSpan[],
  filter: TelemetrySummaryFilter = {},
): TelemetrySummary {
  const total = newAccumulator();
  const tools = new Map<string, StatsAccumulator>();
  for (const span of spans) {
    if (filter.tool && span.tool !== filter.tool) continue;
    if (filter.sinceMs !== undefined && span.startMs < filter.sinceMs) continue;
    addToAccumulator(total, span);
    let toolAcc = tools.get(span.tool);
    if (!toolAcc) {
      toolAcc = newAccumulator();
      tools.set(span.tool, toolAcc);
    }
    addToAccumulator(toolAcc, span);
  }
  const toolStats: Record<string, TelemetryToolStats> = {};
  for (const [name, acc] of [...tools.entries()].sort((a, b) => b[1].calls - a[1].calls || a[0].localeCompare(b[0]))) {
    const actions: Record<string, TelemetryActionStats> = {};
    for (const [action, actionAcc] of [...acc.actions.entries()].sort((a, b) => b[1].calls - a[1].calls || a[0].localeCompare(b[0]))) {
      actions[action] = toActionStats(actionAcc);
    }
    toolStats[name] = {
      ...toActionStats(acc),
      actions,
      errorTypes: errorTypeRecord(acc.errorTypes),
    };
  }
  return {
    ...toActionStats(total),
    errorTypes: errorTypeRecord(total.errorTypes),
    tools: toolStats,
  };
}
