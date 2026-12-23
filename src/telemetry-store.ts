/**
 * Runtime adapter for local OpenTelemetry tracing: uses the official OpenTelemetry JS SDK
 * (`@opentelemetry/api`, `@opentelemetry/sdk-trace-base`, `@opentelemetry/resources`,
 * `@opentelemetry/semantic-conventions`) and serializes spans with the official OTLP/JSON
 * transformer (`@opentelemetry/otlp-transformer`). The custom exporter only appends the serialized
 * OTLP records locally, with 5 MiB rotation; no network/remote exporter is configured. Telemetry
 * failures are swallowed and never affect tool execution.
 */
import { Buffer } from 'node:buffer';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { dirname } from 'node:path';
import {
  SpanKind,
  SpanStatusCode,
  type Attributes,
  type Span,
  type Tracer,
} from '@opentelemetry/api';
import { ExportResultCode, type ExportResult } from '@opentelemetry/core';
import { JsonTraceSerializer } from '@opentelemetry/otlp-transformer';
import {
  defaultResource,
  resourceFromAttributes,
} from '@opentelemetry/resources';
import {
  AlwaysOnSampler,
  BasicTracerProvider,
  SimpleSpanProcessor,
  type ReadableSpan,
  type SpanExporter,
} from '@opentelemetry/sdk-trace-base';
import {
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
} from '@opentelemetry/semantic-conventions';
import {
  ATTR_HOST_ARCH,
  ATTR_OS_TYPE,
  HOST_ARCH_VALUE_AMD64,
  HOST_ARCH_VALUE_ARM32,
  HOST_ARCH_VALUE_ARM64,
  HOST_ARCH_VALUE_IA64,
  HOST_ARCH_VALUE_PPC32,
  HOST_ARCH_VALUE_PPC64,
  HOST_ARCH_VALUE_S390X,
  HOST_ARCH_VALUE_X86,
  OS_TYPE_VALUE_AIX,
  OS_TYPE_VALUE_DARWIN,
  OS_TYPE_VALUE_FREEBSD,
  OS_TYPE_VALUE_LINUX,
  OS_TYPE_VALUE_OPENBSD,
  OS_TYPE_VALUE_SOLARIS,
  OS_TYPE_VALUE_WINDOWS,
} from '@opentelemetry/semantic-conventions/incubating';
import { swallow } from './swallow.ts';
import {
  classifyToolError,
  parseTelemetryLine,
  sanitizeErrorType,
  telemetryEnabled,
  telemetryFilePath,
  telemetryPreviousPathFor,
  TELEMETRY_MAX_BYTES,
  TELEMETRY_SCOPE_NAME,
  TELEMETRY_SERVICE_NAME,
  toolActionFromParams,
  type TelemetryOutcome,
  type TelemetrySessionKind,
  type TelemetryToolInput,
  type TelemetryToolSpan,
} from './telemetry.ts';

export interface TelemetryContext {
  sessionKind: TelemetrySessionKind;
  depth: number | null;
}

export interface TelemetryWriteOptions {
  env?: NodeJS.ProcessEnv;
  filePath?: string;
  maxBytes?: number;
  version?: string;
  platform?: string;
  arch?: string;
}

let cachedVersion: string | null = null;

/** Package version used for OTel `service.version` / instrumentation scope version. */
export function telemetryPackageVersion(): string {
  if (cachedVersion !== null) return cachedVersion;
  try {
    const parsed: unknown = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const version = (parsed as { version?: unknown }).version;
      if (typeof version === 'string' && version.trim()) {
        cachedVersion = version.trim();
        return cachedVersion;
      }
    }
  } catch (error) {
    swallow('telemetry.packageVersion', error);
  }
  cachedVersion = 'unknown';
  return cachedVersion;
}

function normalizedOsType(platform: string): string {
  switch (platform) {
    case 'aix': return OS_TYPE_VALUE_AIX;
    case 'darwin': return OS_TYPE_VALUE_DARWIN;
    case 'freebsd': return OS_TYPE_VALUE_FREEBSD;
    case 'linux': return OS_TYPE_VALUE_LINUX;
    case 'openbsd': return OS_TYPE_VALUE_OPENBSD;
    case 'sunos': return OS_TYPE_VALUE_SOLARIS;
    case 'win32': return OS_TYPE_VALUE_WINDOWS;
    default: return platform;
  }
}

function normalizedHostArch(arch: string): string {
  switch (arch) {
    case 'x64': return HOST_ARCH_VALUE_AMD64;
    case 'arm64': return HOST_ARCH_VALUE_ARM64;
    case 'arm': return HOST_ARCH_VALUE_ARM32;
    case 'ia32': return HOST_ARCH_VALUE_X86;
    case 'ia64': return HOST_ARCH_VALUE_IA64;
    case 'ppc': return HOST_ARCH_VALUE_PPC32;
    case 'ppc64': return HOST_ARCH_VALUE_PPC64;
    case 's390x': return HOST_ARCH_VALUE_S390X;
    default: return arch;
  }
}

function rotateIfNeeded(filePath: string, maxBytes: number): void {
  try {
    const size = statSync(filePath).size;
    if (size < maxBytes) return;
    const previous = telemetryPreviousPathFor(filePath);
    if (existsSync(previous)) rmSync(previous, { force: true });
    renameSync(filePath, previous);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      swallow('telemetry.rotate', error);
    }
  }
}

/** Official OTel SpanExporter that appends OTLP/JSON lines locally. */
class LocalFileSpanExporter implements SpanExporter {
  private readonly filePath: string;
  private readonly maxBytes: number;
  lastSucceeded = true;

  constructor(options: { filePath: string; maxBytes: number }) {
    this.filePath = options.filePath;
    this.maxBytes = options.maxBytes;
  }

  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    try {
      const serialized = JsonTraceSerializer.serializeRequest(spans);
      if (!serialized) {
        this.lastSucceeded = false;
        resultCallback({ code: ExportResultCode.FAILED, error: new Error('OTLP JSON serialization returned no payload') });
        return;
      }
      const line = Buffer.from(serialized).toString('utf8');
      mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
      rotateIfNeeded(this.filePath, this.maxBytes);
      appendFileSync(this.filePath, `${line}\n`, { encoding: 'utf8', mode: 0o600 });
      this.lastSucceeded = true;
      resultCallback({ code: ExportResultCode.SUCCESS });
    } catch (error) {
      this.lastSucceeded = false;
      swallow('telemetry.export', error);
      resultCallback({
        code: ExportResultCode.FAILED,
        error: error instanceof Error ? error : new Error(String(error)),
      });
    }
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }
}

interface TracerEntry {
  tracer: Tracer;
  exporter: LocalFileSpanExporter;
}

const tracerCache = new Map<string, TracerEntry>();

function telemetryTracerEntry(opts: TelemetryWriteOptions = {}): TracerEntry {
  const env = opts.env ?? process.env;
  const filePath = opts.filePath ?? telemetryFilePath(env);
  const version = opts.version ?? telemetryPackageVersion();
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const maxBytes = opts.maxBytes ?? TELEMETRY_MAX_BYTES;
  const key = JSON.stringify([filePath, version, platform, arch, maxBytes]);
  const cached = tracerCache.get(key);
  if (cached) return cached;

  const exporter = new LocalFileSpanExporter({ filePath, maxBytes });
  const resource = defaultResource().merge(resourceFromAttributes({
    [ATTR_SERVICE_NAME]: TELEMETRY_SERVICE_NAME,
    [ATTR_SERVICE_VERSION]: version,
    [ATTR_OS_TYPE]: normalizedOsType(platform),
    [ATTR_HOST_ARCH]: normalizedHostArch(arch),
  }));
  const provider = new BasicTracerProvider({
    resource,
    sampler: new AlwaysOnSampler(),
    spanLimits: {
      attributeCountLimit: 128,
      attributeValueLengthLimit: Infinity,
      eventCountLimit: 0,
      linkCountLimit: 0,
      attributePerEventCountLimit: 0,
      attributePerLinkCountLimit: 0,
    },
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  const tracer = provider.getTracer(TELEMETRY_SCOPE_NAME, version);
  const entry = { tracer, exporter };
  tracerCache.set(key, entry);
  return entry;
}

interface SpanBase {
  tool: string;
  action: string;
  sessionKind: string;
  depth?: number | null;
  harness?: string | null;
}

function baseSpanAttributes(base: SpanBase): Attributes {
  const attrs: Attributes = {
    'pi_hc.tool.name': base.tool,
    'pi_hc.tool.action': base.action,
    'pi_hc.session.kind': base.sessionKind,
  };
  if (typeof base.depth === 'number' && Number.isFinite(base.depth)) {
    attrs['pi_hc.depth'] = Math.trunc(base.depth);
  }
  if (base.harness) attrs['pi_hc.harness'] = base.harness;
  return attrs;
}

function outcomeSpanAttributes(outcome: TelemetryOutcome, errorType: string | null): Attributes {
  const attrs: Attributes = { 'pi_hc.outcome': outcome };
  if (outcome === 'error' && errorType) {
    attrs['error.type'] = sanitizeErrorType(errorType);
  }
  return attrs;
}

function finishSpan(span: Span, outcome: TelemetryOutcome, errorType: string | null): void {
  try {
    // Only the bounded error.type attribute is recorded; never copy error messages or payloads.
    span.setAttributes(outcomeSpanAttributes(outcome, errorType));
    span.setStatus({ code: outcome === 'error' ? SpanStatusCode.ERROR : SpanStatusCode.OK });
  } catch (error) {
    swallow('telemetry.spanAttributes', error);
  }
}

/** Record one tool span with the official OTel SDK; returns false when disabled or on best-effort failure. */
export function appendToolTelemetry(
  input: TelemetryToolInput,
  opts: TelemetryWriteOptions = {},
): boolean {
  const env = opts.env ?? process.env;
  if (!telemetryEnabled(env)) return false;
  try {
    const entry = telemetryTracerEntry({ ...opts, env });
    const tracer = entry.tracer;
    const startedAtMs = Number.isFinite(input.startedAtMs)
      ? Math.max(0, Math.round(input.startedAtMs))
      : Date.now();
    const durationMs = Number.isFinite(input.durationMs)
      ? Math.max(0, input.durationMs)
      : 0;
    const span = tracer.startSpan(`pi_hc.tool.${input.tool}`, {
      kind: SpanKind.INTERNAL,
      startTime: startedAtMs,
      attributes: baseSpanAttributes({
        tool: input.tool,
        action: input.action,
        sessionKind: input.sessionKind,
        depth: input.depth,
        harness: input.harness,
      }),
    });
    finishSpan(span, input.outcome, input.errorType ?? null);
    span.end(startedAtMs + durationMs);
    return entry.exporter.lastSucceeded;
  } catch (error) {
    swallow('telemetry.append', error);
    return false;
  }
}

function readLines(path: string): string[] {
  try {
    return readFileSync(path, 'utf8').split(/\r?\n/);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      swallow('telemetry.read', error);
    }
    return [];
  }
}

/** Read previous+current local telemetry lines as compact spans (malformed lines are ignored). */
export function readTelemetrySpans(opts: { env?: NodeJS.ProcessEnv; filePath?: string } = {}): TelemetryToolSpan[] {
  const env = opts.env ?? process.env;
  const filePath = opts.filePath ?? telemetryFilePath(env);
  const spans: TelemetryToolSpan[] = [];
  for (const line of [...readLines(telemetryPreviousPathFor(filePath)), ...readLines(filePath)]) {
    if (!line.trim()) continue;
    const span = parseTelemetryLine(line);
    if (span) spans.push(span);
  }
  return spans;
}

type ToolExecute = (...args: unknown[]) => unknown;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Wrap a Pi tool definition's `execute` with OpenTelemetry spans. Tool results/errors are passed
 * through unchanged; telemetry recording is best-effort and never alters the result.
 */
export function instrumentToolDefinition<T extends Record<string, unknown> & { name: string }>(
  def: T,
  context: TelemetryContext | undefined,
): T {
  if (!context || typeof def.execute !== 'function') return def;
  const original = def.execute as ToolExecute;
  const instrumented = async (...args: unknown[]): Promise<unknown> => {
    const params = isRecord(args[1]) ? args[1] : {};
    const signal = args[2] instanceof AbortSignal ? args[2] : undefined;
    const { action, harness } = toolActionFromParams(def.name, params);
    let span: Span | null = null;
    if (telemetryEnabled()) {
      try {
        span = telemetryTracerEntry().tracer.startSpan(`pi_hc.tool.${def.name}`, {
          kind: SpanKind.INTERNAL,
          attributes: baseSpanAttributes({
            tool: def.name,
            action,
            sessionKind: context.sessionKind,
            depth: context.depth,
            harness,
          }),
        });
      } catch (error) {
        swallow('telemetry.start', error);
      }
    }
    let outcome: TelemetryOutcome = 'ok';
    let errorType: string | null = null;
    try {
      const result = await original(...args);
      if (isRecord(result) && result.isError === true) {
        outcome = 'error';
        const structured = isRecord(result.structuredContent) ? result.structuredContent : null;
        errorType = typeof structured?.error === 'string' && structured.error
          ? sanitizeErrorType(structured.error)
          : 'tool_error';
      }
      return result;
    } catch (error) {
      outcome = 'error';
      errorType = signal?.aborted ? 'aborted' : classifyToolError(error);
      throw error;
    } finally {
      if (span) {
        finishSpan(span, outcome, errorType);
        try {
          span.end();
        } catch (error) {
          swallow('telemetry.end', error);
        }
      }
    }
  };
  return { ...def, execute: instrumented };
}
