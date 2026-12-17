/** Thinking levels accepted by Pi's worker launch flags. */
export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

const THINKING_RANK = new Map<ThinkingLevel, number>(THINKING_LEVELS.map((level, index) => [level, index]));

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === 'string' && (THINKING_LEVELS as readonly string[]).includes(value);
}

/** Parse an optional `model:level` suffix; a bare `:level` overrides thinking while keeping the model default. */
export function splitModelThinkingSuffix(value: string): { model: string | null; thinking: ThinkingLevel | null } {
  const trimmed = value.trim();
  if (!trimmed) return { model: null, thinking: null };
  const colon = trimmed.lastIndexOf(':');
  if (colon === -1) return { model: trimmed, thinking: null };
  const suffix = trimmed.slice(colon + 1);
  if (!isThinkingLevel(suffix)) {
    if (colon === 0) {
      throw new Error(`Invalid thinking level "${suffix}". Supported levels: ${THINKING_LEVELS.join(', ')}.`);
    }
    return { model: trimmed, thinking: null };
  }
  const model = trimmed.slice(0, colon).trim();
  return { model: model || null, thinking: suffix };
}

/** Resolve the optional `pi-hc.maxThinking` ceiling from Pi's merged settings. */
export function maxThinkingFromSettings(settings: unknown): ThinkingLevel | null {
  if (settings === null || typeof settings !== 'object' || Array.isArray(settings)) return null;
  const section = (settings as Record<string, unknown>)['pi-hc'];
  if (section === undefined || section === null) return null;
  if (typeof section !== 'object' || Array.isArray(section)) {
    throw new Error('Invalid pi-hc settings; expected an object.');
  }
  const raw = (section as Record<string, unknown>).maxThinking;
  if (raw === undefined || raw === null || raw === '') return null;
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!isThinkingLevel(trimmed)) {
    throw new Error(`Invalid pi-hc.maxThinking "${String(raw)}". Expected one of ${THINKING_LEVELS.join(', ')}.`);
  }
  return trimmed;
}

/** Enforce a hard thinking ceiling before a child starts. */
export function assertThinkingWithinCeiling(
  thinking: ThinkingLevel | null | undefined,
  ceiling: ThinkingLevel | null | undefined,
): void {
  if (!thinking || !ceiling) return;
  const rank = THINKING_RANK.get(thinking);
  const ceilingRank = THINKING_RANK.get(ceiling);
  if (rank === undefined || ceilingRank === undefined || rank <= ceilingRank) return;
  throw new Error(`Thinking level "${thinking}" exceeds configured maximum "${ceiling}" (pi-hc.maxThinking).`);
}
