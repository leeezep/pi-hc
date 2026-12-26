/**
 * pi-hc extension entry point (lightweight local herdr integration).
 *
 * Keeps: hc core client, local agent family + `hc_agents`/`hc_agent`/`hc_terminal` tools, hc PTY
 * messaging, parent notices and usage ledger, chunked transcript reads, agent profiles, subagent
 * spawn/resume/worktrees, ask_user_question, and a minimal TUI widget listing live direct subagents.
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { fileURLToPath } from 'node:url';
import { registerActivity } from './activity.ts';
import { installAgentProfile } from './agent-profiles.ts';
import { configuredMaxDepth, depthPolicy, scopeFromEnv, type DepthPolicy } from './agent-policy.ts';
import { registerAgentLimits } from './agent-limits.ts';
import { registerAgentsTool } from './agents-tool.ts';
import { registerAgentsWidget } from './agents-widget.ts';
import {
  ASK_PARAMETERS,
  ASK_PROMPT_GUIDELINES,
  ASK_PROMPT_SNIPPET,
  ASK_TOOL_DESCRIPTION,
  ASK_TOOL_NAME,
  hasAskUi,
  noUiResult,
  prepareAsk,
  prepareAskArguments,
  runAsk,
} from './ask-user.ts';
import {
  contextWindowFromEnv,
  registerContextWindowOverride,
} from './context-window.ts';
import { registerChildReports } from './child-reports.ts';
import { createCoreClient } from './core-client.ts';
import {
  DELEGATION_CUSTOM_TYPE,
  buildDelegationSection,
  foldDelegation,
  parseDelegationContext,
  type DelegationContext,
} from './delegation-core.ts';
import { agentLabels, CONTEXT_WINDOW_LABEL_KEY } from './family-core.ts';
import { readHistoryTree } from './history-store.ts';
import { noHerdrWarning } from './i18n.ts';
import { ASK_OUTPUT_SCHEMA } from './output-schemas.ts';
import { registerParentNotices } from './parent-notices.ts';
import { platformPaths } from './platform-paths.ts';
import { swallow } from './swallow.ts';
import { instrumentToolDefinition, type TelemetryContext } from './telemetry-store.ts';
import { bareSessionId } from './session-utils.ts';
import { delegationPolicyPrompt } from './subagent-policy.ts';
import { registerSubagentPolicyCommand } from './subagent-policy-command.ts';
import { registerSubagentTool } from './subagent-tool.ts';
import { registerTerminalTool } from './terminal-tool.ts';
import {
  SESSION_FILE_LABEL_KEY,
  SESSION_ID_LABEL_KEY,
} from './transcript-core.ts';
import { createUsageLedger } from './usage-ledger.ts';
import { readWorkerMarker, writeWorkerMarker } from './worker-marker.ts';

export function resolveSessionFile(ctx: unknown): string | null {
  try {
    const sm = (ctx as { sessionManager?: { getSessionFile?: () => string | undefined } } | undefined)?.sessionManager;
    return sm?.getSessionFile?.() ?? process.env.PI_SESSION_FILE ?? null;
  } catch (error) {
    swallow('index.resolveSessionFile', error);
    return process.env.PI_SESSION_FILE ?? null;
  }
}

export function resolveSessionId(ctx: unknown, sessionFile: string | null): string {
  try {
    const sm = (ctx as { sessionManager?: { getSessionId?: () => string } } | undefined)?.sessionManager;
    const id = sm?.getSessionId?.();
    if (id) return bareSessionId(id);
  } catch (error) { swallow('index.resolveSessionId', error); }
  return bareSessionId(sessionFile ?? process.env.PI_SESSION_FILE ?? process.env.PI_SESSION_ID ?? '');
}

export default async function (pi: ExtensionAPI): Promise<void> {
  // A tool shell inherits its caller's environment, including any worker identity.
  // Do not claim the shell as a new root or impersonate the caller.
  if (process.env.PI_HC_TOOL_SHELL === '1') return;
  const isSubagent = process.env.PI_HC_SUBAGENT === '1';
  let warnedMissingHerdr = false;
  const agentProfile = installAgentProfile(pi);
  registerContextWindowOverride(pi);
  if (!isSubagent) {
    registerSubagentPolicyCommand(pi);
  }
  const { client, env } = createCoreClient();
  // Pi forbids action APIs (including getSettings) while the extension module is loading.
  let maxDepth = configuredMaxDepth(undefined);
  const launchScope = () => process.env.PI_HC_DEPTH !== undefined ? scopeFromEnv() : agentProfile.getScope();
  let currentPolicy: DepthPolicy = depthPolicy(launchScope(), maxDepth);
  const telemetryContext: TelemetryContext = {
    sessionKind: isSubagent ? 'child' : 'root',
    depth: currentPolicy.depth,
  };

  let sessionId = resolveSessionId(undefined, process.env.PI_SESSION_FILE ?? process.env.PI_SESSION_ID ?? null);
  let sessionFile: string | null = process.env.PI_SESSION_FILE ?? null;
  let delegation: DelegationContext | null = parseDelegationContext(process.env.PI_HC_DELEGATION);

  if (env) {
    const getOwnTaskId = () => delegation?.taskId ?? null;
    // Parent-side automatic notices and usage ledger apply wherever children can exist;
    // depth-2 leaves are read-only and spawn nothing.
    if (!currentPolicy.readOnly) {
      const usageLedger = createUsageLedger({
        pi,
        client,
        getParentSessionFile: () => sessionFile,
      });
      registerChildReports(pi, { client, env });
      registerParentNotices(pi, {
        client,
        env,
        readHistory: () => readHistoryTree(process.env.PI_CODING_AGENT_DIR || platformPaths.agentDataDir),
        accountUsage: (terminal, meta) => usageLedger.account(terminal, meta),
      });
    }
    if (!currentPolicy.readOnly) {
      registerTerminalTool(pi as never, { client, env, telemetry: telemetryContext });
    }
    let subagentRuntime: ReturnType<typeof registerSubagentTool> | undefined;
    if (currentPolicy.canSpawn && !currentPolicy.readOnly) {
      subagentRuntime = registerSubagentTool(pi, {
        client,
        env,
        extPath: fileURLToPath(import.meta.url),
        getSessionId: () => sessionId,
        getSessionFile: () => sessionFile,
        getAgentLaunch: () => agentProfile.getScope(),
        telemetry: telemetryContext,
      });
    }
    registerAgentsTool(pi, {
      client,
      env,
      getOwnTaskId,
      getSessionId: () => sessionId,
      getDepthPolicy: () => currentPolicy,
      telemetry: telemetryContext,
      renewChild: (terminal, task, limits, toolCtx) => {
        if (!subagentRuntime) {
          return Promise.reject(new Error('hc_agent spawn/resume is unavailable at this depth.'));
        }
        return subagentRuntime.renewChild(terminal, task, limits, toolCtx);
      },
    });
    if (isSubagent) {
      registerAgentLimits(pi, {
        client,
        env,
        isSubagent: true,
      });
      registerActivity(pi, { client });
    } else {
      registerAgentsWidget(pi, { client, env });
    }
  }

  function updateSessionLabels(): void {
    if (!env) return;
    const contextWindow = contextWindowFromEnv();
    void client.setLabels({
      ...agentLabels(!isSubagent),
      [CONTEXT_WINDOW_LABEL_KEY]: contextWindow !== null ? String(contextWindow) : null,
      [SESSION_FILE_LABEL_KEY]: sessionFile,
      [SESSION_ID_LABEL_KEY]: sessionId,
    }).catch((error) => { swallow('index.setLabels', error); });
  }

  pi.on('session_start', async (event, ctx) => {
    sessionFile = resolveSessionFile(ctx);
    sessionId = resolveSessionId(ctx, sessionFile);
    maxDepth = configuredMaxDepth(pi.getSettings());
    currentPolicy = depthPolicy(launchScope(), maxDepth);
    telemetryContext.depth = currentPolicy.depth;
    if (env) {
      updateSessionLabels();
    } else if (!warnedMissingHerdr) {
      warnedMissingHerdr = true;
      try {
        const ui = (ctx as { ui?: { notify?: (message: string, level?: string) => void } } | undefined)?.ui;
        ui?.notify?.(noHerdrWarning(), 'warning');
      } catch (error) {
        swallow('index.noHerdrWarning', error);
      }
    }
    if (!isSubagent) return;

    // RFC delegation identity: env (spawn) > marker > branch fold (/resume).
    if (!delegation) delegation = readWorkerMarker(sessionFile)?.delegation ?? null;
    const branchEntries = (ctx as { sessionManager?: { getBranch?: () => readonly unknown[] } })
      ?.sessionManager?.getBranch?.() ?? [];
    const folded = foldDelegation(branchEntries as Parameters<typeof foldDelegation>[0]);
    if (!delegation && folded) delegation = folded;
    if (delegation && !folded) {
      try {
        pi.appendEntry(DELEGATION_CUSTOM_TYPE, { version: 1, ...delegation, ts: Date.now() });
      } catch (error) {
        swallow('index.appendDelegationEntry', error);
      }
    }
    if (sessionFile) writeWorkerMarker(sessionFile, delegation ?? undefined);
    void event;
  });

  pi.on('session_tree', async (_event, ctx) => {
    sessionFile = resolveSessionFile(ctx);
    sessionId = resolveSessionId(ctx, sessionFile);
    updateSessionLabels();
  });

  pi.on('before_agent_start', async (event) => {
    const sections = (event as { systemPromptOptions?: { sections?: Record<string, string> } }).systemPromptOptions?.sections;
    if (!sections) return;
    if (env && currentPolicy.canSpawn && !currentPolicy.readOnly) {
      sections['pi-hc-policy'] = delegationPolicyPrompt(pi.getSettings());
    } else delete sections['pi-hc-policy'];
    if (!isSubagent) return;
    if (delegation) sections['pi-hc-delegation'] = buildDelegationSection(delegation, env?.terminalId ?? '');
    else delete sections['pi-hc-delegation'];
  });

  /* ── ask_user_question (interactive workers and masters; never a read-only leaf) ── */
  if (currentPolicy.readOnly) return;
  pi.registerTool(instrumentToolDefinition({
    name: ASK_TOOL_NAME,
    label: 'Ask User',
    description: ASK_TOOL_DESCRIPTION,
    promptSnippet: ASK_PROMPT_SNIPPET,
    promptGuidelines: ASK_PROMPT_GUIDELINES,
    parameters: ASK_PARAMETERS,
    outputSchema: ASK_OUTPUT_SCHEMA,
    prepareArguments: prepareAskArguments,
    async execute(_tc: string, params: unknown, signal?: AbortSignal, _upd?: unknown, ctx?: unknown) {
      const prepared = prepareAsk(params);
      if (!prepared.ok) return prepared.result;
      const ui = ctx && typeof ctx === 'object' ? (ctx as { ui?: unknown }).ui : undefined;
      if (!hasAskUi(ui)) return noUiResult();
      return await runAsk(prepared.spec, ui, signal instanceof AbortSignal ? signal : undefined);
    },
  }, telemetryContext));
}
