import { REASONING_EFFORTS } from '../shared/session.js';
/** Successful account choices survive restart; request/opening authority never does. */
import { randomUUID } from 'node:crypto';
import { wakeBrowserWork } from './browser-wake.js';
import { z } from 'zod';
import { logInfo } from './logger.js';
import type { ChatModelCatalog, ChatModelDiscoveryRequest } from '../shared/chat-models.js';
import { resolveChatModel, isNativeModelId, type NativeModelSurface, type ChatModelAffinity } from '../shared/chat-models.js';
import { readDurable, writeDurableSoon } from './durable.js';
import { CHAT_PROVIDERS, BROWSER_CHAT_PROVIDERS, chatProviderLabel, type ChatProvider } from '../shared/chat-provider.js';
import { getOpenRouterModels, onOpenRouterModelsChanged, restoreOpenRouterModels,
  requestOpenRouterModels, startOpenRouterModelDiscovery, resetOpenRouterModelsForTests } from './openrouter/catalog.js';
import { getOllamaModels, onOllamaModelsChanged, requestOllamaModels, startOllamaModelDiscovery, invalidateOllamaModels } from './ollama/catalog.js';
import { getStrataModels, onStrataModelsChanged, requestStrataModels, startStrataModelDiscovery, invalidateStrataModels } from './strata/catalog.js';
import { getCompatibleModels, onCompatibleModelsChanged, startCompatibleModelDiscovery, invalidateCompatibleModels } from './openai-compatible/catalog.js';
const modelId = z.string().trim().min(1).max(80).regex(/^[^\u0000-\u001f\u007f]+$/);
const observation = z.object({
  nonce: z.string().uuid(),
  error: z.enum(['picker_unavailable', 'picker_close_failed', 'model_unconfirmed', 'power_unknown', 'power_unconfirmed', 'power_changed', 'restore_failed', 'inspection_failed']).optional(),
  models: z.array(z.object({
    id: modelId,
    label: z.string().trim().min(1).max(80),
    efforts: z.array(z.enum(REASONING_EFFORTS)).max(REASONING_EFFORTS.length),
    effortsObserved: z.boolean().optional(),
    reasoningControl: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('levels'), label: modelId }).strict(),
      z.object({ kind: z.literal('toggle'), label: modelId, on: z.enum(REASONING_EFFORTS), off: z.enum(REASONING_EFFORTS), checked: z.boolean() }).strict()
    ]).optional(),
    aliases: z.array(modelId).max(20).optional(),
    nativeSurface: z.enum(['chat', 'work']).optional(),
    description: z.string().trim().min(1).max(320).optional(), group: z.string().trim().min(1).max(80).optional(),
    effortLabels: z.partialRecord(z.enum(REASONING_EFFORTS), z.string().trim().min(1).max(80)).optional(),
    effortHints: z.partialRecord(z.enum(REASONING_EFFORTS), z.string().trim().min(1).max(320)).optional()
  }).strict().refine(model => {
    if (model.effortsObserved === false && (model.efforts.length !== 0 || model.reasoningControl)) return false;
    const control = model.reasoningControl;
    if (control?.kind === 'levels' && !model.efforts.length) return false;
    if (control?.kind === 'toggle' && (control.on === control.off || model.efforts.length !== 2 ||
        !model.efforts.includes(control.on) || !model.efforts.includes(control.off) ||
        !model.effortLabels?.[control.on] || !model.effortLabels?.[control.off])) return false;
    return [...Object.keys(model.effortLabels ?? {}), ...Object.keys(model.effortHints ?? {})].every(effort => model.efforts.includes(effort as typeof REASONING_EFFORTS[number]));
  })).min(1).max(64).nullable()
}).strict();
const progress = z.object({
  nonce: z.string().uuid(),
  waiting: z.enum(['generating', 'input_busy', 'draft', 'attachments', 'composer_missing', 'composer_hidden',
    'inspection_busy', 'page_unreachable', 'page_changed', 'opening', 'inspecting', 'inspection_failed', 'result_unconfirmed', 'picker_unreadable'])
}).strict();
const waitingReasons: Record<z.infer<typeof progress>['waiting'], string> = {
  generating: 'Gemini is still generating. The running response is left untouched.',
  input_busy: 'Waiting for the current browser input operation to finish.',
  draft: 'An unsent browser draft is protected. Discovery needs an empty composer.',
  attachments: 'Browser attachments are protected. Discovery needs an empty composer.',
  composer_missing: 'Waiting for the Gemini composer to finish loading.',
  composer_hidden: 'The Gemini composer is hidden. Close native settings or dialogs to use this tab.',
  inspection_busy: 'The native model picker is already being inspected.',
  page_unreachable: 'The browser extension has not answered the page readiness check.',
  page_changed: 'The discovery page changed or closed. Retry to start a new inspection.',
  opening: 'Opening one separate discovery page. Existing chats are left untouched.',
  inspecting: 'Reading the native model versions and restoring the original selection.',
  inspection_failed: 'The browser model inspection did not complete.',
  result_unconfirmed: 'The model inspection returned without an accepted catalog.',
  picker_unreadable: 'The open chats show no readable model picker. Refresh opens a separate discovery page.'
};
function createCatalogOwner(activeProvider: ChatProvider) {
  const catalogKey = () => activeProvider === 'gemini' ? 'chat-models' : `chat-models-${activeProvider}`;
  const providerText = (text: string) => text.replaceAll('Gemini', chatProviderLabel(activeProvider));
  let lastProblem: string | null = null;
  let catalog: ChatModelCatalog = { state: 'unknown', requestedAt: null, observedAt: null, models: [] };
  let request: Omit<ChatModelDiscoveryRequest, 'provider'> | null = null;
  let deadline: ReturnType<typeof setTimeout> | null = null;
  let launch: { nonce: string; allowOpen: boolean; work: Promise<void> } | null = null;
  let changed = (): void => {};
  let wake: ((nonce: string, allowOpen: boolean) => Promise<void>) | null = null;
  async function restoreChatModels(): Promise<void> {
    const provider = activeProvider;
    const saved = z.object({ observedAt: z.number().finite().positive(), models: observation.shape.models.unwrap() }).strict().safeParse(await readDurable(catalogKey()));
    if (provider !== activeProvider || !saved.success || request || catalog.state !== 'unknown') return;
    const models = saved.data.models;
    if (new Set(models.map(model => model.id)).size !== models.length || models.some(model => !isNativeModelId(model.id, provider) || model.aliases?.some(alias => !isNativeModelId(alias, provider)) || new Set(model.efforts).size !== model.efforts.length)) return;
    catalog = { state: 'ready', requestedAt: null, observedAt: saved.data.observedAt, models };
  }
  function failed(error: string): void {
    catalog = { ...catalog, state: catalog.models.length ? 'ready' : 'unavailable', waiting: undefined, error };
  }
  function configureChatModelDiscovery(options: { changed: () => void; wake: (nonce: string, allowOpen: boolean) => Promise<void> }): void { changed = options.changed; wake = options.wake; }
  function scheduleDeadline(at: number): void {
    if (deadline) clearTimeout(deadline);
    deadline = setTimeout(() => { deadline = null; expire(); changed(); wakeBrowserWork(); }, Math.max(0, at - Date.now()));
    deadline.unref?.();
  }
  function expire(): void {
    if (request && Date.now() >= request.expiresAt) {
      logInfo(`model discovery expired id=${request.nonce}`); request = null;
      failed(`Model discovery timed out. ${lastProblem ?? catalog.waiting ?? 'Check the browser extension and the signed-in Gemini page, then retry.'}`);
    }
  }
  function getChatModels(): ChatModelCatalog {
    expire(); return structuredClone({ ...catalog, provider: activeProvider,
      ...(catalog.error ? { error: providerText(catalog.error) } : {}),
      ...(catalog.waiting ? { waiting: providerText(catalog.waiting) } : {}) });
  }
  function validateModelRequest(allowOpen: boolean, model: string | undefined): void {
    if (model !== undefined && (activeProvider !== 'claude' || !allowOpen || !isNativeModelId(model, activeProvider)))
      throw new Error('Thinking-level discovery requires an explicit model choice for this provider.');
  }
  function requestChatModels(allowOpen = true, model?: string): ChatModelCatalog {
    validateModelRequest(allowOpen, model);
    expire();
    // A different deliberate model choice owns a new observation. It cannot
    // adopt the prior model's effort result or extend its native inspection lease.
    if (model !== undefined && request && request.model !== model) {
      request = null; launch = null;
      if (deadline) clearTimeout(deadline); deadline = null;
    }
    if (!request) {
      const now = Date.now(); request = { nonce: randomUUID(), expiresAt: now + 120000, allowOpen, ...(model !== undefined ? { model } : {}) };
      logInfo(`model discovery requested id=${request.nonce}`);
      lastProblem = null;
      catalog = { ...catalog, state: 'pending', requestedAt: now, waiting: undefined, error: undefined };
      scheduleDeadline(request.expiresAt);
      changed();
      wakeBrowserWork();
    } else if (allowOpen && !request.allowOpen) {
      // Explicit refresh promotes the existing nonce once. Time spent waiting for the
      // companion during passive startup must not consume the user's inspection budget.
      request.allowOpen = true;
      request.expiresAt = Date.now() + 120000;
      scheduleDeadline(request.expiresAt);
      changed();
      wakeBrowserWork();
    }
    return getChatModels();
  }
  /** An explicit UI request starts only the local browser bridge, never MCP/tunnel exposure. */
  async function startChatModelDiscovery(allowOpen = true, model?: string): Promise<ChatModelCatalog> {
    validateModelRequest(allowOpen, model);
    // Showing an existing app window is neither a refresh nor permission to open Chrome.
    if (!allowOpen && catalog.state !== 'unknown') return getChatModels();
    requestChatModels(allowOpen, model);
    const nonce = request!.nonce;
    if (!launch || launch.nonce !== nonce || (request!.allowOpen && !launch.allowOpen)) {
      const previous = launch?.nonce === nonce ? launch.work : null;
      const attempt = { nonce, allowOpen: request!.allowOpen, work: Promise.resolve() };
      const work = (async () => {
        try {
          if (previous) await previous;
          if (request?.nonce !== nonce) return;
          if (!wake) throw new Error('Model discovery is not ready');
          await wake(nonce, attempt.allowOpen);
          // Wake dispatch is separate from the exact model_catalog completion receipt.
          logInfo(`model discovery browser wake dispatched id=${nonce}`);
        }
        catch (error) {
          if (request?.nonce !== nonce) return;
          request = null;
          if (deadline) clearTimeout(deadline); deadline = null;
          failed(`${(error as Error).message}. Retry model discovery.`.slice(0, 240));
          changed(); wakeBrowserWork();
        }
      })();
      attempt.work = work;
      launch = attempt;
      void work.finally(() => { if (launch === attempt) launch = null; });
    }
    // The request deadline and observation own completion. OS wake is only dispatch;
    // an unresolved handoff must never hold the renderer's Refresh/Send promise.
    await Promise.resolve();
    return getChatModels();
  }
  const unofferedAsked = new Set<string>();
  /**
   * A choice saved in Settings that the stored catalog does not offer may be newer than the catalog:
   * a restored catalog is never observed again on its own, so one saved before a rollout hid the new
   * model for good. Asks an already open Gemini page, never a new browser, once per saved choice; a
   * fresh catalog that still lacks it is the account's answer, not a reason to ask again.
   */
  function refreshForUnoffered(saved: string): void {
    if (catalog.observedAt === null || unofferedAsked.has(saved)) return;
    unofferedAsked.add(saved);
    requestChatModels(false);
  }
  function pendingChatModelRequest(): ChatModelDiscoveryRequest | null {
    expire(); return request ? { ...request, provider: activeProvider } : null;
  }
  function observeChatModels(raw: unknown): boolean {
    expire();
    const pending = progress.safeParse(raw);
    if (pending.success) {
      if (!request || pending.data.nonce !== request.nonce) return false;
      const waiting = activeProvider === 'claude' && pending.data.waiting === 'inspecting'
        ? request.model ? 'Reading thinking levels for the selected model.' : 'Reading native models and the current model’s thinking levels.'
        : waitingReasons[pending.data.waiting];
      // A positive lost-page receipt retires this inspection. Keeping its nonce
      // pending made explicit Refresh reuse the same dead election for two minutes.
      // Late observations remain fenced by the spent nonce; no task is retried.
      if (pending.data.waiting === 'page_changed') {
        logInfo(`model discovery page retired id=${request.nonce}`);
        request = null; launch = null;
        if (deadline) clearTimeout(deadline); deadline = null;
        failed(waiting); changed(); wakeBrowserWork(); return true;
      }
      if (!['opening', 'inspecting'].includes(pending.data.waiting)) lastProblem = waiting;
      if (catalog.waiting !== waiting) {
        catalog = { ...catalog, waiting };
        logInfo(`model discovery waiting id=${request.nonce} reason=${pending.data.waiting}`);
        changed();
      }
      return true;
    }
    const parsed = observation.safeParse(raw);
    if (!parsed.success || !request || parsed.data.nonce !== request.nonce) return false;
    const models = parsed.data.models;
    if (models && (models.some(model => !isNativeModelId(model.id, activeProvider) || model.aliases?.some(alias => !isNativeModelId(alias, activeProvider))) || new Set(models.map(model => model.id)).size !== models.length ||
      models.some(model => new Set(model.efforts).size !== model.efforts.length))) return false;
    logInfo(`model discovery observed id=${request.nonce} models=${models?.length ?? 0} elapsed_ms=${Date.now() - (catalog.requestedAt ?? Date.now())} error=${parsed.data.error ?? 'none'}`);
    const error = parsed.data.error === 'picker_unavailable'
      ? 'Gemini\'s native model picker could not be read. Check the loaded Gemini page in the selected browser, close native dialogs, then retry.'
      : parsed.data.error === 'restore_failed' ? 'The original Gemini model selection could not be restored. Check the native picker before retrying.'
      : parsed.data.error === 'picker_close_failed' ? 'The native Gemini model picker did not close. Close it before retrying.'
      : 'Gemini model choices could not be confirmed. Check the native picker in the selected browser, then retry.';
    if (models) {
      catalog = { ...catalog, state: 'ready', models, observedAt: Date.now(), waiting: undefined, error: undefined };
      writeDurableSoon(catalogKey(), { observedAt: catalog.observedAt, models });
    } else failed(error);
    request = null;
    if (deadline) clearTimeout(deadline); deadline = null;
    changed(); wakeBrowserWork(); return true;
  }
  function clearCatalog(): void {
    if (deadline) clearTimeout(deadline); deadline = null; launch = null;
    request = null; lastProblem = null; unofferedAsked.clear(); catalog = { state: 'unknown', requestedAt: null, observedAt: null, models: [] };
  }
  function resetChatModelsForTests(): void { clearCatalog(); }

  return { restoreChatModels, getChatModels, requestChatModels, configureChatModelDiscovery, startChatModelDiscovery, refreshForUnoffered, pendingChatModelRequest, observeChatModels, resetChatModelsForTests };
}

const owners = Object.fromEntries(CHAT_PROVIDERS.map(provider => [provider, createCatalogOwner(provider)])) as Record<ChatProvider, ReturnType<typeof createCatalogOwner>>;
let activeProvider: ChatProvider = 'gemini';
let notify: ((catalog: ChatModelCatalog) => void) | null = null;
export async function restoreChatModels(): Promise<void> {
  await Promise.all([...BROWSER_CHAT_PROVIDERS.map(provider => owners[provider].restoreChatModels()),
    restoreOpenRouterModels(), startOllamaModelDiscovery(), startStrataModelDiscovery()]);
  void startCompatibleModelDiscovery();
}
export async function setChatModelProvider(provider: ChatProvider): Promise<void> {
  if (activeProvider === provider) return;
  activeProvider = provider;
  if (provider === 'ollama') {
    notify?.(getOllamaModels());
    void startOllamaModelDiscovery();
  } else if (provider === 'strata') {
    notify?.(getStrataModels());
    void startStrataModelDiscovery();
  } else if (provider === 'openai-compatible') {
    notify?.(getCompatibleModels());
    void startCompatibleModelDiscovery();
  } else if (provider === 'openrouter') {
    await restoreOpenRouterModels();
    notify?.(getOpenRouterModels());
    void startOpenRouterModelDiscovery();
  } else {
    await owners[provider].restoreChatModels(); notify?.(owners[provider].getChatModels()); wakeBrowserWork();
  }
}
export const getChatModels = (provider: ChatProvider = activeProvider): ChatModelCatalog => provider === 'ollama' ? getOllamaModels() : provider === 'strata' ? getStrataModels() : provider === 'openrouter'
  ? getOpenRouterModels() : provider === 'openai-compatible' ? getCompatibleModels() : owners[provider].getChatModels();
/** Freeze only an explicitly observed native mode; never derive it from a model slug. */
export function observedModelSurface(model: string | null | undefined, provider: ChatProvider, affinity?: ChatModelAffinity): NativeModelSurface | undefined {
  if (provider !== 'chatgpt' || !model) return undefined;
  if (affinity?.provider === provider && affinity.model === model && (affinity.surface === 'chat' || affinity.surface === 'work')) return affinity.surface;
  return resolveChatModel(owners.chatgpt.getChatModels().models, model)?.nativeSurface;
}
export const requestChatModels = (allowOpen = true, provider: ChatProvider = activeProvider, model?: string): ChatModelCatalog => provider === 'ollama' ? requestOllamaModels() : provider === 'strata' ? requestStrataModels() : provider === 'openrouter'
  ? requestOpenRouterModels() : provider === 'openai-compatible'
    ? (void startCompatibleModelDiscovery(false, model), getCompatibleModels()) : owners[provider].requestChatModels(allowOpen, model);
export const startChatModelDiscovery = (allowOpen = true, provider: ChatProvider = activeProvider, model?: string): Promise<ChatModelCatalog> => provider === 'ollama' ? startOllamaModelDiscovery(allowOpen) : provider === 'strata' ? startStrataModelDiscovery(allowOpen) : provider === 'openrouter'
  ? startOpenRouterModelDiscovery(allowOpen) : provider === 'openai-compatible'
    ? startCompatibleModelDiscovery(allowOpen, model) : owners[provider].startChatModelDiscovery(allowOpen, model);
export const refreshForUnoffered = (saved: string, provider: ChatProvider = activeProvider): void => {
  if (provider === 'openrouter') { void startOpenRouterModelDiscovery(); return; }
  if (provider === 'ollama') { void startOllamaModelDiscovery(); return; }
  if (provider === 'strata') { void startStrataModelDiscovery(); return; }
  if (provider === 'openai-compatible') { void startCompatibleModelDiscovery(true, saved); return; }
  owners[provider].refreshForUnoffered(saved);
};
export function configureChatModelDiscovery(options: { changed: (catalog: ChatModelCatalog) => void; wake: (nonce: string, allowOpen: boolean, provider: ChatProvider) => Promise<void> }): void {
  notify = options.changed;
  onOpenRouterModelsChanged(options.changed);
  onOllamaModelsChanged(options.changed);
  onStrataModelsChanged(options.changed);
  onCompatibleModelsChanged(options.changed);
  for (const provider of BROWSER_CHAT_PROVIDERS)
    owners[provider].configureChatModelDiscovery({ changed: () => options.changed(owners[provider].getChatModels()), wake: (nonce, allowOpen) => options.wake(nonce, allowOpen, provider) });
}
export function pendingChatModelRequest() {
  const pending = BROWSER_CHAT_PROVIDERS.map(provider => owners[provider].pendingChatModelRequest()).filter(value => value !== null);
  pending.sort((a, b) => Number(b.provider === activeProvider) - Number(a.provider === activeProvider));
  return pending.find(value => value.allowOpen) ?? pending[0] ?? null;
}
export function observeChatModels(raw: unknown): boolean {
  const nonce = raw && typeof raw === 'object' ? (raw as { nonce?: unknown }).nonce : null;
  const owner = Object.values(owners).find(value => value.pendingChatModelRequest()?.nonce === nonce);
  return owner?.observeChatModels(raw) ?? false;
}
export function resetChatModelsForTests(): void { for (const owner of Object.values(owners)) owner.resetChatModelsForTests(); resetOpenRouterModelsForTests(); invalidateOllamaModels(); invalidateStrataModels(); invalidateCompatibleModels(); activeProvider = 'gemini'; notify = null; }
