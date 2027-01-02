/** Explicit desktop sends bring up the existing connection/browser authorities. */
import { connect, getStatus, onStatusChange } from '../connection.js';
import { startBridge } from '../bridge.js';
import { wakeBrowserUrl, resetBrowserStartupForTests } from '../browser-startup.js';
import { getConfig } from '../config.js';
import { DEFAULT_CHAT_PROVIDER, chatProviderConversationUrl, chatProviderForConversation, chatProviderHomeUrl, isBrowserChatProvider } from '../../shared/chat-provider.js';
import { enqueueInput, cancelInput, listInputs, noteInputStartupError, releaseSteeringInput, sendQueuedInputNow, type InputArgs, type InputEntry } from './input.js';
import { getSession } from './store.js';
import type { QueuedInputNowIntent } from '../../shared/input.js';
import { cancelOpenRouterInput } from '../openrouter/runner.js';
import { stopApiInputs, steerApiInput, resetApiRunnerForTests } from '../api/runner.js';
import { apiProvider } from '../api/providers.js';
import { assertApiAttachmentsSupported } from '../api/attachments.js';
import { apiFailureDescription } from '../api/recovery.js';

function wakeBrowser(entry: InputEntry, retry = false, signal?: AbortSignal): Promise<void> {
  const marker = `cos-input=${encodeURIComponent(entry.id)}`;
  const provider = chatProviderForConversation(entry.conversationId, entry.chatProvider ?? getConfig().ui.chatProvider ?? DEFAULT_CHAT_PROVIDER);
  const home = chatProviderHomeUrl(provider);
  return wakeBrowserUrl(entry.conversationId ? chatProviderConversationUrl(provider, entry.conversationId)
    : `${home}${home.includes('?') ? '&' : '?'}${marker}#${marker}`, retry, getConfig().ui.backgroundChats === true, {
      ...((entry.authoredSource ?? 'text') === 'text' && (!entry.purpose || entry.purpose === 'user') && !entry.recovery ? { authoredInput: true as const } : {}),
      current: async () => {
        if (stopped || signal?.aborted) return false;
        const current = (await listInputs()).find(row => row.id === entry.id);
        return !stopped && !signal?.aborted && current?.state === 'queued' &&
          current.sendAuthorizedAt === undefined && current.deliveredAt === undefined;
      }
    });
}
/**
 * Connection setup, not the browser, stopped this send (#882 VM test, 2026-10-04: a fresh install
 * said "Browser startup failed: Add a folder before connecting"). Its own prefix says what to do;
 * retry accepts both, so the message still goes out once Setup is done.
 */
const SETUP_PREFIX = 'Message queued. Finish Setup to send: ';
const BROWSER_PREFIX = 'Message queued. Browser startup failed: ';
class SetupNotReady extends Error {}
const startupError = (error: unknown): string =>
  (error instanceof SetupNotReady ? SETUP_PREFIX : BROWSER_PREFIX) + (error as Error).message;

async function ready(signal?: AbortSignal): Promise<void> {
  const deadline = new AbortController();
  const lifetime = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  const timer = setTimeout(() => deadline.abort(new Error('The connector did not become ready. Check its connection status and try again.')), 65000);
  timer.unref?.();
  let abort = () => {};
  try {
    lifetime.throwIfAborted();
    // Include connect() itself: a stalled serialized lifecycle must not retain
    // this input's startup slot forever or open its tab after the deadline.
    await Promise.race([ensureReady(lifetime), new Promise<never>((_resolve, reject) => {
      abort = () => reject(lifetime.reason);
      lifetime.addEventListener('abort', abort, { once: true });
    })]);
  } finally { clearTimeout(timer); lifetime.removeEventListener('abort', abort); }
}
async function ensureReady(signal: AbortSignal): Promise<void> {
  await connect();
  signal?.throwIfAborted();
  // startTunnel returns a lifecycle handle before OpenAI /readyz or cloudflared's URL.
  // Await the existing status authority before browser work; local admission is already durable.
  await new Promise<void>((resolve, reject) => {
    let unsubscribe = () => {};
    const abort = () => { unsubscribe(); reject(signal.reason); };
    signal?.addEventListener('abort', abort, { once: true });
    const inspect = () => {
      const status = getStatus();
      if (['starting-server', 'connecting-tunnel', 'offline'].includes(status.state)) return;
      unsubscribe(); signal.removeEventListener('abort', abort);
      if (status.state === 'connected') resolve();
      else reject(new SetupNotReady(status.detail || 'Finish connection setup before sending.'));
    };
    unsubscribe = onStatusChange(inspect); inspect();
  });
  signal?.throwIfAborted();
  if (!await startBridge()) throw new Error('The browser bridge could not start.');
  signal?.throwIfAborted();
}
async function deliver(entry: InputEntry, retry = false, signal?: AbortSignal): Promise<InputEntry> {
  try {
    await wakeBrowser(entry, retry, signal);
    return await noteInputStartupError(entry.id, null) ?? entry;
  } catch (error) {
    return await noteInputStartupError(entry.id, `Message queued. Browser startup failed: ${(error as Error).message}`) ?? entry;
  }
}

async function prepareBrowserInput(entry: InputEntry, signal: AbortSignal): Promise<void> {
  const ordinaryGemini = entry.chatProvider === 'gemini' && !entry.recovery && !entry.steerTurnId &&
    (!entry.purpose || entry.purpose === 'user') && !entry.finishOwner;
  if (!ordinaryGemini || !['starting-server', 'connecting-tunnel', 'offline', 'connected'].includes(getStatus().state)) return ready(signal);
  // A normal Gemini message needs the paired browser bridge and its native
  // composer. It can start while the configured tool tunnel is reconnecting.
  void connect(() => !signal.aborted).catch(() => undefined);
  if (!await startBridge()) throw new Error('The browser bridge could not start.');
  signal.throwIfAborted();
}
// Only transient startup work lives here; the outbox owns accepted messages.
const starting = new Map<string, AbortController>();
let stopped = false;
export async function cancelDesktopInput(id: string): Promise<boolean> {
  const start = starting.get(id);
  start?.abort(new Error('Input cancelled'));
  const apiCancelled = cancelOpenRouterInput(id);
  return await cancelInput(id) || !!start || apiCancelled;
}
async function startAcceptedInput(entry: InputEntry, controller: AbortController): Promise<void> {
  try {
    if (entry.chatProvider && apiProvider(entry.chatProvider)) { await steerApiInput(entry); return; }
    if (entry.sendNowAt === undefined && entry.steerTurnId && entry.sessionId) {
      // Revalidate every Steer at startup, including ones that were ready when admitted. The
      // durable outbox can safely downgrade a stale target to an after-turn message; throwing here
      // used to leave the user's authored follow-up stranded with a stale-turn error.
      const source = await getSession(entry.sessionId);
      const exactReady = entry.steerReady && source?.conversationId === entry.conversationId && source.activeTurnId === entry.steerTurnId;
      if (!exactReady && !await releaseSteeringInput(entry.id)) {
        await noteInputStartupError(entry.id, 'Message queued. The exact source response is not confirmed for native Steer.');
        return;
      }
      // The outbox rechecks the frozen source turn and question at claim and
      // immediately before Send. Native busy Send is the operation being asked
      // for; Stop, tab replacement and local tool termination are separate actions.
    }
    await prepareBrowserInput(entry, controller.signal);
    controller.signal.throwIfAborted();
    const current = (await listInputs()).find(row => row.id === entry.id);
    controller.signal.throwIfAborted();
    if (current?.state === 'queued') await deliver(current, false, controller.signal);
  } catch (error) {
    if (!controller.signal.aborted) await noteInputStartupError(entry.id, startupError(error));
  } finally {
    if (starting.get(entry.id) === controller) starting.delete(entry.id);
  }
}
/** Restore only pending never-Sent steering intents; delivered/uncertain rows stay inert. */
export async function resumePendingSteeringInputs(): Promise<void> {
  if (stopped) return;
  for (const row of await listInputs()) {
    if (row.sendNowAt === undefined && (!row.steerTurnId || row.steerReady) ||
        row.state !== 'queued' || row.owner || row.sendAuthorizedAt !== undefined ||
        row.cancelledByUser || starting.has(row.id)) continue;
    const controller = new AbortController(); starting.set(row.id, controller);
    void startAcceptedInput(row, controller).catch(() => undefined);
  }
}
/** Explicit queue steering uses ordinary startup and the exact native composer claim. */
export async function sendQueuedDesktopInputNow(id: string, intent?: QueuedInputNowIntent): Promise<boolean> {
  if (stopped || !await sendQueuedInputNow(id, intent)) return false;
  const entry = (await listInputs()).find(row => row.id === id);
  if (!entry || stopped) return false;
  if (entry.chatProvider && apiProvider(entry.chatProvider)) { await steerApiInput(entry); return true; }
  if (starting.has(id)) return true;
  const controller = new AbortController(); starting.set(id, controller);
  void startAcceptedInput(entry, controller).catch(() => undefined);
  return true;
}
export async function sendDesktopInput(input: InputArgs, scheduleId?: string, immediateSteerConversation?: string): Promise<InputEntry> {
  if (stopped) throw new Error('The app is shutting down');
  const existing = input.sessionId ? await getSession(input.sessionId) : null;
  const selected = input.provider ?? chatProviderForConversation(existing?.conversationId,
    getConfig().ui.chatProvider ?? DEFAULT_CHAT_PROVIDER);
  const api = apiProvider(selected);
  if (!isBrowserChatProvider(selected) && !api)
    throw new Error('The selected API provider is unavailable.');
  if (api) {
    if (input.mode === 'finish' || input.delivery ||
        input.attachmentDelivery || input.stages?.length || (scheduleId && (input.sessionId !== null || !input.model)))
      throw new Error('API chats support Send and After this turn. Scheduled API messages require a fresh chat with a saved model. Inject now and Goal stages require a browser chat.');
    // Local API providers can preempt inference; tool work settles before a Steer. Explicit
    // Queue still waits for task completion.
    const localCatalog = selected === 'ollama'
      ? (await import('../ollama/catalog.js')).getOllamaModels()
      : selected === 'strata'
        ? (await import('../strata/catalog.js')).getStrataModels()
        : selected === 'openai-compatible'
          ? (await import('../openai-compatible/catalog.js')).getCompatibleModels() : null;
    const sendModel = input.model || (existing?.conversationId
      ? existing.selectedModel?.model : localCatalog?.preferredModel) || api.defaultModel.id;
    if (selected === 'ollama' && (!getConfig().ui.ollama?.enabled || !sendModel))
      throw new Error('Enable Ollama and select a detected local model in Models & providers.');
    if (selected === 'strata' && (!getConfig().ui.strata?.enabled || !sendModel))
      throw new Error('Enable Strata and select a detected local model in Models & providers.');
    if (selected === 'openai-compatible' && !sendModel)
      throw new Error('Select a detected model from the OpenAI-compatible endpoint.');
    const knownModel = api.cachedModel?.(sendModel) ?? (sendModel === api.defaultModel.id ? api.defaultModel : undefined);
    if (knownModel) {
      try { assertApiAttachmentsSupported(knownModel, input); }
      catch (error) { throw new Error(apiFailureDescription(error)); }
    }
    const safeInput: InputArgs = { ...input, model: sendModel };
    const entry = await enqueueInput(safeInput, undefined, scheduleId);
    if (entry.state === 'queued') await steerApiInput(entry);
    if (selected === 'ollama' && knownModel && !scheduleId && !entry.apiWorker && (!entry.purpose || entry.purpose === 'user')) {
      await (await import('../ollama/catalog.js')).rememberOllamaModel(sendModel).catch(() => undefined);
    }
    if (selected === 'strata' && knownModel && !scheduleId && !entry.apiWorker && (!entry.purpose || entry.purpose === 'user')) {
      await (await import('../strata/catalog.js')).rememberStrataModel(sendModel).catch(() => undefined);
    }
    return entry;
  }
  if (input.mode === 'finish' || starting.has(input.id)) return enqueueInput(input, undefined, scheduleId, immediateSteerConversation);
  const controller = new AbortController(); starting.set(input.id, controller);
  try {
    const entry = await enqueueInput(input, undefined, scheduleId, immediateSteerConversation);
    if (controller.signal.aborted) { await cancelInput(input.id); controller.signal.throwIfAborted(); }
    if (entry.state !== 'queued' || entry.transportIntent === 'tool' || entry.attachmentDelivery === 'tool') {
      starting.delete(input.id); return entry;
    }
    // Return after durable admission, not after connection startup or native delivery.
    void startAcceptedInput(entry, controller).catch(() => undefined);
    return entry;
  } catch (error) {
    if (starting.get(input.id) === controller) starting.delete(input.id);
    throw error;
  }
}
export function stopInputStartup(): void {
  stopped = true;
  stopApiInputs();
  for (const controller of starting.values()) controller.abort(new Error('The app is shutting down'));
  starting.clear();
}
export async function retryQueuedInputBrowser(id: string): Promise<InputEntry | null> {
  if (stopped || starting.has(id)) return null;
  const apiEntry = (await listInputs()).find(entry => entry.id === id && entry.chatProvider && apiProvider(entry.chatProvider));
  if (apiEntry) {
    if (apiEntry.state !== 'queued' || apiEntry.sendAuthorizedAt !== undefined) return null;
    await steerApiInput(apiEntry);
    return apiEntry;
  }
  const eligible = (entry: InputEntry | undefined): entry is InputEntry => !!entry && entry.state === 'queued' && entry.purpose !== 'decision' && !!(entry.error?.startsWith(BROWSER_PREFIX) || entry.error?.startsWith(SETUP_PREFIX) || entry.error?.startsWith('Local chat setup failed:'));
  if (!eligible((await listInputs()).find(entry => entry.id === id)) || stopped || starting.has(id)) return null;
  const controller = new AbortController(); starting.set(id, controller);
  try {
    const repaired = await noteInputStartupError(id, null);
    if (!repaired || repaired.error?.startsWith('Local chat setup failed:')) return repaired;
    await prepareBrowserInput(repaired, controller.signal);
    const entry = (await listInputs()).find(row => row.id === id);
    controller.signal.throwIfAborted();
    return entry?.state === 'queued' ? await deliver(entry, true, controller.signal) : null;
  } catch (error) {
    if (controller.signal.aborted) return null;
    return await noteInputStartupError(id, startupError(error));
  } finally { if (starting.get(id) === controller) starting.delete(id); }
}
export function resetInputStartupForTests(): void { stopInputStartup(); resetApiRunnerForTests(); stopped = false; resetBrowserStartupForTests(); }
