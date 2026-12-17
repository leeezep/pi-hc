/**
 * Pi accepts both thrown errors and `isError:true` results (docs/extensions.md, "Signaling
 * errors"). This extension consistently throws for hard failures through `toolError()`, while
 * deliberate non-failures (empty result set, "no match within Xms", a pane that
 * has not produced output yet) stay normal results.
 *
 * The leading "Error: " text is stripped: the provider's tool-result error channel and pi's red
 * rendering already mark it, and keeping it would double the prefix once pi formats a thrown error.
 */
export class ToolError extends Error {
  constructor(message: string) {
    super(String(message).replace(/^Error:\s*/, ''));
    this.name = 'ToolError';
  }
}

export function toolError(message: string): never {
  throw new ToolError(message);
}
