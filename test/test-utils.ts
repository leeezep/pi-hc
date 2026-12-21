/** Shared fixtures: temp/env lifecycle, fake pi surface, fake core client, and terminal/watch stubs. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TSchema } from 'typebox';
import { Value } from 'typebox/value';
import type { CoreClientLike, TerminalInfo, WorkerWatch } from '../src/core-client.ts';

export interface CleanupContext {
  tempDir(prefix: string): { readonly path: string; dispose(): void };
  env(): { set(key: string, value: string): void; delete(key: string): void };
}

/** Wraps a test body so temp dirs and env mutations are undone even when it throws. */
export function withCleanup<T>(fn: (cleanup: CleanupContext) => T | Promise<T>): () => T | Promise<T> {
  return async () => {
    const dirs: Array<{ path: string; dispose(): void }> = [];
    const envs: Array<Map<string, string | undefined>> = [];
    const cleanup: CleanupContext = {
      tempDir: (prefix) => {
        const path = mkdtempSync(join(tmpdir(), `pi-hc-test-${prefix}-`));
        const dir = { path, dispose: () => rmSync(path, { recursive: true, force: true }) };
        dirs.push(dir);
        return dir;
      },
      env: () => {
        const orig = new Map<string, string | undefined>();
        const remember = (key: string): void => {
          if (!orig.has(key)) orig.set(key, process.env[key]);
        };
        envs.push(orig);
        return {
          set: (key, value) => { remember(key); process.env[key] = value; },
          delete: (key) => { remember(key); delete process.env[key]; },
        };
      },
    };
    try {
      return await fn(cleanup);
    } finally {
      for (const orig of envs.reverse()) {
        for (const [key, value] of orig) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
      for (const dir of dirs.reverse()) dir.dispose();
    }
  };
}

export class TempHome {
  readonly path: string;
  private readonly previous: string | undefined;

  constructor(prefix: string) {
    this.path = mkdtempSync(join(tmpdir(), `pi-hc-test-${prefix}-`));
    this.previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = this.path;
  }

  dir(...segments: string[]): string {
    const dir = join(this.path, ...segments);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  dispose(): void {
    if (this.previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = this.previous;
    rmSync(this.path, { recursive: true, force: true });
  }
}

export type PiHandler = (...a: unknown[]) => unknown;
export type ToolDef = {
  name: string;
  execute?: PiHandler;
  promptSnippet?: string;
  promptGuidelines?: string[];
  outputSchema?: TSchema;
  prepareArguments?: (args: unknown) => Record<string, unknown>;
  [key: string]: unknown;
};

/** Verify a tool result exposes both views and that structuredContent matches its outputSchema. */
export function assertStructured(tool: ToolDef, result: unknown): void {
  assert.ok(tool.outputSchema, `${tool.name} declares outputSchema`);
  const record = result as { details?: unknown; structuredContent?: unknown };
  assert.notEqual(record.structuredContent, undefined, `${tool.name} returns structuredContent`);
  assert.deepEqual(record.structuredContent, record.details, `${tool.name} structuredContent mirrors details`);
  assert.equal(Value.Check(tool.outputSchema, record.structuredContent), true, `${tool.name} structuredContent matches outputSchema`);
}
type CommandDef = { handler?: PiHandler; [key: string]: unknown };
type SentMessage = { msg: { customType?: string; content?: unknown; display?: boolean }; opts?: Record<string, unknown> };

export interface FakePi {
  tools: Map<string, ToolDef>;
  settings: Record<string, unknown>;
  getSettings(): unknown;
  commands: Map<string, CommandDef>;
  listeners: Map<string, PiHandler[]>;
  flags: Map<string, boolean | string>;
  entries: Array<[string, unknown]>;
  sent: SentMessage[];
  userSent: Array<{ content: string; opts?: unknown }>;
  usage: Array<Record<string, unknown>>;
  events: {
    emitted: Array<{ channel: string; data: unknown }>;
    on(channel: string, handler: PiHandler): () => void;
    emit(channel: string, data: unknown): void;
  };
  registerTool(def: ToolDef): void;
  registerCommand(name: string, def: CommandDef): void;
  registerFlag(name: string, options: { type: 'boolean' | 'string'; default?: boolean | string; description?: string }): void;
  getFlag(name: string): boolean | string | undefined;
  on(event: string, handler: PiHandler): () => void;
  appendEntry(customType: string, data: unknown): void;
  sendMessage(msg: SentMessage['msg'], opts?: Record<string, unknown>): void;
  sendUserMessage(content: unknown, opts?: unknown): void;
  appendUsage(record: Record<string, unknown>): void;
  getActiveTools(): string[];
  setActiveTools(names: string[]): void;
  getAllTools(): Array<{ name: string }>;
  thinkingLevel: string;
  thinkingSets: string[];
  getThinkingLevel(): string;
  setThinkingLevel(level: string): void;
}

export function fakePi(): FakePi {
  const tools = new Map<string, ToolDef>();
  const listeners = new Map<string, PiHandler[]>();
  const commands = new Map<string, CommandDef>();
  const flags = new Map<string, boolean | string>();
  const bus = new Map<string, PiHandler[]>();
  const sent: SentMessage[] = [];
  const userSent: Array<{ content: string; opts?: unknown }> = [];
  const entries: Array<[string, unknown]> = [];
  const usage: Array<Record<string, unknown>> = [];
  const emitted: Array<{ channel: string; data: unknown }> = [];
  const thinkingSets: string[] = [];
  const settings: Record<string, unknown> = {};
  return {
    tools,
    settings,
    getSettings: () => structuredClone(settings),
    commands,
    listeners,
    flags,
    entries,
    sent,
    userSent,
    usage,
    events: {
      emitted,
      on(channel, handler) {
        bus.set(channel, [...(bus.get(channel) ?? []), handler]);
        return () => {
          bus.set(channel, (bus.get(channel) ?? []).filter((h) => h !== handler));
        };
      },
      emit(channel, data) {
        emitted.push({ channel, data });
        for (const handler of bus.get(channel) ?? []) handler(data);
      },
    },
    registerTool(def) { tools.set(def.name, def); },
    registerCommand(name, def) { commands.set(name, def); },
    registerFlag(name, options) { if (options.default !== undefined) flags.set(name, options.default); },
    getFlag(name) { return flags.get(name); },
    on(event, handler) {
      listeners.set(event, [...(listeners.get(event) ?? []), handler]);
      return () => { listeners.set(event, (listeners.get(event) ?? []).filter((h) => h !== handler)); };
    },
    appendEntry(customType, data) { entries.push([customType, data]); },
    sendMessage(msg, opts) { sent.push({ msg, opts }); },
    sendUserMessage(content, opts) { userSent.push({ content: String(content ?? ''), opts }); },
    appendUsage(record) { usage.push(record); },
    getActiveTools: () => [...tools.keys()],
    setActiveTools: () => undefined,
    getAllTools: () => [...tools.keys()].map((name) => ({ name })),
    thinkingLevel: 'high',
    thinkingSets,
    getThinkingLevel() { return this.thinkingLevel; },
    setThinkingLevel(level) { this.thinkingLevel = level; thinkingSets.push(level); },
  };
}

export async function fire(pi: FakePi, event: string, ...args: unknown[]): Promise<void> {
  for (const handler of pi.listeners.get(event) ?? []) await handler(...args);
}

export function terminalInfo(over: Partial<TerminalInfo> = {}): TerminalInfo {
  return {
    id: 't2',
    name: null,
    state: 'live',
    status: 'unknown',
    statusKind: null,
    statusMsg: null,
    statusApp: null,
    statusMs: null,
    finishedMs: null,
    labels: {},
    parent: null,
    cwd: '/test/cwd',
    foreground: null,
    exitCode: null,
    createdMs: null,
    reason: null,
    turn: 0,
    title: '',
    ...over,
  };
}

export function fakeWatch(opts: {
  terminals?: () => readonly TerminalInfo[];
  connected?: boolean;
  park?: (ms: number) => boolean | Promise<boolean>;
} = {}): WorkerWatch & {
  parks: number[];
  closed: boolean;
  notify(): void;
  listenerCount(): number;
  setConnected(value: boolean): void;
} {
  const parks: number[] = [];
  const listeners = new Set<() => void>();
  let version = 0;
  let connected = opts.connected ?? true;
  const watch = {
    parks,
    get connected() { return connected; },
    closed: false,
    ready: async () => connected,
    get: (id: string) => opts.terminals?.().find((t) => t.id === id),
    list: () => [...(opts.terminals?.() ?? [])],
    version: () => version,
    changed: async (_id: string, _since: number, ms: number) => {
      parks.push(ms);
      const woke = await (opts.park?.(ms) ?? false);
      version += 1;
      return woke;
    },
    onChange: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    notify: () => {
      for (const listener of [...listeners]) listener();
    },
    listenerCount: () => listeners.size,
    setConnected: (value: boolean) => { connected = value; },
    close: () => { watch.closed = true; },
  };
  return watch;
}

export function fakeCore(over: Partial<CoreClientLike> = {}): CoreClientLike {
  const noop = async () => undefined;
  return {
    available: true,
    setLabels: noop,
    placementLabels: async () => ({ 'herdr.space': 'sp0', 'herdr.tab': 'tb0' }),
    getTerminal: async () => null,
    listTerminals: async () => [],
    run: async (opts) => terminalInfo({ id: 't2', cwd: opts.cwd ?? '/test/cwd', labels: { ...opts.labels } }),
    send: noop,
    wait: async (id) => ({ terminal: id, ended: true, reason: 'status', turn: 0, children: [] }),
    keys: noop,
    interrupt: async () => 'unknown',
    read: async () => ({ text: '', complete: true }),
    fileRead: async () => ({ text: '', first: 1, last: 0, lines: 0 }),
    watchChildren: () => fakeWatch(),
    waitForOutput: async () => ({ matched: false, reason: 'timeout' }),
    kill: noop,
    remove: noop,
    serverVersion: async () => '0.1.16',
    ...over,
  };
}

export function jsonl(...lines: unknown[]): string {
  return lines.map((line) => JSON.stringify(line)).join('\n') + '\n';
}

export interface ManualTimers {
  now(): number;
  setTimeout(handler: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  advance(ms: number): void;
  pending(): number;
}

/** Deterministic timer queue shared by `notice-batcher` and `parent-notices` tests. */
export function manualTimers(start = 1_000_000): ManualTimers {
  let time = start;
  let seq = 0;
  const tasks = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => time,
    setTimeout(handler, ms) {
      const id = ++seq;
      tasks.set(id, { at: time + Math.max(0, ms), fn: handler });
      return id;
    },
    clearTimeout(handle) {
      tasks.delete(handle as number);
    },
    advance(ms) {
      const target = time + Math.max(0, ms);
      for (;;) {
        let nextId: number | null = null;
        let nextAt = Infinity;
        for (const [id, task] of tasks) {
          if (task.at > target) continue;
          if (task.at < nextAt || (task.at === nextAt && (nextId === null || id < nextId))) {
            nextId = id;
            nextAt = task.at;
          }
        }
        if (nextId === null) break;
        const task = tasks.get(nextId)!;
        tasks.delete(nextId);
        time = task.at;
        task.fn();
      }
      time = target;
    },
    pending: () => tasks.size,
  };
}
