/**
 * Local telemetry CLI for `bin/pi-hc-telemetry.mjs`: summarize OTLP/JSONL tool spans, print the
 * telemetry path, and filter by time or tool. No network or remote upload occurs here.
 */
import {
  readTelemetrySpans,
} from './telemetry-store.ts';
import {
  summarizeTelemetrySpans,
  telemetryFilePath,
  type TelemetrySummary,
  type TelemetryToolStats,
} from './telemetry.ts';

export interface TelemetryCliOptions {
  env?: NodeJS.ProcessEnv;
  filePath?: string;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  now?: number;
}

interface SummaryArgs {
  json: boolean;
  sinceMs?: number;
  tool?: string;
}

function parseDuration(raw: string, nowMs: number): { ok: true; sinceMs: number } | { ok: false; error: string } {
  const trimmed = raw.trim();
  const match = /^(\d+)([smhd])$/i.exec(trimmed);
  if (match) {
    const amount = Number.parseInt(match[1]!, 10);
    const unit = match[2]!.toLowerCase();
    const factor = unit === 's' ? 1000
      : unit === 'm' ? 60_000
        : unit === 'h' ? 3_600_000
          : 86_400_000;
    return { ok: true, sinceMs: nowMs - amount * factor };
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isNaN(parsed)) return { ok: true, sinceMs: parsed };
  return { ok: false, error: `invalid --since value "${raw}"; use e.g. 7d, 24h, 30m or an ISO date` };
}

function parseSummaryArgs(tokens: readonly string[], nowMs: number): { ok: true; args: SummaryArgs } | { ok: false; error: string } {
  const args: SummaryArgs = { json: false };
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token === '--json') {
      args.json = true;
      continue;
    }
    if (token === '--since' || token.startsWith('--since=')) {
      const value = token === '--since' ? tokens[++index] : token.slice('--since='.length);
      if (value === undefined || value.trim() === '') return { ok: false, error: '--since requires a duration or date' };
      const parsed = parseDuration(value, nowMs);
      if (!parsed.ok) return parsed;
      args.sinceMs = parsed.sinceMs;
      continue;
    }
    if (token === '--tool' || token.startsWith('--tool=')) {
      const value = token === '--tool' ? tokens[++index] : token.slice('--tool='.length);
      if (value === undefined || value.trim() === '') return { ok: false, error: '--tool requires a tool name' };
      args.tool = value.trim();
      continue;
    }
    return { ok: false, error: `unknown option "${token}"; run help for usage` };
  }
  return { ok: true, args };
}

function formatPercent(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

function formatMs(value: number | null): string {
  if (value === null) return '-';
  return Math.abs(value) >= 1000 ? `${(value / 1000).toFixed(2)}s` : `${value.toFixed(1)}ms`;
}

function formatErrors(errorTypes: Record<string, number>): string {
  const entries = Object.entries(errorTypes);
  return entries.length === 0 ? '-' : entries.map(([type, count]) => `${type}=${count}`).join(', ');
}

function pad(text: string, width: number): string {
  return text.length >= width ? text : `${text}${' '.repeat(width - text.length)}`;
}

function formatHeader(stats: Omit<TelemetryToolStats, 'actions' | 'errorTypes'>, label: string, indent = ''): string {
  return `${indent}${pad(label, 18)} ${String(stats.calls).padStart(6)} ${String(stats.ok).padStart(6)} ${String(stats.errors).padStart(6)} ${formatPercent(stats.successRate).padStart(8)} ${formatMs(stats.avgDurationMs).padStart(8)}`;
}

function formatSummaryText(summary: TelemetrySummary, filePath: string): string {
  const lines: string[] = [
    'pi-hc local telemetry (OTLP/JSON lines; local only)',
    `file: ${filePath}`,
  ];
  if (summary.calls === 0) {
    lines.push('no tool calls recorded yet');
    return lines.join('\n');
  }
  lines.push(
    `tool calls: ${summary.calls}  ok: ${summary.ok}  errors: ${summary.errors}  success: ${formatPercent(summary.successRate)}  avg: ${formatMs(summary.avgDurationMs)}  errors: ${formatErrors(summary.errorTypes)}`,
  );
  lines.push('');
  lines.push(`${pad('tool', 18)} ${pad('calls', 6)} ${pad('ok', 6)} ${pad('errors', 6)} ${pad('success', 8)} ${pad('avg', 8)}`);
  for (const [tool, stats] of Object.entries(summary.tools)) {
    lines.push(formatHeader(stats, tool));
    for (const [action, actionStats] of Object.entries(stats.actions)) {
      lines.push(formatHeader(actionStats, action, '  '));
    }
    if (Object.keys(stats.errorTypes).length > 0) {
      lines.push(`    error types: ${formatErrors(stats.errorTypes)}`);
    }
  }
  return lines.join('\n');
}

export function telemetryHelpText(): string {
  return [
    'pi-hc 本地遥测（OTLP/JSONL，只写本地文件，不联网）',
    '',
    '用法:',
    '  pi-hc-telemetry [summary] [--json] [--since 7d|24h|2026-12-01] [--tool <name>]',
    '  pi-hc-telemetry path',
    '  pi-hc-telemetry help',
    '',
    'summary 汇总工具调用次数、成功/失败次数、成功率、平均耗时以及按 action 的明细。',
    '默认读取 <agentDir>/pi-hc/telemetry/events.jsonl（并合并 events.prev.jsonl 轮转文件）。',
    '设置 PI_HC_TELEMETRY=off 可关闭本地采集。',
  ].join('\n');
}

export function runTelemetryCli(argv: readonly string[], opts: TelemetryCliOptions = {}): number {
  const out = opts.stdout ?? ((text: string) => process.stdout.write(`${text}\n`));
  const err = opts.stderr ?? ((text: string) => process.stderr.write(`${text}\n`));
  const env = opts.env ?? process.env;
  const nowMs = opts.now ?? Date.now();
  const filePath = opts.filePath ?? telemetryFilePath(env);
  const head = (argv[0] ?? 'summary').toLowerCase();
  if (head === 'help' || head === '-h' || head === '--help') {
    out(telemetryHelpText());
    return 0;
  }
  if (head === 'path') {
    if (argv.length > 1) {
      err('pi-hc-telemetry: path takes no arguments');
      return 1;
    }
    out(filePath);
    return 0;
  }
  if (head !== 'summary' && head !== 'stats') {
    err(`pi-hc-telemetry: unknown command "${argv[0]}"; run help for usage`);
    return 1;
  }
  const parsed = parseSummaryArgs(argv.slice(1), nowMs);
  if (!parsed.ok) {
    err(`pi-hc-telemetry: ${parsed.error}`);
    return 1;
  }
  const spans = readTelemetrySpans({ env, filePath });
  const summary = summarizeTelemetrySpans(spans, {
    ...(parsed.args.sinceMs !== undefined ? { sinceMs: parsed.args.sinceMs } : {}),
    ...(parsed.args.tool !== undefined ? { tool: parsed.args.tool } : {}),
  });
  if (parsed.args.json) {
    out(JSON.stringify({
      file: filePath,
      generatedAt: new Date(nowMs).toISOString(),
      ...(parsed.args.tool ? { tool: parsed.args.tool } : {}),
      ...(parsed.args.sinceMs !== undefined ? { since: new Date(parsed.args.sinceMs).toISOString() } : {}),
      summary,
    }, null, 2));
    return 0;
  }
  out(formatSummaryText(summary, filePath));
  return 0;
}
