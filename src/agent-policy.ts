/** Delegation depth policy shared by launch construction and the running child. */
import type { AgentScope } from './agent-profiles.ts';

export const DEFAULT_MAX_DEPTH = 2;
export const DEPTH_ENV = 'PI_HC_DEPTH';
export const MAX_DEPTH_ENV = 'PI_HC_MAX_DEPTH';
export const MAX_TURNS_ENV = 'PI_HC_MAX_TURNS';
export const MAX_STEPS_ENV = 'PI_HC_MAX_STEPS';
export const DEPTH_LABEL_KEY = 'pihc.depth';
export const MAX_DEPTH_LABEL_KEY = 'pihc.max-depth';
export const FORK_LABEL_KEY = 'pihc.fork-of';

/** The leaf allowlist deliberately excludes bash, codemode, edit, write and every unknown tool. */
export const READ_ONLY_TOOLS = ['read', 'grep', 'find', 'ls', 'hc_agents'] as const;

export interface DepthPolicy {
  depth: number;
  maxDepth: number;
  readOnly: boolean;
  canSpawn: boolean;
}

export function positiveLimit(value: unknown, name: string): number | null {
  if (value === undefined || value === null || value === '') return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`\`${name}\` must be a positive integer.`);
  }
  return parsed;
}

export function configuredMaxDepth(settings?: unknown, env: NodeJS.ProcessEnv = process.env): number {
  const rawEnv = env[MAX_DEPTH_ENV];
  if (rawEnv !== undefined && rawEnv !== '') {
    const parsed = Number(rawEnv);
    if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`${MAX_DEPTH_ENV} must be a non-negative integer.`);
    return parsed;
  }
  const root = settings && typeof settings === 'object' ? (settings as Record<string, unknown>)['pi-hc'] : undefined;
  const raw = root && typeof root === 'object' ? (root as Record<string, unknown>).maxDepth : undefined;
  if (raw === undefined || raw === null || raw === '') return DEFAULT_MAX_DEPTH;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
    throw new Error('Invalid pi-hc.maxDepth: expected a non-negative integer.');
  }
  return raw;
}

export function depthPolicy(scope?: AgentScope, fallbackMaxDepth = DEFAULT_MAX_DEPTH): DepthPolicy {
  const depth = scope?.depth ?? 0;
  const maxDepth = scope?.maxDepth ?? fallbackMaxDepth;
  return {
    depth,
    maxDepth,
    readOnly: maxDepth >= 0 && depth >= maxDepth,
    canSpawn: maxDepth < 0 || depth < maxDepth,
  };
}

export function scopeFromEnv(env: NodeJS.ProcessEnv = process.env): AgentScope {
  const rawDepth = Number(env[DEPTH_ENV] ?? 0);
  const depth = Number.isSafeInteger(rawDepth) && rawDepth >= 0 ? rawDepth : 0;
  let maxDepth: number | undefined;
  try { maxDepth = configuredMaxDepth(undefined, env); } catch { maxDepth = DEFAULT_MAX_DEPTH; }
  return { depth, ...(maxDepth !== undefined ? { maxDepth } : {}) };
}

export function readOnlyTools(active: readonly string[]): string[] {
  return READ_ONLY_TOOLS.filter((name) => active.includes(name));
}

export function limitEnv(maxTurns: number | null, maxSteps: number | null): Record<string, string> {
  return {
    ...(maxTurns !== null ? { [MAX_TURNS_ENV]: String(maxTurns) } : {}),
    ...(maxSteps !== null ? { [MAX_STEPS_ENV]: String(maxSteps) } : {}),
  };
}
