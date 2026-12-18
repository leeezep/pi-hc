/**
 * Session-derived metrics for the TUI agent widget: elapsed time, conversation turns, tool-call
 * steps, cumulative token totals, latest cache-hit rate, context usage and model — formatted like
 * Pi's main footer. Session JSONL is scanned incrementally through core `file.read` offset/limit chunks
 * (never a whole-file request), following the latest branch by walking parentId from the newest
 * entry. Own counters (turns, steps, tokens, cost, per-model usage) exclude inherited entries
 * copied by `fork` (timestamp before the child session header) and mirrored `kind: "subagent"`
 * ledger entries; context occupancy still projects the full branch so fork context stays accurate.
 */
import type { CoreClientLike, FileReadResult } from './core-client.ts';

export interface AgentTokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface ModelUsageCost {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}

/** Cumulative usage attributed to one provider/model inside a session, ready for `pi.appendUsage`. */
export interface ModelUsageTotal {
  provider: string;
  model: string;
  usage: AgentTokenUsage & {
    totalTokens: number;
    cost: ModelUsageCost;
  };
}

export interface AgentMetrics {
  createdAtMs: number | null;
  turns: number;
  steps: number;
  model: string | null;
  contextWindow: number | null;
  contextTokens: number | null;
  contextPercent: number | null;
  /** This session's own billed tokens; `kind: "subagent"` usage entries mirrored from children are excluded. */
  usage: AgentTokenUsage;
  cacheHitRate: number | null;
  cost?: number | null;
  /** Own usage per provider/model (see `usage`); populated by `SessionMetricsReader` and `baseAgentMetrics`. */
  usageByModel?: ModelUsageTotal[];
}

export interface MetricsTarget {
  sessionFile: string | null;
  sessionId: string | null;
  createdMs: number | null;
  turn: number;
  /** Per-child context window override (tokens) from the terminal label. */
  contextWindow?: number | null;
}

interface NormalizedUsage extends AgentTokenUsage {
  totalTokens: number;
  cost: number | null;
  costParts: ModelUsageCost | null;
}

interface RawEntry {
  type?: unknown;
  id?: unknown;
  parentId?: unknown;
  timestamp?: unknown;
  provider?: unknown;
  modelId?: unknown;
  usage?: unknown;
  kind?: unknown;
  model?: unknown;
  content?: unknown;
  summary?: unknown;
  message?: unknown;
}

interface MetricEntry {
  id: string;
  parentId: string | null;
  type: string | null;
  role: string | null;
  stopReason: string | null;
  provider: string | null;
  modelId: string | null;
  usage: NormalizedUsage | null;
  estimatedTokens: number;
}

interface SessionState {
  linesScanned: number;
  headerCreatedMs: number | null;
  /** The header carries `parentSession`: entries stamped before the header are inherited history. */
  isFork: boolean;
  entries: Map<string, MetricEntry>;
  leafId: string | null;
  usage: AgentTokenUsage;
  cost: number;
  hasCost: boolean;
  turns: number;
  steps: number;
  cacheHitRate: number | null;
  usageByModel: Map<string, ModelUsageTotal>;
  currentProvider: string | null;
  currentModel: string | null;
}

export interface SessionMetricsReaderOptions {
  chunkLines?: number;
  maxChunksPerRead?: number;
  resolveContextWindow?: (provider: string, modelId: string) => number | null;
}

const DEFAULT_CHUNK_LINES = 400;
const DEFAULT_MAX_CHUNKS_PER_READ = 8;
const EMPTY_USAGE: AgentTokenUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function stringOf(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

function finiteCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function normalizeUsage(raw: unknown): NormalizedUsage | null {
  const record = asRecord(raw);
  if (!record) return null;
  const input = finiteCount(record.input);
  const output = finiteCount(record.output);
  const cacheRead = finiteCount(record.cacheRead);
  const cacheWrite = finiteCount(record.cacheWrite);
  const totalTokens = finiteCount(record.totalTokens) || input + output + cacheRead + cacheWrite;
  if (totalTokens === 0) return null;
  const rawCost = asRecord(record.cost);
  const rawTotal = rawCost?.total;
  const cost = typeof rawTotal === 'number' && Number.isFinite(rawTotal) && rawTotal >= 0 ? rawTotal : null;
  let costParts: ModelUsageCost | null = null;
  if (rawCost) {
    const part = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0);
    const inputCost = part(rawCost.input);
    const outputCost = part(rawCost.output);
    const cacheReadCost = part(rawCost.cacheRead);
    const cacheWriteCost = part(rawCost.cacheWrite);
    costParts = {
      input: inputCost,
      output: outputCost,
      cacheRead: cacheReadCost,
      cacheWrite: cacheWriteCost,
      total: cost ?? inputCost + outputCost + cacheReadCost + cacheWriteCost,
    };
  }
  return { input, output, cacheRead, cacheWrite, totalTokens, cost, costParts };
}

/** Excludes `kind: "subagent"` usage entries: children's own usage is mirrored by the parent ledger separately. */
function isOwnBilledUsage(type: string | null, raw: RawEntry): boolean {
  return !(type === 'usage' && raw.kind === 'subagent');
}

function addUsage(state: SessionState, usage: NormalizedUsage, provider: string | null, model: string | null): void {
  state.usage.input += usage.input;
  state.usage.output += usage.output;
  state.usage.cacheRead += usage.cacheRead;
  state.usage.cacheWrite += usage.cacheWrite;
  if (usage.cost !== null) {
    state.cost += usage.cost;
    state.hasCost = true;
  }
  if (!provider || !model) return;
  const key = `${provider}\u0000${model}`;
  let total = state.usageByModel.get(key);
  if (!total) {
    total = {
      provider,
      model,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    state.usageByModel.set(key, total);
  }
  total.usage.input += usage.input;
  total.usage.output += usage.output;
  total.usage.cacheRead += usage.cacheRead;
  total.usage.cacheWrite += usage.cacheWrite;
  total.usage.totalTokens += usage.totalTokens;
  if (usage.costParts) {
    total.usage.cost.input += usage.costParts.input;
    total.usage.cost.output += usage.costParts.output;
    total.usage.cost.cacheRead += usage.costParts.cacheRead;
    total.usage.cost.cacheWrite += usage.costParts.cacheWrite;
    total.usage.cost.total += usage.costParts.total;
  }
}

function usageTotal(usage: NormalizedUsage): number {
  return usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}

function jsonLength(value: unknown): number {
  try {
    const text = JSON.stringify(value);
    return typeof text === 'string' ? text.length : 0;
  } catch {
    return 0;
  }
}

function contentChars(content: unknown): number {
  if (typeof content === 'string') return content.length;
  if (!Array.isArray(content)) return 0;
  let chars = 0;
  for (const raw of content) {
    const block = asRecord(raw);
    if (!block) continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      chars += block.text.length;
    } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
      chars += block.thinking.length;
    } else if (block.type === 'toolCall') {
      chars += typeof block.name === 'string' ? block.name.length : 0;
      chars += jsonLength(block.arguments);
    } else if (block.type === 'image') {
      chars += 4_800;
    }
  }
  return chars;
}

/** Mirrors Pi's chars/4 context estimate for trailing messages and pre-usage sessions. */
function countToolCalls(message: Record<string, unknown> | null): number {
  const content = message?.content;
  if (!Array.isArray(content)) return 0;
  let count = 0;
  for (const raw of content) {
    const block = asRecord(raw);
    if (block?.type === 'toolCall') count += 1;
  }
  return count;
}

function estimateEntryTokens(raw: RawEntry): number {
  if (raw.type === 'message') {
    const message = asRecord(raw.message);
    if (!message) return 0;
    if (message.role === 'system') {
      let chars = contentChars(message.content);
      const sections = asRecord(message.sections);
      if (sections) {
        for (const value of Object.values(sections)) {
          if (typeof value === 'string') chars += value.length;
        }
      }
      if (message.toolsAdded) chars += jsonLength(message.toolsAdded);
      return Math.ceil(chars / 4);
    }
    return Math.ceil(contentChars(message.content) / 4);
  }
  if (raw.type === 'custom_message') {
    return Math.ceil(contentChars(raw.content) / 4);
  }
  if ((raw.type === 'branch_summary' || raw.type === 'compaction') && typeof raw.summary === 'string') {
    return Math.ceil(raw.summary.length / 4);
  }
  return 0;
}

function createState(): SessionState {
  return {
    linesScanned: 0,
    headerCreatedMs: null,
    isFork: false,
    entries: new Map(),
    leafId: null,
    usage: { ...EMPTY_USAGE },
    cost: 0,
    hasCost: false,
    turns: 0,
    steps: 0,
    cacheHitRate: null,
    usageByModel: new Map(),
    currentProvider: null,
    currentModel: null,
  };
}

function resetState(state: SessionState): void {
  state.linesScanned = 0;
  state.headerCreatedMs = null;
  state.isFork = false;
  state.entries.clear();
  state.leafId = null;
  state.usage = { ...EMPTY_USAGE };
  state.cost = 0;
  state.hasCost = false;
  state.turns = 0;
  state.steps = 0;
  state.cacheHitRate = null;
  state.usageByModel.clear();
  state.currentProvider = null;
  state.currentModel = null;
}

function applyEntry(state: SessionState, raw: RawEntry): void {
  const type = stringOf(raw.type);
  const message = asRecord(raw.message);
  const role = stringOf(message?.role);
  const entryUsage = normalizeUsage(raw.usage);
  const messageUsage = normalizeUsage(message?.usage);
  // Fork copies source entries verbatim but stamps them before the new header; they belong to
  // the ancestor's own accounting, never to this child's own usage/turns/steps.
  const timestampMs = parseTimestamp(raw.timestamp);
  const inherited = state.isFork && state.headerCreatedMs !== null
    && (timestampMs === null || timestampMs < state.headerCreatedMs);
  const ownBilled = !inherited && isOwnBilledUsage(type, raw);

  if (type === 'model_change') {
    const changedProvider = stringOf(raw.provider);
    const changedModel = stringOf(raw.modelId);
    if (changedProvider) state.currentProvider = changedProvider;
    if (changedModel) state.currentModel = changedModel;
  }

  if (ownBilled && (type === 'usage' || type === 'compaction' || type === 'branch_summary')) {
    if (entryUsage) {
      const provider = stringOf(raw.provider) ?? state.currentProvider;
      const model = stringOf(raw.model) ?? stringOf(raw.modelId) ?? state.currentModel;
      addUsage(state, entryUsage, provider, model);
    }
  }
  if (type === 'message') {
    if (role === 'user' && !inherited) state.turns += 1;
    if (role === 'assistant') {
      const provider = stringOf(message?.provider) ?? stringOf(raw.provider);
      const model = stringOf(message?.model) ?? stringOf(raw.modelId);
      if (provider) state.currentProvider = provider;
      if (model) state.currentModel = model;
      if (!inherited) {
        state.steps += countToolCalls(message);
        const usage = messageUsage ?? entryUsage;
        if (usage) {
          addUsage(state, usage, provider ?? state.currentProvider, model ?? state.currentModel);
          const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
          state.cacheHitRate = prompt > 0 ? (usage.cacheRead / prompt) * 100 : null;
        }
      }
    } else if (role === 'toolResult') {
      const usage = messageUsage ?? entryUsage;
      if (usage && !inherited) {
        addUsage(
          state,
          usage,
          stringOf(message?.provider) ?? stringOf(raw.provider) ?? state.currentProvider,
          stringOf(message?.model) ?? stringOf(raw.modelId) ?? state.currentModel,
        );
      }
    }
  }

  const id = stringOf(raw.id);
  if (!id) return;
  const isModelChange = type === 'model_change';
  const isAssistant = type === 'message' && role === 'assistant';
  const provider = isModelChange
    ? stringOf(raw.provider)
    : isAssistant
      ? stringOf(message?.provider)
      : null;
  const modelId = isModelChange
    ? stringOf(raw.modelId)
    : isAssistant
      ? stringOf(message?.model)
      : null;
  state.entries.set(id, {
    id,
    parentId: typeof raw.parentId === 'string' ? raw.parentId : null,
    type,
    role,
    stopReason: stringOf(message?.stopReason),
    provider,
    modelId,
    usage: isAssistant ? messageUsage ?? entryUsage : null,
    estimatedTokens: estimateEntryTokens(raw),
  });
  state.leafId = id;
}

function branchPath(state: SessionState): MetricEntry[] {
  const path: MetricEntry[] = [];
  const seen = new Set<string>();
  let current = state.leafId ? state.entries.get(state.leafId) : undefined;
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    path.push(current);
    current = current.parentId ? state.entries.get(current.parentId) : undefined;
  }
  return path.reverse();
}

function computeContextTokens(path: readonly MetricEntry[]): number | null {
  let latestCompaction = -1;
  let latestContextEdit = -1;
  for (let i = 0; i < path.length; i += 1) {
    const type = path[i]!.type;
    if (type === 'compaction') latestCompaction = i;
    else if (type === 'context_edit') latestContextEdit = i;
  }
  let lastAssistant = -1;
  for (let i = path.length - 1; i >= 0; i -= 1) {
    const entry = path[i]!;
    if (
      entry.type === 'message'
      && entry.role === 'assistant'
      && entry.stopReason !== 'error'
      && entry.stopReason !== 'aborted'
      && entry.usage
      && usageTotal(entry.usage) > 0
    ) {
      lastAssistant = i;
      break;
    }
  }
  if (latestCompaction >= 0 && lastAssistant < latestCompaction) return null;
  if (lastAssistant >= 0 && latestContextEdit < lastAssistant) {
    let tokens = usageTotal(path[lastAssistant]!.usage!);
    for (let i = lastAssistant + 1; i < path.length; i += 1) tokens += path[i]!.estimatedTokens;
    return tokens;
  }
  if (latestCompaction >= 0) return null;
  let tokens = 0;
  for (const entry of path) tokens += entry.estimatedTokens;
  return tokens;
}

function parseTimestamp(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function computeMetrics(
  state: SessionState,
  target: MetricsTarget,
  resolveContextWindow?: (provider: string, modelId: string) => number | null,
): AgentMetrics {
  const path = branchPath(state);
  let provider: string | null = null;
  let modelId: string | null = null;
  for (const entry of path) {
    if (entry.type === 'model_change' && entry.provider && entry.modelId) {
      provider = entry.provider;
      modelId = entry.modelId;
    } else if (entry.type === 'message' && entry.role === 'assistant' && entry.provider && entry.modelId) {
      provider = entry.provider;
      modelId = entry.modelId;
    }
  }
  const overrideWindow = target.contextWindow;
  let contextWindow: number | null = typeof overrideWindow === 'number' && Number.isFinite(overrideWindow) && overrideWindow > 0
    ? overrideWindow
    : null;
  if (contextWindow === null && provider && modelId && resolveContextWindow) {
    try {
      const resolved = resolveContextWindow(provider, modelId);
      if (typeof resolved === 'number' && Number.isFinite(resolved) && resolved > 0) contextWindow = resolved;
    } catch {
      contextWindow = null;
    }
  }
  const contextTokens = computeContextTokens(path);
  const contextPercent = contextTokens !== null && contextWindow !== null
    ? (contextTokens / contextWindow) * 100
    : null;
  return {
    createdAtMs: target.createdMs ?? state.headerCreatedMs,
    turns: state.turns,
    steps: state.steps,
    model: modelId,
    contextWindow,
    contextTokens,
    contextPercent,
    usage: { ...state.usage },
    cacheHitRate: state.cacheHitRate,
    cost: state.hasCost ? state.cost : null,
    usageByModel: [...state.usageByModel.values()].map((total) => ({
      provider: total.provider,
      model: total.model,
      usage: { ...total.usage, cost: { ...total.usage.cost } },
    })),
  };
}

function headerFromChunk(chunk: FileReadResult, sessionId: string): { createdMs: number | null; isFork: boolean } {
  if (chunk.lines === 0 || !chunk.text.trim()) throw new Error('Session file is empty.');
  const line = chunk.text.split('\n')[0] ?? '';
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new Error('Session file header is not valid JSON.');
  }
  const header = asRecord(parsed);
  if (header?.type !== 'session' || header.id !== sessionId) {
    throw new Error('Session file does not hold its reported session.');
  }
  const parentSession = header.parentSession;
  return {
    createdMs: parseTimestamp(header.timestamp),
    isFork: typeof parentSession === 'string' && parentSession.length > 0,
  };
}

function chunkLines(chunk: FileReadResult): string[] {
  if (!chunk.text) return [];
  const lines = chunk.text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const count = Math.max(0, chunk.last - chunk.first + 1);
  return lines.slice(0, count);
}

async function scanAppended(
  client: Pick<CoreClientLike, 'fileRead'>,
  sessionFile: string,
  state: SessionState,
  chunkSize: number,
  maxChunks: number,
): Promise<void> {
  for (let chunks = 0; chunks < maxChunks; chunks += 1) {
    // Start on the last scanned line (or the header) so core returns that duplicate plus new
    // lines; this also discovers growth without an extra offset probe that would fail at EOF.
    const offset = Math.max(1, state.linesScanned);
    const chunk = await client.fileRead(sessionFile, { offset, limit: chunkSize + 1 });
    if (chunk.lines === 0 || chunk.last < chunk.first) return;
    if (chunk.lines < state.linesScanned) {
      resetState(state);
      throw new Error('Session file was truncated; will retry.');
    }
    if (state.linesScanned >= chunk.lines) return;
    const lines = chunkLines(chunk);
    let advanced = false;
    for (let i = 0; i < lines.length; i += 1) {
      const lineNo = chunk.first + i;
      if (lineNo <= state.linesScanned) continue;
      if (lineNo > chunk.lines) break;
      const raw = lines[i] ?? '';
      if (!raw.trim()) {
        state.linesScanned = lineNo;
        advanced = true;
        continue;
      }
      let entry: RawEntry | null = null;
      try {
        entry = asRecord(JSON.parse(raw)) as RawEntry | null;
      } catch {
        entry = null;
      }
      if (!entry) {
        // Pi may be mid-append on the last physical line: stop before it and retry next refresh.
        if (lineNo >= chunk.lines) break;
        state.linesScanned = lineNo;
        advanced = true;
        continue;
      }
      applyEntry(state, entry);
      state.linesScanned = lineNo;
      advanced = true;
    }
    if (state.linesScanned >= chunk.lines) return;
    if (!advanced || chunk.last >= chunk.lines) return;
  }
}

export function baseAgentMetrics(target: MetricsTarget): AgentMetrics {
  const overrideWindow = target.contextWindow;
  return {
    createdAtMs: target.createdMs,
    turns: target.turn,
    steps: 0,
    model: null,
    contextWindow: typeof overrideWindow === 'number' && Number.isFinite(overrideWindow) && overrideWindow > 0 ? overrideWindow : null,
    contextTokens: null,
    contextPercent: null,
    usage: { ...EMPTY_USAGE },
    cacheHitRate: null,
    cost: null,
    usageByModel: [],
  };
}

export class SessionMetricsReader {
  private readonly states = new Map<string, SessionState>();
  private readonly client: Pick<CoreClientLike, 'fileRead'>;
  private readonly options: SessionMetricsReaderOptions;
  private readonly chunkSize: number;
  private readonly maxChunks: number;

  constructor(
    client: Pick<CoreClientLike, 'fileRead'>,
    options: SessionMetricsReaderOptions = {},
  ) {
    this.client = client;
    this.options = options;
    this.chunkSize = Math.max(2, options.chunkLines ?? DEFAULT_CHUNK_LINES);
    this.maxChunks = Math.max(1, options.maxChunksPerRead ?? DEFAULT_MAX_CHUNKS_PER_READ);
  }

  static key(target: Pick<MetricsTarget, 'sessionFile' | 'sessionId'>): string {
    return target.sessionFile && target.sessionId ? `${target.sessionFile}\u0000${target.sessionId}` : '';
  }

  /** Drop cached scan state for sessions that are no longer shown in the widget. */
  retain(keys: Iterable<string>): void {
    const keep = new Set(keys);
    for (const key of this.states.keys()) {
      if (!keep.has(key)) this.states.delete(key);
    }
  }

  /** Lines scanned for a session so far (header included); null when no state exists yet. */
  scannedLines(target: Pick<MetricsTarget, 'sessionFile' | 'sessionId'>): number | null {
    const key = SessionMetricsReader.key(target);
    if (!key) return null;
    return this.states.get(key)?.linesScanned ?? null;
  }

  async read(target: MetricsTarget): Promise<AgentMetrics> {
    const base = baseAgentMetrics(target);
    const { sessionFile, sessionId } = target;
    if (!sessionFile || !sessionId) return base;
    if (!/^(\/|[A-Za-z]:[\\/]).*\.jsonl$/.test(sessionFile)) {
      throw new Error('Reported session path is not a Pi session file.');
    }
    const key = SessionMetricsReader.key(target);
    let state = this.states.get(key);
    if (!state) {
      state = createState();
      this.states.set(key, state);
    }
    try {
      if (state.linesScanned === 0) {
        const head = await this.client.fileRead(sessionFile, { offset: 1, limit: 1 });
        const header = headerFromChunk(head, sessionId);
        state.headerCreatedMs = header.createdMs;
        state.isFork = header.isFork;
        state.linesScanned = 1;
      }
      await scanAppended(this.client, sessionFile, state, this.chunkSize, this.maxChunks);
    } catch (error) {
      if (state.linesScanned <= 1) this.states.delete(key);
      throw error;
    }
    return computeMetrics(state, target, this.options.resolveContextWindow);
  }
}

/** Compact token counts exactly like Pi's main footer. */
export function formatTokens(count: number): string {
  if (count < 1_000) return count.toString();
  if (count < 10_000) return `${(count / 1_000).toFixed(1)}k`;
  if (count < 1_000_000) return `${Math.round(count / 1_000)}k`;
  if (count < 10_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  return `${Math.round(count / 1_000_000)}M`;
}

export function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1_000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return `${minutes}m${String(seconds).padStart(2, '0')}s`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  if (hours < 24) return `${hours}h${String(remMinutes).padStart(2, '0')}m`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return `${days}d${String(remHours).padStart(2, '0')}h`;
}

/** Footer-style token/cache/context segment, e.g. `↑3.2M ↓477k R58M CH99.7% 85.7%/384k (auto)`. */
export function formatAgentTokenStats(metrics: AgentMetrics): string {
  const parts: string[] = [];
  const { usage } = metrics;
  if (usage.input) parts.push(`↑${formatTokens(usage.input)}`);
  if (usage.output) parts.push(`↓${formatTokens(usage.output)}`);
  if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`);
  if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`);
  if ((usage.cacheRead > 0 || usage.cacheWrite > 0) && metrics.cacheHitRate !== null) {
    parts.push(`CH${metrics.cacheHitRate.toFixed(1)}%`);
  }
  if (metrics.contextWindow !== null && metrics.contextWindow > 0) {
    const percent = metrics.contextPercent === null ? '?' : `${metrics.contextPercent.toFixed(1)}%`;
    parts.push(`${percent}/${formatTokens(metrics.contextWindow)} (auto)`);
  }
  return parts.join(' ');
}
