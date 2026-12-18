/** Worker activity phrases (i18n default zh, en override), tool descriptions and label lifecycle. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeToolActivity, registerActivity } from '../src/activity.ts';
import { ACTIVITY_LABEL_KEY, TOOL_ACTIVE_LABEL_KEY } from '../src/family-core.ts';
import { noHerdrWarning, resolveLocale } from '../src/i18n.ts';
import { fakeCore, fakePi, fire } from './test-utils.ts';

test('resolveLocale defaults to Chinese and only switches to English when asked', () => {
  assert.equal(resolveLocale({} as NodeJS.ProcessEnv), 'zh');
  assert.equal(resolveLocale({ PI_HC_LANG: 'en' } as NodeJS.ProcessEnv), 'en');
  assert.equal(resolveLocale({ PI_HC_LANG: 'en-US' } as NodeJS.ProcessEnv), 'en');
  assert.equal(resolveLocale({ PI_HC_LANG: 'zh-CN' } as NodeJS.ProcessEnv), 'zh');
  assert.equal(resolveLocale({ PI_HC_LOCALE: 'en' } as NodeJS.ProcessEnv), 'en');
  assert.equal(resolveLocale({ PI_HC_LANG: 'fr' } as NodeJS.ProcessEnv), 'zh');
});

test('noHerdrWarning defaults to Chinese and switches to English with the locale', () => {
  assert.match(noHerdrWarning('zh'), /未检测到 Herdr\/hc 环境/);
  assert.match(noHerdrWarning('zh'), /hc_agent/);
  assert.match(noHerdrWarning('zh'), /hc_agents/);
  assert.doesNotMatch(noHerdrWarning('zh'), /、terminal/);
  assert.match(noHerdrWarning('en'), /Herdr\/hc environment not detected/);
  assert.match(noHerdrWarning('en'), /hc_agent/);
  assert.match(noHerdrWarning('en'), /hc_agents/);
  assert.doesNotMatch(noHerdrWarning('en'), /, terminal/);
});

test('describeToolActivity translates tool calls into compact zh/en phrases', () => {
  assert.equal(describeToolActivity('read', { path: '/repo/src/app.ts' }, 'zh'), '正在读取 app.ts');
  assert.equal(describeToolActivity('write', { path: '/repo/out.txt' }, 'zh'), '正在写入 out.txt');
  assert.equal(describeToolActivity('edit', { path: '/repo/README.md' }, 'zh'), '正在编辑 README.md');
  assert.equal(describeToolActivity('bash', { command: 'npm   test\n--watch' }, 'zh'), '正在运行 npm test --watch');
  assert.equal(describeToolActivity('grep', { pattern: 'TODO' }, 'zh'), '正在搜索 TODO');
  assert.equal(describeToolActivity('find', { pattern: '*.ts' }, 'zh'), '正在查找 *.ts');
  assert.equal(describeToolActivity('ls', { path: '/repo/src' }, 'zh'), '正在列出 src');
  assert.equal(describeToolActivity('ask_user_question', {}, 'zh'), '正在等待用户回答');
  assert.equal(describeToolActivity('codemode', {}, 'zh'), '正在执行代码');
  assert.equal(describeToolActivity('hc_agents', { action: 'list' }, 'zh'), '正在查看子代理');
  assert.equal(describeToolActivity('hc_agents', { action: 'send' }, 'zh'), '正在向子代理发送消息');
  assert.equal(describeToolActivity('hc_agents', { action: 'read' }, 'zh'), '正在读取子代理记录');
  assert.equal(describeToolActivity('hc_agents', { action: 'renew' }, 'zh'), '正在管理子代理');
  assert.equal(describeToolActivity('mystery', {}, 'zh'), '正在使用 mystery');
  assert.equal(describeToolActivity('read', { path: 'C:\\repo\\package.json' }, 'en'), 'reading package.json');
  assert.equal(describeToolActivity('edit', { path: '/repo/README.md' }, 'en'), 'editing README.md');
  assert.equal(describeToolActivity('mystery', {}, 'en'), 'using mystery');
  assert.equal(describeToolActivity('read', {}, 'zh'), '正在读取 .');
  assert.ok(describeToolActivity('bash', { command: 'x'.repeat(200) }, 'zh').length <= 60);
});

test('registerActivity publishes activity labels in order and clears on settled, with locale support', async () => {
  const writes: Array<Record<string, string | null>> = [];
  const client = fakeCore({ setLabels: async (labels) => { writes.push({ ...labels }); } });
  const pi = fakePi();
  const runtime = registerActivity(pi as never, { client, locale: 'zh' });

  await fire(pi, 'session_start');
  await fire(pi, 'agent_start');
  await fire(pi, 'turn_start');
  await runtime.flush();
  assert.deepEqual(writes.at(-1), { [ACTIVITY_LABEL_KEY]: '正在思考' });
  assert.equal(writes.filter((item) => item[ACTIVITY_LABEL_KEY] === '正在思考').length, 1, 'duplicate phrases are suppressed');

  await fire(pi, 'tool_execution_start', { toolCallId: 'a', toolName: 'read', args: { path: '/repo/package.json' } });
  await fire(pi, 'tool_execution_start', { toolCallId: 'b', toolName: 'bash', args: { command: 'npm test' } });
  await runtime.flush();
  assert.deepEqual(writes.at(-2), {
    [ACTIVITY_LABEL_KEY]: '正在读取 package.json',
    [TOOL_ACTIVE_LABEL_KEY]: '1',
  });
  assert.deepEqual(writes.at(-1), { [ACTIVITY_LABEL_KEY]: '正在运行 npm test' });

  await fire(pi, 'tool_execution_end', { toolCallId: 'b', toolName: 'bash', result: null, isError: false });
  await runtime.flush();
  assert.deepEqual(writes.at(-1), { [ACTIVITY_LABEL_KEY]: '正在读取 package.json' });

  await fire(pi, 'tool_execution_end', { toolCallId: 'a', toolName: 'read', result: null, isError: false });
  await runtime.flush();
  assert.deepEqual(writes.at(-1), {
    [ACTIVITY_LABEL_KEY]: '正在思考',
    [TOOL_ACTIVE_LABEL_KEY]: null,
  });

  await fire(pi, 'ui_prompt_start', { kind: 'confirm', title: 'Run?' });
  await runtime.flush();
  assert.deepEqual(writes.at(-1), { [ACTIVITY_LABEL_KEY]: '正在等待用户输入' });

  await fire(pi, 'ui_prompt_end', { kind: 'confirm' });
  await runtime.flush();
  assert.deepEqual(writes.at(-1), { [ACTIVITY_LABEL_KEY]: '正在思考' });

  await fire(pi, 'agent_settled', { aborted: false });
  await runtime.flush();
  assert.deepEqual(writes.at(-1), { [ACTIVITY_LABEL_KEY]: null });
  await fire(pi, 'session_shutdown');
  await runtime.flush();

  const englishWrites: Array<Record<string, string | null>> = [];
  const enClient = fakeCore({ setLabels: async (labels) => { englishWrites.push({ ...labels }); } });
  const enPi = fakePi();
  const enRuntime = registerActivity(enPi as never, { client: enClient, locale: 'en' });
  await fire(enPi, 'agent_start');
  await enRuntime.flush();
  assert.deepEqual(englishWrites.at(-1), { [ACTIVITY_LABEL_KEY]: 'thinking' });
  await fire(enPi, 'tool_execution_start', { toolCallId: 'c', toolName: 'edit', args: { path: '/repo/a.ts' } });
  await enRuntime.flush();
  assert.deepEqual(englishWrites.at(-1), { [ACTIVITY_LABEL_KEY]: 'editing a.ts', [TOOL_ACTIVE_LABEL_KEY]: '1' });
});
