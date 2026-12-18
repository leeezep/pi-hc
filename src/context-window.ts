/**
 * Per-subagent context window override: the master passes PI_HC_CONTEXT_WINDOW when spawning a
 * worker; the worker clones its active model with the requested contextWindow at session_start so
 * Pi's compaction threshold and footer/widget usage stats use that budget. Best effort: a worker
 * without auth or without an active model keeps the catalog context window.
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { swallow } from './swallow.ts';

export const CONTEXT_WINDOW_ENV = 'PI_HC_CONTEXT_WINDOW';

export function parseContextWindow(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

export function contextWindowFromEnv(env: NodeJS.ProcessEnv = process.env): number | null {
  return parseContextWindow(env[CONTEXT_WINDOW_ENV]);
}

export interface ContextWindowOverrideOptions {
  /** Environment snapshot override for tests. */
  env?: NodeJS.ProcessEnv;
}

export function registerContextWindowOverride(
  pi: Pick<ExtensionAPI, 'on' | 'setModel'>,
  options: ContextWindowOverrideOptions = {},
): void {
  pi.on('session_start', async (_event, ctx) => {
    const override = contextWindowFromEnv(options.env ?? process.env);
    if (override === null) return;
    const current = ctx.model;
    if (!current || current.contextWindow === override) return;
    try {
      await pi.setModel({ ...current, contextWindow: override });
    } catch (error) {
      swallow('context-window.setModel', error);
      /* Keep the catalog context window if the host rejects the clone. */
    }
  });
}
