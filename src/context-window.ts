/**
 * Per-subagent context window override: the master passes PI_HC_CONTEXT_WINDOW when spawning a
 * worker; the worker clones its active model with the requested contextWindow at session_start so
 * Pi's compaction threshold and footer/widget usage stats use that budget. Best effort: a worker
 * without auth or without an active model keeps the catalog context window.
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { swallow } from './swallow.ts';
import type { ThinkingLevel } from './thinking.ts';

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

type ContextWindowPi = Pick<ExtensionAPI, 'on' | 'setModel'>
  & Partial<Pick<ExtensionAPI, 'getThinkingLevel' | 'setThinkingLevel'>>;

export function registerContextWindowOverride(
  pi: ContextWindowPi,
  options: ContextWindowOverrideOptions = {},
): void {
  pi.on('session_start', async (_event, ctx) => {
    const override = contextWindowFromEnv(options.env ?? process.env);
    if (override === null) return;
    const current = ctx.model;
    if (!current || current.contextWindow === override) return;

    // Pi's setModel applies the model's own/default thinking level, which can clobber the
    // explicit --thinking level the worker was launched with. Save it before swapping models.
    let previousThinking: ThinkingLevel | undefined;
    if (typeof pi.getThinkingLevel === 'function' && typeof pi.setThinkingLevel === 'function') {
      try {
        previousThinking = pi.getThinkingLevel();
      } catch (error) {
        swallow('context-window.getThinkingLevel', error);
      }
    }

    try {
      await pi.setModel({ ...current, contextWindow: override });
    } catch (error) {
      swallow('context-window.setModel', error);
      /* Keep the catalog context window if the host rejects the clone. */
      return;
    }

    if (previousThinking !== undefined && typeof pi.setThinkingLevel === 'function') {
      try {
        pi.setThinkingLevel(previousThinking);
      } catch (error) {
        swallow('context-window.setThinkingLevel', error);
      }
    }
  });
}
