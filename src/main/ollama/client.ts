import { randomUUID } from 'node:crypto';
import { API_REASONING_EFFORTS, ApiError, type ApiCompleteOptions, type ApiCompletion, type ApiMessage, type ApiModel, type ApiToolCall } from '../api/types.js';
import type { OllamaSettings } from '../../shared/ollama.js';
import { DEFAULT_OLLAMA } from '../../shared/ollama.js';
import { setTimeout as wait } from 'node:timers/promises';
import { withOllamaLease } from './residency.js';

/** Only a loopback daemon, no redirects, no registry or cloud inference endpoint. */
export function ollamaEndpoint(port: number): string {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ApiError('OLLAMA_ENDPOINT_INVALID');
  return 'http://127.0.0.1:' + port;
}
type Json = Record<string, any>;
const object = (value: unknown): Json => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
function decodeChatFrame(text: string): unknown {
  try { return JSON.parse(text); }
  catch { throw new ApiError('OLLAMA_RESPONSE_INVALID'); }
}
const remote = (row: Json) => !!(row.remote_model || row.remote_host || row.remoteModel || row.remoteHost);
export function localOllamaTag(raw: unknown): boolean {
  const row = object(raw);
  return typeof row.name === 'string' && /^[a-zA-Z0-9._:/-]{1,200}$/.test(row.name) &&
    !/(:cloud|[-.]cloud)(:|$)/i.test(row.name) && !remote(row) &&
    typeof row.digest === 'string' && /^[a-f0-9]{64}$/i.test(row.digest) && Number.isSafeInteger(row.size) && row.size > 0;
}
export function ollamaModel(name: string, raw: unknown, requestedContext: number): ApiModel | null {
  const data = object(raw);
  // Positive local-weight evidence from the generated Modelfile. A cloud alias can appear in /api/tags.
  if (remote(data) || typeof data.modelfile !== 'string' ||
      !/^FROM\s+(?:"?(?:[A-Za-z]:[\\/]|\/)[^\r\n]*[\\/])sha256-[a-f0-9]{64}"?\s*$/mi.test(data.modelfile)) return null;
  const capabilities: unknown[] = Array.isArray(data.capabilities) ? data.capabilities : [];
  if (!capabilities.includes('completion')) return null;
  const info = object(data.model_info), architecture = info['general.architecture'];
  const limit = typeof architecture === 'string' ? info[architecture + '.context_length'] : undefined;
  const contextLength = Math.min(requestedContext, Number.isSafeInteger(limit) && limit > 0 ? limit : 4096);
  const meta = object(data.thinking);
  const values = Array.isArray(meta.values) ? meta.values.filter((value: unknown) => typeof value === 'boolean' || typeof value === 'string') as Array<boolean | string> : [];
  const thinking = capabilities.includes('thinking') && !(values.length === 1 && values[0] === false);
  const efforts = values.flatMap(value => value === false ? ['none' as const] : value === true ? ['high' as const] :
    API_REASONING_EFFORTS.filter(effort => effort === value));
  return { id: name, name, contextLength, maxCompletionTokens: Math.min(8192, Math.floor(contextLength / 4)),
    supportsTools: capabilities.includes('tools'), inputModalities: capabilities.includes('vision') ? ['text', 'image'] : ['text'],
    supportedParameters: thinking ? ['reasoning'] : [], localContext: true,
    ...(thinking && values.length ? { reasoningEfforts: [...new Set(efforts)], ollamaThinking: { values, default: meta.default } } : {}),
    pricing: { prompt: '0', completion: '0' } };
}

/** Preserve the local durable tool-call ID mapping when converting to Ollama's native tool-name protocol. */
export function ollamaMessages(messages: ApiMessage[]): Json[] {
  const calls = new Map<string, string>();
  return messages.map(row => {
    if (row.role === 'assistant') {
      const tool_calls = row.tool_calls?.map((call, index) => {
        calls.set(call.id, call.function.name);
        const args: unknown = JSON.parse(call.function.arguments);
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw new ApiError('BAD_REQUEST');
        return { type: 'function', function: { index, name: call.function.name, arguments: args } };
      });
      const thinking = row.reasoning_details?.find(value => object(value).type === 'ollama.thinking');
      return { role: 'assistant', content: row.content ?? '', ...(tool_calls?.length ? { tool_calls } : {}),
        ...(typeof object(thinking).text === 'string' ? { thinking: object(thinking).text } : {}) };
    }
    if (row.role === 'tool') {
      const tool_name = calls.get(row.tool_call_id);
      if (!tool_name) throw new ApiError('COMPACTION_PROTOCOL_INVALID');
      return { role: 'tool', content: row.content, tool_name };
    }
    if (row.role !== 'user' || typeof row.content === 'string') return row;
    const texts: string[] = [], images: string[] = [];
    for (const part of row.content) {
      if (part.type === 'text') texts.push(part.text);
      else if (part.type === 'image_url' && /^data:image\/[a-z0-9.+-]+;base64,/i.test(part.image_url.url))
        images.push(part.image_url.url.split(',')[1]!);
      else throw new ApiError('API_ATTACHMENT_FORMAT');
    }
    return { role: 'user', content: texts.join('\n'), ...(images.length ? { images } : {}) };
  });
}
export class OllamaClient {
  private digests = new Map<string, string>();
  constructor(private readonly settings: OllamaSettings = DEFAULT_OLLAMA, private readonly request: typeof fetch = fetch) {}
  private async response(path: string, signal: AbortSignal, body?: unknown): Promise<Response> {
    signal.throwIfAborted();
    let response: Response;
    try {
      response = await this.request(ollamaEndpoint(this.settings.port) + path, {
        method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal,
        ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      });
    } catch (error) {
      signal.throwIfAborted();
      throw new ApiError('NETWORK_UNAVAILABLE');
    }
    if (!response.ok) {
      const code = response.status === 404 ? 'MODEL_UNAVAILABLE' : response.status >= 500 ? 'PROVIDER_UNAVAILABLE' : 'BAD_REQUEST';
      throw new ApiError(code, response.status);
    }
    return response;
  }
  private async tags(signal: AbortSignal): Promise<Json[]> {
    if (!this.settings.enabled) throw new ApiError('OLLAMA_DISABLED');
    const data = object(await (await this.response('/api/tags', signal)).json());
    return Array.isArray(data.models) ? data.models.filter(localOllamaTag).map(object) : [];
  }
  private async show(name: string, signal: AbortSignal): Promise<ApiModel | null> {
    return ollamaModel(name, await (await this.response('/api/show', signal, { model: name })).json(), this.settings.contextTokens);
  }
  async models(signal: AbortSignal): Promise<ApiModel[]> {
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
    const models: ApiModel[] = [];
    for (const row of (await this.tags(timeout)).slice(0, 100)) {
      const model = await this.show(row.name, timeout);
      if (model && !models.some(item => item.id === model.id)) { models.push(model); this.digests.set(model.id, row.digest); }
    }
    return models;
  }
  async complete(input: ApiCompleteOptions): Promise<ApiCompletion> {
    const signal = input.signal ?? new AbortController().signal;
    return withOllamaLease(this.settings.port, signal, () => this.completeLeased(input, signal));
  }
  private async completeLeased(input: ApiCompleteOptions, signal: AbortSignal): Promise<ApiCompletion> {
    const check = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
    const tags = await this.tags(check);
    const row = tags.find(row => row.name === input.model);
    if (!row || this.digests.has(input.model) && this.digests.get(input.model) !== row.digest) throw new ApiError('MODEL_UNAVAILABLE');
    const model = await this.show(row.name, check);
    if (!model) throw new ApiError('MODEL_UNAVAILABLE');
    if (input.tools?.length && !model.supportsTools) throw new ApiError('MODEL_TOOLS_UNAVAILABLE');
    if (!model.inputModalities?.includes('image') && input.messages.some(message => message.role === 'user' && Array.isArray(message.content) && message.content.some(part => part.type === 'image_url'))) throw new ApiError('API_ATTACHMENT_FORMAT');
    this.digests.set(model.id, row.digest);
    const stream = input.stream !== false;
    const think = input.reasoningEnabled === false ? false : input.reasoningEffort === 'none' && model.ollamaThinking?.values.includes(false) ? false :
      input.reasoningEffort === 'high' && model.ollamaThinking?.values.includes(true) ? true :
      input.reasoningEffort && model.ollamaThinking?.values.includes(input.reasoningEffort) ? input.reasoningEffort :
      input.reasoningEnabled === true || !model.ollamaThinking ? true : undefined;
    const body = { model: input.model, messages: ollamaMessages(input.messages), stream,
      ...(input.tools?.length && model.supportsTools ? { tools: input.tools } : {}),
      ...(model.supportedParameters.includes('reasoning') && think !== undefined ? { think } : {}),
      options: { num_ctx: Math.min(model.contextLength, input.contextLength ?? model.contextLength), num_predict: Math.min(input.maxCompletionTokens ?? 8192, model.maxCompletionTokens ?? 8192) } };
    const bytes = Buffer.byteLength(JSON.stringify(body));
    if (bytes > 16 * 1024 * 1024) throw new ApiError('REQUEST_TOO_LARGE');
    await this.releaseOtherModels(row, tags, signal);
    signal.throwIfAborted(); input.onDispatch?.(bytes);
    const response = await this.response('/api/chat', signal, body);
    await input.onAccepted?.();
    if (signal.aborted) {
      await response.body?.cancel().catch(() => undefined);
      signal.throwIfAborted();
    }
    let content = '', thinking = '', done = false, finishReason: string | null = null;
    let usage: ApiCompletion['usage'] = null;
    const toolCalls: ApiToolCall[] = [];
    const consume = (raw: unknown) => {
      const row = object(raw), message = object(row.message);
      if (row.error) throw new ApiError('OLLAMA_STREAM_ERROR');
      if (done) throw new ApiError('STREAM_INCOMPLETE');
      if (typeof message.content === 'string') { content += message.content; input.onText?.(message.content); }
      if (typeof message.thinking === 'string') { thinking += message.thinking; input.onThinking?.(message.thinking); }
      for (const item of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
        const fn = object(object(item).function);
        if (typeof fn.name !== 'string' || !fn.name.trim() || !fn.arguments || typeof fn.arguments !== 'object' || Array.isArray(fn.arguments))
          throw new ApiError('OLLAMA_TOOL_CALL_INVALID');
        const args = JSON.stringify(fn.arguments);
        if (Buffer.byteLength(args) > 1024 * 1024) throw new ApiError('TOOL_ARGUMENTS_TOO_LARGE');
        toolCalls.push({ id: randomUUID(), type: 'function', function: { name: fn.name, arguments: args } });
        input.onToolCall?.(fn.name);
      }
      if (row.done === true) {
        done = true; finishReason = typeof row.done_reason === 'string' ? row.done_reason : null;
        if (Number.isSafeInteger(row.prompt_eval_count) && Number.isSafeInteger(row.eval_count))
          usage = { promptTokens: row.prompt_eval_count, completionTokens: row.eval_count, totalTokens: row.prompt_eval_count + row.eval_count };
      }
    };
    if (!stream) consume(decodeChatFrame(await response.text()));
    else {
      if (!response.body) throw new ApiError('EMPTY_STREAM');
      const reader = response.body.getReader(), decoder = new TextDecoder();
      let pending = '';
      const abort = () => { void reader.cancel().catch(() => undefined); };
      signal.addEventListener('abort', abort, { once: true });
      try {
        for (;;) {
          signal.throwIfAborted();
          const next = await reader.read();
          signal.throwIfAborted();
          if (next.done) break;
          pending += decoder.decode(next.value, { stream: true });
          if (pending.length > 16 * 1024 * 1024) throw new ApiError('REQUEST_TOO_LARGE');
          const lines = pending.split('\n'); pending = lines.pop()!;
          for (const line of lines) if (line.trim()) consume(decodeChatFrame(line));
        }
        pending += decoder.decode();
        if (pending.trim()) consume(decodeChatFrame(pending));
      } finally { signal.removeEventListener('abort', abort); await reader.cancel().catch(() => undefined); reader.releaseLock(); }
    }
    signal.throwIfAborted();
    if (!done) throw new ApiError('STREAM_INCOMPLETE');
    if (!content.trim() && !toolCalls.length && finishReason !== 'length') throw new ApiError('EMPTY_COMPLETION');
    return { id: randomUUID(), model: input.model, content, toolCalls,
      reasoningDetails: thinking ? [{ type: 'ollama.thinking', text: thinking }] : [],
      finishReason: finishReason === 'length' ? 'length' : toolCalls.length ? 'tool_calls' : finishReason, usage };
  }

  /** Ollama's normal unload operation, never killing the daemon or its runners.
   * Verify eviction before asking it to allocate a different model. */
  private async releaseOtherModels(target: Json, tags: Json[], signal: AbortSignal): Promise<void> {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
    const running = async () => {
      const data = object(await (await this.response('/api/ps', deadline)).json());
      if (!Array.isArray(data.models)) throw new ApiError('OLLAMA_RESIDENCY_UNVERIFIED');
      return data.models.map(object);
    };
    const others = (rows: Json[]) => rows.filter(row => row.digest !== target.digest || row.name !== target.name);
    const old = others(await running());
    if (!old.length) return;
    // Only known, positively local installed weights may be addressed. A
    // foreign/unknown resident is a blocker, not permission to kill processes.
    for (const row of old) {
      const known = tags.find(tag => tag.name === row.name && tag.digest === row.digest);
      if (!known || !await this.show(known.name, deadline)) throw new ApiError('OLLAMA_RESIDENCY_UNVERIFIED');
    }
    for (const row of old) {
      const result = object(await (await this.response('/api/chat', deadline, {
        model: row.name, messages: [], stream: false, keep_alive: 0
      })).json());
      if (result.done !== true) throw new ApiError('OLLAMA_RESIDENCY_UNVERIFIED');
    }
    try {
      while (others(await running()).length) await wait(200, undefined, { signal: deadline });
    } catch (error) {
      signal.throwIfAborted();
      throw new ApiError('OLLAMA_RESIDENCY_UNVERIFIED');
    }
  }
}
