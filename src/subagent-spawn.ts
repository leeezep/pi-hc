/**
 * Lightweight subagent launch helpers: argv construction, tab placement, core terminal creation,
 * waiting for the child Pi session to become ready, and finding an existing pane for resume.
 * No git/worktree or pipe machinery: prompts and reports use hc terminal.send.
 */
import { setTimeout as delay } from 'node:timers/promises';
import { childEnvironment, isCoreErrorKind, type CoreClientLike, type CoreEnv, type RunOptions, type TerminalInfo } from './core-client.ts';
import { AGENT_LABEL_KEY, AGENT_LABEL_VALUE, TASK_LABEL_KEY, taskLabel } from './family-core.ts';
import type { HarnessDefinition } from './harness.ts';
import { bareSessionId } from './session-utils.ts';
import { SESSION_ID_LABEL_KEY } from './transcript-core.ts';
import { swallow } from './swallow.ts';

export interface SpawnRuntime {
  nodePath: string;
  cliPath: string;
  extPath: string;
}

/** Split `provider/model` on the first '/' only: model ids such as `moonshotai/kimi-k2` carry their own. */
export function splitModelRef(ref: string): { provider: string | null; model: string } {
  const slash = ref.indexOf('/');
  if (slash <= 0 || slash === ref.length - 1) return { provider: null, model: ref };
  return { provider: ref.slice(0, slash), model: ref.slice(slash + 1) };
}

export function buildLaunchParts(
  runtime: SpawnRuntime,
  opts: { resumeFile?: string | null; forkFile?: string | null; model?: string | null; thinking?: string | null; approve?: boolean; sessionDir?: string | null } = {},
  env: { PI_HC_TUI?: string | undefined } = process.env,
): string[] {
  const parts = [runtime.nodePath, runtime.cliPath];
  if (opts.approve) parts.push('-a');
  parts.push('-e', runtime.extPath);
  if (env.PI_HC_TUI !== 'regular') parts.push('--tui-mode', 'fullscreen');
  if (opts.model) {
    const { provider, model } = splitModelRef(opts.model);
    if (provider) parts.push('--provider', provider);
    parts.push('--model', model);
  }
  if (opts.thinking) parts.push('--thinking', opts.thinking);
  if (opts.resumeFile && opts.forkFile) throw new Error('--session and --fork are mutually exclusive');
  if (opts.resumeFile) parts.push('--session', opts.resumeFile);
  if (opts.forkFile) parts.push('--fork', opts.forkFile);
  if (opts.sessionDir) parts.push('--session-dir', opts.sessionDir);
  return parts;
}

/** POSIX single-quote escape; win32 PowerShell doubles the quote instead. */
export function buildLaunchLine(parts: readonly string[], platform: NodeJS.Platform = process.platform): string {
  const win = platform === 'win32';
  const quoted = parts.map((s) => (win
    ? `'${String(s).replace(/'/g, "''")}'`
    : `'${String(s).replace(/'/g, `'\\''`)}'`));
  return (win ? '& ' : '') + quoted.join(' ');
}

export const MAIN_TAB_NAME = 'main';
const TAB_NAME_MAX = 20;

function tabNameForTask(description: string): string {
  const cleaned = String(description ?? '').replace(/\s+/g, ' ').trim();
  return cleaned.slice(0, TAB_NAME_MAX).trim() || 'task';
}

function tabIdFor(name: string): string {
  const slug = String(name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24);
  if (slug) return `tbpihc-${slug}`;
  let hash = 0x811c9dc5;
  for (const ch of String(name)) {
    hash ^= ch.codePointAt(0)!;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `tbpihc-${hash.toString(16).padStart(8, '0')}`;
}

export interface TabPlacementPlan {
  tabName: string;
  tabId: string | null;
}

/** Explicit `tab` joins or creates that app tab; no tab = sub-agent row under the parent. */
export function planTabPlacement(opts: { desiredTab?: string | null }): TabPlacementPlan {
  const desired = opts.desiredTab != null ? String(opts.desiredTab).replace(/\s+/g, ' ').trim() : '';
  if (!desired) return { tabName: '', tabId: null };
  const tabName = tabNameForTask(desired);
  if (tabName.toLowerCase() === MAIN_TAB_NAME) return { tabName: MAIN_TAB_NAME, tabId: null };
  return { tabName, tabId: tabIdFor(tabName) };
}

const TERMINAL_NAME_MAX = 32;
const TERMINAL_ID_SHAPED = /^t[1-9][0-9bcdfghjkmnpqrstvwxyz]*$/;

function fnvHex(value: string): string {
  let hash = 0x811c9dc5;
  for (const ch of value) {
    hash ^= ch.codePointAt(0)!;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function fitTerminalName(value: string): string {
  return value.slice(0, TERMINAL_NAME_MAX).replace(/[-_.]+$/g, '');
}

/** Core terminal name from a task description: 1-32 of a-z0-9-_. starting with a letter/digit. */
export function terminalNameForTask(description: string): string {
  const cleaned = String(description ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^[-_.]+|[-_.]+$/g, '');
  let name = fitTerminalName(cleaned);
  if (!name || TERMINAL_ID_SHAPED.test(name)) {
    name = fitTerminalName(`task-${name || fnvHex(description || 'subagent')}`);
  }
  if (!name || TERMINAL_ID_SHAPED.test(name)) name = `task-${fnvHex(description || 'subagent')}`;
  return name;
}

function suffixedTerminalName(base: string, attempt: number): string {
  const suffix = `-${attempt}`;
  const room = Math.max(1, TERMINAL_NAME_MAX - suffix.length);
  const head = base.slice(0, room).replace(/[-_.]+$/g, '');
  return `${head || 'task'}${suffix}`;
}

const SLUG_MAX = 24;

export function slugifyTask(description: string): string {
  return description
    .toLowerCase()
    .replace(/[''']/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_MAX)
    .replace(/-+$/g, '');
}

export function allocateSubSlug(description: string, taskId: string, taken: ReadonlySet<string>): string {
  const base = slugifyTask(description) || `task-${taskId.slice(0, 6)}`;
  if (!taken.has(base)) return base;
  for (let n = 2; ; n += 1) {
    const next = `${base}-${n}`;
    if (!taken.has(next)) return next;
  }
}

export function subRef(sub: { paneId: string; slug?: string }): string {
  return sub.slug ? `${sub.slug}@${sub.paneId}` : sub.paneId;
}

/** Case/slash-insensitive containment; `/repo-x` is NOT under `/repo`. */
export function isPathUnder(cwd: string, base: string): boolean {
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const a = norm(cwd);
  const b = norm(base);
  return a === b || a.startsWith(`${b}/`);
}

export interface SpawnerDeps {
  client: CoreClientLike;
  env: CoreEnv | null;
  /** Readiness wait budget; default 30s. */
  readinessTimeoutMs?: number;
}

export interface SpawnPlacement {
  desiredTab?: string | null;
  description?: string;
  labels?: Record<string, string>;
  /** Explicit Herdr workspace/tab (worktree agent): overrides the parent's placement labels. */
  herdr?: { space: string; tab: string };
}

export interface SpawnedWorker {
  paneId: string;
  tabId: string;
  tabName: string;
}

export interface Spawner {
  spawnWorker(placement: SpawnPlacement, cwd: string, envOver: Record<string, string>, argv: readonly string[]): Promise<SpawnedWorker>;
  waitForSession(paneId: string): Promise<TerminalInfo>;
  waitForHarnessReady(paneId: string, harness: HarnessDefinition): Promise<TerminalInfo>;
  findExistingPane(sessionFile: string | null): Promise<{ paneId: string; tabId: string; tabName: string } | null>;
}

const DEFAULT_READY_TIMEOUT_MS = 30_000;
const READY_TAIL_CHARS = 1_200;

export function createSpawner(deps: SpawnerDeps): Spawner {
  const { client } = deps;
  const readyTimeoutMs = deps.readinessTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;

  async function spawnWorker(
    placement: SpawnPlacement,
    cwd: string,
    envOver: Record<string, string>,
    argv: readonly string[],
  ): Promise<SpawnedWorker> {
    const plan = placement.herdr
      ? { tabName: '', tabId: null }
      : planTabPlacement({ desiredTab: placement.desiredTab });
    const basePlacementLabels = placement.herdr
      ? { 'herdr.space': placement.herdr.space, 'herdr.tab': placement.herdr.tab }
      : plan.tabName ? await client.placementLabels() : {};
    const placementLabels = plan.tabId
      ? { ...basePlacementLabels, 'herdr.tab': plan.tabId }
      : basePlacementLabels;
    const params: Omit<RunOptions, 'name'> = {
      argv: [...argv],
      cwd,
      env: childEnvironment(process.env, envOver),
      labels: {
        ...placementLabels,
        [AGENT_LABEL_KEY]: AGENT_LABEL_VALUE,
        ...(placement.labels ?? {}),
        ...(placement.description ? { [TASK_LABEL_KEY]: taskLabel(placement.description) } : {}),
      },
    };
    const baseName = terminalNameForTask(placement.description ?? '');
    let terminal: TerminalInfo | null = null;
    for (let attempt = 1; attempt <= 20; attempt += 1) {
      const name = attempt === 1 ? baseName : suffixedTerminalName(baseName, attempt);
      try {
        terminal = await client.run({ ...params, name });
        break;
      } catch (error) {
        if (isCoreErrorKind(error, 'name_taken') && attempt < 20) continue;
        throw error;
      }
    }
    if (!terminal) throw new Error('could not allocate a terminal name');
    return {
      tabId: plan.tabId ?? placementLabels['herdr.tab'] ?? '',
      paneId: terminal.id,
      tabName: plan.tabName,
    };
  }

  async function waitUntilReady(
    paneId: string,
    isReady: (terminal: TerminalInfo) => boolean,
  ): Promise<TerminalInfo> {
    const watch = client.watchChildren();
    const startedAt = Date.now();
    for (;;) {
      const since = watch.version(paneId);
      const terminal = await client.getTerminal(paneId).catch(() => null);
      if (!terminal) throw new Error(`subagent pane ${paneId} exited before it became ready`);
      if (terminal.state !== 'live') throw new Error(`subagent pane ${paneId} exited before it became ready`);
      if (isReady(terminal)) return terminal;
      if (terminal.status === 'blocked') {
        throw new Error(`subagent pane ${paneId} is blocked on a dialog before it became ready; read its screen with hc_agents action read`);
      }
      if (terminal.status === 'error') {
        throw new Error(`subagent pane ${paneId} reported an error before it became ready; read its screen with hc_agents action read`);
      }
      const left = startedAt + readyTimeoutMs - Date.now();
      if (left <= 0) {
        let tail = '';
        try {
          tail = (await client.read(paneId, { lines: 20 })).text.slice(-READY_TAIL_CHARS);
        } catch (error) { swallow('subagent-spawn.readyTail', error); }
        throw new Error(
          `subagent pane ${paneId} did not become ready within ${Math.round(readyTimeoutMs / 1000)}s`
          + `${tail ? `\nlast output of ${paneId}:\n${tail}` : ''}`,
        );
      }
      if (watch.connected) {
        await watch.changed(paneId, since, Math.min(left, 1_000));
      } else {
        await delay(Math.min(100, left));
      }
    }
  }

  /** Wait until the child Pi publishes its session labels; the shared core child watch drives
   * the wait, falling back to short polling only while its stream is disconnected. The watch is
   * owned by CoreClient and must stay open for later spawns and the TUI widget. */
  async function waitForSession(paneId: string): Promise<TerminalInfo> {
    return waitUntilReady(paneId, (terminal) => Boolean(terminal.labels[SESSION_ID_LABEL_KEY])
      && (terminal.status === 'idle' || terminal.status === 'done'));
  }

  /** External harness readiness comes from the harness plugin definition: either wait for
   * an OSC 7501 idle/done report (optionally from a specific app id), or treat a live terminal
   * as ready when the plugin declares no status contract. */
  async function waitForHarnessReady(paneId: string, harness: HarnessDefinition): Promise<TerminalInfo> {
    if (harness.kind === 'pi') return waitForSession(paneId);
    if (harness.ready.type === 'osc-idle') {
      return waitUntilReady(paneId, (terminal) => {
        if (terminal.status !== 'idle' && terminal.status !== 'done') return false;
        return !harness.ready.app || terminal.statusApp === harness.ready.app;
      });
    }
    const terminal = await client.getTerminal(paneId).catch(() => null);
    if (!terminal) throw new Error(`subagent pane ${paneId} exited before it became ready`);
    if (terminal.state !== 'live') throw new Error(`subagent pane ${paneId} exited before it became ready`);
    if (terminal.status === 'blocked') {
      throw new Error(`subagent pane ${paneId} is blocked on a dialog before it became ready; read its screen with hc_agents action read`);
    }
    if (terminal.status === 'error') {
      throw new Error(`subagent pane ${paneId} reported an error before it became ready; read its screen with hc_agents action read`);
    }
    return terminal;
  }

  async function findExistingPane(sessionFile: string | null): Promise<{ paneId: string; tabId: string; tabName: string } | null> {
    if (!sessionFile) return null;
    try {
      const terminals = await client.listTerminals();
      const wanted = bareSessionId(sessionFile);
      const match = terminals.find((t) => t.state === 'live' && t.labels['pihc.session'] && bareSessionId(t.labels['pihc.session']) === wanted);
      if (!match) return null;
      return { paneId: match.id, tabId: match.labels['herdr.tab'] ?? '', tabName: match.title || '' };
    } catch (error) {
      swallow('subagent-spawn.findExistingPane', error);
      return null;
    }
  }

  return { spawnWorker, waitForSession, waitForHarnessReady, findExistingPane };
}
