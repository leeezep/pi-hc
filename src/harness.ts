/**
 * Agent harness primitives for `hc_agent`.
 *
 * Pi is the only built-in harness and remains the first-class worker. External harnesses are
 * second-class terminal agents supplied by harness plugins configured through
 * `pi-hc.harnessPlugins` / `PI_HC_HARNESS_PLUGINS` (see `harness-plugins.ts`). This module keeps
 * pure definitions, argv/prompt helpers and model discovery; per-harness policy stays in
 * `subagent-policy.ts`.
 */
import { execFile } from 'node:child_process';

export const PI_HARNESS_ID = 'pi';

export type HarnessKind = 'pi' | 'external';
export type HarnessModelSource = 'pi' | 'plugin' | 'none';

export interface HarnessReadySpec {
  /** `osc-idle` waits for the external program's OSC 7501 idle/done report before sending the prompt. */
  type: 'terminal-live' | 'osc-idle';
  /** Optional OSC 7501 app id that must report before the harness is considered ready. */
  app?: string;
}

export interface HarnessModelAdapter {
  /** Model flag appended to the launch argv, for example `-m`. */
  flag: string;
  /** Arguments appended to `run` for model discovery; defaults to `['models']`. */
  listArgs?: string[];
  /** Optional output parser; defaults to `parseModelListOutput`. */
  parse?: (stdout: string) => string[];
  /** Optional discovery hook; overrides the default `<run> <listArgs>` command. */
  discover?: (ctx: HarnessModelDiscoveryContext) => Promise<string[]> | string[];
}

export interface HarnessLaunchContext {
  /** Stable pi-hc task id for plugins that allocate their own session at launch. */
  taskId?: string;
  env: NodeJS.ProcessEnv;
  harness: HarnessDefinition;
  model: string | null;
  pluginDir: string;
  agentDir: string;
}

export interface HarnessLaunchPreparation {
  /** Public recovery metadata only. No credentials, environment or shell fragments. */
  recovery?: { sessionId: string; resumeArgv?: string[] };
  /** Extra environment variables for this child terminal only. */
  env?: Record<string, string>;
  /** Extra launch arguments appended after the run/model args. */
  args?: string[];
  /** Human-readable notes shown in the spawn result. */
  notes?: string[];
}

export type HarnessPrepareLaunch = (
  ctx: HarnessLaunchContext,
) => Promise<HarnessLaunchPreparation | void> | HarnessLaunchPreparation | void;

export interface HarnessPluginHarnessDefinition {
  id: string;
  name?: string;
  run: string[];
  model?: HarnessModelAdapter | null;
  ready?: HarnessReadySpec;
  prepareLaunch?: HarnessPrepareLaunch;
}

export interface HarnessPluginDefinition {
  id: string;
  name?: string;
  harnesses: HarnessPluginHarnessDefinition[];
}

export interface HarnessDefinition {
  id: string;
  name: string;
  kind: HarnessKind;
  /** Pi is first-class (profiles/thinking/contextWindow/usage/resume); external harnesses are second-class. */
  firstClass: boolean;
  run: string[];
  supportsModel: boolean;
  modelSource: HarnessModelSource;
  source: 'pi' | 'plugin';
  /** Harness plugin metadata for external harnesses. */
  pluginId?: string;
  pluginDir?: string;
  model?: HarnessModelAdapter | null;
  ready: HarnessReadySpec;
  prepareLaunch?: HarnessPrepareLaunch;
}

export function piHarnessDefinition(): HarnessDefinition {
  return {
    id: PI_HARNESS_ID,
    name: 'Pi',
    kind: 'pi',
    firstClass: true,
    run: [],
    supportsModel: true,
    modelSource: 'pi',
    source: 'pi',
    model: null,
    ready: { type: 'terminal-live' },
  };
}

/** Launch argv for an external harness, appending the plugin-defined model flag when selected. */
export function externalLaunchArgv(harness: HarnessDefinition, model: string | null): string[] {
  if (harness.kind === 'pi') throw new Error('Pi harness launch is handled by the Pi adapter, not externalLaunchArgv');
  if (harness.run.length === 0) throw new Error(`harness "${harness.id}" has no run command`);
  const argv = [...harness.run];
  if (model) {
    if (!harness.model) {
      throw new Error(`harness "${harness.id}" does not support model selection; add a model adapter in its harness plugin`);
    }
    argv.push(harness.model.flag, model);
  }
  return argv;
}

export function buildExternalHarnessPrompt(
  harness: HarnessDefinition,
  parentAddress: string,
  prompt: string,
): string {
  return [
    `[pi-hc] You are running as the external agent harness "${harness.name}" (${harness.id}) inside herdr-core (hc), launched by a Pi parent agent at ${parentAddress}.`,
    'Work directly with hc from your shell when you need to coordinate; pi-hc tools are not available in this harness:',
    '- `hc ls` lists local terminals and agents (including labels such as pihc.task and your parent address).',
    '- `hc send <address> "<message>"` sends a message to another agent or terminal.',
    '- Send updates only for decisions, blockers, shared dependencies or requested progress. Report outcome, changes, verification and remaining risks once per assignment, then end your turn.',
    '- `hc read <address>` reads a terminal screen, and `hc wait <address>` waits for its next change.',
    `- Report your final result (or a blocking question) to the parent with \`hc send ${parentAddress} "<message>"\`.`,
    '',
    prompt,
  ].join('\n');
}

export function parseModelListOutput(output: string): string[] {
  const clean = output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
  const models: string[] = [];
  for (const line of clean.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /\s/.test(trimmed) || !trimmed.includes('/')) continue;
    if (!models.includes(trimmed)) models.push(trimmed);
  }
  return models;
}

export interface HarnessModelDiscoveryContext {
  harness: HarnessDefinition;
  env: NodeJS.ProcessEnv;
  runCommand: (command: string, args: string[]) => Promise<string>;
}

export interface HarnessModelDiscoveryOptions {
  runner?: (command: string, args: string[]) => Promise<string>;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

function defaultCommandRunner(timeoutMs: number): (command: string, args: string[]) => Promise<string> {
  return (command, args) => new Promise((resolvePromise, rejectPromise) => {
    execFile(command, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024, windowsHide: true, encoding: 'utf8' }, (error, stdout) => {
      if (error) rejectPromise(error);
      else resolvePromise(String(stdout));
    });
  });
}

function uniqueModels(models: readonly unknown[]): string[] {
  const result: string[] = [];
  for (const value of models) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (trimmed && !result.includes(trimmed)) result.push(trimmed);
  }
  return result;
}

/** Discover models for an external harness through its plugin model adapter. */
export async function discoverHarnessModels(
  harness: HarnessDefinition,
  opts: HarnessModelDiscoveryOptions = {},
): Promise<string[]> {
  const model = harness.model;
  if (!model || harness.run.length === 0) return [];
  const runner = opts.runner ?? defaultCommandRunner(opts.timeoutMs ?? 5_000);
  try {
    if (model.discover) {
      const discovered = await model.discover({
        harness,
        env: opts.env ?? process.env,
        runCommand: runner,
      });
      return uniqueModels(Array.isArray(discovered) ? discovered : []);
    }
    const command = harness.run[0]!;
    const args = [...harness.run.slice(1), ...(model.listArgs ?? ['models'])];
    const output = await runner(command, args);
    return uniqueModels((model.parse ?? parseModelListOutput)(output));
  } catch {
    // Discovery is advisory (editor suggestions); failures return no models.
    return [];
  }
}
