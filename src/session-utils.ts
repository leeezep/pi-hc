/** Session id validation and normalization shared by markers and history rows. */
const SAFE_SESSION_ID_RE = /^[a-z0-9][a-z0-9._-]*$/i;

export function isValidSessionId(id: string | null | undefined): boolean {
  return typeof id === 'string' && id.length > 0 && SAFE_SESSION_ID_RE.test(id);
}

/** `<timestamp>_<uuid>.jsonl` → `<uuid>`; arbitrary ids like `PI_SESSION_FILE=sess_idx_prune` stay whole. */
export function bareSessionId(raw: string): string {
  const base = raw.replaceAll('\\', '/').split('/').pop()!.replace(/\.jsonl$/, '');
  const stripped = base.replace(/^\d{4}-\d{2}-\d{2}T[\d-]+Z_/, '');
  return isValidSessionId(stripped) ? stripped : base;
}
