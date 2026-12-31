import { getConfig } from '../config.js';
import { DEFAULT_STRATA } from '../../shared/strata.js';
import type { ChatModelCatalog } from '../../shared/chat-models.js';
import type { ApiModel } from '../api/types.js';
import { StrataClient } from './client.js';
import { readDurable, writeDurableNow } from '../durable.js';

const empty = (): ChatModelCatalog => ({ provider: 'strata', state: 'unknown', requestedAt: null, observedAt: null, models: [] });
let catalog = empty(), definitions: ApiModel[] = [];
let revision = 0, pending: Promise<ChatModelCatalog> | null = null;
let changed: (value: ChatModelCatalog) => void = () => {};
const preferenceName = 'strata-model-preference';
type Preference = { port: number; model: string };
let preferenceQueue = Promise.resolve();

/** Persist explicit picker intent, not an arbitrary catalog default. */
export function rememberStrataModel(id: string): Promise<void> {
  const settings = { ...DEFAULT_STRATA, ...getConfig().ui.strata };
  if (!settings.enabled || !definitions.some(model => model.id === id))
    return Promise.reject(new Error('Choose a currently detected Strata model.'));
  const port = settings.port;
  const work = preferenceQueue.catch(() => undefined).then(async () => {
    await writeDurableNow(preferenceName, { port, model: id } satisfies Preference);
    if ((getConfig().ui.strata?.port ?? DEFAULT_STRATA.port) === port && catalog.state === 'ready' && definitions.some(model => model.id === id)) {
      catalog = { ...catalog, preferredModel: id };
      changed(getStrataModels());
    }
  });
  preferenceQueue = work;
  return work;
}

async function preferredModel(models: ApiModel[], port: number): Promise<string | undefined> {
  await preferenceQueue.catch(() => undefined);
  const saved = await readDurable<Preference>(preferenceName);
  if (saved) return saved.port === port && models.some(model => model.id === saved.model) ? saved.model : undefined;
  const { listInputs } = await import('../session/input.js');
  const latest = (await listInputs()).filter(row => row.chatProvider === 'strata' && row.state === 'sent' &&
    !row.apiWorker && (!row.purpose || row.purpose === 'user') && row.model)
    .sort((a, b) => (b.deliveredAt ?? b.createdAt) - (a.deliveredAt ?? a.createdAt))[0];
  if (latest?.model && models.some(model => model.id === latest.model)) return latest.model;
  // Strata typically serves one resident pack at a time; auto-select when unique.
  return models.length === 1 ? models[0]!.id : undefined;
}

export function getStrataModels(): ChatModelCatalog { return structuredClone(catalog); }
export function cachedStrataModel(id: string): ApiModel | undefined {
  return definitions.find(model => model.id === id);
}
export function onStrataModelsChanged(listener: typeof changed): void { changed = listener; }
export function invalidateStrataModels(): void {
  revision++; pending = null; definitions = []; catalog = empty(); changed(getStrataModels());
}
export function requestStrataModels(): ChatModelCatalog { void startStrataModelDiscovery(); return getStrataModels(); }
export function startStrataModelDiscovery(force = false): Promise<ChatModelCatalog> {
  const settings = { ...DEFAULT_STRATA, ...getConfig().ui.strata };
  if (!settings.enabled) {
    if (catalog.models.length || catalog.state !== 'unknown') invalidateStrataModels();
    return Promise.resolve(getStrataModels());
  }
  if (pending) return pending;
  if (!force && catalog.state === 'ready' && Date.now() - (catalog.observedAt ?? 0) < 60_000)
    return Promise.resolve(getStrataModels());
  const observedRevision = revision;
  catalog = { ...empty(), state: 'pending', requestedAt: Date.now() };
  definitions = []; changed(getStrataModels());
  const work = (async () => {
    try {
      const client = new StrataClient(settings);
      const models = await client.models(AbortSignal.timeout(15_000));
      const info = client.serverInfo();
      const preferred = await preferredModel(models, settings.port).catch(() => undefined);
      if (revision !== observedRevision) return getStrataModels();
      definitions = models;
      catalog = {
        ...catalog,
        state: 'ready',
        observedAt: Date.now(),
        ...(preferred ? { preferredModel: preferred } : {}),
        models: models.map(model => ({
          id: model.id,
          label: model.name,
          efforts: model.reasoningEfforts ?? [],
          effortsObserved: true,
          ...(model.reasoningEfforts?.includes('none') ? { effortLabels: { none: 'Off', low: 'Low', medium: 'Medium', high: 'High' } } : {}),
          contextLength: model.contextLength,
          maxCompletionTokens: model.maxCompletionTokens,
          supportsTools: model.supportsTools,
          inputModalities: model.inputModalities,
          description: [
            model.supportsTools ? 'OneCode tool calling' : 'No tool calling',
            model.inputModalities?.includes('image') ? 'Text, images' : 'Text only',
            model.supportedParameters.includes('reasoning_effort') ? 'Thinking (Off/Low/Medium/High)' : 'No advertised thinking',
            model.contextLength.toLocaleString() + ' context tokens',
            ...(info?.buildInfo ? [info.buildInfo] : [])
          ].join(' · ')
        }))
      };
    } catch {
      if (revision !== observedRevision) return getStrataModels();
      catalog = {
        ...catalog,
        state: 'unavailable',
        models: [],
        error: 'Local Strata server could not be reached on 127.0.0.1:' + settings.port + '. Start Strata and refresh.'
      };
    }
    changed(getStrataModels());
    return getStrataModels();
  })();
  pending = work;
  void work.finally(() => { if (pending === work) pending = null; });
  return work;
}
