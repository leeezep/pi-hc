/** Swallowed-error diagnostics: bounded ring buffer, formatting and opt-in PI_HC_TRACE stderr. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SWALLOW_BUFFER_MAX,
  formatSwallowedErrors,
  resetSwallowedErrors,
  swallow,
  swallowedErrors,
} from '../src/swallow.ts';

test('swallow records bounded diagnostics, formats them, and traces only when PI_HC_TRACE is set', () => {
  resetSwallowedErrors();
  assert.equal(formatSwallowedErrors(), 'swallowed errors: none this session');
  swallow('site.one', new Error('boom'));
  swallow('site.two', 'plain failure');
  assert.deepEqual(swallowedErrors().map((entry) => [entry.tag, entry.message]), [
    ['site.one', 'Error: boom'],
    ['site.two', 'plain failure'],
  ]);
  const formatted = formatSwallowedErrors();
  assert.match(formatted, /swallowed errors: 2 this session \(last 10\)/);
  assert.match(formatted, /site\.one: Error: boom/);

  for (let index = 0; index < SWALLOW_BUFFER_MAX + 5; index += 1) {
    swallow('site.bulk', `failure-${index}`);
  }
  const bounded = swallowedErrors();
  assert.equal(bounded.length, SWALLOW_BUFFER_MAX);
  assert.equal(bounded.at(-1)?.message, `failure-${SWALLOW_BUFFER_MAX + 4}`);

  const printed: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { printed.push(args); };
  try {
    swallow('site.quiet', new Error('quiet'), {});
    swallow('site.loud', new Error('loud'), { PI_HC_TRACE: '1' });
    swallow('site.disabled', new Error('disabled'), { PI_HC_TRACE: '0' });
  } finally {
    console.error = original;
  }
  assert.equal(printed.length, 1);
  assert.match(String(printed[0]?.[0]), /\[pi-hc\] swallowed site\.loud: Error: loud/);
  resetSwallowedErrors();
  assert.equal(swallowedErrors().length, 0);
});
