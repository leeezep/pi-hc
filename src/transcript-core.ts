/**
 * Session labels and local transcript reading for `hc_agents action read`. Transcript lines are read
 * through core `file.read` with offset/limit chunks (no whole-file read); parsing follows the
 * current Pi branch by walking parentId back from the newest entry.
 */
import { basename, dirname, join } from 'node:path';

export const SESSION_FILE_LABEL_KEY = 'pihc.session';
export const SESSION_ID_LABEL_KEY = 'pihc.session-id';
export const CHILD_SESSIONS_DIR = 'hc-children';
export const MAX_TRANSCRIPT_MESSAGE_LENGTH = 4_000;
const FIRST_WINDOW_LINES = 100;

export interface TranscriptMessage {
  role: 'user' | 'assistant';
  text: string;
  timestamp?: string;
  truncated?: true;
}

export interface TranscriptResult {
  session_file: string;
  messages: TranscriptMessage[];
}

interface TranscriptEntry {
  type?: string;
  id?: string;
  parentId?: string | null;
  timestamp?: string;
  message?: { role?: string; content?: unknown };
  customType?: string;
  content?: unknown;
}

export interface TranscriptFileChunk {
  text: string;
  first: number;
  last: number;
  lines: number;
}

export interface TranscriptFileReader {
  fileRead(path: string, opts?: { offset?: number; limit?: number; cwd?: string }): Promise<TranscriptFileChunk>;
}

/** Pi's workspace session directory name (sessions/<slug>/<file>.jsonl). */
export function sessionSlug(cwd: string): string {
  return `--${cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`;
}

/**
 * Keep worker sessions out of the parent workspace's `/resume` list. A custom session directory
 * (or an already nested worker dir) gets one `hc-children` level; the default layout nests under
 * the child's workspace slug.
 */
export function childSessionDir(parentDir: string, parentCwd: string, childCwd: string): string | undefined {
  if (!parentDir) return undefined;
  const dir = basename(parentDir) === CHILD_SESSIONS_DIR ? dirname(parentDir) : parentDir;
  if (basename(dir) !== sessionSlug(parentCwd)) return join(dir, CHILD_SESSIONS_DIR);
  return join(dirname(dir), sessionSlug(childCwd), CHILD_SESSIONS_DIR);
}

function textOfContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block): block is { type?: unknown; text?: unknown } => Boolean(block) && typeof block === 'object')
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text as string)
    .join('\n');
}

function toMessage(entry: TranscriptEntry): TranscriptMessage | undefined {
  if (entry.type !== 'message') return undefined;
  const role = entry.message?.role;
  if (role !== 'user' && role !== 'assistant') return undefined;
  const raw = textOfContent(entry.message?.content).trim();
  if (!raw) return undefined;
  const base = { role: role as 'user' | 'assistant', ...(entry.timestamp ? { timestamp: entry.timestamp } : {}) };
  if (raw.length <= MAX_TRANSCRIPT_MESSAGE_LENGTH) return { ...base, text: raw };
  return { ...base, text: raw.slice(0, MAX_TRANSCRIPT_MESSAGE_LENGTH), truncated: true };
}

function parseEntry(line: string): TranscriptEntry | undefined {
  try {
    return JSON.parse(line) as TranscriptEntry;
  } catch {
    return undefined;
  }
}

/**
 * Read the last `limit` user/assistant messages on the session's current branch using bounded
 * `file.read` ranges: line 1 validates the header, then tail windows widen until the parent chain
 * is complete or the file start is reached.
 */
export async function readTranscript(
  client: TranscriptFileReader,
  sessionFile: string,
  expectedSessionId: string,
  limit: number,
): Promise<TranscriptResult> {
  const read = (offset: number, count: number) => client.fileRead(sessionFile, { offset, limit: count });
  const range = async (from: number, to: number): Promise<string[]> => {
    const lines: string[] = [];
    let at = from;
    while (at <= to) {
      const chunk = await read(at, to - at + 1);
      if (chunk.last < chunk.first || chunk.last < at) break;
      const count = chunk.last - chunk.first + 1;
      lines.push(...chunk.text.split('\n').slice(0, count));
      at = chunk.last + 1;
    }
    return lines;
  };

  const head = await read(1, 1);
  if (head.lines === 0 || !head.text.trim()) throw new Error('Session file is empty.');
  const header = parseEntry(head.text.split('\n')[0] ?? '');
  if (!header) throw new Error('Session file header is not valid JSON.');
  if (header.type !== 'session' || header.id !== expectedSessionId) {
    throw new Error('Session file does not hold its reported session.');
  }
  if (head.lines <= 1) return { session_file: sessionFile, messages: [] };

  const entries = new Map<string, TranscriptEntry>();
  let leaf: TranscriptEntry | undefined;
  let end = head.lines;
  let size = FIRST_WINDOW_LINES;
  for (;;) {
    const start = Math.max(2, end - size + 1);
    if (start <= end) {
      for (const raw of await range(start, end)) {
        if (!raw.trim()) continue;
        const entry = parseEntry(raw);
        if (!entry?.id) continue;
        entries.set(entry.id, entry);
        if (end === head.lines) leaf = entry;
      }
    }
    if (leaf) {
      const messages: TranscriptMessage[] = [];
      const visited = new Set<string>();
      let missing = false;
      for (let entry: TranscriptEntry | undefined = leaf; entry && messages.length < limit;) {
        if (entry.id) visited.add(entry.id);
        const message = toMessage(entry);
        if (message) messages.push(message);
        if (!entry.parentId) break;
        if (visited.has(entry.parentId)) break;
        entry = entries.get(entry.parentId);
        missing = !entry;
      }
      if (!missing || start === 2) return { session_file: sessionFile, messages: messages.reverse() };
    } else if (start === 2) {
      return { session_file: sessionFile, messages: [] };
    }
    if (start === 2) return { session_file: sessionFile, messages: [] };
    end = start - 1;
    size *= 4;
  }
}
