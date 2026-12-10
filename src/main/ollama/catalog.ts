import { getConfig } from '../config.js';
import { DEFAULT_OLLAMA } from '../../shared/ollama.js';
import type { ChatModelCatalog } from '../../shared/chat-models.js';
import type { ApiModel } from '../api/types.js';
import { OllamaClient } from './client.js';

const empty = (): ChatModelCatalog => ({ provider: 'ollama', state: 'unknown', requestedAt: null, observedAt: null, models: [] });
let catalog = empty(), definitions: ApiModel[] = [];
let revision = 0, pending: Promise<ChatModelCatalog> | null = null;
let changed: (value: ChatModelCatalog) => void = () => {};
export function getOllamaModels(): ChatModelCatalog { return structuredClone(catalog); }
export function cachedOllamaModel(id: string): ApiModel | undefined {
  return definitions.find(model => model.id === id);
}
export function onOllamaModelsChanged(listener: typeof changed): void { changed = listener; }
export function invalidateOllamaModels(): void {
  revision++; pending = null; definitions = []; catalog = empty(); changed(getOllamaModels());
}
export function requestOllamaModels(): ChatModelCatalog { void startOllamaModelDiscovery(); return getOllamaModels(); }
export function startOllamaModelDiscovery(force = false): Promise<ChatModelCatalog> {
  const settings = { ...DEFAULT_OLLAMA, ...getConfig().ui.ollama };
  if (!settings.enabled) {
    if (catalog.models.length || catalog.state !== 'unknown') invalidateOllamaModels();
    return Promise.resolve(getOllamaModels());
  }
  if (pending) return pending;
  if (!force && catalog.state === 'ready' && Date.now() - (catalog.observedAt ?? 0) < 60000)
    return Promise.resolve(getOllamaModels());
  const observedRevision = revision;
  catalog = { ...empty(), state: 'pending', requestedAt: Date.now() };
  definitions = []; changed(getOllamaModels());
  const work = (async () => {
    try {
      const models = await new OllamaClient(settings).models(AbortSignal.timeout(30000));
      if (revision !== observedRevision) return getOllamaModels();
      definitions = models;
      catalog = { ...catalog, state: 'ready', observedAt: Date.now(), models: models.map(model => ({
        id: model.id, label: model.name, efforts: model.reasoningEfforts ?? [], effortsObserved: true,
        ...(model.ollamaThinking?.values.includes(true) ? { effortLabels: { high: 'On', none: 'Off' } } : {}),
        contextLength: model.contextLength, maxCompletionTokens: model.maxCompletionTokens,
        supportsTools: model.supportsTools, inputModalities: model.inputModalities,
        description: [model.supportsTools ? 'OneCode tool calling' : 'No tool calling',
          model.inputModalities?.includes('image') ? 'Text, images' : 'Text only',
          model.supportedParameters.includes('reasoning') ? 'Thinking' : 'No advertised thinking',
          model.contextLength.toLocaleString() + ' context tokens (configured cap)'].join(' · ')
      })) };
    } catch {
      if (revision !== observedRevision) return getOllamaModels();
      catalog = { ...catalog, state: 'unavailable', models: [], error: 'Local Ollama could not be reached or its model catalog could not be verified. Start Ollama and refresh.' };
    }
    changed(getOllamaModels()); return getOllamaModels();
  })();
  pending = work;
  void work.finally(() => { if (pending === work) pending = null; });
  return work;
}
