/** API adapters own remote transport. Sessions, tools and worker authority stay local. */
import type { ChatProvider } from '../../shared/chat-provider.js';
import type { OpenRouterUsage } from '../../shared/usage.js';
import { getSecret, storedSecretsUnreadable } from '../secrets.js';
import { FREE_ROUTER_MODEL, OpenRouterClient, type OpenRouterFreeRequests } from '../openrouter/client.js';
import { ApiError, type ApiModel, type ApiCompleteOptions, type ApiCompletion } from './types.js';
import { cachedOpenRouterApiModel, loadOpenRouterApiModels } from '../openrouter/catalog.js';
import { getConfig } from '../config.js';
import { DEFAULT_OLLAMA } from '../../shared/ollama.js';
import { OllamaClient } from '../ollama/client.js';
import { cachedOllamaModel } from '../ollama/catalog.js';
import { DEFAULT_STRATA } from '../../shared/strata.js';
import { StrataClient } from '../strata/client.js';
import { compatibleClient, compatibleEndpointId, readCompatibleKey, cachedCompatibleModel, loadCompatibleModels } from '../openai-compatible/catalog.js';
import { DEFAULT_COMPATIBLE_CONTEXT_TOKENS } from '../../shared/openai-compatible.js';
import { cachedStrataModel } from '../strata/catalog.js';
export type { OpenRouterFreeRequests };

export interface ApiProvider {
  id: ChatProvider;
  defaultModel: ApiModel;
  cachedModel?(id: string): ApiModel | undefined;
  models(signal: AbortSignal, selected?: string): Promise<ApiModel[]>;
  endpointId?: string;
  complete(input: ApiCompleteOptions): Promise<ApiCompletion>;
  modelInstruction(model: string): string;
  freeRequests?(): OpenRouterFreeRequests | null;
}

// Transient free-request budget for this installation; refreshed after each
// dispatched complete() attempt. Counts only, never the key.
let freeRequestsCache: OpenRouterFreeRequests | null = null;
let freeRequestsRevision = 0;
let freeRequestsInFlight: Promise<OpenRouterUsage> | null = null;
export function cachedOpenRouterFreeRequests(): OpenRouterFreeRequests | null {
  return freeRequestsCache ? { ...freeRequestsCache } : null;
}
export function invalidateOpenRouterFreeRequests(): void {
  freeRequestsRevision++;
  freeRequestsCache = null;
  freeRequestsInFlight = null;
}
export function resetOpenRouterFreeRequestsForTests(): void { invalidateOpenRouterFreeRequests(); }

/** Share the same bounded key lookup between Usage and the active chat counter. */
export function refreshOpenRouterFreeRequests(
  client: Pick<OpenRouterClient, 'keyInfo'>, apiKey: string): Promise<OpenRouterUsage> {
  if (freeRequestsInFlight) return freeRequestsInFlight;
  const revision = freeRequestsRevision;
  const work = (async (): Promise<OpenRouterUsage> => {
    try {
      const quota = await client.keyInfo(apiKey, AbortSignal.timeout(3_000));
      if (revision !== freeRequestsRevision) return { status: 'unavailable' };
      if (!quota) return { status: 'not-reported' };
      freeRequestsCache = quota;
      return { status: 'available', quota: { ...quota } };
    } catch { return { status: 'unavailable' }; }
  })();
  freeRequestsInFlight = work;
  void work.then(() => { if (freeRequestsInFlight === work) freeRequestsInFlight = null; });
  return work;
}
/** Fire-and-forget refresh for after a dispatched attempt. The counter must
 * never slow the model step it describes, so a slow /key lookup is abandoned
 * quickly and the last known counts stay visible. */
export function refreshOpenRouterFreeRequestsSoon(
  client: Pick<OpenRouterClient, 'keyInfo'>, apiKey: string): void {
  void refreshOpenRouterFreeRequests(client, apiKey);
}

export async function readOpenRouterUsage(): Promise<OpenRouterUsage> {
  const revision = freeRequestsRevision;
  try {
    const key = await getSecret('openRouterApiKey');
    if (revision !== freeRequestsRevision || storedSecretsUnreadable()) return { status: 'unavailable' };
    return key ? await refreshOpenRouterFreeRequests(new OpenRouterClient(), key) : { status: 'unconfigured' };
  } catch { return { status: 'unavailable' }; }
}

/** Add an API transport here; the harness never borrows browser credentials or receipts. */
export function apiProvider(provider: ChatProvider): ApiProvider | null {
  if (provider === 'ollama') {
    const settings = { ...DEFAULT_OLLAMA, ...getConfig().ui.ollama };
    const client = new OllamaClient(settings);
    return {
      id: provider,
      // No fabricated default model; admission requires a detected explicit model.
      defaultModel: { id: '', name: '', contextLength: settings.contextTokens, maxCompletionTokens: 8192,
        supportsTools: false, inputModalities: ['text'], supportedParameters: [], pricing: { prompt: '0', completion: '0' } },
      cachedModel: cachedOllamaModel,
      models: signal => client.models(signal),
      complete: input => {
        const current = { ...DEFAULT_OLLAMA, ...getConfig().ui.ollama };
        if (!current.enabled) throw new ApiError('OLLAMA_DISABLED');
        if (current.port !== settings.port || current.contextTokens !== settings.contextTokens) throw new ApiError('MODEL_CATALOG_CHANGED');
        return client.complete(input);
      },
      modelInstruction: model => 'Model identity: your exact Ollama model ID is ' + JSON.stringify(model) +
        '. When asked for your model name, use that ID verbatim, including its tag. Use only the OneCode tools declared for this request. ' +
        'If a desktop Skill describes a CLI you cannot call, use the available desktop tools for the same UI steps. ' +
        'Never claim Internet access or tool results that were not actually obtained.'
    };
  }
  if (provider === 'strata') {
    const settings = { ...DEFAULT_STRATA, ...getConfig().ui.strata };
    const client = new StrataClient(settings);
    return {
      id: provider,
      // No fabricated default model; admission requires a detected explicit Strata model.
      defaultModel: { id: '', name: '', contextLength: settings.contextTokens, maxCompletionTokens: 32_768,
        supportsTools: false, inputModalities: ['text'], supportedParameters: [], pricing: { prompt: '0', completion: '0' }, localContext: true },
      cachedModel: cachedStrataModel,
      models: signal => client.models(signal),
      complete: input => {
        const current = { ...DEFAULT_STRATA, ...getConfig().ui.strata };
        if (!current.enabled) throw new ApiError('STRATA_DISABLED');
        if (current.port !== settings.port || current.contextTokens !== settings.contextTokens) throw new ApiError('MODEL_CATALOG_CHANGED');
        return client.complete(input);
      },
      modelInstruction: model => 'Model: local Strata ' + JSON.stringify(model) +
        '. Use only declared tools; never claim unverified tool results or external network access.'
    };
  }
  if (provider === 'openai-compatible') {
    const settings = getConfig().ui.openAICompatible;
    if (!settings) return null;
    const endpointId = compatibleEndpointId(settings.baseUrl);
    const client = compatibleClient(settings.baseUrl);
    return {
      id: provider, endpointId,
      defaultModel: { id: '', name: '', contextLength: DEFAULT_COMPATIBLE_CONTEXT_TOKENS, contextReported: false,
        maxCompletionTokens: null, supportsTools: false, supportedParameters: [], pricing: { prompt: '', completion: '' } },
      cachedModel: cachedCompatibleModel,
      models: (signal, selected) => loadCompatibleModels(settings, signal, selected),
      complete: async input => {
        if (getConfig().ui.openAICompatible?.baseUrl !== settings.baseUrl || !input.sessionId.startsWith(provider + ':' + endpointId + ':'))
          throw new ApiError('COMPATIBLE_ENDPOINT_CHANGED');
        const apiKey = await readCompatibleKey(settings.baseUrl);
        if (getConfig().ui.openAICompatible?.baseUrl !== settings.baseUrl) throw new ApiError('COMPATIBLE_ENDPOINT_CHANGED');
        return client.complete({ ...input, apiKey,
          signal: AbortSignal.any([input.signal ?? new AbortController().signal, AbortSignal.timeout(10 * 60_000)]) });
      },
      modelInstruction: model => 'Model: ' + JSON.stringify(model) + '. Use the tools actually supplied with the request.'
    };
  }
  if (provider !== 'openrouter') return null;
  const client = new OpenRouterClient();
  const key = async () => {
    const value = await getSecret('openRouterApiKey');
    if (!value) throw new ApiError('OPENROUTER_KEY_REQUIRED');
    return value;
  };
  return {
    id: provider, defaultModel: FREE_ROUTER_MODEL,
    cachedModel: cachedOpenRouterApiModel,
    models: signal => loadOpenRouterApiModels(signal),
    freeRequests: () => cachedOpenRouterFreeRequests(),
    complete: async input => {
      const revision = freeRequestsRevision;
      const apiKey = await key();
      let dispatched = false;
      try {
        return await client.complete({ ...input, apiKey,
          signal: AbortSignal.any([...(input.signal ? [input.signal] : []), AbortSignal.timeout(10 * 60_000)]),
          onDispatch: requestBytes => { dispatched = true; input.onDispatch?.(requestBytes); } });
      } finally {
        // Failed model attempts count toward the daily free budget, so
        // refresh after any network attempt, success or failure — without
        // blocking the next model step on it.
        if (dispatched && revision === freeRequestsRevision) refreshOpenRouterFreeRequestsSoon(client, apiKey);
      }
    },
    modelInstruction: requested => requested === FREE_ROUTER_MODEL.id
      ? "Model identity: this request uses OpenRouter's openrouter/free routing alias. The actual upstream model can vary per request. Never guess which upstream model served this response."
      : 'Model identity: OneCode requested the exact OpenRouter model ID ' + requested +
        '. Report that requested ID without claiming independent proof of underlying provider routing.'
  };
}

export function apiConversationId(provider: ApiProvider, id: string): string {
  return provider.id + ':' + (provider.endpointId ? provider.endpointId + ':' : '') + id;
}

export const apiInputOwner = (provider: ChatProvider): string => `onecode:${provider}-api`;
