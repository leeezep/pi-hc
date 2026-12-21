/**
 * Activity phrases published by pi-hc subagents. Defaults to Chinese (zh); set PI_HC_LANG=en
 * to switch the worker activity text to English. Widget metrics stay in Pi's footer style.
 */
export type Locale = 'zh' | 'en';

export const DEFAULT_LOCALE: Locale = 'zh';

export interface ActivityMessages {
  thinking: string;
  reading(target: string): string;
  writing(target: string): string;
  editing(target: string): string;
  running(command: string): string;
  searching(pattern: string): string;
  finding(pattern: string): string;
  listing(path: string): string;
  waitingForInput: string;
  waitingForAnswer: string;
  usingTool(tool: string): string;
  executingCode: string;
  listingAgents: string;
  sendingToAgent: string;
  readingAgent: string;
  managingAgents: string;
}

const ZH: ActivityMessages = {
  thinking: '正在思考',
  reading: (target) => `正在读取 ${target}`,
  writing: (target) => `正在写入 ${target}`,
  editing: (target) => `正在编辑 ${target}`,
  running: (command) => `正在运行 ${command}`,
  searching: (pattern) => `正在搜索 ${pattern}`,
  finding: (pattern) => `正在查找 ${pattern}`,
  listing: (path) => `正在列出 ${path}`,
  waitingForInput: '正在等待用户输入',
  waitingForAnswer: '正在等待用户回答',
  usingTool: (tool) => `正在使用 ${tool}`,
  executingCode: '正在执行代码',
  listingAgents: '正在查看子代理',
  sendingToAgent: '正在向子代理发送消息',
  readingAgent: '正在读取子代理记录',
  managingAgents: '正在管理子代理',
};

const EN: ActivityMessages = {
  thinking: 'thinking',
  reading: (target) => `reading ${target}`,
  writing: (target) => `writing ${target}`,
  editing: (target) => `editing ${target}`,
  running: (command) => `running ${command}`,
  searching: (pattern) => `searching ${pattern}`,
  finding: (pattern) => `finding ${pattern}`,
  listing: (path) => `listing ${path}`,
  waitingForInput: 'waiting for user input',
  waitingForAnswer: 'waiting for an answer',
  usingTool: (tool) => `using ${tool}`,
  executingCode: 'running code',
  listingAgents: 'listing subagents',
  sendingToAgent: 'sending to a subagent',
  readingAgent: 'reading a subagent transcript',
  managingAgents: 'managing subagents',
};

/** Resolve PI_HC_LANG/PI_HC_LOCALE; Chinese is the default unless an English locale is asked for. */
export function resolveLocale(env: NodeJS.ProcessEnv = process.env): Locale {
  const raw = (env.PI_HC_LANG ?? env.PI_HC_LOCALE ?? '').trim().toLowerCase();
  return raw.startsWith('en') ? 'en' : DEFAULT_LOCALE;
}

export function activityMessages(locale: Locale = resolveLocale()): ActivityMessages {
  return locale === 'en' ? EN : ZH;
}

/** Startup warning shown when Pi is launched outside a Herdr/hc terminal. */
export function noHerdrWarning(locale: Locale = resolveLocale()): string {
  return locale === 'en'
    ? 'pi-hc: Herdr/hc environment not detected (HC_TERMINAL_ID and HC_TERMINAL_SOCKET are missing). hc_agent, hc_agents, hc_terminal and the subagent widget were not registered; start Pi from a Herdr/hc terminal to enable them.'
    : 'pi-hc: 未检测到 Herdr/hc 环境（缺少 HC_TERMINAL_ID / HC_TERMINAL_SOCKET），已跳过注册 hc_agent、hc_agents、hc_terminal 工具和子代理 widget；请在 Herdr/hc 终端中启动 Pi 以启用。';
}
