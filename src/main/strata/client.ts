import { randomUUID } from 'node:crypto';
import { ApiError, type ApiCompleteOptions, type ApiCompletion, type ApiMessage, type ApiModel, type ApiReasoningEffort, type ApiToolCall } from '../api/types.js';
import type { StrataSettings } from '../../shared/strata.js';
import { DEFAULT_STRATA } from '../../shared/strata.js';
import { withStrataLease } from './residency.js';

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_TOOL_ARGUMENT_BYTES = 1024 * 1024;

/** Loopback-only local Strata server; no redirects, no remote inference endpoints. */
export function strataEndpoint(port: number): string {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ApiError('STRATA_ENDPOINT_INVALID');
  return 'http://127.0.0.1:' + port;
}

type Json = Record<string, any>;
const object = (value: unknown): Json => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
const positive = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
const nonNegative = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 10_000_000 ? value : null;

export function strataEffortValue(effort: ApiReasoningEffort | undefined, reasoningEnabled?: boolean): string | undefined {
  if (reasoningEnabled === false) return 'off';
  if (effort === 'none') return 'off';
  if (effort === 'minimal' || effort === 'low') return 'low';
  if (effort === 'medium') return 'medium';
  if (effort === 'high' || effort === 'xhigh' || effort === 'max') return 'high';
  return undefined;
}

export function strataModel(raw: unknown, health: Json, props: Json, configuredContext: number): ApiModel | null {
  const row = object(raw);
  const id = typeof row.id === 'string' ? row.id.trim() : '';
  if (!id || id.length > 200 || !/^[A-Za-z0-9._:/-]+$/.test(id)) return null;
  const reportedContext =
    positive(row.context_length) ??
    positive(row.max_model_len) ??
    positive(row.max_context_length) ??
    positive(object(row.limit).context) ??
    positive(object(row.meta).n_ctx) ??
    positive(health.max_context) ??
    positive(object(props.default_generation_settings).n_ctx) ??
    configuredContext;
  const contextLength = Math.min(configuredContext, reportedContext);
  const reportedOutput = positive(object(row.limit).output) ?? positive(object(object(row.meta).llamaswap).max_output_tokens);
  // Allow generous completion room for thinking + large code edits without exceeding half the window.
  const outputCap = contextLength >= 262_144 ? 65_536 : 32_768;
  const maxCompletionTokens = Math.min(reportedOutput ?? outputCap, Math.max(4096, Math.floor(contextLength / 2)), outputCap);
  const caps = object(props.chat_template_caps);
  const supportsTools = caps.supports_tools !== false && caps.supports_tool_calls !== false;
  const archModalities: unknown[] = Array.isArray(object(row.architecture).input_modalities)
    ? object(row.architecture).input_modalities
    : [];
  const hasVision = Boolean(health.images === true || object(props.modalities).vision === true || archModalities.includes('image'));
  const template = typeof props.chat_template === 'string' ? props.chat_template : '';
  const supportsThinking = Boolean(
    caps.supports_preserve_reasoning === true ||
    /<think>|effort\s*==\s*['"]off['"]|reasoning_content/.test(template) ||
    /qwen4|qwen3|deepseek|r1|thinking|reason/i.test(`${health.family ?? ''} ${id}`)
  );
  return {
    id,
    name: id,
    contextLength,
    maxCompletionTokens,
    supportsTools,
    inputModalities: hasVision ? ['text', 'image'] : ['text'],
    supportedParameters: supportsThinking ? ['reasoning', 'reasoning_effort'] : [],
    ...(supportsThinking ? { reasoningEfforts: ['none', 'low', 'medium', 'high'] as ApiReasoningEffort[] } : {}),
    localContext: true,
    pricing: { prompt: '0', completion: '0' }
  };
}

/**
 * Convert OneCode messages to Strata's OpenAI format.
 * Preserves `reasoning_content` on assistant messages inside the current active turn
 * (after the last user message) for Qwen4/reasoning continuity across tool calls,
 * while omitting older completed-turn thinking traces to keep 32K context lean.
 */
export function strataMessages(messages: ApiMessage[]): Json[] {
  let lastUser = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === 'user') { lastUser = i; break; }
  }
  return messages.map((row, index) => {
    if (row.role === 'assistant') {
      const keepReasoning = index > lastUser;
      const entry = keepReasoning ? row.reasoning_details?.find(value => object(value).type === 'strata.reasoning') : undefined;
      const reasoning = typeof object(entry).text === 'string' && object(entry).text.trim() ? object(entry).text : undefined;
      const tool_calls = row.tool_calls?.map(call => ({
        id: call.id,
        type: 'function',
        function: { name: call.function.name, arguments: call.function.arguments }
      }));
      return {
        role: 'assistant',
        content: row.content ?? '',
        ...(reasoning ? { reasoning_content: reasoning } : {}),
        ...(tool_calls?.length ? { tool_calls } : {})
      };
    }
    if (row.role === 'tool') {
      return { role: 'tool', tool_call_id: row.tool_call_id, content: row.content };
    }
    if (row.role === 'user' && Array.isArray(row.content)) {
      const parts = row.content.map(part => {
        if (part.type === 'text') return { type: 'text', text: part.text };
        if (part.type === 'image_url' && /^data:image\/[a-z0-9.+-]+;base64,/i.test(part.image_url.url)) {
          return { type: 'image_url', image_url: { url: part.image_url.url } };
        }
        throw new ApiError('API_ATTACHMENT_FORMAT');
      });
      return { role: 'user', content: parts };
    }
    return { role: row.role, content: row.content };
  });
}

function validatedToolCall(idRaw: unknown, nameRaw: unknown, argsRaw: unknown): ApiToolCall {
  const name = typeof nameRaw === 'string' ? nameRaw.trim() : '';
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name)) throw new ApiError('STRATA_TOOL_CALL_INVALID');
  const rawId = typeof idRaw === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(idRaw) ? idRaw : 'strata-' + randomUUID();
  let serialized: string;
  if (typeof argsRaw === 'string') {
    serialized = argsRaw.trim() || '{}';
  } else if (argsRaw && typeof argsRaw === 'object' && !Array.isArray(argsRaw)) {
    serialized = JSON.stringify(argsRaw);
  } else {
    throw new ApiError('STRATA_TOOL_CALL_INVALID');
  }
  if (Buffer.byteLength(serialized) > MAX_TOOL_ARGUMENT_BYTES) throw new ApiError('TOOL_ARGUMENTS_TOO_LARGE');
  let parsed: unknown;
  try { parsed = JSON.parse(serialized); } catch { throw new ApiError('STRATA_TOOL_CALL_INVALID'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new ApiError('STRATA_TOOL_CALL_INVALID');
  return { id: rawId, type: 'function', function: { name, arguments: JSON.stringify(parsed) } };
}

function parseUsage(raw: unknown): ApiCompletion['usage'] {
  const u = object(raw);
  const promptTokens = nonNegative(u.prompt_tokens);
  const completionTokens = nonNegative(u.completion_tokens);
  if (promptTokens === null && completionTokens === null) return null;
  const p = promptTokens ?? 0;
  const c = completionTokens ?? 0;
  const totalTokens = nonNegative(u.total_tokens) ?? (p + c);
  return { promptTokens: p, completionTokens: c, totalTokens };
}

function decodeJson(text: string): Json {
  try { return object(JSON.parse(text)); }
  catch { throw new ApiError('STRATA_RESPONSE_INVALID'); }
}

function classifyHttpError(status: number, bodyText: string): ApiError {
  if (status === 400 && /context(?:_length| length| window)|maximum context|prompt(?: is)? too long|exceeds.*context/i.test(bodyText)) {
    return new ApiError('CONTEXT_LIMIT', status);
  }
  if (status === 404) return new ApiError('MODEL_UNAVAILABLE', status);
  if (status === 401 || status === 403) return new ApiError('UNAUTHORIZED', status);
  if (status === 413) return new ApiError('PROVIDER_REQUEST_TOO_LARGE', status);
  if (status >= 500) return new ApiError('PROVIDER_UNAVAILABLE', status);
  return new ApiError('BAD_REQUEST', status);
}

export interface StrataServerInfo {
  service: string;
  buildInfo: string | null;
  family: string | null;
  loaded: boolean;
  apiKeyRequired: boolean;
}

export class StrataClient {
  private lastInfo: StrataServerInfo | null = null;
  constructor(private readonly settings: StrataSettings = DEFAULT_STRATA, private readonly request: typeof fetch = fetch) {}

  serverInfo(): StrataServerInfo | null {
    return this.lastInfo ? { ...this.lastInfo } : null;
  }

  private async response(path: string, signal: AbortSignal, body?: unknown): Promise<Response> {
    signal.throwIfAborted();
    let response: Response;
    try {
      response = await this.request(strataEndpoint(this.settings.port) + path, {
        method: body === undefined ? 'GET' : 'POST',
        redirect: 'error',
        signal,
        headers: body === undefined
          ? { Accept: 'application/json' }
          : { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      });
    } catch {
      signal.throwIfAborted();
      throw new ApiError('NETWORK_UNAVAILABLE');
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw classifyHttpError(response.status, text);
    }
    return response;
  }

  private async fetchHealthAndProps(signal: AbortSignal): Promise<{ health: Json; props: Json }> {
    const healthResp = await this.response('/health', signal);
    const health = decodeJson(await healthResp.text());
    if (health.service && health.service !== 'strata') throw new ApiError('STRATA_RESPONSE_INVALID');
    let props: Json = {};
    try {
      const propsResp = await this.response('/props', signal);
      props = decodeJson(await propsResp.text());
    } catch { /* /props is optional on minimal builds */ }
    this.lastInfo = {
      service: typeof health.service === 'string' ? health.service : 'strata',
      buildInfo: typeof props.build_info === 'string' ? props.build_info : null,
      family: typeof health.family === 'string' ? health.family : null,
      loaded: health.loaded !== false,
      apiKeyRequired: health.api_key === true
    };
    return { health, props };
  }

  async models(signal: AbortSignal): Promise<ApiModel[]> {
    if (!this.settings.enabled) throw new ApiError('STRATA_DISABLED');
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
    const { health, props } = await this.fetchHealthAndProps(timeout);
    const resp = await this.response('/v1/models', timeout);
    const data = decodeJson(await resp.text());
    const rows = Array.isArray(data.data) ? data.data : [];
    const models: ApiModel[] = [];
    for (const raw of rows.slice(0, 100)) {
      const model = strataModel(raw, health, props, this.settings.contextTokens);
      if (model && !models.some(item => item.id === model.id)) models.push(model);
    }
    return models;
  }

  async complete(input: ApiCompleteOptions): Promise<ApiCompletion> {
    if (!this.settings.enabled) throw new ApiError('STRATA_DISABLED');
    const signal = input.signal ?? new AbortController().signal;
    return withStrataLease(this.settings.port, signal, () => this.completeLeased(input, signal));
  }

  private async completeLeased(input: ApiCompleteOptions, signal: AbortSignal): Promise<ApiCompletion> {
    const models = await this.models(signal);
    const model = models.find(item => item.id === input.model);
    if (!model) throw new ApiError('MODEL_UNAVAILABLE');
    if (input.tools?.length && !model.supportsTools) throw new ApiError('MODEL_TOOLS_UNAVAILABLE');
    if (!model.inputModalities?.includes('image') && input.messages.some(message =>
      message.role === 'user' && Array.isArray(message.content) && message.content.some(part => part.type === 'image_url'))) {
      throw new ApiError('MODEL_IMAGE_UNAVAILABLE');
    }
    const stream = input.stream !== false;
    const effort = model.supportedParameters.includes('reasoning_effort')
      ? strataEffortValue(input.reasoningEffort, input.reasoningEnabled)
      : undefined;
    const maxTokens = Math.min(input.maxCompletionTokens ?? model.maxCompletionTokens ?? 8192, model.maxCompletionTokens ?? 16_384);
    const body: Json = {
      model: model.id,
      messages: strataMessages(input.messages),
      stream,
      max_tokens: maxTokens,
      ...(stream ? { stream_options: { include_usage: true } } : {}),
      ...(input.tools?.length && model.supportsTools ? { tools: input.tools } : {}),
      ...(effort ? { reasoning_effort: effort } : {})
    };
    const bytes = Buffer.byteLength(JSON.stringify(body));
    if (bytes > 16 * 1024 * 1024) throw new ApiError('REQUEST_TOO_LARGE');
    signal.throwIfAborted();
    input.onDispatch?.(bytes);
    const response = await this.response('/v1/chat/completions', signal, body);
    await input.onAccepted?.();
    if (signal.aborted) {
      await response.body?.cancel().catch(() => undefined);
      signal.throwIfAborted();
    }

    const contentType = response.headers.get('content-type') || '';
    if (!stream || (contentType.includes('application/json') && !contentType.includes('text/event-stream'))) {
      const text = await response.text();
      if (Buffer.byteLength(text) > MAX_RESPONSE_BYTES) throw new ApiError('RESPONSE_TOO_LARGE');
      const payload = decodeJson(text);
      if (payload.error) throw classifyHttpError(500, JSON.stringify(payload.error));
      const choice = Array.isArray(payload.choices) ? object(payload.choices[0]) : null;
      if (!choice) throw new ApiError('STRATA_RESPONSE_INVALID');
      const message = object(choice.message);
      const content = typeof message.content === 'string' ? message.content : '';
      const reasoning = typeof message.reasoning_content === 'string' ? message.reasoning_content :
        typeof message.reasoning === 'string' ? message.reasoning : '';
      if (reasoning) input.onThinking?.(reasoning);
      if (content) input.onText?.(content);
      const finishReason = typeof choice.finish_reason === 'string' ? choice.finish_reason : null;
      const toolCalls: ApiToolCall[] = finishReason === 'length' ? [] :
        (Array.isArray(message.tool_calls) ? message.tool_calls : []).map(item => {
          const call = object(item), fn = object(call.function);
          return validatedToolCall(call.id, fn.name, fn.arguments);
        });
      if (!content && !toolCalls.length && finishReason !== 'length') throw new ApiError('EMPTY_COMPLETION');
      return {
        id: typeof payload.id === 'string' ? payload.id : 'strata-' + randomUUID(),
        model: typeof payload.model === 'string' ? payload.model : model.id,
        content,
        toolCalls,
        reasoningDetails: reasoning ? [{ type: 'strata.reasoning', text: reasoning }] : [],
        finishReason,
        usage: parseUsage(payload.usage)
      };
    }

    if (!response.body) throw new ApiError('EMPTY_STREAM');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '', totalBytes = 0, id = 'strata-' + randomUUID(), resolvedModel = model.id;
    let content = '', reasoning = '', finishReason: string | null = null, sawDone = false;
    let usage: ApiCompletion['usage'] = null;
    const pendingCalls = new Map<number, { id: string; name: string; arguments: string; notified: boolean }>();

    const handleFrame = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith(':')) return;
      if (!trimmed.startsWith('data:')) return;
      const data = trimmed.slice(5).trim();
      if (data === '[DONE]') { sawDone = true; return; }
      const frame = decodeJson(data);
      if (frame.error) throw new ApiError('STRATA_STREAM_ERROR');
      if (typeof frame.id === 'string' && frame.id) id = frame.id;
      if (typeof frame.model === 'string' && frame.model) resolvedModel = frame.model;
      const frameUsage = parseUsage(frame.usage);
      if (frameUsage) usage = frameUsage;
      const choice = Array.isArray(frame.choices) && frame.choices.length ? object(frame.choices[0]) : null;
      if (!choice) return;
      if (typeof choice.finish_reason === 'string' && choice.finish_reason) finishReason = choice.finish_reason;
      const delta = object(choice.delta);
      const rDelta = typeof delta.reasoning_content === 'string' ? delta.reasoning_content :
        typeof delta.reasoning === 'string' ? delta.reasoning : '';
      if (rDelta) {
        reasoning += rDelta;
        input.onThinking?.(rDelta);
      }
      if (typeof delta.content === 'string' && delta.content) {
        content += delta.content;
        input.onText?.(delta.content);
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const rawItem of delta.tool_calls) {
          const item = object(rawItem);
          const idx = typeof item.index === 'number' && Number.isSafeInteger(item.index) && item.index >= 0
            ? item.index : pendingCalls.size;
          const acc = pendingCalls.get(idx) ?? { id: '', name: '', arguments: '', notified: false };
          if (typeof item.id === 'string' && item.id) acc.id = item.id;
          const fn = object(item.function);
          if (typeof fn.name === 'string' && fn.name) acc.name += fn.name;
          if (typeof fn.arguments === 'string') acc.arguments += fn.arguments;
          if (acc.name && !acc.notified) {
            acc.notified = true;
            input.onToolCall?.(acc.name);
          }
          pendingCalls.set(idx, acc);
        }
      }
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        if (totalBytes > MAX_RESPONSE_BYTES) throw new ApiError('RESPONSE_TOO_LARGE');
        buffer += decoder.decode(value, { stream: true });
        let nl = buffer.indexOf('\n');
        while (nl >= 0) {
          handleFrame(buffer.slice(0, nl));
          buffer = buffer.slice(nl + 1);
          nl = buffer.indexOf('\n');
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) handleFrame(buffer);
    } catch (error) {
      await reader.cancel().catch(() => undefined);
      signal.throwIfAborted();
      if (error instanceof ApiError) throw error;
      throw new ApiError('CONNECTION_LOST');
    }

    if (!sawDone && !finishReason) throw new ApiError('STREAM_INCOMPLETE');
    const ordered = [...pendingCalls.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
    const toolCalls: ApiToolCall[] = finishReason === 'length'
      ? []
      : ordered.map(call => validatedToolCall(call.id, call.name, call.arguments));
    if (!content && !toolCalls.length && finishReason !== 'length') throw new ApiError('EMPTY_COMPLETION');
    return {
      id,
      model: resolvedModel,
      content,
      toolCalls,
      reasoningDetails: reasoning ? [{ type: 'strata.reasoning', text: reasoning }] : [],
      finishReason,
      usage
    };
  }
}
