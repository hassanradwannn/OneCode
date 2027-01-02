import { createHash } from 'node:crypto';
import { getConfig } from '../config.js';
import { getSecret } from '../secrets.js';
import { ApiError, type ApiModel } from '../api/types.js';
import { OpenRouterClient } from '../openrouter/client.js';
import type { ChatModelCatalog } from '../../shared/chat-models.js';
import type { OpenAICompatibleSettings } from '../../shared/openai-compatible.js';

const provider = 'openai-compatible' as const;
const empty = (): ChatModelCatalog => ({ provider, state: 'unknown', requestedAt: null, observedAt: null, models: [] });
let observed = empty();
let models: ApiModel[] = [];
let revision = 0;
let pending: Promise<ApiModel[]> | null = null;
let changed = (_catalog: ChatModelCatalog) => {};
const detailChecked = new Set<string>();

export const compatibleEndpointId = (baseUrl: string): string =>
  createHash('sha256').update(baseUrl).digest('hex').slice(0, 32);
export const compatibleKeySlot = (baseUrl: string): `compatible:${string}` => `compatible:${compatibleEndpointId(baseUrl)}`;
export const compatibleClient = (baseUrl: string): OpenRouterClient => new OpenRouterClient(fetch, baseUrl, undefined, true);
export const readCompatibleKey = async (baseUrl: string): Promise<string> => await getSecret(compatibleKeySlot(baseUrl)) ?? '';
export const getCompatibleModels = (): ChatModelCatalog => structuredClone(observed);
export const cachedCompatibleModel = (id: string): ApiModel | undefined => models.find(model => model.id === id);
export function onCompatibleModelsChanged(listener: typeof changed): void { changed = listener; }

export function invalidateCompatibleModels(): void {
  revision++;
  pending = null;
  detailChecked.clear();
  models = [];
  observed = empty();
  changed(getCompatibleModels());
}

function publish(next: ApiModel[], settings: OpenAICompatibleSettings): void {
  models = next.map(model => model.toolsUnreported && settings.toolsWhenUnknown ? { ...model, supportsTools: true } : model);
  observed = { provider, state: 'ready', requestedAt: observed.requestedAt, observedAt: Date.now(),
    ...(models.length === 1 ? { preferredModel: models[0]!.id } : {}),
    models: models.map(model => ({
      id: model.id, label: model.name, efforts: model.reasoningEfforts ?? [], effortsObserved: true,
      ...(model.contextReported !== false ? { contextLength: model.contextLength } : {}),
      maxCompletionTokens: model.maxCompletionTokens, supportsTools: model.supportsTools, inputModalities: model.inputModalities,
      description: [
        model.contextReported === false ? 'Context window not reported' : model.contextLength.toLocaleString() + ' context tokens',
        model.toolsUnreported ? model.supportsTools ? 'Tool calling enabled in Settings' : 'Tool support not reported'
          : model.supportsTools ? 'Tool calling' : 'No tool calling',
        ...(model.inputModalities?.length ? [model.inputModalities.join(', ')] : [])
      ].join(' · ')
    })) };
  changed(getCompatibleModels());
}

export async function loadCompatibleModels(settings: OpenAICompatibleSettings, signal: AbortSignal,
  selected?: string, force = false): Promise<ApiModel[]> {
  if (getConfig().ui.openAICompatible?.baseUrl !== settings.baseUrl) throw new ApiError('COMPATIBLE_ENDPOINT_CHANGED');
  const expected = revision;
  if (force || observed.state !== 'ready' || Date.now() - (observed.observedAt ?? 0) >= 60_000) {
    if (!pending) {
      observed = { ...observed, state: 'pending', requestedAt: Date.now() };
      changed(getCompatibleModels());
      const work = (async () => {
        try {
          const client = compatibleClient(settings.baseUrl);
          const result = await client.models(await readCompatibleKey(settings.baseUrl), AbortSignal.timeout(15_000));
          if (expected !== revision) throw new ApiError('COMPATIBLE_ENDPOINT_CHANGED');
          detailChecked.clear();
          publish(result, settings);
          return models;
        } catch (error) {
          if (expected === revision) {
            models = [];
            observed = { ...empty(), state: 'unavailable',
              error: error instanceof ApiError && error.code === 'UNAUTHORIZED'
                ? 'The endpoint rejected the API key.' : 'Could not load models from the endpoint. Check its API base URL.' };
            changed(getCompatibleModels());
          }
          throw error;
        }
      })();
      pending = work;
      void work.catch(() => undefined).finally(() => { if (pending === work) pending = null; });
    }
    await pending;
  }
  signal.throwIfAborted();
  if (expected !== revision) throw new ApiError('COMPATIBLE_ENDPOINT_CHANGED');
  const model = selected ? cachedCompatibleModel(selected) : undefined;
  if (model && !detailChecked.has(model.id) && (model.contextReported === false || model.toolsUnreported || !model.inputModalities)) {
    detailChecked.add(model.id);
    const client = compatibleClient(settings.baseUrl);
    const detail = await client.model(await readCompatibleKey(settings.baseUrl), model.id,
      AbortSignal.any([signal, AbortSignal.timeout(4_000)])).catch(() => null);
    signal.throwIfAborted();
    if (expected !== revision) throw new ApiError('COMPATIBLE_ENDPOINT_CHANGED');
    if (detail) {
      const merged = {
        ...model,
        ...(detail.contextReported !== false ? { contextLength: detail.contextLength, contextReported: undefined } : {}),
        ...(detail.toolsUnreported ? {} : { supportsTools: detail.supportsTools, toolsUnreported: undefined }),
        maxCompletionTokens: detail.maxCompletionTokens ?? model.maxCompletionTokens,
        inputModalities: detail.inputModalities ?? model.inputModalities,
        reasoningEfforts: detail.reasoningEfforts ?? model.reasoningEfforts,
        reasoningMandatory: detail.reasoningMandatory ?? model.reasoningMandatory,
        supportedParameters: [...new Set([...model.supportedParameters, ...detail.supportedParameters])]
      };
      publish(models.map(row => row.id === model.id ? merged : row), settings);
    }
  }
  return models;
}

export async function startCompatibleModelDiscovery(force = false, selected?: string): Promise<ChatModelCatalog> {
  const settings = getConfig().ui.openAICompatible;
  if (settings) await loadCompatibleModels(settings, AbortSignal.timeout(20_000), selected, force).catch(() => undefined);
  return getCompatibleModels();
}
