/** Model :level suffix parsing and pi-hc.maxThinking ceiling helpers. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  assertThinkingWithinCeiling,
  maxThinkingFromSettings,
  splitModelThinkingSuffix,
} from '../src/thinking.ts';

test('splitModelThinkingSuffix strips a known level while leaving model ids with colons intact', () => {
  assert.deepEqual(splitModelThinkingSuffix(''), { model: null, thinking: null });
  assert.deepEqual(splitModelThinkingSuffix('magpie/auto/deepseek-v4.1-flash'), {
    model: 'magpie/auto/deepseek-v4.1-flash',
    thinking: null,
  });
  assert.deepEqual(splitModelThinkingSuffix('magpie/auto/deepseek-v4.1-flash:high'), {
    model: 'magpie/auto/deepseek-v4.1-flash',
    thinking: 'high',
  });
  assert.deepEqual(splitModelThinkingSuffix(':xhigh'), { model: null, thinking: 'xhigh' });
  assert.deepEqual(splitModelThinkingSuffix('provider:model'), { model: 'provider:model', thinking: null });
  assert.throws(() => splitModelThinkingSuffix(':turbo'), /Invalid thinking level "turbo"/);
});

test('maxThinkingFromSettings reads pi-hc.maxThinking and rejects malformed values', () => {
  assert.equal(maxThinkingFromSettings(undefined), null);
  assert.equal(maxThinkingFromSettings({}), null);
  assert.equal(maxThinkingFromSettings({ 'pi-hc': {} }), null);
  assert.equal(maxThinkingFromSettings({ 'pi-hc': { maxThinking: 'high' } }), 'high');
  assert.throws(() => maxThinkingFromSettings({ 'pi-hc': 'bad' }), /Invalid pi-hc settings/);
  assert.throws(() => maxThinkingFromSettings({ 'pi-hc': { maxThinking: 'turbo' } }), /Invalid pi-hc\.maxThinking/);
  assert.throws(() => maxThinkingFromSettings({ 'pi-hc': { maxThinking: 3 } }), /Invalid pi-hc\.maxThinking/);
});

test('assertThinkingWithinCeiling accepts only levels at or below the configured maximum', () => {
  assert.doesNotThrow(() => assertThinkingWithinCeiling(null, 'low'));
  assert.doesNotThrow(() => assertThinkingWithinCeiling('low', null));
  assert.doesNotThrow(() => assertThinkingWithinCeiling('medium', 'high'));
  assert.doesNotThrow(() => assertThinkingWithinCeiling('high', 'high'));
  assert.throws(() => assertThinkingWithinCeiling('xhigh', 'high'), /exceeds configured maximum "high"/);
  assert.throws(() => assertThinkingWithinCeiling('max', 'xhigh'), /exceeds configured maximum "xhigh"/);
});
