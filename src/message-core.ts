/** Shared validation for agent messages sent through hc `terminal.send` (PTY). */
export const MAX_AGENT_MESSAGE_LENGTH = 16_000;

export function validateAgentMessage(raw: unknown): string {
  const normalized = String(raw ?? '').replace(/\r\n/g, '\n').trim();
  if (!normalized) throw new Error('Message must not be empty.');
  if (normalized.length > MAX_AGENT_MESSAGE_LENGTH) {
    throw new Error(`Message must be at most ${MAX_AGENT_MESSAGE_LENGTH} characters.`);
  }
  if (/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(normalized)) {
    throw new Error('Message must not contain terminal control characters.');
  }
  return normalized;
}
