import { API_REASONING_EFFORTS, ApiError as OpenRouterApiError, type ApiModel as OpenRouterModel,
  type ApiToolCall as OpenRouterToolCall,
  type ApiCompletion as OpenRouterCompletion,
  type ApiCompleteOptions } from "../api/types.js";
export { ApiError as OpenRouterApiError } from "../api/types.js";
export type { ApiModel as OpenRouterModel, ApiTool as OpenRouterTool, ApiToolCall as OpenRouterToolCall,
  ApiMessage as OpenRouterMessage, ApiCompletion as OpenRouterCompletion } from "../api/types.js";
export type CompleteOptions = ApiCompleteOptions & { apiKey: string };
import { apiTransportError } from '../api/recovery.js';
import { OPENROUTER_ATTRIBUTION_HEADERS } from './attribution.js';
import { DEFAULT_COMPATIBLE_CONTEXT_TOKENS } from '../../shared/openai-compatible.js';
import { API_INPUT_MODALITIES } from '../../shared/chat-models.js';
import type { OpenRouterFreeRequests } from '../../shared/usage.js';
export type { OpenRouterFreeRequests };
/** OpenRouter transport only. All local tool execution remains owned by OneCode. */
export const OPENROUTER_API = "https://openrouter.ai/api/v1";
// A transport memory bound, separate from the selected model's token/context limits.
export const MAX_API_REQUEST_BYTES = 16 * 1024 * 1024;
// Bounded wait for response headers (provider acceptance). The caller's total
// signal (10 min in providers.ts) still bounds the body; this only bounds the
// pre-header wait so a silent connection advances the runner retry loop.
export const DEFAULT_HEADER_TIMEOUT_MS = 120_000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
// Large patches and file payloads need more room than ordinary tool arguments.
const MAX_TOOL_ARGUMENT_BYTES = 1024 * 1024;

/** OpenRouter's documented free router, even when /models omits this virtual model. */
export const FREE_ROUTER_MODEL: OpenRouterModel = {
  // The router may select models with different context windows. Until the
  // endpoint reports a concrete limit, use an estimated local budget that
  // leaves room for OneCode's complete tool schema. It is not a route guarantee.
  id: "openrouter/free", name: "Free Models Router", contextLength: 32768,
  maxCompletionTokens: null, supportsTools: true, supportedParameters: ["tools"], inputModalities: ['text', 'image'],
  pricing: { prompt: "0", completion: "0" }
};
const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const positive = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
const str = (value: unknown): string => typeof value === "string" ? value : "";
const count = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 10_000_000 ? value : null;

function authHeaders(apiKey: string, compatible = false): HeadersInit {
  if (!apiKey && !compatible || apiKey.length > 512 || /[\r\n]/.test(apiKey)) throw new OpenRouterApiError("INVALID_KEY");
  return { ...(!compatible ? OPENROUTER_ATTRIBUTION_HEADERS : {}), ...(apiKey ? { Authorization: "Bearer " + apiKey } : {}),
    "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
}

function apiFailure(status: number, retryAfterMs: number | null = null, error?: unknown): OpenRouterApiError {
  if (isObject(error)) {
    const metadata=isObject(error.metadata)?error.metadata:{};
    if(metadata.error_type==='context_length_exceeded' || error.type==='context_length_exceeded' ||
        error.code==='context_length_exceeded' || status===400 && typeof error.message==='string' &&
        /context (?:length|window)|maximum context|prompt (?:is )?too long/i.test(error.message))
      return new OpenRouterApiError('CONTEXT_LIMIT',status,retryAfterMs);
  }
  const known: Record<number, string> = { 400: "BAD_REQUEST", 401: "UNAUTHORIZED", 402: "INSUFFICIENT_CREDITS",
    403: "FORBIDDEN", 404: "MODEL_UNAVAILABLE", 408: "REQUEST_TIMEOUT", 413: 'PROVIDER_REQUEST_TOO_LARGE', 429: "RATE_LIMITED" };
  return new OpenRouterApiError(known[status] ?? (status >= 500 ? "PROVIDER_UNAVAILABLE" : "API_ERROR"), status, retryAfterMs);
}

function rateLimitResetDelay(value: unknown, now: number): number | null {
  const timestamp = typeof value === 'string' || typeof value === 'number' ? String(value) : '';
  // OpenRouter sends an absolute Unix timestamp in milliseconds.
  return /^\d{13}$/.test(timestamp) ? Math.max(0, Number(timestamp) - now) : null;
}

function retryAfter(status: number, headers?: Headers, error?: unknown): number | null {
  const now = Date.now();
  const value = headers?.get('retry-after');
  if (value) {
    const seconds = Number(value);
    const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - now;
    if (Number.isFinite(delay)) return Math.max(0, delay);
  }
  if (status !== 429) return null;
  const fromHeader = rateLimitResetDelay(headers?.get('x-ratelimit-reset'), now);
  if (fromHeader !== null) return fromHeader;
  const metadata = isObject(error) && isObject(error.metadata) ? error.metadata : null;
  if (!isObject(metadata?.headers)) return null;
  const reset = Object.entries(metadata.headers).find(([name]) => name.toLowerCase() === 'x-ratelimit-reset');
  return rateLimitResetDelay(reset?.[1], now);
}

function streamFailure(payload: Record<string, unknown>): OpenRouterApiError | null {
  if (!isObject(payload.error)) return null;
  const status = typeof payload.error.code === 'number' ? payload.error.code : 502;
  return apiFailure(status, retryAfter(status, undefined, payload.error), payload.error);
}

async function boundedText(response: Response): Promise<string> {
  const data = await response.text().catch(error => { throw apiTransportError(error, true); });
  if (Buffer.byteLength(data) > MAX_RESPONSE_BYTES) throw new OpenRouterApiError("RESPONSE_TOO_LARGE");
  return data;
}

function parseUsage(value: unknown): OpenRouterCompletion["usage"] {
  if (!isObject(value)) return null;
  const promptTokens = positive(value.prompt_tokens) ?? 0;
  const completionTokens = positive(value.completion_tokens) ?? 0;
  const totalTokens = positive(value.total_tokens) ?? promptTokens + completionTokens;
  return { promptTokens, completionTokens, totalTokens };
}

function validatedCall(value: unknown): OpenRouterToolCall {
  if (!isObject(value) || !isObject(value.function)) throw new OpenRouterApiError("INVALID_TOOL_CALL");
  const id = str(value.id), name = str(value.function.name), args = str(value.function.arguments);
  if (!id || id.length > 200 || !/^[A-Za-z0-9_-]+$/.test(id) ||
      !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name))
    throw new OpenRouterApiError("INVALID_TOOL_CALL");
  if (Buffer.byteLength(args) > MAX_TOOL_ARGUMENT_BYTES)
    throw new OpenRouterApiError("TOOL_ARGUMENTS_TOO_LARGE");
  try { const parsed = JSON.parse(args); if (!isObject(parsed)) throw new Error("arguments are not an object"); }
  catch { throw new OpenRouterApiError("INVALID_TOOL_ARGUMENTS"); }
  return { id, type: "function", function: { name, arguments: args } };
}

function parseCompletion(value: unknown): OpenRouterCompletion {
  if (!isObject(value) || !Array.isArray(value.choices) || !isObject(value.choices[0]))
    throw new OpenRouterApiError("INVALID_RESPONSE");
  const choice = value.choices[0] as Record<string, unknown>;
  const message = isObject(choice.message) ? choice.message : null;
  if (!message) throw new OpenRouterApiError("INVALID_RESPONSE");
  const finishReason = str(choice.finish_reason) || null;
  if (finishReason === 'content_filter') throw new OpenRouterApiError('CONTENT_FILTERED');
  if (finishReason === 'error') throw new OpenRouterApiError('PROVIDER_UNAVAILABLE');
  // Preserve safe partial text/usage, but never turn a length-truncated proposal into a call.
  const calls = finishReason !== 'length' && Array.isArray(message.tool_calls) ? message.tool_calls.map(validatedCall) : [];
  if (new Set(calls.map(call => call.id)).size !== calls.length) throw new OpenRouterApiError("DUPLICATE_TOOL_CALL");
  if (finishReason !== 'length' && !str(message.content).trim() && !calls.length) throw new OpenRouterApiError('EMPTY_COMPLETION');
  return { id: str(value.id), model: str(value.model), content: str(message.content), toolCalls: calls,
    reasoningDetails: Array.isArray(message.reasoning_details) ? message.reasoning_details : [],
    finishReason, usage: parseUsage(value.usage) };
}

/** Assemble fragmented SSE deltas; no tool call is returned until [DONE] is observed. */
async function streamCompletion(response: Response, onText?: (increment: string) => void,
  onToolCall?: (name: string) => void): Promise<OpenRouterCompletion> {
  if (!response.body) throw new OpenRouterApiError("EMPTY_STREAM");
  const reader = response.body.getReader(), decoder = new TextDecoder();
  const parts = new Map<number, { id: string; name: string; arguments: string }>();
  let bytes = 0, pending = "", complete = false, content = "", id = "", model = "", finishReason: string | null = null;
  const reasoningDetails: unknown[] = [];
  let usage: OpenRouterCompletion["usage"] = null;
  const take = (data: string) => {
    if (data === "[DONE]") { complete = true; return; }
    let payload: unknown;
    try { payload = JSON.parse(data); } catch { throw new OpenRouterApiError("INVALID_STREAM_EVENT"); }
    if (!isObject(payload)) return;
    const failure = streamFailure(payload);
    if (failure) throw failure;
    id ||= str(payload.id); model ||= str(payload.model);
    if (payload.usage !== undefined) usage = parseUsage(payload.usage);
    if (!Array.isArray(payload.choices)) return;
    for (const choice of payload.choices) {
      if (!isObject(choice)) continue;
      if (typeof choice.finish_reason === "string") finishReason = choice.finish_reason;
      if (!isObject(choice.delta)) continue;
      if (Array.isArray(choice.delta.reasoning_details)) reasoningDetails.push(...choice.delta.reasoning_details);
      if (typeof choice.delta.content === "string") { content += choice.delta.content; onText?.(choice.delta.content); }
      if (!Array.isArray(choice.delta.tool_calls)) continue;
      for (const delta of choice.delta.tool_calls) {
        if (!isObject(delta) || !Number.isSafeInteger(delta.index) || (delta.index as number) < 0 || (delta.index as number) > 63)
          throw new OpenRouterApiError("INVALID_TOOL_DELTA");
        const index = delta.index as number, prior = parts.get(index) ?? { id: "", name: "", arguments: "" };
        if (typeof delta.id === "string") prior.id += delta.id;
        if (isObject(delta.function)) {
          if (typeof delta.function.name === "string") prior.name += delta.function.name;
          if (typeof delta.function.arguments === "string") prior.arguments += delta.function.arguments;
        }
        parts.set(index, prior);
        if (/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(prior.name)) onToolCall?.(prior.name);
      }
    }
  };
  try {
    while (!complete) {
      const next = await reader.read().catch(error => { throw apiTransportError(error, true); });
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw new OpenRouterApiError("RESPONSE_TOO_LARGE");
      // Normalize CRLF after joining chunks, including a CR split from its LF.
      pending = (pending + decoder.decode(next.value, { stream: true })).replace(/\r\n/g, "\n");
      let boundary: number;
      while ((boundary = pending.indexOf("\n\n")) >= 0) {
        const event = pending.slice(0, boundary).replace(/\r/g, ""); pending = pending.slice(boundary + 2);
        const data = event.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
        if (data) take(data);
        if (complete) break;
      }
    }
  } finally { await reader.cancel().catch(() => undefined); }
  if (!complete) throw new OpenRouterApiError("STREAM_INCOMPLETE");
  if (finishReason === 'content_filter') throw new OpenRouterApiError('CONTENT_FILTERED');
  if (finishReason === 'error') throw new OpenRouterApiError('PROVIDER_UNAVAILABLE');
  const toolCalls = finishReason === 'length' ? [] : [...parts].sort(([a], [b]) => a - b).map(([, call]) =>
    validatedCall({ id: call.id, function: { name: call.name, arguments: call.arguments } }));
  if (new Set(toolCalls.map(call => call.id)).size !== toolCalls.length) throw new OpenRouterApiError("DUPLICATE_TOOL_CALL");
  if (finishReason !== 'length' && !content.trim() && !toolCalls.length) throw new OpenRouterApiError('EMPTY_COMPLETION');
  return { id, model, content, toolCalls, reasoningDetails, finishReason, usage };
}

export class OpenRouterClient {
  constructor(private readonly transport: typeof fetch = fetch, private readonly baseUrl = OPENROUTER_API,
    private readonly headerTimeoutMs: number = DEFAULT_HEADER_TIMEOUT_MS, private readonly compatible = false) {
    if (!Number.isFinite(headerTimeoutMs) || headerTimeoutMs <= 0)
      throw new Error('Invalid header timeout');
  }

  async models(apiKey: string, signal?: AbortSignal): Promise<OpenRouterModel[]> {
    const response = await this.transport(this.baseUrl + "/models", { headers: authHeaders(apiKey, this.compatible), signal, ...(this.compatible ? { redirect: 'error' } : {}) }).catch(error => {
      if (signal?.aborted && signal.reason?.name !== 'TimeoutError') throw error;
      throw apiTransportError(error);
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw apiFailure(response.status, retryAfter(response.status, response.headers));
    }
    let value: unknown;
    const raw = await boundedText(response);
    try { value = JSON.parse(raw); } catch { throw new OpenRouterApiError("INVALID_CATALOG"); }
    if (!isObject(value) || !Array.isArray(value.data)) throw new OpenRouterApiError("INVALID_CATALOG");
    return value.data.flatMap(entry => {
      const model = this.parseModel(entry);
      return model ? [model] : [];
    });
  }

  /** Optional rich metadata for the selected model. Some compatible APIs only offer a list. */
  async model(apiKey: string, id: string, signal: AbortSignal): Promise<OpenRouterModel | null> {
    const response = await this.transport(this.baseUrl + '/models/' + encodeURIComponent(id), {
      headers: authHeaders(apiKey, true), redirect: 'error', signal
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    const raw = await boundedText(response);
    try {
      const model = this.parseModel(JSON.parse(raw));
      return model?.id === id ? model : null;
    } catch { return null; }
  }

  private parseModel(entry: unknown): OpenRouterModel | null {
    if (!isObject(entry)) return null;
    const id = str(entry.id), name = str(entry.name) || id;
    if (!id || id.length > 200 || !/^[A-Za-z0-9._:\/-]+$/.test(id)) return null;
    const top = isObject(entry.top_provider) ? entry.top_provider : {};
    const capabilities = isObject(entry.capabilities) ? entry.capabilities : {};
    const contextLength = positive(top.context_length) ?? positive(entry.context_length) ??
      (this.compatible ? positive(entry.context_window) ?? positive(entry.context_size) ?? positive(entry.max_context_length) ??
        positive(entry.max_model_len) ?? positive(entry.max_input_tokens) ?? positive(capabilities.context_length) : null);
    if (!contextLength && !this.compatible) return null;
    const supportedParameters = Array.isArray(entry.supported_parameters) ?
      entry.supported_parameters.filter((item: unknown): item is string => typeof item === 'string') : [];
    const tools = this.compatible
      ? [entry.supports_tools, entry.supports_tool_calls, capabilities.tools, capabilities.tool_calling]
          .find((value): value is boolean => typeof value === 'boolean') ??
        (Array.isArray(entry.supported_parameters) ? supportedParameters.includes('tools') : undefined)
      : supportedParameters.includes('tools');
    const pricing = isObject(entry.pricing) ? entry.pricing : {};
    const reasoning = isObject(entry.reasoning) ? entry.reasoning : null;
    const efforts = reasoning ? reasoning.supported_efforts : this.compatible ? entry.reasoning_efforts : undefined;
    const reasoningEfforts = reasoning || Array.isArray(efforts) ? API_REASONING_EFFORTS.filter(effort =>
      (effort !== 'none' || reasoning?.mandatory !== true) &&
      (efforts === null || Array.isArray(efforts) && efforts.includes(effort))) : undefined;
    const architecture = isObject(entry.architecture) ? entry.architecture : {};
    const reported = architecture.input_modalities ?? (this.compatible ? entry.input_modalities ?? capabilities.input_modalities : undefined);
    const inputModalities = Array.isArray(reported)
      ? API_INPUT_MODALITIES.filter(modality => reported.includes(modality))
      : this.compatible && (entry.supports_vision === true || capabilities.vision === true) ? ['text' as const, 'image' as const]
        : id === FREE_ROUTER_MODEL.id && !this.compatible ? FREE_ROUTER_MODEL.inputModalities : undefined;
    return { id, name: name.slice(0, 200), contextLength: contextLength ?? DEFAULT_COMPATIBLE_CONTEXT_TOKENS,
      ...(!contextLength ? { contextReported: false as const } : {}),
      maxCompletionTokens: positive(top.max_completion_tokens) ?? (this.compatible
        ? positive(entry.max_completion_tokens) ?? positive(entry.max_output_tokens) : null),
      supportsTools: tools ?? false,
      ...(tools === undefined ? { toolsUnreported: true as const } : {}),
      supportedParameters,
      ...(inputModalities ? { inputModalities } : {}),
      ...(typeof reasoning?.mandatory === 'boolean' ? { reasoningMandatory: reasoning.mandatory } : {}),
      ...(reasoningEfforts ? { reasoningEfforts } : {}),
      pricing: { prompt: str(pricing.prompt), completion: str(pricing.completion) } };
  }

  /** GET /key free-model budget. Absent or invalid counts return null. Never logs the key. */
  async keyInfo(apiKey: string, signal?: AbortSignal): Promise<OpenRouterFreeRequests | null> {
    const response = await this.transport(this.baseUrl + "/key", { headers: authHeaders(apiKey), signal }).catch(error => {
      if (signal?.aborted && signal.reason?.name !== 'TimeoutError') throw error;
      throw apiTransportError(error);
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw apiFailure(response.status, retryAfter(response.status, response.headers));
    }
    let value: unknown;
    const raw = await boundedText(response);
    try { value = JSON.parse(raw); } catch { return null; }
    if (!isObject(value) || !isObject(value.data) || !isObject(value.data.free_model_daily_requests)) return null;
    const budget = value.data.free_model_daily_requests;
    const used = count(budget.used), limit = count(budget.limit);
    if (used === null || limit === null) return null;
    const remaining = count(budget.remaining) ?? Math.max(0, limit - used);
    return { used, limit, remaining };
  }

  async complete(input: CompleteOptions): Promise<OpenRouterCompletion> {
    if (!input.model || input.model.length > 200 || !/^[A-Za-z0-9._:\/-]+$/.test(input.model))
      throw new OpenRouterApiError("INVALID_MODEL");
    if (!input.sessionId || input.sessionId.length > 256) throw new OpenRouterApiError("INVALID_SESSION");
    if (!input.messages.length || input.messages.length > 2000) throw new OpenRouterApiError("INVALID_MESSAGES");
    if (input.tools && input.tools.length > 64) throw new OpenRouterApiError("TOO_MANY_TOOLS");
    const streaming = input.stream !== false;
    const hasPdf = input.messages.some(message => message.role === 'user' && Array.isArray(message.content) &&
      message.content.some(part => part.type === 'file'));
    const plugins = [{ id: 'context-compression', enabled: false }];
    const completionLimit = input.supportedParameters?.includes('max_completion_tokens') || this.compatible && new URL(this.baseUrl).hostname === 'api.openai.com'
      ? 'max_completion_tokens' : 'max_tokens';
    const body = JSON.stringify(this.compatible ? {
      model: input.model, messages: input.messages, stream: streaming,
      ...(input.tools?.length ? { tools: input.tools } : {}),
      ...(input.maxCompletionTokens ? { [completionLimit]: input.maxCompletionTokens } : {}),
      ...(input.reasoningEffort ? { reasoning_effort: input.reasoningEffort } : {})
    } : { model: input.model, session_id: input.sessionId, messages: input.messages,
      // Local handoffs retain task/tool custody. Do not let the router silently
      // remove messages (enabled by default for some short-context endpoints).
      plugins: hasPdf ? [...plugins, { id: 'file-parser', pdf: {
        engine: input.inputModalities?.includes('file') ? 'native' : 'cloudflare-ai'
      } }] : plugins,
      ...(input.reasoningEnabled === false ? { reasoning: { enabled: false } }
        : input.reasoningEffort ? { reasoning: { effort: input.reasoningEffort } } : {}),
      ...(input.tools?.length ? { tools: input.tools, tool_choice: "auto", parallel_tool_calls: false } : {}),
      ...(input.maxCompletionTokens ? { max_completion_tokens: input.maxCompletionTokens } : {}),
      stream: streaming, ...(streaming ? { stream_options: { include_usage: true } } : {}) });
    const requestBytes = Buffer.byteLength(body);
    if (requestBytes > MAX_API_REQUEST_BYTES) throw new OpenRouterApiError("REQUEST_TOO_LARGE");
    const headers = authHeaders(input.apiKey, this.compatible);
    input.onDispatch?.(requestBytes);
    // One transport attempt only. The harness can retry inference from a saved checkpoint;
    // no local tool is executed until a complete validated response has been returned.
    // Bounded header wait: linked to the caller signal so user cancellation
    // still aborts the body after headers, but a silent connection times out
    // as REQUEST_TIMEOUT (via apiTransportError) instead of waiting for the
    // caller's total timeout. The timer is cleared once headers arrive.
    const headerController = new AbortController();
    const callerSignal = input.signal;
    const onCallerAbort = () => headerController.abort(callerSignal?.reason ?? new Error('Request aborted'));
    if (callerSignal) {
      if (callerSignal.aborted) headerController.abort(callerSignal.reason);
      else callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
    const headerTimer = setTimeout(() => headerController.abort(
      new DOMException('Provider did not send response headers in time', 'TimeoutError')), this.headerTimeoutMs);
    headerTimer.unref?.();
    let response: Response;
    try {
      response = await this.transport(this.baseUrl + "/chat/completions", { method: "POST",
        headers, body, signal: headerController.signal, ...(this.compatible ? { redirect: 'error' } : {}) }).catch(error => {
          if (callerSignal?.aborted && callerSignal.reason?.name !== 'TimeoutError') throw error;
          throw apiTransportError(error);
        });
    } finally {
      clearTimeout(headerTimer);
    }
    try {
    if (!response.ok) {
      let error:unknown;
      try { const value:unknown=JSON.parse(await boundedText(response));if(isObject(value))error=value.error; } catch { /* Body is only typed classification evidence. */ }
      throw apiFailure(response.status, retryAfter(response.status, response.headers, error), error);
    }
    await input.onAccepted?.();
    // Await (not return) the stream so the caller-abort link above stays
    // registered for the whole body; a bare return would run finally first.
    if (streaming && (!this.compatible || !response.headers.get('content-type')?.includes('application/json')))
      return await streamCompletion(response, input.onText, input.onToolCall);
    let value: unknown;
    const raw = await boundedText(response);
    try { value = JSON.parse(raw); } catch { throw new OpenRouterApiError("INVALID_RESPONSE"); }
    if(isObject(value)){const failure=streamFailure(value);if(failure)throw failure;}
    return parseCompletion(value);
    } finally {
      callerSignal?.removeEventListener('abort', onCallerAbort);
    }
  }
}
