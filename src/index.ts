/**
 * pi-hc extension entry point (lightweight local herdr integration).
 *
 * Keeps: hc core client, local agent family + `hc_agents` tool, hc PTY messaging, health notices,
 * chunked transcript reads, agent profiles, subagent spawn/resume, ask_user_question, and a
 * minimal TUI widget listing live direct subagents.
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
import { createCoreClient } from './core-client.ts';
import {
  DELEGATION_CUSTOM_TYPE,
  buildDelegationSection,
  foldDelegation,
  parseDelegationContext,
  type DelegationContext,
} from './delegation-core.ts';
import { agentLabels, CONTEXT_WINDOW_LABEL_KEY } from './family-core.ts';
import { registerHealth } from './health.ts';
import { noHerdrWarning } from './i18n.ts';
import { ASK_OUTPUT_SCHEMA } from './output-schemas.ts';
import { bareSessionId } from './session-utils.ts';
import { registerSubagentTool } from './subagent-tool.ts';
import {
  SESSION_FILE_LABEL_KEY,
  SESSION_ID_LABEL_KEY,
} from './transcript-core.ts';
import { readWorkerMarker, writeWorkerMarker } from './worker-marker.ts';

export function resolveSessionFile(ctx: unknown): string | null {
  try {
    const sm = (ctx as { sessionManager?: { getSessionFile?: () => string | undefined } } | undefined)?.sessionManager;
    return sm?.getSessionFile?.() ?? process.env.PI_SESSION_FILE ?? null;
  } catch {
    return process.env.PI_SESSION_FILE ?? null;
  }
}

export function resolveSessionId(ctx: unknown, sessionFile: string | null): string {
  if (sessionFile) return bareSessionId(sessionFile);
  try {
    const sm = (ctx as { sessionManager?: { getSessionId?: () => string } } | undefined)?.sessionManager;
    const id = sm?.getSessionId?.();
    if (id) return bareSessionId(id);
  } catch { /* fall through */ }
  return bareSessionId(process.env.PI_SESSION_FILE ?? process.env.PI_SESSION_ID ?? '');
}

export default async function (pi: ExtensionAPI): Promise<void> {
  const isSubagent = process.env.PI_HC_SUBAGENT === '1';
  let warnedMissingHerdr = false;
  const agentProfile = installAgentProfile(pi);
  registerContextWindowOverride(pi);
  const { client, env } = createCoreClient();
  // Pi forbids action APIs (including getSettings) while the extension module is loading.
  let maxDepth = configuredMaxDepth(undefined);
  const launchScope = () => process.env.PI_HC_DEPTH !== undefined ? scopeFromEnv() : agentProfile.getScope();
  let currentPolicy: DepthPolicy = depthPolicy(launchScope(), maxDepth);

  let sessionId = resolveSessionId(undefined, process.env.PI_SESSION_FILE ?? process.env.PI_SESSION_ID ?? null);
  let sessionFile: string | null = process.env.PI_SESSION_FILE ?? null;
  let delegation: DelegationContext | null = parseDelegationContext(process.env.PI_HC_DELEGATION);

  if (env) {
    const health = registerHealth(pi, { client, env });
    let subagentRuntime: ReturnType<typeof registerSubagentTool> | undefined;
    if (currentPolicy.canSpawn && !currentPolicy.readOnly) {
      subagentRuntime = registerSubagentTool(pi, {
        client,
        env,
        extPath: fileURLToPath(import.meta.url),
        getSessionId: () => sessionId,
        getSessionFile: () => sessionFile,
        getAgentLaunch: () => agentProfile.getScope(),
      });
    }
    registerAgentsTool(pi, {
      client,
      env,
      onParentReport: health.markParentReported,
      getDepthPolicy: () => currentPolicy,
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

  pi.on('session_start', async (event, ctx) => {
    sessionFile = resolveSessionFile(ctx);
    sessionId = resolveSessionId(ctx, sessionFile);
    maxDepth = configuredMaxDepth(pi.getSettings());
    currentPolicy = depthPolicy(launchScope(), maxDepth);
    if (env) {
      const contextWindow = contextWindowFromEnv();
      void client.setLabels({
        ...agentLabels(!isSubagent),
        [CONTEXT_WINDOW_LABEL_KEY]: contextWindow !== null ? String(contextWindow) : null,
        [SESSION_FILE_LABEL_KEY]: sessionFile,
        [SESSION_ID_LABEL_KEY]: sessionId,
      });
    } else if (!warnedMissingHerdr) {
      warnedMissingHerdr = true;
      try {
        const ui = (ctx as { ui?: { notify?: (message: string, level?: string) => void } } | undefined)?.ui;
        ui?.notify?.(noHerdrWarning(), 'warning');
      } catch {
        /* UI may be unavailable in non-interactive modes. */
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
      } catch {
        /* Best effort; the marker already carries the identity. */
      }
    }
    if (sessionFile) writeWorkerMarker(sessionFile, delegation ?? undefined);
    void event;
  });

  pi.on('session_tree', async (_event, ctx) => {
    sessionFile = resolveSessionFile(ctx);
    sessionId = resolveSessionId(ctx, sessionFile);
    if (env) {
      const contextWindow = contextWindowFromEnv();
      void client.setLabels({
        ...agentLabels(!isSubagent),
        [CONTEXT_WINDOW_LABEL_KEY]: contextWindow !== null ? String(contextWindow) : null,
        [SESSION_FILE_LABEL_KEY]: sessionFile,
        [SESSION_ID_LABEL_KEY]: sessionId,
      });
    }
  });

  pi.on('before_agent_start', async (event) => {
    if (!isSubagent) return;
    const sections = (event as { systemPromptOptions?: { sections?: Record<string, string> } }).systemPromptOptions?.sections;
    if (!sections) return;
    if (delegation) sections['pi-hc-delegation'] = buildDelegationSection(delegation, env?.terminalId ?? '');
    else delete sections['pi-hc-delegation'];
  });

  /* ── ask_user_question (interactive workers and masters; never a read-only leaf) ── */
  if (currentPolicy.readOnly) return;
  pi.registerTool({
    name: ASK_TOOL_NAME,
    label: 'Ask User',
    description: ASK_TOOL_DESCRIPTION,
    promptGuidelines: ASK_PROMPT_GUIDELINES,
    parameters: ASK_PARAMETERS,
    outputSchema: ASK_OUTPUT_SCHEMA,
    prepareArguments: prepareAskArguments,
    async execute(_tc, params, signal, _upd, ctx) {
      const prepared = prepareAsk(params);
      if (!prepared.ok) return prepared.result;
      const ui = ctx && typeof ctx === 'object' && 'ui' in ctx ? ctx.ui : undefined;
      if (!hasAskUi(ui)) return noUiResult();
      return await runAsk(prepared.spec, ui, signal instanceof AbortSignal ? signal : undefined);
    },
  });
}
