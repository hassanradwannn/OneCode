/** The local Core harness shared by API transports. Remote models never supply caller identity. */
import { effectiveCapabilities, getConfig } from "../config.js";
import { getSession, readLatestUserMessage } from "../session/store.js";
import { listInputs } from "../session/input.js";
import { withMcpProvider } from "../mcp/provider-context.js";
import { createRegistrar, type ToolContext } from "../mcp/kernel.js";
import { registerCoreTools } from "../mcp/tools-core.js";
import { registerCodeMode } from "../mcp/code-mode-tool.js";
import { emptyEvidence, type CallContext } from "../mcp/call-context.js";
import { withManagedSkills } from "../skill-access.js";
import { apiInputOwner } from "./providers.js";
import { isLocalApiProvider, type ChatProvider } from "../../shared/chat-provider.js";
import type { ApiTool } from "./types.js";
import type { OutputPublication } from '../codex/unified-exec.js';
import type { ApiWebObserver } from './web-preview.js';

export type OwnedTurn = { provider?: ChatProvider; sessionId: string; conversationId: string; inputId: string;
  messageId: string; turnId: string; signal: AbortSignal };

/** Exact admitted outbox + session + question + turn; no model-supplied identity. */
export async function currentApiTurn(turn: OwnedTurn): Promise<boolean> {
  if (turn.signal.aborted) return false;
  const session = await getSession(turn.sessionId);
  if (!session || session.conversationId !== turn.conversationId || session.activeTurnId !== turn.turnId) return false;
  const input = (await listInputs()).find(row => row.id === turn.inputId);
  if (!input || input.sessionId !== turn.sessionId || input.conversationId !== turn.conversationId ||
      input.owner !== apiInputOwner(turn.provider ?? 'openrouter') ||
      input.state !== "sent" || input.deliveredAt === undefined || input.cancelledByUser) return false;
  if (input.apiWorker && !await (await import('./workers.js')).apiWorkerInputCurrent(input)) return false;
  const latest = await readLatestUserMessage(turn.sessionId);
  if (turn.signal.aborted || latest?.messageId !== turn.messageId) return false;
  if (input.purpose === 'api-compaction-resume') return input.apiCompactionResume?.questionId === turn.messageId;
  return input.messageId === turn.messageId && latest.inputId === turn.inputId;
}

function compactText(value: unknown, limit: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.replace(/\s+/g, ' ').trim();
  if (!cleaned) return undefined;
  if (cleaned.length <= limit) return cleaned;
  const sentence = cleaned.slice(0, limit);
  const dot = sentence.lastIndexOf('. ');
  if (dot >= Math.floor(limit * 0.55)) return sentence.slice(0, dot + 1);
  return sentence.slice(0, limit - 1).trimEnd() + '…';
}

function compactSchemaNode(node: unknown, depth = 0): unknown {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(item => compactSchemaNode(item, depth + 1));
  const src = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(src)) {
    if (key === 'title' || key === '$schema') continue;
    if (key === 'description') {
      const short = compactText(value, depth === 0 ? 180 : 120);
      if (short) out[key] = short;
      continue;
    }
    out[key] = compactSchemaNode(value, depth + 1);
  }
  return out;
}

/** Trim verbose multi-paragraph prose from tool schemas for local 32K models while
 * keeping every tool name, parameter, type, enum, and required field intact. */
export function compactLocalToolDeclaration(tool: ApiTool): ApiTool {
  const description = tool.function.name === 'exec'
    ? 'Run short isolated JS composing tools via await tools.<name>(args) and emitting output with text(v)/image(v). Inspect ALL_TOOLS for schemas. Fresh runtime, no Node/fs/net.'
    : compactText(tool.function.description, 240) ?? tool.function.description;
  return {
    type: 'function',
    function: {
      name: tool.function.name,
      description,
      parameters: compactSchemaNode(tool.function.parameters) as object
    }
  };
}

export function apiTools(turn: OwnedTurn, observeWeb?: ApiWebObserver) {
  const provider = turn.provider ?? 'openrouter';
  const local = isLocalApiProvider(provider);
  const current = () => currentApiTurn(turn);
  const registry = () => withMcpProvider(provider, () => {
    const config = getConfig();
    const ctx: ToolContext = withManagedSkills({ roots: config.roots, caps: effectiveCapabilities(config),
      readOnly: config.readOnly, sessionTools: config.sessions.record, agentTools: config.multiAgent.enabled,
      privacyScreenshots: config.ui.privacyScreenshots });
    const reg = createRegistrar(null, ctx, "core");
    registerCoreTools(reg);
    registerCodeMode(reg, (name, args, parent) => registry().invokeNested(name, args, parent),
      { windowsDesktop: process.platform === 'win32', surface: 'core' });
    return reg;
  });
  return {
    // Rebuild on every API request and every call: newly approved roots/tools are live immediately.
    get declarations(): ApiTool[] {
      const list = registry().descriptions().filter(item => /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(item.name))
        .map(item => ({ type: "function" as const, function: { name: item.name,
          description: item.description, parameters: item.inputSchema } }));
      return local ? list.map(compactLocalToolDeclaration) : list;
    },
    async invoke(name: string, args: unknown, publication?: OutputPublication) {
      const receipt = publication ?? { completedAt: null, failed: false };
      const context: CallContext = {
        startedAt: Date.now(), transportKey: null, agent: null, allowUnattributed: false,
        caller: { transportKey: null, requestId: null, conversationId: turn.conversationId,
          sessionId: turn.sessionId }, localApiTurnId: turn.turnId, localApiCurrent: current, localApiWeb: observeWeb,
        outcome: null, evidence: emptyEvidence(), publication: receipt
      };
      try {
        const result = await withMcpProvider(provider, () => registry().invokeOwned(name, args, context, current));
        // Direct in-process callers receive the complete result here. The API runner supplies
        // its own receipt and completes it only after the actual model-facing delivery.
        if (!publication) receipt.completedAt = Date.now();
        return result;
      } catch (error) { receipt.failed = true; throw error; }
    }
  };
}
