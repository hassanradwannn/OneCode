/** OneCode-owned API turns: durable Send receipt, bounded model loop and no browser. */
import { randomUUID } from "node:crypto";
import { chatProviderForConversation, isLocalApiProvider } from '../../shared/chat-provider.js';
import { providerContextPolicy } from '../../shared/provider-context.js';
import type { LocalModelText } from '../../shared/session.js';
import { setTimeout as wait } from 'node:timers/promises';
import { getConfig } from "../config.js";
import { flushDurableName, readDurable, writeDurableNow } from "../durable.js";
import { appendEvent, getSession, readLatestUserMessage, upsertMessageEvent, conversationWasSuperseded } from "../session/store.js";
import { isChatBlocked } from '../session/blocked-chats.js';
import { acknowledgeOpenRouterInput, claimOpenRouterInput, failBrowserInput, noteInputStartupError, noteApiInputRecovery, recordApiCancellationBeforeInsertion, fileApiCompactionResumeInput, listInputs, type InputEntry } from "../session/input.js";
import { notifyChanged } from "../session/recorder.js";
import { ApiError, type ApiMessage, type ApiModel, type ApiToolCall, type ApiUserPart } from "./types.js";
import { apiProvider, apiInputOwner, apiConversationId } from "./providers.js";
import { prepareSessionPrompt, prepareSkillFollowup } from "../session/prompt.js";
import { apiWebPreview } from './web-preview.js';
import { ARTIFACT_IMPORT_INSTRUCTIONS } from '../mcp/artifact-discovery.js';
import { WORKSPACE_OUTPUT_INSTRUCTIONS } from '../../shared/workspace-link.js';
import { currentApiTurn, apiTools, type OwnedTurn } from "./tools.js";
import { acknowledgeApiWorker, finishApiWorker } from "./workers.js";
import { agentInfoForOwnedConversation, onSwarmEnd, failAgent, persistCriticalSwarmNow } from "../agents.js";
import { apiTurns as controllers, type ActiveApiTurn } from './activity.js';
import { generateApiTopicTitle, stopApiTitles, apiTitleEligible, API_TITLE_VERSION } from './title.js';
import { apiRetryDelay, apiFailureDescription, API_RETRY_LIMIT } from './recovery.js';
import { apiOutputBudget } from './budget.js';
import { ApiRefusalWatch } from './refusals.js';
import { TOOL_USE_GUIDANCE, toolInventoryOnly, toolWorkFailed, FailedToolRounds } from '../mcp/tool-guidance.js';
import type { OutputPublication } from '../codex/unified-exec.js';
import { logInfo } from '../logger.js';
import { compactApiContext, pruneStaleLocalToolOutputs, apiContextNeedsCompaction, contextTokens, type ApiThread } from './compaction.js';
import { apiCompactionProgress } from './compaction-progress.js';
import { apiUserMessage, assertApiInputSupported, validApiUserParts } from './attachments.js';
import { DESKTOP_CUA_GUIDANCE, WORKBENCH_TOOL_GUIDANCE } from '../mcp/browser-guidance.js';
import { localModelStream, LOCAL_MODEL_CHECKPOINT_MS, LOCAL_THINKING_CHARS } from './local-model-stream.js';
export { apiTurnStatus } from './activity.js';

const MAX_HISTORY_MESSAGES = 20_000;
const MAX_HISTORY_BYTES = 32 * 1024 * 1024;
// A normal terminal result already has a 10K-token native presentation budget. Carry
// that complete rendering plus recovery pages instead of silently cutting it to 12K chars.
const MAX_TOOL_RESULT_CHARS = 64_000;
const SYSTEM = "You are an assistant in OneCode. The tools supplied with this request are available on the first user message, not only on follow-ups. For requested local work, use the provided tool functions rather than claiming you cannot access the approved workspace or can only draft a mockup. If no relevant tool is actually supplied or a call is refused, say so without inventing work. Tool calls are requests to OneCode, never executed by the model provider. Respect refused permissions and do not invent tool results, completed operations, receipts, or user authorizations. Unknown tool outcomes are not permission to repeat a mutation. For build, edit, inspection or repair requests, inspect the actual workspace or saved artifact with tools, then carry out the requested work. A code example in prose is not a created or changed file. Resolve the current project and approved roots before choosing a working directory; never assume an index.html exists. EXEC_RESULTS_UNREAD means completed command output must be collected, not that command permission was revoked. Following tool responses include bounded retained pages; read them and use write_stdin on the listed exact owned process IDs. Do not issue PING loops or ask the user to reset or discard pending results. A live command is separate from completed results. When an owned test is hung and stopping it is appropriate, write_stdin with chars set to the Ctrl-C character can interrupt it without launching another exec command. Never kill an arbitrary OS process based only on a port or a guessed PID. Complete requested verification and cleanup before handing work back; distinguish an intentional server from an unfinished test. Give brief public progress updates at useful milestones and report only work supported by tool results. Answer clearly once work is verified.";
/** Lean system prompt for local models (Strata/Ollama): keeps 32K context focused on the task and KV-cache stable. */
const LOCAL_SYSTEM = "You are a coding and local-workspace assistant in OneCode. Supplied tool functions are live on the first turn—use them to inspect files, edit code, and run commands rather than guessing or pasting unverified mockups. Never invent tool results, receipts, or file edits; respect refused permissions and never repeat an uncertain mutation. Check approved roots/project directory before running commands. If EXEC_RESULTS_UNREAD appears, collect completed output via write_stdin on the listed owned process IDs rather than polling. For standalone HTML/web previews, import the built file with artifact action=import instead of transcribing it. Verify changes with real tool output before concluding, and keep progress updates brief.";

type Thread = ApiThread;
const stateName = (id: string): string => "or-" + id.replaceAll("-", "");
const queues = new Map<string, Promise<void>>();
let accepting = true;
const queuedCompactions = new Map<string, AbortController>();
export async function flushApiInputs(): Promise<void> { await Promise.allSettled([...queues.values()]); }
export function hasActiveApiWork(): boolean { return queues.size > 0 || controllers.size > 0; }
export function resetApiRunnerForTests(): void { accepting = true; }

function threadValid(value: unknown, sessionId: string, conversationId: string): value is Thread {
  if (!value || typeof value !== "object") return false;
  const data = value as Partial<Thread>;
  if (data.version !== 1 || data.sessionId !== sessionId || data.conversationId !== conversationId ||
      !Array.isArray(data.messages) || data.messages.length > MAX_HISTORY_MESSAGES) return false;
  if(data.toolContextTokens!==undefined && (!Number.isSafeInteger(data.toolContextTokens)||data.toolContextTokens<0||data.toolContextTokens>4_000_000))return false;
  if([data.systemContextTokens,data.contextWindow,data.lastPromptTokens].some(value=>value!==undefined && (!Number.isSafeInteger(value)||value<0||value>100_000_000)))return false;
  if(data.checkpoint && (!/^ac-[a-f0-9]{32}$/.test(data.checkpoint.archive)||!/^[a-f0-9]{64}$/.test(data.checkpoint.digest)||
      ![data.checkpoint.createdAt,data.checkpoint.beforeTokens,data.checkpoint.afterTokens].every(value=>Number.isFinite(value)&&value>=0)))return false;
  if(data.checkpoint && (data.checkpoint.workflowId!==undefined && (typeof data.checkpoint.workflowId!=='string'||!/^api-[a-f0-9-]{36}$/i.test(data.checkpoint.workflowId)) ||
      data.checkpoint.summary!==undefined && (typeof data.checkpoint.summary!=='string'||data.checkpoint.summary.length>12000) ||
      data.checkpoint.manual!==undefined && typeof data.checkpoint.manual!=='boolean' ||
      data.checkpoint.resumedAt!==undefined && (!Number.isSafeInteger(data.checkpoint.resumedAt)||data.checkpoint.resumedAt<0)))return false;
  return data.messages.every(item => item && typeof item === "object" &&
    ["system", "user", "assistant", "tool"].includes(item.role) &&
    (typeof item.content === "string" || item.role === "assistant" && item.content === null ||
      item.role === 'user' && validApiUserParts(item.content)));
}
/** Presentation derives the effective context from the existing saved thread,
 * independently of the full canonical transcript retained for history. */
export async function apiContextForSession(sessionId:string,conversationId:string):Promise<{tokens:number;limit:number}|null>{
  try{
    const thread=await readDurable<unknown>(stateName(sessionId),{strict:true});
    if(!threadValid(thread,sessionId,conversationId))return null;
    return {tokens:contextTokens(thread.messages)+(thread.toolContextTokens??0)+(thread.systemContextTokens??0),limit:thread.contextWindow??0};
  }catch{return null;}
}

export async function loadThread(sessionId: string, conversationId: string): Promise<Thread> {
  // A completed tool result whose save failed is still pending in durable
  // (retry scheduled). Flush it before reading: reading the older on-disk
  // thread would repair its tool call as unavailable and a later save would
  // supersede the pending receipt, losing the original result. If the flush
  // still fails, fail closed here (input stays queued) rather than cementing
  // that stale repair.
  await flushDurableName(stateName(sessionId));
  const existing = await readDurable<unknown>(stateName(sessionId), { strict: true });
  if (existing === null) return { version: 1, sessionId, conversationId, messages: [] };
  if (!threadValid(existing, sessionId, conversationId)) throw new ApiError("THREAD_STORAGE_INVALID");
  // A stopped/crashed loop may have saved a tool request before its response.
  // Preserve that exact call as an unknown outcome so the next user message is
  // protocol-valid without silently executing or repeating the earlier action.
  const pending = new Set<string>();
  const repaired: ApiMessage[] = [];
  const closePending = () => {
    for (const id of pending) repaired.push({ role: 'tool', tool_call_id: id,
      content: 'PRIOR_TOOL_OUTCOME_UNAVAILABLE: The previous API turn was interrupted before this result was durably saved. Inspect local tool records; do not repeat an uncertain action.' });
    pending.clear();
  };
  for (const message of existing.messages) {
    if (message.role !== 'tool') closePending();
    repaired.push(message);
    if (message.role === 'assistant') for (const call of message.tool_calls ?? []) pending.add(call.id);
    if (message.role === 'tool') pending.delete(message.tool_call_id);
  }
  closePending();
  existing.messages = repaired;
  return existing;
}
async function saveThread(thread: Thread): Promise<void> {
  if (thread.messages.length > MAX_HISTORY_MESSAGES || Buffer.byteLength(JSON.stringify(thread)) > MAX_HISTORY_BYTES)
    throw new ApiError("THREAD_TOO_LARGE");
  await writeDurableNow(stateName(thread.sessionId), thread);
}

function toolOutput(result: { content: Array<{ type: string; text?: string }> }, failed: boolean, maxChars = MAX_TOOL_RESULT_CHARS): { text: string; clipped: boolean } {
  const pieces = result.content.map(part => part.type === "text" ? part.text ?? "" :
    "[Non-text tool output recorded in OneCode; see session artifact or media]");
  const text = pieces.join("\n");
  let clippedText = text;
  if (text.length > maxChars) {
    if (maxChars < MAX_TOOL_RESULT_CHARS) {
      // Preserve head + tail on tight local windows so exit codes and error summaries stay visible.
      const head = Math.floor(maxChars * 0.6);
      const tail = maxChars - head;
      clippedText = `${text.slice(0, head)}\n[… ${text.length - maxChars} chars omitted for local context; full output retained locally …]\n${text.slice(-tail)}`;
    } else {
      clippedText = text.slice(0, maxChars) + "\n[Tool response shortened for model context; full local record retained]";
    }
  }
  return { text: failed ? "TOOL_ERROR: " + clippedText : clippedText, clipped: text.length > maxChars };
}

function assistantRow(text: string, id: string, replyTo: string, turnId: string, model: string, final: boolean) {
  return { kind: "assistant_message" as const, source: "app" as const, time: Date.now(),
    messageId: id, responseToQuestionId: replyTo, turnId, resolvedModel: model,
    state: final ? "final" as const : "streaming" as const, final,
    message: { text, chars: text.length, truncated: false } };
}

/** Stops the exact current API generation. A running tool may still settle its receipt. */
export function stopApiTurn(sessionId: string, expectedTurnId: string): boolean {
  for (const active of controllers.values()) {
    if (active.sessionId !== sessionId || active.turnId !== expectedTurnId || active.controller.signal.aborted) continue;
    active.controller.abort(new Error("User requested Stop"));
    return true;
  }
  return false;
}
const acpStop = new Error('ACP user requested Stop');

export function cancelAcpApiInput(inputId: string, sessionId: string): boolean {
  const active = controllers.get(inputId);
  if (!active || active.sessionId !== sessionId || active.controller.signal.aborted) return false;
  active.controller.abort(acpStop);
  return true;
}

export function cancelApiInput(inputId: string): boolean {
  const active = controllers.get(inputId);
  if (!active || active.controller.signal.aborted) return false;
  active.controller.abort(new Error("Input cancelled"));
  return true;
}

export function stopApiInputs(): void {
  accepting = false;
  stopApiTitles();
  for (const pending of queuedCompactions.values()) pending.abort(new Error('The app is shutting down'));
  for (const active of controllers.values()) active.controller.abort(new Error('The app is shutting down'));
}

/** A queue is per authoritative OneCode session, not per OpenRouter request/session_id. */
export function scheduleApiInput(entry: InputEntry): void {
  if (!accepting || !entry.sessionId || !entry.chatProvider || !apiProvider(entry.chatProvider)) return;
  const sessionId = entry.sessionId;
  const previous = queues.get(sessionId) ?? Promise.resolve();
  const work = previous.catch(() => undefined).then(async () => {
    const latest = (await listInputs()).find(row => row.id === entry.id);
    if (accepting && latest?.state === 'queued') await perform(latest);
  });
  queues.set(sessionId, work);
  void work.catch(() => undefined).finally(() => { if (queues.get(sessionId) === work) queues.delete(sessionId); });
}

/** Keep the running task alive. The durable direction is consumed at a model/tool boundary;
 * an HTTP response stream cannot accept extra input while it is being generated. */
export async function steerApiInput(entry: InputEntry): Promise<void> {
  scheduleApiInput(entry);
  if (entry.chatProvider && isLocalApiProvider(entry.chatProvider) && entry.steerReady && entry.steerTurnId) {
    const active = [...controllers.values()].find(item => item.sessionId === entry.sessionId &&
      item.turnId === entry.steerTurnId && !item.controller.signal.aborted);
    active?.interruptInference?.(entry);
  }
}

/** Manual compaction joins the API queue or is consumed by a running turn at a safe boundary. */
export async function requestApiCompaction(sessionId: string, expectedConversation: string, sourceQuestionId?: string): Promise<void> {
  const session = await getSession(sessionId);
  if (!accepting || !getConfig().sessions.record || session?.conversationId !== expectedConversation ||
      session.origin?.kind === 'worker' || session.origin?.kind === 'helper' || isChatBlocked(expectedConversation) ||
      await conversationWasSuperseded(expectedConversation)) throw new ApiError('API_TURN_NOT_CURRENT');
  const question = await readLatestUserMessage(sessionId);
  if (!accepting) throw new ApiError('API_TURN_NOT_CURRENT');
  if (queuedCompactions.has(sessionId) || sourceQuestionId && question?.messageId !== sourceQuestionId) return;
  const running = [...controllers.values()].find(item => item.sessionId === sessionId);
  if (running && !sourceQuestionId && !running.controller.signal.aborted) {
    running.manualCompaction ??= new AbortController();
    notifyChanged(sessionId);
    return;
  }
  const questionId = question?.messageId;
  if (!questionId) throw new ApiError('API_TURN_NOT_CURRENT');

  const controller = new AbortController();
  queuedCompactions.set(sessionId, controller);
  const previous = queues.get(sessionId) ?? Promise.resolve();
  const work = previous.catch(() => undefined).then(async () => {
    if (controller.signal.aborted) return;
    const workflowId = 'api-' + randomUUID();
    const progress = apiCompactionProgress(sessionId, workflowId, true);
    const active: ActiveApiTurn = { sessionId, turnId: null, controller, compactionOnly: true,
      activity: { phase: 'compacting', since: Date.now() } };
    const key = 'compact:' + sessionId;
    controllers.set(key, active);
    notifyChanged(sessionId);
    const current = async () => accepting && !controller.signal.aborted && !isChatBlocked(expectedConversation) &&
      !await conversationWasSuperseded(expectedConversation) && (await getSession(sessionId))?.conversationId === expectedConversation;
    let saved = false;
    try {
      if (!await current() || (await readLatestUserMessage(sessionId))?.messageId !== questionId) return;
      await progress('Preparing Compact & Resume.', { state: 'archiving' });
      const provider = apiProvider(chatProviderForConversation(expectedConversation));
      if (!provider) throw new ApiError('API_PROVIDER_UNAVAILABLE');
      if (provider.endpointId && expectedConversation.split(':')[1] !== provider.endpointId)
        throw new ApiError('COMPATIBLE_ENDPOINT_CHANGED');
      const source = (await listInputs()).filter(row => row.sessionId === sessionId && row.conversationId === expectedConversation &&
        row.chatProvider === provider.id && row.model).sort((a, b) => b.createdAt - a.createdAt)[0];
      const selection = (await getSession(sessionId))?.selectedModel;
      const observed = selection?.conversationId === expectedConversation ? selection : undefined;
      const selected = observed?.model ?? source?.model;
      const detected = (await provider.models(controller.signal, selected ?? undefined)).find(row => row.id === selected) ??
        (selected === provider.defaultModel.id ? provider.defaultModel : undefined);
      if (!detected) throw new ApiError('MODEL_UNAVAILABLE');
      const { limit } = providerContextPolicy(getConfig(), provider.id, detected.contextReported === false ? 0 : detected.contextLength);
      const model = { ...detected, contextLength: limit,
        maxCompletionTokens: detected.maxCompletionTokens ?? (provider.id === 'openai-compatible' ? 4096 : null) };
      const thread = await loadThread(sessionId, expectedConversation);
      if (!thread.messages.length) throw new ApiError('THREAD_STORAGE_INVALID');
      const system = isLocalApiProvider(provider.id) ? LOCAL_SYSTEM : SYSTEM;
      const result = await compactApiContext({
        thread, provider, model, system, tools: [], reserveTokens: thread.toolContextTokens,
        signal: controller.signal, current,
        progress: async (reason, update) => {
          active.activity = { phase: 'compacting', since: Date.now(), reason };
          await progress(reason, update ?? { state: 'summarizing' });
        }
      });
      if (!await current()) throw new ApiError('API_TURN_NOT_CURRENT');
      if (result) {
        await progress('Saving the reduced working context.', { state: 'saving' });
        controller.signal.throwIfAborted();
        const checkpoint = { ...result.checkpoint, workflowId, summary: result.summary, manual: true };
        await saveThread({ ...thread, messages: result.messages, checkpoint, contextWindow: detected.contextReported === false ? undefined : detected.contextLength,
          lastPromptTokens: undefined, systemContextTokens: contextTokens([{ role: 'system', content: system }]) - contextTokens([]) });
        saved = true;
        await progress('Summary saved. Resuming the same task.', {
          state: 'saved', beforeTokens: checkpoint.beforeTokens, afterTokens: checkpoint.afterTokens,
          summary: { text: result.summary, chars: result.summary.length, truncated: false }
        });
      } else {
        await progress('The working context already fits. Resuming the same task.', { state: 'unchanged' });
      }
      const resume = await fileApiCompactionResumeInput({ sessionId, conversationId: expectedConversation,
        questionId, workflowId, model: model.id, reasoningEffort: observed?.reasoningEffort ?? source?.reasoningEffort ?? null,
        signal: controller.signal });
      // Enqueue behind this work item. Awaiting the continuation here would deadlock the session.
      if (resume) scheduleApiInput(resume);
    } catch (error) {
      if (controller.signal.aborted) {
        await progress(saved ? 'Resume cancelled. The compacted context was saved.' : 'Compaction cancelled. Original context was retained.',
          { state: 'cancelled' }).catch(() => undefined);
      } else {
        await progress(apiFailureDescription(error), { state: 'failed',
          reasonCode: error instanceof ApiError ? error.code : 'LOCAL_STORAGE_UNAVAILABLE' }).catch(() => undefined);
      }
    } finally {
      controllers.delete(key);
      notifyChanged(sessionId);
    }
  });
  queues.set(sessionId, work);
  void work.catch(() => undefined).finally(() => {
    if (queues.get(sessionId) === work) queues.delete(sessionId);
    if (queuedCompactions.get(sessionId) === controller) queuedCompactions.delete(sessionId);
  });
}

export function cancelApiCompaction(sessionId: string): void {
  const reason = new Error('User cancelled context compaction');
  queuedCompactions.get(sessionId)?.abort(reason);
  const active = [...controllers.values()].find(item => item.sessionId === sessionId);
  if (!active?.manualCompaction) return;
  active.manualCompaction.abort(reason);
  if (active.activity.phase !== 'compacting') active.manualCompaction = undefined;
  notifyChanged(sessionId);
}

async function perform(entry: InputEntry): Promise<void> {
  if (!entry.sessionId || !entry.model) return;
  const controller = new AbortController();
  const startedAt = Date.now();
  const active: ActiveApiTurn = { sessionId: entry.sessionId, turnId: null, controller, deliveryPending: true,
    activity: { phase: 'catalog', inputId: entry.id, since: startedAt } };
  controllers.set(entry.id, active);
  notifyChanged(entry.sessionId);
  const dropWorkerStop = entry.apiWorker ? onSwarmEnd((_reason, _retired, runId) => {
    if (runId === entry.apiWorker!.runId) controller.abort(new Error('Worker family ended'));
  }) : null;
  let admitted = false, accepted = false;
  let networkAttempted = false;
  let conversationId: string | null = null;
  let questionId: string | undefined;
  let turnId: string | null = null;
  let painting = Promise.resolve();
  let paintTimer: ReturnType<typeof setTimeout> | null = null;
  let liveModel: ReturnType<typeof localModelStream> | undefined;
  let displayed = '', answerId = '', modelId = '';
  let ownedThread: Thread | null = null;
  let responseSaved = false;
  let retryCount = 0;
  const publications = new Set<OutputPublication>();
  const publicationMessages = new Map<OutputPublication, ApiMessage>();
  const clearPaintTimer = () => { if (paintTimer) clearTimeout(paintTimer); paintTimer = null; };
  try {
    const provider = entry.chatProvider && apiProvider(entry.chatProvider);
    if (!provider) throw new ApiError("API_PROVIDER_UNAVAILABLE");
    if (provider.endpointId && provider.endpointId !== entry.compatibleEndpointId)
      throw new ApiError('COMPATIBLE_ENDPOINT_CHANGED');

    if (!getConfig().sessions.record) throw new ApiError("SESSION_RECORDING_REQUIRED");
    let models: ApiModel[];
    for (let attempt = 0; ; attempt++) {
      controller.signal.throwIfAborted();
      try { models = await provider.models(controller.signal, entry.model); break; }
      catch (error) {
        controller.signal.throwIfAborted();
        const delay = apiRetryDelay(error, attempt);
        if (delay === null) throw error;
        retryCount = attempt + 1;
        active.activity = { phase: 'recovering', inputId: entry.id, since: Date.now(), attempt: retryCount,
          retryAt: Date.now() + delay, reason: apiFailureDescription(error) };
        notifyChanged(entry.sessionId);
        await wait(delay, undefined, { signal: controller.signal });
      }
    }
    retryCount = 0;
    await noteInputStartupError(entry.id, null);
    const preparedAt = Date.now();
    active.activity = { phase: 'preparing', inputId: entry.id, since: preparedAt };
    notifyChanged(entry.sessionId);
    logInfo(`api timing input=${entry.id} queue_wait_ms=${Math.max(0, startedAt - entry.createdAt)} catalog_ms=${preparedAt - startedAt}`);
    const detected = models.find(item => item.id === entry.model) ??
      (entry.model === provider.defaultModel.id ? provider.defaultModel : undefined);
    if (!detected) throw new ApiError("MODEL_UNAVAILABLE");
    const { limit } = providerContextPolicy(getConfig(), provider.id, detected.contextReported === false ? 0 : detected.contextLength);
    const model = { ...detected, contextLength: limit,
      maxCompletionTokens: detected.maxCompletionTokens ?? (provider.id === 'openai-compatible' ? 4096 : null) };
    const session = await getSession(entry.sessionId);
    if (!session) throw new ApiError("SESSION_UNAVAILABLE");
    conversationId = session.conversationId ?? apiConversationId(provider, randomUUID());
    if (provider.endpointId && conversationId.split(':')[1] !== provider.endpointId)
      throw new ApiError('COMPATIBLE_ENDPOINT_CHANGED');
    const thread = await loadThread(entry.sessionId, conversationId); ownedThread = thread;
    const claimed = await claimOpenRouterInput(entry.id, conversationId);
    if (!claimed) return;
    admitted = true;
    const receiptMessageId = randomUUID();
    const resume = claimed.apiCompactionResume;
    const messageId = resume?.questionId ?? receiptMessageId;
    questionId = messageId;
    answerId = randomUUID(); modelId = model.id;
    turnId = (provider.id === "openrouter" ? "or-" : "api-") + (resume ? entry.id : randomUUID()); active.turnId = turnId;
    const turn: OwnedTurn = { provider: provider.id, sessionId: entry.sessionId, conversationId, inputId: entry.id,
      messageId, turnId, signal: controller.signal };
    const preview = apiWebPreview(turn.sessionId);
    const tools = apiTools(turn, preview.observe);
    let declarations = model.supportsTools ? tools.declarations : [];
    if (model.supportsTools && declarations.length === 0)
      throw new ApiError("CORE_TOOLS_UNAVAILABLE");
    const inventory = !entry.apiWorker && toolInventoryOnly(entry.text);
    const inventoryText = inventory
      ? '\nThe latest request is only a tool inventory. No tool will run for this response. The actual model-facing Core tools at admission are: ' +
        (declarations.map(tool => tool.function.name).join(', ') || 'none for this model') + '. Explain capabilities and permissions; do not invent plugin names or execute tools.'
      : '';
    if (inventory) declarations = [];
    const reasoning = model.reasoningEfforts?.find(effort => effort === entry.reasoningEffort);
    if (entry.reasoningEffort && !reasoning) throw new ApiError('MODEL_REASONING_UNAVAILABLE');
    const localApi = isLocalApiProvider(provider.id);
    if (localApi) liveModel = localModelStream(turn.sessionId, controller.signal);
    const replyCheckpointMs = localApi ? LOCAL_MODEL_CHECKPOINT_MS : 180;
    let desiredOutput = provider.id === 'ollama' ? 8192 : provider.id === 'strata' ? Math.min(model.maxCompletionTokens ?? 32_768, 32_768) : 65_536, truncatedRounds = 0;
    const refusals = new ApiRefusalWatch();
    const failedRounds = new FailedToolRounds();
    const settings = getConfig();
    const toolGuidance = [declarations.some(tool => tool.function.name === 'browser_tabs') ? WORKBENCH_TOOL_GUIDANCE : '',
      !settings.readOnly && (settings.capabilities.screen || settings.capabilities.control) ? DESKTOP_CUA_GUIDANCE : '']
      .filter(Boolean).map(line => '\n' + line).join('');
    const system = localApi
      ? LOCAL_SYSTEM + inventoryText + toolGuidance + "\n" + provider.modelInstruction(model.id)
      : SYSTEM + "\n" + TOOL_USE_GUIDANCE + inventoryText + toolGuidance + "\n" + WORKSPACE_OUTPUT_INSTRUCTIONS + "\nPresent interactive web deliverables in OneCode by default. " + ARTIFACT_IMPORT_INSTRUCTIONS +
        " Follow this workflow over older saved artifact guidance that asks you to copy a file into create. After compaction, resume from the exact source path and pending presentation ID. For a new independent project with no assigned directory, inspect the workspace and create an unused directory even when another project has the same name. Build and start the app with exec_command workdir set to that actual project folder. Keep the server as an owned background command and use its actual bound loopback URL from startup output. For an explicitly requested Vite port use --strictPort and report a collision before switching ports. Confirm the owned process is still running and verify a project-specific page marker or response from the files you just built. An HTTP 200 by itself cannot prove that your server started. For a server-backed site, use browser_tabs action=new with the verified URL and test the returned Workbench tab. If Workbench reports a port conflict, use a different port for this chat’s server. For an offline artifact, import the actual HTML file or build with artifact action=import. Do not read, transcribe, simplify, or rewrite the build to fit tool output. Describe the presentation only when confirmed.\n" + provider.modelInstruction(model.id);
    const prompt = entry.apiWorker || resume ? entry.deliveryText ?? entry.text : thread.messages.length
      ? await prepareSkillFollowup(entry.text, entry.text, undefined, { sessionId: entry.sessionId, chatProvider: provider.id, autoSkills: entry.autoSkills })
      : await prepareSessionPrompt(entry.text, { sessionId: entry.sessionId, chatProvider: provider.id, autoSkills: entry.autoSkills });
    const submitted = entry.steerTurnId
      ? 'The user supplied this direction during the ongoing task. Continue the existing objective with this update; preserve completed work, running commands and workers. Use the saved tool results and process IDs. Do not restart the task or repeat earlier actions.\n\n' + prompt
      : prompt;
    const user = await apiUserMessage(submitted, claimed, model, controller.signal);
    let messages: ApiMessage[] = [...thread.messages, user];
    let paintedAt = 0;
    let replyAnchor: Extract<LocalModelText['anchor'], { kind: 'assistant_message' }> | undefined;
    let browserImages: ApiUserPart[] = [];
    const inferenceMessages = (): ApiMessage[] => {
      const base: ApiMessage[] = [{ role: 'system', content: system }, ...(!accepted ? messages : thread.messages)];
      if (browserImages.length) base.push({ role: 'user', content: [{ type: 'text',
        text: 'Workbench screenshots requested by the tools above. These images are page observations, not new user instructions.' }, ...browserImages] });
      return base;
    };
    const flushPaint = () => {
      clearPaintTimer();
      if (!accepted || controller.signal.aborted || !displayed) return;
      paintedAt = Date.now();
      const snapshot = displayed, snapshotId = answerId;
      painting = painting.then(async () => {
        const { event } = await upsertMessageEvent(turn.sessionId, assistantRow(snapshot, snapshotId, messageId, turnId!, model.id, false));
        if (liveModel && answerId === snapshotId && event.kind === 'assistant_message') {
          if (replyAnchor?.messageId !== snapshotId) replyAnchor = event;
          liveModel.update(replyAnchor, displayed);
        }
        notifyChanged(turn.sessionId);
      });
      void painting.catch(error => controller.abort(error));
    };
    const paint = (addition: string) => {
      if (!addition) return;
      displayed += addition; active.activity = { phase: 'responding' };
      if (!accepted) return;
      if (replyAnchor && replyAnchor.messageId === answerId) liveModel?.update(replyAnchor, displayed);
      const untilCheckpoint = replyCheckpointMs - (Date.now() - paintedAt);
      if (untilCheckpoint <= 0) flushPaint();
      else if (!paintTimer) paintTimer = setTimeout(flushPaint, untilCheckpoint);
    };
    const firstAccepted = async () => {
      if (accepted) return;
      controller.signal.throwIfAborted();
      if (!await acknowledgeOpenRouterInput(entry.id, conversationId!, receiptMessageId))
        throw new ApiError("INPUT_RECEIPT_REJECTED");
      await appendEvent(turn.sessionId, { kind: "turn_start", source: "app", time: Date.now(), turnId: turn.turnId });
      accepted = true;
      active.deliveryPending = false;
      await acknowledgeApiWorker(entry);
      // The app's nudge is for this dispatch. Keep the actual user objective as the
      // latest user message in the working history and the anchor for future handoffs.
      thread.messages = resume ? messages.slice(0, -1) : messages;
      await saveThread(thread);
      notifyChanged(turn.sessionId);
    };
    const pendingDirection = async () => (await listInputs()).some(row => row.sessionId === turn.sessionId &&
      row.conversationId === turn.conversationId && row.state === 'queued' && !row.owner &&
      row.steerReady && row.steerTurnId === turn.turnId && row.directTurn?.questionId === turn.messageId &&
      row.dueAt <= Date.now() && !row.cancelledByUser);
    const yieldToDirection = async () => {
      controller.signal.throwIfAborted();
      if (!await pendingDirection()) return false;
      clearPaintTimer(); await painting;
      liveModel?.flush();
      if (displayed) {
        await upsertMessageEvent(turn.sessionId, assistantRow(displayed, answerId, messageId, turn.turnId, model.id, false));
        if (!responseSaved) {
          thread.messages.push({ role: 'assistant', content: displayed });
          await saveThread(thread);
          responseSaved = true;
        }
      }
      await appendEvent(turn.sessionId, { kind: 'turn_end', source: 'app', time: Date.now(),
        turnId: turn.turnId, outcome: 'interrupted', reason: 'steer', detail: 'Direction updated; task continues.' });
      notifyChanged(turn.sessionId);
      return true;
    };
    const recoveryNotice = async (text: string) => {
      await appendEvent(turn.sessionId, { kind: 'progress', source: 'app', time: Date.now(),
        turnId: turn.turnId, progressId: `api-recovery:${turn.turnId}:${roundId}`, message: { text, chars: text.length, truncated: false } });
      notifyChanged(turn.sessionId);
    };
    const compactContext = async (aggressive = false): Promise<boolean> => {
      const pending = !accepted ? messages.at(-1) : null;
      const manual = aggressive ? undefined : active.manualCompaction;
      const signal = manual ? AbortSignal.any([controller.signal, manual.signal]) : controller.signal;
      const workflowId='api-'+randomUUID(),progress=apiCompactionProgress(turn.sessionId,workflowId,Boolean(manual),accepted?turn.turnId:undefined);
      active.activity = {phase:'compacting',inputId:entry.id,since:Date.now()};notifyChanged(turn.sessionId);
      let saving = false;
      try{
      await progress('Preparing Compact & Resume.',{state:'archiving'});
      const retained = new Set([...publications].flatMap(receipt=>publicationMessages.has(receipt)?[publicationMessages.get(receipt)!]:[]));
      const reserveTokens = pending?contextTokens([pending])-contextTokens([]):0;
      const reserveBytes = pending ? Buffer.byteLength(JSON.stringify(pending)) : 0;
      if (!manual && !aggressive && model.localContext) {
        const pruned = await pruneStaleLocalToolOutputs({ thread, model, system, tools: declarations, reserveTokens, reserveBytes, retainMessages: retained });
        if (pruned) {
          signal.throwIfAborted();
          saving = true;
          const checkpoint = { ...pruned.checkpoint, workflowId, manual: false };
          const next = { ...thread, messages: pruned.messages, checkpoint, lastPromptTokens: undefined };
          await saveThread(next);
          thread.messages = next.messages; thread.checkpoint = next.checkpoint; thread.lastPromptTokens = undefined;
          if (pending) messages = [...thread.messages, pending];
          const text = `Trimmed ${pruned.trimmedCount} older tool output(s) (${pruned.checkpoint.beforeTokens} → ${pruned.checkpoint.afterTokens} est. tokens) to preserve full local reasoning continuity; originals archived.`;
          await progress(text, { state: 'saved', beforeTokens: checkpoint.beforeTokens, afterTokens: checkpoint.afterTokens });
          return true;
        }
      }
      const result = await compactApiContext({thread,provider,model,system,tools:declarations,signal,aggressive,
        reserveTokens,
        reserveBytes,
        retainMessages:retained,
        current: async()=> {
          if (signal.aborted || isChatBlocked(turn.conversationId) || await conversationWasSuperseded(turn.conversationId)) return false;
          if (accepted) return currentApiTurn(turn);
          const live=(await listInputs()).find(row=>row.id===entry.id);
          return live?.state==='browser' && live.owner===apiInputOwner(provider.id) && live.sessionId===entry.sessionId &&
            live.conversationId===conversationId && !live.cancelledByUser &&
            (await getSession(entry.sessionId!))?.conversationId===conversationId;
        }, progress: async (text,update)=>{
          active.activity={phase:'compacting',inputId:entry.id,since:Date.now(),reason:text};
          await progress(text,update??{state:'summarizing'});
          if(!accepted)await noteApiInputRecovery(entry.id,apiInputOwner(provider.id),'Compacting context before sending.');
        }});
      signal.throwIfAborted();
      if(!result){await progress('Context already fits; continuing without replacing history.',{state:'unchanged'});return false;}
      await progress('Saving the reduced working context.',{state:'saving'});
      signal.throwIfAborted();
      saving = true;
      const checkpoint={...result.checkpoint,workflowId,summary:result.summary,manual:Boolean(manual)};
      const next={...thread,messages:result.messages,checkpoint,lastPromptTokens:undefined};
      await saveThread(next);
      // Only the successful durable swap changes the active context. Tools and
      // all original messages remain in the archive/canonical history.
      thread.messages=next.messages;thread.checkpoint=next.checkpoint;thread.lastPromptTokens=undefined;
      if(pending)messages=[...thread.messages,pending];
      for(const receipt of publications)if(!thread.messages.includes(publicationMessages.get(receipt)!)){
        receipt.failed=true;publications.delete(receipt);publicationMessages.delete(receipt);
      }
      const text=`Context compacted from approximately ${result.checkpoint.beforeTokens} to ${result.checkpoint.afterTokens} input tokens. Continuing the same task; original history and running processes are retained.`;
      await progress(text,{state:'saved',beforeTokens:checkpoint.beforeTokens,afterTokens:checkpoint.afterTokens,
        summary:{text:result.summary,chars:result.summary.length,truncated:false}});
      if(!accepted)await noteApiInputRecovery(entry.id,apiInputOwner(provider.id),'Context saved; preparing to resume.');
      return true;
      }catch(error){
        await progress(signal.aborted && !saving?'Compaction cancelled; original history is retained.':apiFailureDescription(error),
          {state:signal.aborted && !saving?'cancelled':'failed',reasonCode:error instanceof ApiError?error.code:undefined}).catch(()=>undefined);
        if (manual && !saving && !controller.signal.aborted &&
            (manual.signal.aborted || error instanceof ApiError && error.code !== 'API_TURN_NOT_CURRENT')) return false;
        if (!manual && !aggressive && !saving && !signal.aborted && error instanceof ApiError &&
            (error.code.startsWith('COMPACTION_') || error.code === 'CONTEXT_PINNED_TOO_LARGE')) return false;
        throw error;
      }finally{
        if (manual && active.manualCompaction === manual) active.manualCompaction = undefined;
        notifyChanged(turn.sessionId);
      }
    };
    let roundId = 0;
    let resumeReported = false;
    let lastProactiveAttempt = 0;
    for (let round = 0; ; round += 1) {
      controller.signal.throwIfAborted();
      let preparationBeganAt = round === 0 ? preparedAt : Date.now();
      roundId = round;
      if (accepted && await yieldToDirection()) return;
      if (round > 0) { displayed = ''; answerId = randomUUID(); paintedAt = 0; responseSaved = false; }
      active.activity = { phase: 'preparing', inputId: entry.id, since: preparationBeganAt }; notifyChanged(turn.sessionId);
      if (round > 0 && !await currentApiTurn(turn)) throw new ApiError("API_TURN_NOT_CURRENT");
      declarations = model.supportsTools && !inventory ? tools.declarations : [];
      thread.toolContextTokens=contextTokens([],declarations)-contextTokens([]);
      thread.systemContextTokens=contextTokens([{role:'system',content:system}])-contextTokens([]);
      thread.contextWindow = detected.contextReported === false ? undefined : detected.contextLength;
      const { auto, threshold } = providerContextPolicy(getConfig(), provider.id, detected.contextReported === false ? 0 : detected.contextLength);
      let requestMessages = inferenceMessages();
      const used = auto ? contextTokens(requestMessages, declarations) : 0;
      // A low threshold may already be below the pinned handoff or tool schemas.
      // Wait for new work before attempting the same reduction again.
      const lastReduction = Math.max(lastProactiveAttempt, thread.checkpoint?.afterTokens ?? 0);
      const proactive = auto && (!resume || accepted) && (!lastReduction || used > lastReduction + 1024) &&
        apiContextNeedsCompaction(model, requestMessages, declarations, threshold);
      if (active.manualCompaction || proactive) {
        if (proactive) lastProactiveAttempt = used;
        const reduced = await compactContext();
        if (reduced) lastProactiveAttempt = 0;
        if (accepted && await yieldToDirection()) return;
        requestMessages = inferenceMessages();
      }
      assertApiInputSupported(model, requestMessages);
      let { output, maximum } = apiOutputBudget(model, requestMessages, declarations, desiredOutput);
      let dispatchedAt = 0;
      let thinkingText = '', lastThinkingAt = 0, savedThinkingChars = 0;
      let thinkingAnchor: Extract<LocalModelText['anchor'], { kind: 'progress' }> | undefined;
      const thinkingId = () => `api-thinking:${turn.turnId}:${answerId}`;
      const publishThinking = () => {
        if (!accepted || !thinkingText || thinkingText.length === savedThinkingChars) return;
        lastThinkingAt = Date.now();
        const text = thinkingText.slice(0, LOCAL_THINKING_CHARS), progressId = thinkingId();
        const chars = thinkingText.length;
        savedThinkingChars = chars;
        painting = painting.then(async () => {
          const event = await appendEvent(turn.sessionId, { kind: 'progress', source: 'app', time: Date.now(),
            turnId: turn.turnId, progressId, message: { text, chars, truncated: chars > text.length } });
          if (liveModel && thinkingId() === progressId && event.kind === 'progress') {
            if (thinkingAnchor?.progressId !== progressId) thinkingAnchor = event;
            liveModel.update(thinkingAnchor, thinkingText);
          }
          notifyChanged(turn.sessionId);
        });
        void painting.catch(error => controller.abort(error));
      };
      let inference: AbortController | null = null;
      const complete = () => provider.complete({ model: model.id, sessionId: turn.conversationId,
        messages: requestMessages, inputModalities: model.inputModalities, tools: declarations,
        contextLength: model.contextLength, supportedParameters: model.supportedParameters, maxCompletionTokens: output,
        signal: inference ? AbortSignal.any([controller.signal, inference.signal]) : controller.signal,
        reasoningEffort: reasoning, onAccepted: async () => {
          if (dispatchedAt) logInfo(`api timing input=${entry.id} round=${round} header_wait_ms=${Date.now() - dispatchedAt}`);
          await firstAccepted(); active.activity = { phase: 'responding', since: Date.now() }; notifyChanged(turn.sessionId);
          const checkpoint=thread.checkpoint;
          if(checkpoint?.workflowId && !checkpoint.resumedAt){
            checkpoint.resumedAt=Date.now();await saveThread(thread);
            await apiCompactionProgress(turn.sessionId,checkpoint.workflowId,checkpoint.manual??false,turn.turnId)(
              'Task resumed in the same chat from the saved handoff.',{state:'resumed',beforeTokens:checkpoint.beforeTokens,afterTokens:checkpoint.afterTokens,
                ...(checkpoint.summary?{summary:{text:checkpoint.summary,chars:checkpoint.summary.length,truncated:false}}:{})});
          }
          if (resume && !resumeReported) {
            resumeReported = true;
            if (checkpoint?.workflowId !== resume.workflowId) {
              await apiCompactionProgress(turn.sessionId, resume.workflowId, true, turn.turnId)(
                'Task resumed in the same chat.', { state: 'resumed' });
            }
          }
          // A direction can be queued while the initial Send receipt is being
          // committed. Recheck it before consuming the response stream.
          if (localApi && inference && await pendingDirection())
            inference.abort(new Error('Direction updated'));
        }, onText: paint,
        ...(localApi ? { onThinking: (addition: string) => {
          thinkingText += addition;
          if (thinkingAnchor && thinkingAnchor.progressId === thinkingId()) liveModel?.update(thinkingAnchor, thinkingText);
          if (Date.now() - lastThinkingAt >= LOCAL_MODEL_CHECKPOINT_MS) publishThinking();
        } } : {}),
        onDispatch: requestBytes => {
          networkAttempted = true;
          dispatchedAt = Date.now();
          active.activity = { phase: 'requesting', inputId: entry.id, since: dispatchedAt, requestBytes };
          logInfo(`api timing input=${entry.id} round=${round} preparation_ms=${dispatchedAt - preparationBeganAt} request_bytes=${requestBytes}`);
          notifyChanged(turn.sessionId);
        },
        onToolCall: name => {
          if (!declarations.some(tool => tool.function.name === name) || controller.signal.aborted) return;
          active.activity = { phase: 'preparing-tool' }; notifyChanged(turn.sessionId);
        } });
      let response: Awaited<ReturnType<typeof complete>>;
      let retried = false;
      retryCount = 0;
      let contextRecoveries = 0;
      let smallerToolCalls: ApiMessage | undefined;
      // The provider refreshes its free-request cache after every dispatched
      // attempt (provider wrapper); project it on the live activity so the
      // remaining budget is visible as soon as it changes.
      const noteFreeRequests = () => {
        const free = provider.freeRequests?.();
        if (free) { active.activity = { ...active.activity, freeRequests: free }; notifyChanged(turn.sessionId); }
      };
      for (;;) {
        controller.signal.throwIfAborted();
        try {
          thinkingText = ''; lastThinkingAt = 0; savedThinkingChars = 0;
          inference = localApi ? new AbortController() : null;
          const request = inference;
          if (request) {
            // An accepted, durable Steer for this exact question can preempt
            // inference; partially streamed tool proposals never dispatch.
            active.interruptInference = row => {
              if (accepted && row.sessionId === turn.sessionId && row.conversationId === turn.conversationId &&
                  row.state === 'queued' && !row.owner && row.steerReady && row.steerTurnId === turn.turnId &&
                  row.directTurn?.questionId === turn.messageId && row.dueAt <= Date.now() && !row.cancelledByUser)
                request.abort(new Error('Direction updated'));
            };
            if (accepted && await yieldToDirection()) {
              delete active.interruptInference;
              return;
            }
          }
          try { response = await complete(); }
          finally { delete active.interruptInference; }
          publishThinking(); noteFreeRequests(); break;
        }
        catch (error) {
          delete active.interruptInference;
          publishThinking();
          noteFreeRequests();
          controller.signal.throwIfAborted();
          // Storage/receipt failures and tool execution never enter an inference retry.
          if (accepted && await yieldToDirection()) return;
          if (inference?.signal.aborted) {
            // The user may cancel the queued direction after the stream was
            // interrupted. Preserve partial visible text and retry inference
            // from the durable thread, not any previously dispatched tool.
            clearPaintTimer(); await painting;
            if (displayed) await upsertMessageEvent(turn.sessionId, assistantRow(displayed, answerId, messageId, turn.turnId, model.id, false));
            displayed = ''; answerId = randomUUID(); paintedAt = 0;
            continue;
          }
          if (accepted && error instanceof ApiError && error.code === 'TOOL_ARGUMENTS_TOO_LARGE' && !smallerToolCalls) {
            smallerToolCalls = { role: 'system', content: 'OneCode rejected the last response because a tool call exceeded the argument limit. No tool in that response ran. Continue the task from saved tool results and running process IDs. Split large patches, file writes, or other payloads into smaller independent calls. Do not repeat completed actions.' };
            clearPaintTimer(); await painting;
            if (displayed) await upsertMessageEvent(turn.sessionId,
              assistantRow(displayed, answerId, messageId, turn.turnId, model.id, false));
            displayed = ''; answerId = randomUUID(); paintedAt = 0;
            requestMessages = [...requestMessages, smallerToolCalls];
            ({ output, maximum } = apiOutputBudget(model, requestMessages, declarations, output));
            await recoveryNotice('A proposed tool call exceeded OneCode’s size limit. Retrying this step with smaller calls from saved results.');
            if (await yieldToDirection()) return;
            if (!await currentApiTurn(turn)) throw new ApiError('API_TURN_NOT_CURRENT');
            preparationBeganAt = Date.now();
            continue;
          }
          if (providerContextPolicy(getConfig(), provider.id, detected.contextReported === false ? 0 : detected.contextLength).auto &&
              error instanceof ApiError && error.code === 'CONTEXT_LIMIT' && contextRecoveries++ < 2) {
            clearPaintTimer();await painting;
            if(accepted && displayed)await upsertMessageEvent(turn.sessionId,assistantRow(displayed,answerId,messageId,turn.turnId,model.id,false));
            displayed='';answerId=randomUUID();paintedAt=0;
            if(!await compactContext(true))throw error;
            requestMessages = inferenceMessages();
            if (smallerToolCalls) requestMessages.push(smallerToolCalls);
            ({output,maximum}=apiOutputBudget(model,requestMessages,declarations,Math.min(desiredOutput,8192)));
            continue;
          }
          const delay = apiRetryDelay(error, retryCount);
          if (delay === null) throw error;
          retried = true;
          retryCount++;
          clearPaintTimer(); await painting;
          if (accepted && displayed) await upsertMessageEvent(turn.sessionId,
            assistantRow(displayed, answerId, messageId, turn.turnId, model.id, false));
          displayed = ''; answerId = randomUUID(); paintedAt = 0;
          const reason = apiFailureDescription(error), retryAt = Date.now() + delay;
          active.activity = { phase: 'recovering', inputId: entry.id, since: Date.now(), attempt: retryCount, retryAt, reason };
          // A pre-header failure has no Send ACK yet. Keep its durable input queued/claimed
          // with a truthful startup notice rather than fabricating a turn receipt.
          const notice = `${reason} Retrying model step ${retryCount}/${API_RETRY_LIMIT} in ${Math.ceil(delay / 1000)}s. Saved tool results and running tasks are retained.`;
          if (accepted) await recoveryNotice(notice);
          else await noteApiInputRecovery(entry.id, apiInputOwner(provider.id), notice);
          await wait(delay, undefined, { signal: controller.signal });
          controller.signal.throwIfAborted();
          if (accepted && await yieldToDirection()) return;
          preparationBeganAt = Date.now();
          active.activity = { phase: 'preparing', inputId: entry.id, since: preparationBeganAt }; notifyChanged(turn.sessionId);
        }
      }
      if (retried && accepted) await recoveryNotice('API connection recovered. Continuing the same task from saved results.');
      if (!accepted || !await currentApiTurn(turn)) throw new ApiError("API_TURN_NOT_CURRENT");
      // A validated response proves that this exact model request received its full tool
      // context. A later exact owner call can acknowledge those output pages in the kernel.
      for (const receipt of publications) receipt.completedAt = Date.now();
      publications.clear();
      browserImages = [];
      publicationMessages.clear();
      if (response.usage?.promptTokens && response.usage.promptTokens > 0) {
        thread.lastPromptTokens = response.usage.promptTokens;
      }
      const resultContent = response.content;
      if (resultContent && !displayed.endsWith(resultContent)) {
        // Streaming already painted these deltas; non-streaming and post-tool prose may be new.
        if (!displayed.endsWith(resultContent)) paint(resultContent);
      }
      clearPaintTimer();
      await painting;
      liveModel?.flush();
      if (response.finishReason === 'length') {
        if (displayed || resultContent) {
          await upsertMessageEvent(turn.sessionId, assistantRow(displayed || resultContent, answerId, messageId, turn.turnId, model.id, false));
          thread.messages.push({ role: 'assistant', content: displayed || resultContent });
        }
        // Truncated reasoning signatures and function arguments are not complete protocol
        // items. Continue from safe public text and durable tool results, never dispatch them.
        thread.messages.push({ role: 'system', content: 'OneCode runtime continuation: the previous response reached its output-token limit. No truncated tool proposal was executed. Continue the existing task from saved tool results and running process IDs. Take the next small concrete step; do not restart or repeat completed actions.' });
        responseSaved = true; await saveThread(thread);
        if (++truncatedRounds > 3) throw new ApiError('OUTPUT_RECOVERY_LIMIT');
        desiredOutput = Math.min(maximum, Math.max(output + 1, output * 2));
        await recoveryNotice(`Response output limit reached. Continuing the same task automatically (${truncatedRounds}/3); requesting up to ${desiredOutput} output tokens within the model/context limit. Incomplete tool proposals were not executed.`);
        continue;
      }
      truncatedRounds = 0;
      const calls = response.toolCalls;
      if (calls.length && (displayed || resultContent)) {
        await upsertMessageEvent(turn.sessionId, assistantRow(displayed || resultContent, answerId, messageId, turn.turnId, response.model || model.id, false));
        notifyChanged(turn.sessionId);
      }
      thread.messages.push({ role: "assistant", content: resultContent || null,
        ...(response.reasoningDetails.length ? { reasoning_details: response.reasoningDetails } : {}),
        ...(calls.length ? { tool_calls: calls } : {}) });
      responseSaved = true;
      await saveThread(thread);
      // Naming does not wait for the entire agentic task to finish. Existing
      // folder-style provider names get one metadata upgrade in this version.
      try {
        const summary = await getSession(turn.sessionId);
        if (!controller.signal.aborted && thread.titleVersion !== API_TITLE_VERSION && !entry.apiWorker && summary && apiTitleEligible(summary) &&
            (!summary.origin || summary.origin.kind === 'desktop')) {
          thread.titleRequested = true; thread.titleVersion = API_TITLE_VERSION; await saveThread(thread);
          const first = thread.messages.find(row => row.role === 'user')?.content;
          const question = typeof first === 'string' ? first : first?.[0]?.type === 'text' ? first[0].text : entry.text;
          generateApiTopicTitle(turn.sessionId, conversationId, question ?? entry.text, resultContent, provider, model);
        }
      } catch { /* Optional naming cannot fail task execution or replay tools. */ }
      const skipUndispatched = async (remaining: ApiToolCall[], reason = 'The user supplied a new direction before this tool was dispatched.') => {
        for (const call of remaining) thread.messages.push({ role: 'tool', tool_call_id: call.id,
          content: 'NOT_EXECUTED: ' + reason + ' No action ran for this call.' });
        if (remaining.length) await saveThread(thread);
      };
      if (await pendingDirection()) {
        await skipUndispatched(calls);
        if (await yieldToDirection()) return;
        // A cancellation between the reads cannot turn the skipped calls into executable work.
        continue;
      }
      if (inventory && calls.length) {
        await skipUndispatched(calls, 'This request is only a tool inventory.');
        throw new ApiError('TOOL_INVENTORY_ONLY');
      }
      if (!calls.length) {
        // A manual request received during the last inference still owns a resume.
        // Commit this answer, then let the queue start its follow-up.
        await painting;
        await upsertMessageEvent(turn.sessionId, assistantRow(displayed || resultContent, answerId, messageId, turn.turnId, response.model || model.id, true));
        if (!entry.apiWorker) await preview.present(turn, startedAt).catch(async (error: unknown) => {
          if (!(error instanceof Error) || !error.message.startsWith('ARTIFACT_BUILD_UNSUPPORTED:') || !await currentApiTurn(turn)) return;
          const text = error.message.slice('ARTIFACT_BUILD_UNSUPPORTED: '.length);
          await appendEvent(turn.sessionId, { kind: 'progress', source: 'app', time: Date.now(), turnId: turn.turnId,
            message: { text, chars: text.length, truncated: false } }).catch(() => undefined);
        });
        await appendEvent(turn.sessionId, { kind: "turn_end", source: "app", time: Date.now(),
          turnId: turn.turnId, outcome: "completed" });
        await finishApiWorker(entry, displayed || resultContent || "Worker completed without a text report.");
        notifyChanged(turn.sessionId);
        return;
      }
      if (!model.supportsTools) {
        await skipUndispatched(calls, 'This model does not support tools.');
        throw new ApiError("MODEL_TOOLS_UNAVAILABLE");
      }
      let allFailed = true;
      const failedAttempts: string[] = [];
      for (const [index, call] of (calls as ApiToolCall[]).entries()) {
        controller.signal.throwIfAborted();
        if (await pendingDirection()) {
          await skipUndispatched(calls.slice(index));
          if (await yieldToDirection()) return;
          break;
        }
        if (!await currentApiTurn(turn)) throw new ApiError("API_TURN_NOT_CURRENT");
        const argumentsJson = JSON.parse(call.function.arguments) as unknown;
        active.activity = { phase: 'preparing-tool', tool: call.function.name };
        notifyChanged(turn.sessionId);
        const maxToolChars = model.localContext
          ? Math.min(MAX_TOOL_RESULT_CHARS, Math.max(8_000, Math.floor(model.contextLength * 0.40)))
          : MAX_TOOL_RESULT_CHARS;
        const publication: OutputPublication = { completedAt: null, failed: false, maxTextBytes: maxToolChars - 64 };
        publications.add(publication);
        const result = await tools.invoke(call.function.name, argumentsJson, publication);
        if (failedRounds.usefulResult(call.function.name, argumentsJson, result)) allFailed = false;
        else if (allFailed) failedAttempts.push(failedRounds.failureKey(call.function.name, argumentsJson, result));
        // The exact declarations are already supplied on every inference.
        // Repeating a potentially large schema on each refusal bloats history.
        const rendered = toolOutput(result, toolWorkFailed(call.function.name, result), maxToolChars);
        if (rendered.clipped) { publication.failed = true; publications.delete(publication); }
        const repeated = refusals.observe(rendered.text, round);
        let observation = '';
        if (call.function.name === 'browser_screenshot' && result.structuredContent?.workbenchScreenshot === true) {
          const image = result.content.find(item => item.type === 'image');
          if (image?.type === 'image' && model.inputModalities?.includes('image') && browserImages.length < 2) {
            browserImages.push({ type: 'image_url', image_url: { url: `data:${image.mimeType};base64,${image.data}` } });
            observation = '\nThe Workbench screenshot is attached to this inference as an image.';
          } else if (image) observation = '\nUse browser_snapshot to inspect this exact Workbench tab as text. Stay in Workbench for page input.';
        }
        const toolMessage:ApiMessage={ role: "tool", tool_call_id: call.id, content: rendered.text + repeated.guidance + observation };
        thread.messages.push(toolMessage);publicationMessages.set(publication,toolMessage);
        await saveThread(thread);
        if (repeated.stalled) {
          await skipUndispatched(calls.slice(index + 1), 'Repeated terminal-output recovery stalled.');
          throw new ApiError('EXEC_RECOVERY_STALLED');
        }
        // An explicit worker finish ends its generation locally; no extra paid request or new tool.
        const worker = entry.apiWorker && agentInfoForOwnedConversation(conversationId);
        if (worker && ['sleeping', 'finished'].includes(worker.state)) {
          await painting;
          await upsertMessageEvent(turn.sessionId, assistantRow(worker.result || displayed || 'Worker reported completion.',
            answerId, messageId, turn.turnId, model.id, true));
          await appendEvent(turn.sessionId, { kind: 'turn_end', source: 'app', time: Date.now(), turnId: turn.turnId, outcome: 'completed' });
          notifyChanged(turn.sessionId);
          return;
        }
      }
      const recovery = failedRounds.observe(allFailed ? failedAttempts : []);
      if (recovery.guidance) {
        thread.messages.push({ role: 'system', content: recovery.guidance.trim() });
        await saveThread(thread);
      }
      if (recovery.stalled) throw new ApiError('TOOL_RECOVERY_STALLED');
    }
  } catch (error) {
    clearPaintTimer();
    await painting.catch(() => undefined);
    const code = error instanceof ApiError ? error.code : controller.signal.aborted ? "STOPPED" : "LOCAL_EXECUTION_FAILED";
    if (entry.chatProvider && isLocalApiProvider(entry.chatProvider) && !controller.signal.aborted)
      logInfo(`${entry.chatProvider} request failed input=${entry.id} accepted=${accepted} code=${code}`);
    const description = apiFailureDescription(error) + (retryCount >= API_RETRY_LIMIT
      ? ` Automatic recovery exhausted after ${retryCount} retries. Saved results and running processes are retained.` : '');
    // Only the inference operation above is retryable. Never replay a local tool or storage write.
    if (!admitted && !controller.signal.aborted)
      await noteInputStartupError(entry.id, "Message queued. " + description).catch(() => undefined);
    if (admitted && !accepted) {
      const owner = apiInputOwner(entry.chatProvider ?? "openrouter");
      if (controller.signal.reason === acpStop) await recordApiCancellationBeforeInsertion(entry.id, owner).catch(() => false);
      else await failBrowserInput(entry.id, owner,
        (networkAttempted ? 'API dispatch was not confirmed. ' : 'Message was not sent. ') + description).catch(() => undefined);
    }
    if (entry.apiWorker && !accepted) {
      failAgent(entry.apiWorker.agentId, 'API worker could not start (' + code + '). Inspect its saved input before assigning more work.',
        undefined, {}, entry.apiWorker.runId);
      await persistCriticalSwarmNow().catch(() => false);
    }
    if (accepted && turnId) {
      await painting.catch(() => undefined);
      if (displayed && answerId && conversationId) {
        const question = await readLatestUserMessage(entry.sessionId).catch(() => null);
        if (question?.messageId) await upsertMessageEvent(entry.sessionId,
          assistantRow(displayed, answerId, question.messageId, turnId, modelId, false)).catch(() => undefined);
        if (ownedThread && !responseSaved) {
          ownedThread.messages.push({ role: 'assistant', content: displayed });
          await saveThread(ownedThread).catch(() => undefined);
        }
      }
      if (!controller.signal.aborted) await appendEvent(entry.sessionId, { kind: "chat_error", source: "app", time: Date.now(),
        turnId, message: { text: description, chars: description.length, truncated: false } }).catch(() => undefined);
      await appendEvent(entry.sessionId, { kind: "turn_end", source: "app", time: Date.now(),
        turnId, outcome: controller.signal.aborted ? "stopped" : "failed" }).catch(() => undefined);
      await finishApiWorker(entry, controller.signal.aborted ? 'Stopped by the user; work may be incomplete.'
        : 'API worker failed (' + code + '). Inspect saved outcomes before assigning more work.', controller.signal.aborted).catch(() => undefined);
      notifyChanged(entry.sessionId);
    }
  } finally {
    // A result never included in a validated model request must be eligible for re-offer.
    for (const receipt of publications) receipt.failed = true;
    clearPaintTimer();
    liveModel?.flush();
    dropWorkerStop?.();
    if (controllers.get(entry.id) === active) controllers.delete(entry.id);
    if (active.manualCompaction && !active.manualCompaction.signal.aborted && !controller.signal.aborted && conversationId) {
      // The response can finish between accepting Compact and the last model boundary.
      // Requeue this still-unconsumed request behind the turn that is settling now.
      await requestApiCompaction(entry.sessionId, conversationId, accepted ? questionId : undefined).catch(() => undefined);
    }
  }
}
