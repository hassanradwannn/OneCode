/**
 * Service worker: the only part of the extension that talks to the app.
 *
 * The pairing token lives here and in chrome.storage.local, never in a content
 * script and never in the page. A content script that were somehow compromised can
 * ask this worker to post observations about the page it is already reading; it
 * cannot read the token, cannot reach the app on its own (the app refuses a
 * https://chatgpt.com origin), and there is no message that makes the app touch a
 * file, run a command or change a permission.
 *
 * Discovery is a scan of five fixed loopback ports for a /hello that identifies the
 * app. Nothing is broadcast and nothing listens.
 *
 * This worker also owns the observation journal. A content script lives only as long as
 * its page: a reload, a navigation or a crash takes its memory with it, and ChatGPT
 * virtualises old turns, so what is gone is often gone for good. So a content script
 * hands an observation over immediately and the durable copy lives here, in
 * chrome.storage.session — which survives this worker being shut down (Chrome does that
 * after seconds of idling) and dies with the browser, which is the right lifetime for a
 * record the app has not accepted yet.
 */

import { createBrowserControl } from './browser-control.js';
import { createActiveTabs } from './active-tabs.js';
import { createGeminiRouting } from './gemini-routing.js';
import { geminiUploadVisible, readGeminiCanvasSnapshot, readGeminiUpload } from './gemini-native.js';
import { streamNativeVideoDownload } from './native-video-transfer.js';
// Side-effect import: CLF_I18N serves catalogs to content scripts, which cannot read them.
import './i18n.js';

const geminiRouting = createGeminiRouting(chrome, () => storedBackgroundWindow());
let selectedProvider = 'gemini';

function providerForUrl(value) {
  try {
    const url = new URL(String(value || ''));
    if (url.protocol !== 'https:' || url.port || url.username || url.password) return null;
    if (url.hostname === 'gemini.google.com') return 'gemini';
    if (url.hostname === 'chatgpt.com' || url.hostname === 'chat.openai.com') return 'chatgpt';
    if (url.hostname === 'claude.ai') return 'claude';
  } catch { /* Invalid URLs have no provider. */ }
  return null;
}
function providerForConversation(value, fallback = selectedProvider) {
  const id = typeof value === 'string' ? value.trim() : '';
  if (/^claude:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return 'claude';
  if (/^[0-9a-f]{16}$/i.test(id)) return 'gemini';
  if (/^[0-9a-f-]{8,64}$/i.test(id)) return 'chatgpt';
  return fallback === 'claude' || fallback === 'chatgpt' ? fallback : 'gemini';
}
function providerHome(provider = selectedProvider) {
  return provider === 'claude' ? 'https://claude.ai/new' : provider === 'chatgpt' ? 'https://chatgpt.com/' : 'https://gemini.google.com/app';
}
function providerConversationUrl(conversationId) {
  if (providerForConversation(conversationId) === 'claude') return `https://claude.ai/chat/${encodeURIComponent(conversationId.slice('claude:'.length))}`;
  return providerForConversation(conversationId) === 'chatgpt'
    ? `https://chatgpt.com/c/${encodeURIComponent(conversationId)}`
    : `https://gemini.google.com/app/${encodeURIComponent(conversationId)}`;
}
function providerHomeDocument(value, provider = providerForUrl(value)) {
  try {
    const url = new URL(String(value || ''));
    if (provider === 'chatgpt') return url.origin === 'https://chatgpt.com' && url.pathname === '/' && !url.search && !url.hash;
    if (provider === 'claude') return url.origin === 'https://claude.ai' && /^\/new\/?$/.test(url.pathname) && !url.search && !url.hash;
    return provider === 'gemini' && url.origin === 'https://gemini.google.com' && /^(?:\/u\/\d+)?\/app\/?$/.test(url.pathname) && !url.search && !url.hash;
  } catch { return false; }
}
function providerLoginDocument(value) {
  if (signInStage(value) === 'done') return true;
  try {
    const url = new URL(value);
    return providerForUrl(value) === 'claude' && /^\/(?:new|chat\/[0-9a-f-]{36})\/?$/i.test(url.pathname);
  } catch { return false; }
}
async function resolveProviderUrl(url, options = {}) {
  return providerForUrl(url) === 'gemini' ? geminiRouting.resolve(url, options) : url;
}

let activeTabs = null;
function getActiveRendering() {
  if (!activeTabs && globalThis.chrome?.debugger?.attach) {
    activeTabs = createActiveTabs(chrome);
    chrome.debugger.onDetach?.addListener(source => { void activeTabs?.detached(source).catch(() => undefined); });
  }
  return activeTabs;
}
let renderingIssue = null;
const commandRenderingScopes = new Map();
const nativeWorkSelections = new Map();
chrome.permissions?.onRemoved?.addListener(removed => {
  if (removed.permissions?.includes('debugger')) {
    renderingIssue = null;
    void activeTabs?.revoke().catch(() => undefined);
  }
});
async function leaseNativeRendering(scope, tab, current, followsDocument = false) {
  if (!current()) return false;
  if (!await managedBackgroundCanRender()) { renderingIssue = 'permission_unavailable'; return false; }
  const controller = getActiveRendering();
  if (!controller || !current()) { renderingIssue = 'debugger_unavailable'; return false; }
  try {
    await controller.set(scope, [tab], candidate => current() && candidate.id === tab.id &&
      (followsDocument || conversationFromUrl(candidate.url) === conversationFromUrl(tab.url)));
  } catch { renderingIssue = 'attachment_unavailable'; return false; }
  if (!current() || !controller.ready(tab.id, tab.url)) { renderingIssue = 'attachment_unavailable'; return false; }
  renderingIssue = null;
  return true;
}

/** Selecting an exact task tab in our own window never activates the OS window.
 * This is presentation of an existing owner, not another grant to send or open. */
async function prepareNativeWork(scope, tab, current, followsDocument = false) {
  if (!current()) return false;
  const window = await storedBackgroundWindow().catch(() => null);
  const latest = await chrome.tabs.get(tab.id).catch(() => null);
  if (!current() || !latest || latest.pendingUrl || latest.url !== tab.url) return false;
  for (const [key, receipt] of nativeWorkSelections) if (!receipt.current()) nativeWorkSelections.delete(key);
  const selected = nativeWorkSelections.get(scope);
  if (window && window.id === latest.windowId && (!selected || selected.tab !== latest.id)) {
    await setManagedWindowState(window.id, current);
    if (!current()) return false;
    const before = await chrome.tabs.get(tab.id).catch(() => null);
    if (!current() || !before || before.pendingUrl || before.url !== tab.url || before.windowId !== window.id) return false;
    if (before.active !== true && await managedWindowHasTab(before) && current())
      await chrome.tabs.update(tab.id, { active: true });
    if (!current()) return false;
    nativeWorkSelections.set(scope, { tab: tab.id, current });
  }
  // The browser grants debugger at companion install/reload. This bounded
  // rendering lease keeps owned Gemini work active without OS window focus.
  if (await managedBackgroundCanRender()) await leaseNativeRendering(scope, latest, current, followsDocument);
  const after = await chrome.tabs.get(tab.id).catch(() => null);
  return current() && after?.id === tab.id && !after.pendingUrl && after.url === tab.url;
}

/** Projection of a successful durable command redemption, not a second command
 * owner. Only rendering follows its exact original document across warm-up. */
async function leaseRedeemedCommand(command, source) {
  const expiry = Number(command.expiresAt);
  if (!Number.isFinite(expiry) || expiry <= Date.now()) return false;
  const receipt = { id: command.id, tab: source.tab, documentId: source.documentId, expiresAt: expiry };
  commandRenderingScopes.set(command.id, receipt);
  const document = { tab: source.tab, documentId: source.documentId };
  const current = () => commandRenderingScopes.get(command.id) === receipt && Date.now() < receipt.expiresAt && ownsDocument(document);
  const tab = await chrome.tabs.get(source.tab).catch(() => null);
  if (!current() || !tab || tab.pendingUrl || !isChatGptUrl(tab.url)) return false;
  return prepareNativeWork(`command:${command.id}`, tab, current, !command.conversationId && ['worker', 'resume'].includes(command.type));
}

// The app's Auto order (src/shared/browser-bridge.ts): the primary range, then two fallback ranges
// for when Windows reserves 8765-8769 (#1314). Refused local ports fail at once, so scanning is cheap.
const PORTS = [28765, 28766, 28767, 28768, 28769, 29765, 29766, 29767, 29768, 29769, 39765, 39766, 39767, 39768, 39769];
const HELLO_TIMEOUT_MS = 1200;
const REQUEST_TIMEOUT_MS = 10_000;
/** A journal receipt follows durable session writes, which can outlast an ordinary read. */
const EVENTS_REQUEST_TIMEOUT_MS = 60_000;
/**
 * The deadline for the one route that waits on a model rather than on the app's own state.
 *
 * Ordinary reads use ten seconds; journal delivery has its own durable-write budget.
 * `/goal/open` is different: it holds the
 * connection open for a whole OpenRouter completion, which the app itself allows 180s for. A
 * shorter deadline here does not cancel that work — the app keeps going and the account is
 * still billed for the answer — it only guarantees nobody is left to receive it.
 *
 * So this sits above the app's own timeout on purpose. Whichever way the request ends, the
 * app's error handling is the half that gets to say why.
 */
const MODEL_REQUEST_TIMEOUT_MS = 190_000;

/** The reason a deadline aborts with, so it is a fact the caller can act on rather than prose. */
const TIMED_OUT = 'the app took too long to answer';
/** Bumped only when the request/response shape changes; the app compares it. */
const BRIDGE_PROTOCOL = 24;
/** Browser-owned presentation preferences also exposed by the popup. */
const RENDER_STREAM_KEY = 'renderStreamEnabled';
const SHOW_TIMES_KEY = 'showStreamTimes';
let companionDiagnosticsFlight = null;

/**
 * Journal caps. The byte figure is what actually matters — chrome.storage.session has a
 * ten-megabyte budget for the whole extension — and the count keeps a pathological run
 * of tiny events from making every write expensive.
 */
const MAX_JOURNAL = 4000;
const MAX_JOURNAL_BYTES = 4 * 1024 * 1024;
const BATCH = 100;
const RETRY_ALARM = 'clf-bridge-drain';
/**
 * How long the worker sleeps between maintenance passes, in minutes.
 *
 * Thirty seconds, because thirty seconds is the floor. Chrome fires an alarm at most twice a
 * minute and clamps anything shorter in a packed extension — an unpacked development copy is
 * exempt, which is the trap: 0.25 works on this machine and silently becomes 0.5 for everybody
 * who installs a release.
 *
 * The app owns repair deadlines and normally wakes this worker over its socket.
 * This alarm is the fallback when that wake is unavailable; it can add up to
 * thirty seconds before the next collection pass.
 *
 * That floor is also why one pass collects *every* repair now due rather than one: the app can
 * decide three at the same instant, and handing them out one per pass would spread three
 * reloads across a minute and a half for no reason anybody chose.
 *
 * A one-shot re-armed when it fires, rather than `periodInMinutes`: a period may not
 * go below a minute at all, and that periodic form was why a repair armed at T+20 could wait
 * until T+75.
 */
const RETRY_PERIOD_MIN = 0.5;
let retryAlarmScheduled = false;

let port = null;
let token = null;
let loaded = false;
/**
 * The one `load()` in flight, shared by everything that has to wait for it.
 *
 * `loaded` alone is not a guard, because it is only set after two awaited storage reads.
 * Chrome stops this worker after seconds of idling, so the cold path is the normal path:
 * two tabs report at the same moment, both see `loaded === false`, and both walk the whole
 * of load(). The first finishes, its handler enqueues an observation and persists it — and
 * then the second finishes and assigns the journal it read *before* that write straight
 * over the global. The entry the first handler already answered `ok` for is gone, and
 * nothing anywhere reports a loss, because as far as both halves are concerned each did
 * its job. Serialising initialisation is the whole fix: after this, the second caller
 * awaits the same promise and never re-reads.
 */
let loading = null;

/**
 * Set when the user disconnected on purpose, and cleared only when they connect again.
 *
 * Without it, "Disconnect" cleared the token and the very next `/hello` handed this
 * browser a new one — a button whose effect lasted until the next poll, roughly two
 * seconds. Auto-provisioning is right for a browser that has never connected and wrong
 * for one that was told to stop, and only this flag can tell those two apart.
 */
let disconnected = false;
/**
 * Monotonic user connection intent for this worker lifetime.
 *
 * `/pair` is an async mint. A user can press Disconnect after that request has left but
 * before its response arrives; without an intent fence the old response writes its token and
 * clears `disconnected`, undoing the newer click. Worker restart needs no persisted generation
 * because an in-flight fetch cannot survive it; the persisted `disconnected` flag is the
 * cross-worker authority.
 */
let connectionEpoch = 0;

/**
 * The `/pair` in flight, shared by everything that wants a token.
 *
 * Several tabs coming back at once all find no token and all call `/pair`. Each call
 * mints a fresh credential and invalidates the one before it, so the tabs rotate each
 * other's tokens: every request 401s, drops its token, and provisions again. One promise
 * means one credential no matter how many callers arrive together.
 */
let pairing = null;
let pairingEpoch = -1;
let pairingReconnect = false;
/** Most recent pairing failure, for the popup. Process-local and never a credential. */
let pairingError = null;

/**
 * When the app was last confirmed to be on `port`, and how long that is believed for.
 *
 * `discover()` used to run a `/hello` before every authenticated request, which doubled
 * the bridge traffic of an already-chatty poll and, with several tabs open, could spend
 * the 900/min budget on nothing but asking whether the app was still there. A failed
 * request re-checks immediately, so nothing is lost by believing a recent answer.
 */
let portCheckedAt = 0;
let portCompatible = null;
let appVersion = null;
let appProtocol = null;
const PORT_TRUST_MS = 30_000;

/**
 * Observations accepted from content scripts but not yet accepted by the app.
 *
 * Each entry carries the conversation it was observed in, captured at that moment.
 * Flushing groups by that field rather than labelling a whole batch with whatever
 * conversation happens to be current — a tab that moves from chat A to chat B while the
 * app is unreachable would otherwise file A's messages into B's history.
 */
let journal = [];
/** Two transport slots. Native artifacts can occupy only one, independently of the transcript. */
const JOURNAL_CONCURRENCY = 2;
const journalWorkers = new Set();
const journalInFlight = new Map();
const journalFailed = new Set();
const journalServed = new Set();
const journalPreferences = new Set();

/**
 * What the last /events delivery did, kept only so the popup can show it.
 *
 * Nothing in the transport reads this. It exists because "is my chat actually reaching
 * the app?" was previously answerable only by reading the app's log, and a popup that
 * cannot answer it is a popup that gets replaced by guesswork.
 */
let delivery = { at: 0, ok: null, events: 0, total: 0, conversationId: null, status: 0, error: null };
/** Idempotent conversation-close deliveries awaiting an app ACK. */
let closeOutbox = [];
/** Successful managed removals awaiting onRemoved; exact document receipts survive MV3 sleep. */
let tabRemovals = {};
/**
 * Idle chats whose tab this worker borrowed for a new chat, by tab: the exact document and the
 * chat it held. That chat leaving the document is this extension's doing, not the user's (#1086).
 */
let tabReuses = {};
let closing = false;
/**
 * Command acknowledgements accepted from a content script but not yet accepted by the app.
 *
 * A fresh ChatGPT page is allowed to disappear immediately after it tells this worker that
 * its bootstrap was sent. Keeping that result only in the page, or only in the request that
 * happens to be in flight, creates a classic lost-final-ACK window: the app may commit the
 * command and the HTTP response may still be lost, after which the page is gone and nobody
 * retries. This outbox is worker-owned and storage.session-backed for exactly the same reason
 * as the observation journal. The wire payload is intentionally the existing /commands/ack
 * body unchanged; durability is a transport concern, not a protocol fork.
 */
let commandAckOutbox = [];
let ackingCommands = false;

/**
 * Which ChatGPT conversation each browser tab currently represents.
 *
 * Conversation lifetime is a browser-level fact, not a document-level one. A content
 * script dies on reload and `pagehide` fires even though the tab and conversation are
 * still alive; with two tabs on one chat, either document can disappear while the other
 * remains. Keeping this in the service worker lets a tab reload without closing the
 * app-side session and lets `/closed` mean the last live tab really left.
 *
 * Persisted in storage.session because Chrome routinely stops this worker while tabs stay
 * open. `chrome.tabs.onRemoved` wakes it again and can then retire the right conversation.
 */
let tabConversations = {};
/** Browser-supplied document owner for each tab, plus bounded retired owners. */
let tabDocuments = {};
/** Highest same-document SPA navigation generation accepted for each tab. */
let tabEpochs = {};
let retiredDocuments = {};
/** Durable terminal lease; cleared only when a different browser document speaks. */
let terminalDocuments = {};

/**
 * Command ids this browser has already delivered.
 *
 * Fresh worker/resume commands are app-opened; revivals are routed here after a fresh tab scan.
 * This latch stays because a marked page that reloads must not type the same bootstrap into a
 * second conversation.
 */
let settled = [];
/**
 * Existing-chat revivals that a content document saw while the target chat was not yet safe for
 * another user message. Marker + conversation only: the prime's actual text stays exclusively in
 * the app-side durable command/broker state until a submit-ready page redeems it.
 *
 * Unlike the observation journal this lives in storage.local. A browser restart clears
 * storage.session, and "browser closed while the worker's final answer is still settling" is a
 * normal wait, not permission to lose the wake request. Stale markers are harmless because the
 * bridge redeem is still the authority fence and rejects commands that no longer exist.
 */
let deferredRevivals = [];
// Opening custody is durable independently of a page receipt. Only the app's next outbox
// publication retires an input id; navigation, user-close and MV3 suspension do not.
let inputOpenings = {};
// Stop uses the existing command's absolute lifetime, including across browser restart.
// An elected/loading/user-closed tab never gives that command another opening attempt.
let stopOpenings = {};
/** One in-flight same-tab offer per deferred command in this MV3 worker lifetime. */
const deferredRevivalOffers = new Map();
/** App says an active agent/recovery episode still needs the maintenance cadence. */
let recoveryMonitoring = false;
/** Discard custody; command openings retain their identity until app policy takes over. */
let discardProtectedTabs = {};
const COMMAND_TAB_PROTECTION_MS = 30 * 60_000;
/**
 * This install's connector names in ChatGPT, as the paired app reports them. A computer that
 * shares its ChatGPT account with another one names its connectors with a suffix, e.g.
 * "OneCode Core (Windows)"; pages recognize exactly these names as this app's traffic.
 * Kept in local storage so a restarted service worker does not fall back to the plain names
 * and claim the other computer's calls until the app answers again. Null until the app says.
 */
let connectorNames = null;
/**
 * This install's Core app as a page last listed it: `{ appId, name }`, name being the exact Core
 * connector name at that moment. A fresh tab whose own plugin list has not arrived yet uses it for
 * the Core mention, so a worker's first message does not go out without one (and, in a workspace
 * shared with another computer, to that computer's plain Core).
 */
let ownCoreApp = null;

function cleanOwnCoreApp(value) {
  return value && typeof value === 'object' && typeof value.appId === 'string' &&
    /^asdk_app_[A-Za-z0-9_-]{1,160}$/.test(value.appId) && typeof value.name === 'string' &&
    configuredConnectorName(value.name, 'core')
    ? { appId: value.appId, name: value.name } : null;
}

/** Accept the app's current plain suffix and the older parenthesized suffix. */
function configuredConnectorName(name, surface) {
  const base = `OneCode ${surface[0].toUpperCase()}${surface.slice(1)}`;
  if (name === base || (surface === 'core' && name === 'OneCode')) return true;
  if (typeof name !== 'string' || !name.startsWith(base + ' ')) return false;
  const suffix = name.slice(base.length + 1);
  return /^(?:[\p{L}\p{N} ._-]{1,32}|\([\p{L}\p{N} ._-]{1,32}\))$/u.test(suffix) && suffix.trim() === suffix;
}

/** The exact three configured surface names; never a name-prefix enrollment. */
function cleanConnectorNames(value) {
  if (!value || typeof value !== 'object') return null;
  const names = {};
  for (const [surface, word] of [['core', 'Core'], ['desktop', 'Desktop'], ['plugins', 'Plugins']]) {
    const name = value[surface];
    if (!configuredConnectorName(name, surface)) return null;
    names[surface] = name;
  }
  return names;
}

async function rememberOwnCoreApp(value) {
  const next = cleanOwnCoreApp(value);
  if (JSON.stringify(next) === JSON.stringify(ownCoreApp)) return;
  ownCoreApp = next;
  try { await chrome.storage.local.set({ ownCoreApp: next }); } catch { /* Kept in memory for this worker. */ }
}

/**
 * This install's connector apps as the app proved them from its own served requests
 * (connector-identity.ts): ChatGPT keeps an app's id across a rename, so pages recognize a renamed
 * connector by these ids. At most four per surface, ids exact, names one short line.
 */
let connectorApps = null;
function cleanConnectorApps(value) {
  if (!value || typeof value !== 'object') return null;
  const out = {};
  for (const surface of ['core', 'desktop', 'plugins']) {
    out[surface] = (Array.isArray(value[surface]) ? value[surface] : []).slice(0, 4)
      .filter(app => app && typeof app.appId === 'string' && /^asdk_app_[A-Za-z0-9_-]{1,160}$/.test(app.appId))
      .map(app => ({ appId: app.appId,
        linkId: typeof app.linkId === 'string' && /^link_[A-Za-z0-9_-]{1,160}$/.test(app.linkId) ? app.linkId : null,
        name: typeof app.name === 'string' && app.name ? app.name.slice(0, 64) : null }));
  }
  return out;
}
async function rememberConnectorApps(value) {
  const apps = cleanConnectorApps(value);
  if (!apps || JSON.stringify(apps) === JSON.stringify(connectorApps)) return;
  connectorApps = apps;
  try { await chrome.storage.local.set({ connectorApps: apps }); } catch { /* Kept in memory for this worker. */ }
}

async function rememberConnectorNames(value) {
  const names = cleanConnectorNames(value);
  if (!names || JSON.stringify(names) === JSON.stringify(connectorNames)) return;
  connectorNames = names;
  try { await chrome.storage.local.set({ connectorNames: names }); } catch { /* Kept in memory for this worker. */ }
}

function load() {
  if (loaded) return Promise.resolve();
  if (!loading) {
    loading = loadOnce().finally(() => {
      // Only ever cleared after loadOnce() has run to completion or thrown. A throw leaves
      // `loaded` false, so the next caller genuinely retries rather than proceeding on
      // half-initialised globals.
      loading = null;
    });
  }
  return loading;
}

async function loadOnce() {
  const stored = await chrome.storage.local.get(['port', 'token', 'disconnected', 'deferredRevivals', 'commandAckOutbox', 'inputOpenings', 'desktopInputTabs', 'stopOpenings', 'browserId', 'connectorNames', 'ownCoreApp', 'connectorApps', 'backgroundPlacement']);
  port = typeof stored.port === 'number' ? stored.port : null;
  connectorNames = cleanConnectorNames(stored.connectorNames);
  setBackgroundPlacement(stored.backgroundPlacement);
  ownCoreApp = cleanOwnCoreApp(stored.ownCoreApp);
  connectorApps = cleanConnectorApps(stored.connectorApps);
  // Tells this browser apart from another one paired with the same app, so a new chat is opened
  // and sent in one browser only. Random, local, and never tied to the profile or the user.
  browserId = typeof stored.browserId === 'string' && /^[a-z0-9]{16,64}$/.test(stored.browserId) ? stored.browserId : '';
  if (!browserId && typeof globalThis.crypto?.getRandomValues === 'function') {
    browserId = [...globalThis.crypto.getRandomValues(new Uint8Array(16))].map(byte => byte.toString(16).padStart(2, '0')).join('');
    await chrome.storage.local.set({ browserId });
  }
  token = typeof stored.token === 'string' ? stored.token : null;
  // Deliberately in `local` rather than `session`: a choice to disconnect that a browser
  // restart undoes is not a choice, it is a delay.
  disconnected = stored.disconnected === true;
  deferredRevivals = Array.isArray(stored.deferredRevivals) ? stored.deferredRevivals.slice(-100) : [];
  stored.inputOpenings = { ...(stored.desktopInputTabs || {}), ...(stored.inputOpenings || {}) };
  inputOpenings = stored.inputOpenings && typeof stored.inputOpenings === 'object' && !Array.isArray(stored.inputOpenings)
    ? Object.fromEntries(Object.entries(stored.inputOpenings).filter(([id, row]) => /^[a-f0-9-]{36}$/i.test(id) && row && (row.tab === null || Number.isInteger(row.tab))).slice(-1000)) : {};
  stopOpenings = stored.stopOpenings && typeof stored.stopOpenings === 'object' && !Array.isArray(stored.stopOpenings)
    ? Object.fromEntries(Object.entries(stored.stopOpenings).filter(([id, row]) => commandMarkerId(id) && row &&
      (row.tab === null || Number.isInteger(row.tab)) && cleanConversationId(row.conversationId) &&
      typeof row.turnId === 'string' && row.turnId.length > 0 && row.turnId.length <= 256 &&
      Number.isFinite(row.expiresAt) && row.expiresAt > Date.now()).slice(-1000)) : {};
  const live = await chrome.storage.session.get([
    'settled',
    'journal',
    'tabConversations',
    'tabDocuments',
    'tabEpochs',
    'retiredDocuments',
    'terminalDocuments',
    'closeOutbox',
    'tabRemovals',
    'tabReuses',
    'commandAckOutbox',
    'recoveryMonitoring',
    'discardProtectedTabs',
    'pendingRepairReadiness',
    'selectedChatOpenings',
    'delivery'
  ]);
  settled = Array.isArray(live.settled) ? live.settled : [];
  journal = Array.isArray(live.journal) ? live.journal : [];
  tabConversations =
    live.tabConversations && typeof live.tabConversations === 'object' && !Array.isArray(live.tabConversations)
      ? { ...live.tabConversations }
      : {};
  tabDocuments = live.tabDocuments && typeof live.tabDocuments === 'object' ? { ...live.tabDocuments } : {};
  tabEpochs = live.tabEpochs && typeof live.tabEpochs === 'object' ? { ...live.tabEpochs } : {};
  retiredDocuments =
    live.retiredDocuments && typeof live.retiredDocuments === 'object' ? { ...live.retiredDocuments } : {};
  terminalDocuments =
    live.terminalDocuments && typeof live.terminalDocuments === 'object' ? { ...live.terminalDocuments } : {};
  closeOutbox = Array.isArray(live.closeOutbox) ? live.closeOutbox.slice(-200) : [];
  tabRemovals = Object.fromEntries(Object.entries(
    live.tabRemovals && typeof live.tabRemovals === 'object' && !Array.isArray(live.tabRemovals) ? live.tabRemovals : {}
  ).filter(([key, row]) => row && String(row.tab) === key && Number.isInteger(row.tab) &&
    typeof row.documentId === 'string' && row.documentId === tabDocuments[key] &&
    Number.isSafeInteger(row.navigationEpoch) && row.navigationEpoch === tabEpochs[key] &&
    cleanConversationId(row.conversationId) === tabConversations[key]).slice(-1000));
  tabReuses = Object.fromEntries(Object.entries(
    live.tabReuses && typeof live.tabReuses === 'object' && !Array.isArray(live.tabReuses) ? live.tabReuses : {}
  ).filter(([key, row]) => row && /^\d+$/.test(key) && typeof row.documentId === 'string' &&
    cleanConversationId(row.conversationId) && Number.isFinite(row.at)).slice(-200));
  // Browser-close durability: a send already accepted by ChatGPT is irreversible. Its final ACK
  // therefore has to survive storage.session being cleared on browser restart. Prefer the local
  // copy, while still accepting the old session copy as an upgrade migration path.
  commandAckOutbox = Array.isArray(stored.commandAckOutbox)
    ? stored.commandAckOutbox.slice(-200)
    : Array.isArray(live.commandAckOutbox)
      ? live.commandAckOutbox.slice(-200)
      : [];
  recoveryMonitoring = live.recoveryMonitoring === true;
  selectedChatOpenings = live.selectedChatOpenings && typeof live.selectedChatOpenings === 'object'
    ? Object.fromEntries(Object.entries(live.selectedChatOpenings).filter(([key, row]) =>
      /^[A-Za-z0-9_-]{1,64}$/.test(key) && row && cleanConversationId(row.conversationId)).slice(-1000)) : {};
  for (const [receiptToken, receipt] of Object.entries(live.pendingRepairReadiness || {})) {
    if (/^[A-Za-z0-9_-]{1,64}$/.test(receiptToken) && receipt && Number.isInteger(receipt.tabId) &&
        cleanConversationId(receipt.conversationId) && (receipt.documentId === null || typeof receipt.documentId === 'string'))
      pendingRepairReadiness.set(receiptToken, { ...receipt, checking: false });
  }
  const savedDiscardProtection =
    live.discardProtectedTabs && typeof live.discardProtectedTabs === 'object' && !Array.isArray(live.discardProtectedTabs)
      ? live.discardProtectedTabs
      : {};
  discardProtectedTabs = Object.fromEntries(
    Object.entries(savedDiscardProtection).filter(([id, owned]) => /^\d+$/.test(id) && (owned === true ||
      (owned && commandMarkerId(owned.commandId) && Number.isFinite(owned.at) &&
        (owned.conversationId === null || cleanConversationId(owned.conversationId))))).slice(-1000)
  );
  if (live.delivery && typeof live.delivery === 'object' && !Array.isArray(live.delivery)) {
    delivery = { ...delivery, ...live.delivery };
  }
  loaded = true;
}

async function persist() {
  await chrome.storage.local.set({ port, token, disconnected });
}

let liveWriteQueue = Promise.resolve();

function persistLive() {
  const write = liveWriteQueue.then(() =>
    Promise.all([
      chrome.storage.session.set({
        settled: settled.slice(-40),
        tabConversations,
        tabDocuments,
        tabEpochs,
        retiredDocuments,
        terminalDocuments,
        closeOutbox: closeOutbox.slice(-200),
        tabRemovals,
        tabReuses,
        commandAckOutbox: commandAckOutbox.slice(-200),
        recoveryMonitoring,
        discardProtectedTabs,
        pendingRepairReadiness: Object.fromEntries([...pendingRepairReadiness].map(([key, receipt]) =>
          [key, { ...receipt, checking: false }])),
        selectedChatOpenings,
        delivery
      }),
      // Only small command-control metadata crosses browser restarts. No transcript and no
      // revival text is duplicated into extension storage.
      chrome.storage.local.set({
        commandAckOutbox: commandAckOutbox.slice(-200),
        inputOpenings,
        stopOpenings,
        deferredRevivals: deferredRevivals.slice(-100)
      })
    ])
  );
  liveWriteQueue = write.then(
    () => undefined,
    () => undefined
  );
  return write;
}

/**
 * Writes the journal where it will survive this worker being shut down.
 *
 * Chrome stops the service worker after seconds of idling, so an in-memory journal is
 * not a journal at all. If the write is refused the size estimate was optimistic, so
 * compact harder and try once more; only if *that* fails is durability genuinely lost,
 * and then the journal says so in place rather than pretending it is safe.
 */
let durabilityGap = false;
let journalWriteQueue = Promise.resolve();

async function persistJournalNow() {
  try {
    await chrome.storage.session.set({ journal });
    durabilityGap = false;
    return true;
  } catch {
    makeRoom(true);
    try {
      await chrome.storage.session.set({ journal });
      durabilityGap = false;
      return true;
    } catch (err) {
      if (!durabilityGap) {
        durabilityGap = true;
        journal.push(
          gapEntry(
            journal.length > 0 ? journal[journal.length - 1] : null,
            'chat_error',
            '⚠ The browser refused to store this extension’s pending observations. Until the app accepts them they exist only in memory, so closing the browser or reloading the extension would lose them.'
          )
        );
      }
      return false;
    }
  }
}

function persistJournal() {
  // storage.session.set is asynchronous and whole-snapshot writes may complete out of order.
  // Serialize them so an older snapshot can never land after a newer one while both callers
  // were already told their observations were durable.
  const write = journalWriteQueue.then(() => persistJournalNow());
  journalWriteQueue = write.then(
    () => undefined,
    () => undefined
  );
  return write;
}

// --------------------------------------------------------------------- journal

/**
 * Events that are dropped only when there is genuinely nothing else to give up.
 *
 * Progress lines are not among them: they are dense, repetitive, and their outline can
 * be inferred from what surrounds them. A user message cannot be inferred from anything.
 */
const ESSENTIAL = new Set(['user_message', 'assistant_message', 'chat_error', 'turn_start', 'turn_end']);

/**
 * Cached per-entry serialised size, kept out-of-band so measuring an entry does not
 * mutate the thing we later write to chrome.storage.session.
 *
 * The old cache lived as `entry.b`. That made every measured entry several bytes larger
 * after it had been measured, so the journal could report itself under the 4 MiB cap
 * while the actual JSON written to Chrome was already over it.
 */
const sizeCache = new WeakMap();
const utf8 = new TextEncoder();

function sizeOf(entry) {
  const cached = sizeCache.get(entry);
  if (typeof cached === 'number') return cached;
  let bytes = 500;
  try {
    // Chrome limits storage by bytes. JS string length counts UTF-16 code units, so German
    // text, CJK and especially emoji could make the journal several times larger than this
    // guard believed and turn an acknowledged observation back into volatile RAM.
    bytes = utf8.encode(JSON.stringify(entry)).byteLength;
  } catch {
    // A malformed observation will be rejected by the app later; keep its pressure
    // estimate conservative here so it cannot bypass the browser journal cap.
  }
  sizeCache.set(entry, bytes);
  return bytes;
}

/** Exact JSON-array size for the journal itself, including commas and brackets. */
function totalBytes() {
  if (journal.length === 0) return 2;
  let sum = 2 + journal.length - 1;
  for (const entry of journal) sum += sizeOf(entry);
  return sum;
}

/**
 * Copies the identity that decides where one queued observation may be delivered.
 *
 * A fresh chat has no conversation id yet, so `provisional` is just as important as the
 * eventual id. Worker provenance also has to stay on the exact row that carried it: combining
 * an agent label from one row with another row's command id would manufacture authority.
 */
function routeOf(entry) {
  return {
    conversationId: entry && typeof entry.conversationId === 'string' ? entry.conversationId : null,
    provisional: entry && typeof entry.provisional === 'string' ? entry.provisional : null,
    agent: entry && typeof entry.agent === 'string' ? entry.agent : null,
    agentCommandId: entry && typeof entry.agentCommandId === 'string' ? entry.agentCommandId : null
  };
}

function routeKey(entry) {
  const route = routeOf(entry);
  return JSON.stringify([route.conversationId, route.provisional, route.agent, route.agentCommandId]);
}

function gapEntry(source, kind, text) {
  return { ...routeOf(source), gap: true, event: { kind, time: Date.now(), text } };
}

/**
 * Brings the journal back inside both budgets — count *and* bytes.
 *
 * Both matter and for different reasons: the count keeps a run of tiny events from
 * making every write expensive, and the byte figure is the one Chrome enforces. Being
 * under one while over the other is what quietly turned this journal back into plain
 * RAM, because chrome.storage.session then refused the write.
 *
 * Progress lines go first, oldest first. Essentials are given up only when dropping
 * every last progress line still leaves the journal over budget — and when that
 * happens it is stated in the record, in place, rather than closed over. A history with
 * an acknowledged hole is usable; one with an invisible hole is not.
 *
 * `tighten` compacts to roughly three quarters of the budget instead of exactly to it,
 * used when Chrome has already refused a write and the estimate is evidently optimistic.
 */
function makeRoom(tighten = false) {
  const countCap = tighten ? Math.floor(MAX_JOURNAL * 0.75) : MAX_JOURNAL;
  const byteCap = tighten ? Math.floor(MAX_JOURNAL_BYTES * 0.75) : MAX_JOURNAL_BYTES;
  // Measure once. sizeOf() is cached, but summing all 4,000 retained entries on every
  // discarded row still made quota compaction quadratic under a long outage.
  let bytes = totalBytes();
  const fits = () => journal.length <= countCap && bytes <= byteCap;
  if (fits()) return;

  const removeAt = (index) => {
    const before = journal.length;
    const [entry] = journal.splice(index, 1);
    if (!entry) return null;
    bytes -= sizeOf(entry) + (before > 1 ? 1 : 0);
    return entry;
  };
  const insertAt = (index, entry) => {
    const comma = journal.length > 0 ? 1 : 0;
    journal.splice(Math.min(index, journal.length), 0, entry);
    bytes += sizeOf(entry) + comma;
  };
  /** Updates a gap and keeps the running exact serialised size in sync. */
  const setGapText = (gap, text) => {
    const before = sizeOf(gap);
    gap.event.text = text;
    sizeCache.delete(gap);
    bytes += sizeOf(gap) - before;
  };

  // Pass one: progress and other non-essential lines, oldest first. The gap marker is
  // inserted on the first removal and counts against the limits while we keep trimming,
  // so pressure can never make the algorithm delete its own evidence of what was lost.
  const progressGaps = new Map();
  let progressAt = 0;
  while (!fits()) {
    while (
      progressAt < journal.length &&
      (journal[progressAt].gap || ESSENTIAL.has(journal[progressAt].event.kind))
    ) {
      progressAt++;
    }
    if (progressAt >= journal.length) break;
    const index = progressAt;
    const entry = removeAt(index);
    if (!entry) break;
    const key = routeKey(entry);
    let bucket = progressGaps.get(key);
    if (!bucket) {
      bucket = { gap: gapEntry(entry, 'progress', ''), dropped: 0 };
      progressGaps.set(key, bucket);
      insertAt(index, bucket.gap);
      progressAt = index + 1;
    }
    bucket.dropped++;
    setGapText(
      bucket.gap,
      `⚠ ${bucket.dropped} progress line(s) observed here were dropped in the browser before the app accepted them. The app was unreachable and the local queue was full.`
    );
  }
  if (fits()) return;

  // Pass two: essentials themselves have to go. This is real loss, so keep one durable
  // marker naming exactly what kinds disappeared. As above, the marker is present while
  // trimming, which guarantees the final journal is genuinely inside both caps.
  const lossGaps = new Map();
  let lossAt = 0;
  while (!fits()) {
    while (lossAt < journal.length && journal[lossAt].gap) lossAt++;
    if (lossAt >= journal.length) break;
    const index = lossAt;
    const entry = removeAt(index);
    if (!entry) break;
    const key = routeKey(entry);
    let bucket = lossGaps.get(key);
    if (!bucket) {
      bucket = { gap: gapEntry(entry, 'chat_error', ''), lost: 0, counts: {} };
      lossGaps.set(key, bucket);
      insertAt(index, bucket.gap);
      lossAt = index + 1;
    }
    bucket.lost++;
    bucket.counts[entry.event.kind] = (bucket.counts[entry.event.kind] || 0) + 1;
    const detail = Object.entries(bucket.counts)
      .map(([kind, count]) => `${count} ${kind}`)
      .join(', ');
    setGapText(
      bucket.gap,
      `⚠ ${bucket.lost} observation(s) (${detail}) were lost in the browser before the app accepted them: the local journal hit its storage limit while the app was unreachable. This part of the history is incomplete.`
    );
  }
}

function enqueue(entries) {
  for (const entry of entries) {
    if (!entry || !entry.event || typeof entry.event.kind !== 'string') continue;
    journal.push({
      conversationId: typeof entry.conversationId === 'string' ? entry.conversationId : null,
      // Observations made before ChatGPT has assigned a conversation id are held under
      // the tab that saw them; bindProvisional() renames them once the id exists.
      provisional: typeof entry.provisional === 'string' ? entry.provisional : null,
      agent: typeof entry.agent === 'string' ? entry.agent : null,
      agentCommandId: typeof entry.agentCommandId === 'string' ? entry.agentCommandId : null,
      event: entry.event
    });
  }
  makeRoom();
}

/**
 * Gives a real conversation id to everything a tab observed before one existed.
 *
 * A brand new chat has no id until ChatGPT accepts the first message, and that is
 * exactly when the first user message is observed. Those entries are journalled here
 * immediately under the tab's key, so a reload in that window does not take them with
 * it, and this renames them the moment the id turns up.
 *
 * Only entries observed in the last ten minutes are bound. A tab that sat on an empty
 * composer this morning and is used for a different chat this afternoon must not have
 * the morning's observations filed into the afternoon's conversation.
 */
const PROVISIONAL_TTL_MS = 10 * 60 * 1000;

function bindProvisional(provisional, conversationId) {
  if (!provisional || !conversationId) return 0;
  const cutoff = Date.now() - PROVISIONAL_TTL_MS;
  let bound = 0;
  for (const entry of journal) {
    if (entry.provisional !== provisional || entry.conversationId) continue;
    if (typeof entry.event.time === 'number' && entry.event.time < cutoff) continue;
    entry.conversationId = conversationId;
    entry.provisional = null;
    sizeCache.delete(entry);
    bound++;
  }
  return bound;
}

/**
 * Promotes a fresh command's durable ACK gate once ChatGPT finally assigns /c/<id>.
 *
 * A command may report `sent` before the fresh route exists. Its observations are still
 * journalled under this document's provisional key, so if the ACK itself is waiting on a
 * transient bridge failure we must carry that same identity forward when `bind` happens.
 * Otherwise the newly named observations could overtake the still-pending command result.
 */
function bindCommandAckProvisional(provisional, conversationId) {
  if (!provisional || !conversationId) return 0;
  let bound = 0;
  for (const entry of commandAckOutbox) {
    if (!entry || entry.conversationId || entry.provisional !== provisional) continue;
    entry.conversationId = conversationId;
    bound++;
  }
  return bound;
}

/**
 * Delivers what the app has not accepted yet, FIFO within each conversation.
 *
 * Nothing leaves the journal until the app answers 200 for that batch. A 413 is the one
 * case where retrying unchanged is pointless, so the batch is halved instead.
 */
/** Records one /events attempt for the popup's diagnostics. Never affects delivery. */
function noteDelivery(result, count, conversationId) {
  delivery = {
    at: Date.now(),
    ok: result.ok === true,
    events: count,
    total: delivery.total + (result.ok === true ? count : 0),
    conversationId: conversationId || null,
    status: result.status || 0,
    error: result.ok === true ? null : String(result.error || `HTTP ${result.status || 0}`)
  };
}

function artifactLane(entry) {
  const event = entry.event;
  if (event.kind !== 'provider_artifact') return null;
  const stable = event.providerArtifactId || event.artifactNativeSurface?.startsWith('published:');
  return JSON.stringify([entry.conversationId, event.providerArtifactId ?? null,
    event.artifactNativeSurface ?? null, stable ? null : event.messageId]);
}

/** Keep transcript order and each artifact's revision order independently. */
function nextJournalBatch(preferredConversationId = null, excluded = [], artifacts = false) {
  const blocked = new Set();
  for (const ack of commandAckOutbox) {
    if (ack && ack.conversationId) blocked.add(ack.conversationId);
  }
  const unavailable = new Set(excluded);
  const preferred = cleanConversationId(preferredConversationId);
  let conversationId = null;
  let lane = null;
  let agent;
  let agentCommandId;
  const mine = [];
  for (const entry of journal) {
    if (!entry.conversationId || blocked.has(entry.conversationId) ||
        (preferred && entry.conversationId !== preferred)) continue;
    const asset = artifactLane(entry);
    if (Boolean(asset) !== artifacts) continue;
    const key = asset ?? entry.conversationId;
    if (unavailable.has(key) || (lane && lane !== key)) continue;
    lane = key;
    conversationId = entry.conversationId;
    mine.push(entry);
    // Recovery provenance must come from the same journal entry. Older entries can have an
    // agent label but no command id; keep delivering them, but never upgrade that label into
    // worker-binding authority by combining it with another row's command id.
    if (!agent && entry.agent && entry.agentCommandId) {
      agent = entry.agent;
      agentCommandId = entry.agentCommandId;
    }
    if (artifacts || mine.length >= BATCH) break;
  }
  return conversationId ? { conversationId, lane, artifacts, mine, agent, agentCommandId } : null;
}

async function deliverJournalBatch(batch) {
  const { conversationId, mine, agent, agentCommandId } = batch;
  const result = await call('/events', {
    method: 'POST',
    timeoutMs: EVENTS_REQUEST_TIMEOUT_MS,
    body: JSON.stringify({
      conversationId,
      agent,
      agentCommandId,
      ...(batch.artifacts ? { artifactOnly: true } : {}),
      events: mine.map((entry) => entry.event)
    })
  });
  if (!batch.artifacts) noteDelivery(result, mine.length, conversationId);
  // A snapshot may arrive before the exact native question has bound its
  // session. The recorder cannot retain it yet, so keep its journal entry.
  if (batch.artifacts && result.ok && result.data?.sessionId === null) return false;
  if (result.status === 413 && mine.length > 1) {
    // Too big for the app to accept. Send half; the remainder stays queued.
    const half = mine.slice(0, Math.floor(mine.length / 2));
    const retry = await call('/events', {
      method: 'POST',
      timeoutMs: EVENTS_REQUEST_TIMEOUT_MS,
      body: JSON.stringify({ conversationId, agent, agentCommandId, events: half.map((entry) => entry.event) })
    });
    noteDelivery(retry, half.length, conversationId);
    if (!retry.ok) return false;
    const sent = new Set(half);
    journal = journal.filter((entry) => !sent.has(entry));
    return true;
  }
  if (result.status === 413 && mine.length === 1) {
    const rejected = mine[0];
    journal = journal.filter((entry) => entry !== rejected);
    journal.unshift(
      gapEntry(
        rejected,
        'chat_error',
        '⚠ One browser observation was too large for the local bridge and was replaced by this explicit gap.'
      )
    );
    return true;
  }
  if (!result.ok) {
    // A permanently malformed/authenticated item must not hold every later
    // conversation hostage. Replace it with an explicit gap and continue; transport,
    // auth, throttling and server failures remain retryable.
    if (result.status >= 400 && result.status < 500 && ![401, 408, 409, 426, 429].includes(result.status)) {
      const rejected = mine[0];
      journal = journal.filter((entry) => entry !== rejected);
      if (!rejected.gap) {
        journal.unshift(
          gapEntry(
            rejected,
            'chat_error',
            `⚠ One browser observation was rejected by the local bridge (HTTP ${result.status}) and was replaced by this explicit gap.`
          )
        );
      }
      return true;
    }
    scheduleRetry();
    return false;
  }
  const sent = new Set(mine);
  journal = journal.filter((entry) => !sent.has(entry));
  return true;
}

function selectJournalBatch() {
  const excluded = new Set([...journalInFlight.keys(), ...journalFailed]);
  for (const preference of journalPreferences) {
    const batch = nextJournalBatch(preference.conversationId, excluded);
    if (batch?.conversationId === preference.conversationId) return batch;
  }
  // A hot conversation must yield to another ready conversation between batches.
  let batch = nextJournalBatch(null, [...excluded, ...journalServed]);
  if (!batch) {
    batch = nextJournalBatch(null, excluded);
    if (batch) journalServed.clear();
  }
  if (!batch && ![...journalInFlight.keys()].some(key => key.startsWith('[')))
    batch = nextJournalBatch(null, excluded, true);
  return batch;
}

async function runJournalWorker(batch) {
  try {
    for (let attempt = 0; batch && attempt < 20; attempt++) {
      const id = batch.lane;
      journalServed.add(id);
      const work = deliverJournalBatch(batch);
      journalInFlight.set(id, work);
      try {
        if (!(await work)) journalFailed.add(id);
      } catch {
        journalFailed.add(id);
      } finally {
        if (journalInFlight.get(id) === work) journalInFlight.delete(id);
      }
      batch = selectJournalBatch();
    }
  } finally {
    // Retain the original drain-level storage cadence. App ACKs permit removal;
    // suspension before this snapshot may replay accepted rows, never lose pending ones.
    await persistJournal();
  }
}

function startJournalWorkers() {
  if (!token) return [];
  if (journalWorkers.size === 0) {
    journalFailed.clear();
    journalServed.clear();
  }
  const started = [];
  while (journalWorkers.size < JOURNAL_CONCURRENCY) {
    const batch = selectJournalBatch();
    if (!batch) break;
    const work = runJournalWorker(batch).finally(() => {
      journalWorkers.delete(work);
      if (journal.length > 0) scheduleRetry();
      else clearRetryIfIdle();
    });
    journalWorkers.add(work);
    started.push(work);
  }
  if (journal.length > 0) scheduleRetry();
  return started;
}

/** Normal callers acknowledge journal custody without joining another chat's transport. */
async function drain() {
  await load();
  const alreadyRunning = journalWorkers.size > 0;
  const started = startJournalWorkers();
  if (!alreadyRunning) await Promise.all(started);
  return { ok: true, pending: journal.length };
}

function journalCountForConversation(conversationId) {
  return journal.reduce((count, entry) => count + (entry.conversationId === conversationId && !artifactLane(entry) ? 1 : 0), 0);
}

/** Goal joins its own batches; another conversation's slow request is not its read barrier. */
async function deliverConversationJournal(conversationId) {
  const preference = { conversationId };
  journalPreferences.add(preference);
  try {
    // Covers the bounded 4,000-row journal, including slot handoffs and split batches.
    for (let attempt = 0; attempt < 120; attempt++) {
      if (journalCountForConversation(conversationId) === 0) {
        if (attempt > 0) await persistJournal();
        return true;
      }
      startJournalWorkers();
      if (journalFailed.has(conversationId)) return false;
      const own = journalInFlight.get(conversationId);
      if (own) {
        if (!(await own)) return false;
      } else {
        // A pending command receipt forbids transcript delivery even if a slot is free.
        if (commandAckOutbox.some(ack => ack?.conversationId === conversationId)) return false;
        if (journalWorkers.size === 0) return false;
        // A slot may be finishing its storage snapshot after the last HTTP batch. Its
        // completion also frees capacity; waiting only on the other HTTP slot would stall.
        await Promise.race([...journalInFlight.values(), ...journalWorkers]);
      }
    }
    return journalCountForConversation(conversationId) === 0;
  } finally {
    journalPreferences.delete(preference);
  }
}

// -------------------------------------------------------------------- transport

async function fetchBounded(url, init = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const external = init.signal;
  const abort = () => controller.abort();
  if (external && external.aborted) controller.abort();
  else if (external && typeof external.addEventListener === 'function') external.addEventListener('abort', abort, { once: true });
  // Aborted with a reason on purpose. An abort with none rejects as the platform's opaque
  // "signal is aborted without reason", which is exactly what this worker's own deadline
  // used to put on screen in place of anything a reader could act on.
  let rejectDeadline;
  const deadline = new Promise((_, reject) => { rejectDeadline = reject; });
  const timer = setTimeout(() => {
    controller.abort(new Error(TIMED_OUT));
    rejectDeadline(new Error(TIMED_OUT));
  }, timeoutMs);
  try {
    // fetch resolves at the headers. Clearing the deadline there left json()
    // unbounded, pinning discovery/maintenance forever on an incomplete body.
    // Keep the same deadline through the complete bridge response. A timeout
    // supplies no receipt and never authorizes replay of an uncertain mutation.
    return await Promise.race([deadline, (async () => {
      const response = await fetch(url, { ...init, signal: controller.signal });
      const data = await response.json().catch(() => ({}));
      if (controller.signal.aborted) throw controller.signal.reason ?? new Error(TIMED_OUT);
      return { ok: response.ok, status: response.status, json: async () => data };
    })()]);
  } finally {
    clearTimeout(timer);
    if (external && typeof external.removeEventListener === 'function') external.removeEventListener('abort', abort);
  }
}

/**
 * Whether the periodic alarm still has something to do.
 *
 * Undelivered records are the obvious half. Open ChatGPT tabs are the other: while this
 * browser is holding chats, the app may need one of them reloaded — see maintain() — and this
 * alarm is the only thing that wakes a stopped service worker to ask. Both halves are work
 * this worker owes somebody, so they share the one alarm rather than growing a second.
 *
 * It is also what ends the cadence: the pass that finds nothing left to do arms nothing, and
 * the worker goes back to sleep until a page or the browser wakes it.
 */
function retryWanted() {
  // Paired at all is reason enough. The app hands out reopen/reload work only when this worker
  // asks for it, and after a browser restart this worker holds no tabs and no queues — which is
  // exactly when a Loop chat the user closed is waiting to be opened again. On 2026-09-02 a Loop
  // prime sat unopened for good because nothing here thought it had a reason to ask.
  return (
    token !== null ||
    // An unpaired worker has no other reason to wake up and ask. After a fresh Load unpacked
    // (new extension id, empty storage) it used to sit idle until someone opened the popup (#568).
    !disconnected ||
    journal.length > 0 ||
    closeOutbox.length > 0 ||
    commandAckOutbox.length > 0 ||
    deferredRevivals.length > 0 ||
    Object.keys(tabConversations).length > 0 ||
    Object.keys(discardProtectedTabs).length > 0 ||
    recoveryMonitoring
  );
}

function scheduleRetry() {
  if (!retryWanted()) return;
  if (retryAlarmScheduled) return;
  try {
    if (chrome.alarms && typeof chrome.alarms.create === 'function') {
      chrome.alarms.create(RETRY_ALARM, { delayInMinutes: RETRY_PERIOD_MIN });
      retryAlarmScheduled = true;
    }
  } catch {
    // A later content-script message or browser lifecycle wake still retries.
  }
}

function clearRetryIfIdle() {
  if (retryWanted()) return;
  try {
    if (chrome.alarms && typeof chrome.alarms.clear === 'function') void chrome.alarms.clear(RETRY_ALARM);
    retryAlarmScheduled = false;
  } catch {
    // No alarms API in narrow test harnesses.
  }
}

let browserPlatform = null;
let platformLookup = null;
let platformRetryAt = 0;
/** Native runtime metadata, never a provider page or user-agent guess. */
function nativeBrowserPlatform() {
  if (browserPlatform) return Promise.resolve(browserPlatform);
  const embedded = globalThis.__cosBrowserWorker?.platform;
  if (['win32', 'linux', 'darwin'].includes(embedded)) return Promise.resolve(browserPlatform = embedded);
  if (typeof chrome.runtime.getPlatformInfo !== 'function' || Date.now() < platformRetryAt) return Promise.resolve(null);
  if (platformLookup) return platformLookup;
  const lookup = (async () => {
    let timer;
    try {
      const info = await Promise.race([
        chrome.runtime.getPlatformInfo(),
        new Promise(resolve => { timer = setTimeout(() => resolve(null), 500); })
      ]);
      browserPlatform = ({ win: 'win32', linux: 'linux', mac: 'darwin' })[info?.os] ?? null;
      return browserPlatform;
    } catch { return null; }
    finally {
      clearTimeout(timer);
      if (!browserPlatform) platformRetryAt = Date.now() + 5000;
    }
  })();
  const tracked = lookup.finally(() => { if (platformLookup === tracked) platformLookup = null; });
  platformLookup = tracked;
  return tracked;
}

async function hello(candidate) {
  try {
    // The first greeting should already name the build, but it is a diagnostic: never let it
    // hold up discovery for longer than a packaged file read takes.
    await Promise.race([workerStampReady, new Promise(resolve => setTimeout(resolve, 500))]);
    const nativePlatform = await nativeBrowserPlatform();
    const credential = token, intent = connectionEpoch;
    const identifies = body => body && body.app === 'onecode' && nativePlatform !== null && body.platform === nativePlatform &&
      Number.isSafeInteger(body.bridge) && body.bridge >= 0 && typeof body.version === 'string' && body.version.length > 0 && body.version.length <= 80;
    const endpoint = `http://127.0.0.1:${candidate}/hello`;
    const response = await fetchBounded(endpoint, {
      cache: 'no-store',
      headers: versionHeaders()
    }, HELLO_TIMEOUT_MS);
    if (!response.ok) return null;
    const body = await response.json();
    // WSL can forward a Linux loopback listener into Windows while its own app is
    // closed. Do not attach, re-pair or import another OS's conversations through it.
    // Missing platform evidence cannot prove that a legacy listener is on this OS.
    if (!identifies(body)) return null;
    if (!credential || disconnected) return body;
    if (token !== credential || connectionEpoch !== intent) return null;
    // Identify the native app before forwarding an existing credential to any
    // candidate port. This second greeting proves ownership without pairing,
    // presence, or a read of queued work; unrelated HTTP listeners see no token.
    const proof = await fetchBounded(endpoint, { cache: 'no-store', headers: { ...versionHeaders(), authorization: `Bearer ${credential}` } }, HELLO_TIMEOUT_MS);
    if (!proof.ok) return null;
    const owned = await proof.json();
    return token === credential && connectionEpoch === intent && !disconnected && identifies(owned) &&
      owned.bridge === body.bridge && owned.version === body.version ? owned : null;
  } catch {
    return null;
  }
}

/**
 * Which build of this extension is running, as written by scripts/write-extension-stamp.mjs.
 *
 * The manifest version cannot answer that: Chrome keeps a service worker alive across a folder
 * change, so a replaced extension reports the new version and runs the old code. The stamp is
 * written once per packaged build over every file the browser loads, so reading it here is one
 * fetch. A checkout that was never packaged has no stamp and sends no header.
 */
let workerStampValue = '';
let browserId = '';
const workerStampReady = (async () => {
  try {
    const stamped = await (await fetch(chrome.runtime.getURL('build-stamp.txt'))).text();
    if (/^[0-9a-f]{12}$/.test(stamped.trim())) workerStampValue = stamped.trim();
  } catch {
    // No stamp: the app simply cannot compare builds, as before there was one.
  }
})();

/** Lets the app say plainly when the two halves are out of step. */
function versionHeaders() {
  let version = '0';
  try {
    version = chrome.runtime.getManifest().version;
  } catch {
    // Not worth failing a request over.
  }
  return {
    'x-extension-version': version,
    'x-extension-protocol': String(BRIDGE_PROTOCOL),
    ...(browserPlatform ? { 'x-extension-platform': browserPlatform } : {}),
    ...(workerStampValue ? { 'x-extension-build': workerStampValue } : {}),
    ...(browserId ? { 'x-extension-browser': browserId } : {}),
    // The app tells the person's own browser apart from the CoS browser's copy of this extension.
    'x-extension-host': globalThis.__cosBrowserWorker ? 'cos' : 'browser',
    // Firefox updates its add-on itself; the app neither offers its folder nor asks for a reload.
    ...(typeof chrome.runtime.getBrowserInfo === 'function' ? { 'x-extension-engine': 'gecko' } : {})
  };
}

/**
 * Finds the app, preferring the port that worked last time.
 *
 * A recent confirmation is believed rather than re-checked. The alternative was a
 * `/hello` in front of every authenticated request, which doubled the traffic of a poll
 * that already runs every two seconds in every open tab. Nothing is lost by it: a request
 * to a port the app has left fails, and a failure re-checks immediately.
 */
/** One unforced discovery at a time: requests arriving together share its answer. */
let discoveryFlight = null;
function discover(force = false) {
  if (force) return discoverNow(true);
  discoveryFlight ??= discoverNow(false).finally(() => { discoveryFlight = null; });
  return discoveryFlight;
}

async function discoverNow(force) {
  await load();
  const credential = token, intent = connectionEpoch, boundPort = port;
  const current = () => token === credential && connectionEpoch === intent;
  let incompatible = null;
  const inspected = new Set();
  const compatible = body => body.compatible !== false && body.bridge === BRIDGE_PROTOCOL;
  // Missing evidence is accepted only for the same legacy endpoint this browser
  // already retained. Protocol compatibility alone cannot choose another install.
  const owner = (candidate, body) => !credential || body.credentialMatches === true ||
    candidate === boundPort && body.credentialMatches === undefined;
  const accept = async (candidate, body) => {
    if (!current()) return null;
    if (body.disconnected === true) await latchAppDisconnect();
    const portChanged = port !== candidate;
    port = candidate;
    portCheckedAt = Date.now();
    portCompatible = compatible(body);
    appVersion = typeof body.version === 'string' ? body.version : null;
    appProtocol = Number.isFinite(Number(body.bridge)) ? Number(body.bridge) : null;
    // Revalidating the same endpoint changes only in-memory freshness. A
    // redundant browser storage write must not hold every authenticated call.
    if (portChanged) await persist();
    return { port, paired: body.paired === true, compatible: portCompatible, version: appVersion, bridge: appProtocol };
  };
  if (port !== null && !force) {
    if (Date.now() - portCheckedAt < PORT_TRUST_MS && portCompatible !== false) return { port, paired: token !== null, compatible: true, version: appVersion, bridge: appProtocol };
    inspected.add(port);
    const body = await hello(port);
    if (!current()) return null;
    if (body) {
      if (body.credentialMatches === true || compatible(body) && owner(port, body)) return accept(port, body);
      if (!compatible(body)) incompatible = { candidate: port, body };
    }
  }
  for (const candidate of PORTS) {
    if (inspected.has(candidate)) continue;
    const body = await hello(candidate);
    if (!current()) return null;
    if (body) {
      if (body.credentialMatches === true || compatible(body) && owner(candidate, body)) return accept(candidate, body);
      if (!compatible(body)) incompatible ??= { candidate, body };
    }
  }
  // A retained port or an earlier listener may belong to another installed lane.
  // Keep mismatch diagnostics only after checking for a compatible native app;
  // an incompatible neighbour cannot pin discovery or revoke this connection.
  if (incompatible) {
    if (owner(incompatible.candidate, incompatible.body)) return accept(incompatible.candidate, incompatible.body);
    // An unrelated listener may explain a protocol mismatch but never replaces
    // the retained endpoint, clears Disconnect, or earns automatic pairing.
    portCheckedAt = 0; portCompatible = false;
    return { port: incompatible.candidate, paired: false, compatible: false,
      version: typeof incompatible.body.version === 'string' ? incompatible.body.version : null,
      bridge: Number.isFinite(Number(incompatible.body.bridge)) ? Number(incompatible.body.bridge) : null };
  }
  port = null;
  portCheckedAt = 0;
  portCompatible = null;
  appVersion = null;
  appProtocol = null;
  await persist();
  return null;
}

/** Forgets that the app was ever confirmed, so the next call really looks. */
function forgetPort() {
  portCheckedAt = 0;
  portCompatible = null;
}

/**
 * Mirrors an explicit app-side Disconnect into this browser's own durable latch.
 *
 * `false` from the app is deliberately not authoritative here: this browser may itself have
 * been disconnected from the popup, and merely observing an app that is willing to pair is
 * not user intent to reconnect. Only an explicit successful pair clears the local latch.
 */
async function latchAppDisconnect() {
  closeWakeSocket();
  void getBrowserController().then(controller => controller?.revoke()).catch(() => undefined);
  token = null;
  disconnected = true;
  await activeTabs?.revoke().catch(() => undefined);
  await persist();
}

/** One authenticated request. Returns { ok, status, data } and never throws. */
async function call(path, init = {}, retried = false) {
  await load();
  const found = await discover();
  if (!found) return { ok: false, status: 0, error: 'app_not_found' };
  if (found.compatible === false) return { ok: false, status: 426, error: 'incompatible_extension' };
  if (!token) {
    // Somebody disconnected this browser on purpose. Quietly getting a new token here is
    // how "Disconnect" came to mean "disconnect until the next poll".
    if (disconnected) return { ok: false, status: 401, error: 'disconnected' };
    // First use. Ask the app for a token instead of asking the user for one — see
    // provision() for why that is not a downgrade.
    const got = await provision();
    if (!got.ok) return { ok: false, status: 401, error: got.error || 'not_paired' };
  }
  const { timeoutMs = REQUEST_TIMEOUT_MS, ...rest } = init;
  try {
    const response = await fetchBounded(
      `http://127.0.0.1:${found.port}${path}`,
      {
        ...rest,
        cache: 'no-store',
        headers: {
          ...(init.body ? { 'content-type': 'application/json' } : {}),
          ...versionHeaders(),
          authorization: `Bearer ${token}`
        }
      },
      timeoutMs
    );
    const data = await response.json().catch(() => ({}));
    if (response.status === 401) {
      if (data && data.error === 'browser_disconnected') {
        await latchAppDisconnect();
        return { ok: false, status: 401, error: 'disconnected', data };
      }
      // Our token no longer matches the app's — it was reset, or the app's storage was
      // rebuilt. Drop ours and provision a new one once, rather than retrying forever
      // with a credential that will never work again or making the user do it by hand.
      token = null;
      await persist();
      if (retried) return { ok: false, status: 401, error: 'not_paired' };
      return call(path, init, true);
    }
    // Any authenticated HTTP success proves the bridge is back. Reattach its wake
    // channel here, rather than making queued work wait for the 30-second alarm
    // to reach maintain(). The server sends current work immediately on auth.
    if (response.ok) {
      try { connectWakeSocket(); } catch { /* Wake availability cannot invalidate an HTTP delivery receipt. */ }
    }
    return { ok: response.ok, status: response.status, data };
  } catch (err) {
    const detail = String(err && err.message ? err.message : err);
    // A deadline disproves nothing about where the app is. It answered on this port, and the
    // request simply outlived the wait — so keep the port, and say so in a way the caller can
    // act on. Dropping it here made every slow answer cost a rediscovery as well.
    if (detail === TIMED_OUT) return { ok: false, status: 0, error: detail, retryable: true };
    // Anything else never reached anything, so the belief that the app is on this port is
    // exactly what has just been disproved. Next call looks properly.
    forgetPort();
    return { ok: false, status: 0, error: detail };
  }
}

/**
 * Gets this browser a bearer token, with nothing for the user to type.
 *
 * There used to be a six-digit code shown in the app and entered in the extension popup.
 * It bought nothing: the only callers that can reach the app at all are already on this
 * machine's loopback interface — the app refuses any web origin outright — so the code
 * was asking the user to prove something the network had already proved. What it did cost
 * was the first-run path, which failed until somebody found the popup.
 *
 * The token itself stays: it is what keeps a second local program from driving the bridge
 * by accident, and it is why the marker in a chat URL is harmless on its own.
 */
function provision(reconnect = false) {
  // Singleflight. Everything that wants a token waits on the same request. Current
  // apps honor automatic reuse across browser profiles; older apps rotate on every
  // /pair, so concurrent requests there would immediately revoke one another.
  // A pairing from an *older* connection intent is deliberately not shared: Disconnect may
  // have happened while it was in flight, and a later explicit Connect must be able to mint
  // under the new intent without waiting for/accepting that stale result.
  const intent = connectionEpoch;
  if (pairing && pairingEpoch === intent && pairingReconnect === reconnect) return pairing;
  const work = pairOnce(intent, reconnect).then((result) => {
    pairingError = result && result.ok
      ? null
      : {
          error: result && result.error ? String(result.error) : 'pair_failed',
          message: result && result.message ? String(result.message) : ''
        };
    return result;
  });
  const tracked = work.finally(() => {
    if (pairing === tracked) {
      pairing = null;
      pairingEpoch = -1;
      pairingReconnect = false;
    }
  });
  pairing = tracked;
  pairingEpoch = intent;
  pairingReconnect = reconnect;
  return tracked;
}

async function pairOnce(intent = connectionEpoch, reconnect = false) {
  const found = await discover(true);
  if (!found) return { ok: false, error: 'app_not_found' };
  if (found.compatible === false) return { ok: false, error: 'incompatible_extension' };
  try {
    const response = await fetchBounded(`http://127.0.0.1:${found.port}/pair`, {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/json', ...versionHeaders() },
      body: JSON.stringify(reconnect ? { reconnect: true } : { reuse: true })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || typeof data.token !== 'string') {
      if (data && data.error === 'browser_disconnected') {
        await latchAppDisconnect();
        return { ok: false, error: 'disconnected', message: data.message };
      }
      return { ok: false, error: data.error || `HTTP ${response.status}`, message: data.message };
    }
    // The response belongs to the connection state that launched it. A newer Disconnect is
    // authoritative and must not be undone just because the network answered out of order.
    if (intent !== connectionEpoch) return { ok: false, error: 'disconnected' };
    token = data.token;
    // Connecting is the counterpart of disconnecting, and the only thing that clears it.
    disconnected = false;
    await persist();
    scheduleRetry();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
}

// -------------------------------------------------------------------- commands

/**
 * Fetches the one command a marked page was opened for.
 *
 * Redeeming by id is what replaced the single global "pending bootstrap" slot. That slot
 * was consumed by whichever fresh tab asked first, so a tab that came up before the slot
 * was filled got nothing and never asked again, while a later unrelated tab could take a
 * bootstrap meant for something else. An id in the URL cannot be taken by the wrong page,
 * survives the tab being reloaded, and can be asked for as many times as it takes.
 *
 * The app answers 404 for a command that has been cancelled, superseded, or already
 * sent, so a stale marker types nothing.
 */
async function redeemCommand(id, client, conversationId = null, projectEntry = false, source = null) {
  await load();
  if (!id || settled.includes(id)) return { ok: true, command: null };
  const body = { id, client };
  if (source && ownsDocument(source)) {
    body.tab_id = source.tab;
    body.document_id = source.documentId;
  }
  if (projectEntry === true) body.projectEntry = true;
  if (typeof conversationId === 'string' && conversationId) body.conversationId = conversationId;
  const result = await call('/commands/redeem', { method: 'POST', body: JSON.stringify(body) });
  if (result.status === 404) return { ok: true, command: null, gone: true };
  // Another page already owns this command. Not an error to report: this page simply is not
  // the one the app is talking to, and it must type nothing.
  if (result.status === 409) return { ok: true, command: null, gone: true };
  if (!result.ok) return {
    ok: false,
    error: result.error || `HTTP ${result.status}`,
    // A same-document redeem is idempotent until destinationAttempt. Surface only transport,
    // throttling and server failures as retryable; ownership/validation replies stay terminal.
    retryable: result.status === 0 || result.status === 429 || result.status >= 500
  };
  const command = result.data && result.data.command ? result.data.command : null;
  // A tab the app opened runs its command before its first status reply. Without this install's
  // names it would take the plain "OneCode Core" for its own, which on a computer with a
  // suffix is the other computer's, and mention that Core in the bootstrap.
  return { ok: true, command, ...(command ? { identity: { connectorNames, connectorApps, ownCoreApp } } : {}) };
}

function commandAckPayload(id, status, error, conversationId, agent, client, turnId, detail, messageId) {
  return {
    id,
    status,
    error: error || undefined,
    ...(typeof detail === 'string' && detail.length <= 160 ? { detail } : {}),
    conversationId: conversationId || undefined,
    agent: agent || undefined,
    client: client || undefined,
    ...(typeof turnId === 'string' && turnId.length <= 256 ? { turnId } : {}),
    ...(typeof messageId === 'string' && /^[A-Za-z0-9:_-]{1,256}$/.test(messageId) ? { messageId } : {})
  };
}

/**
 * Retries command ACKs independently of command redemption or page lifetime.
 *
 * 404/409 are terminal ownership answers from the current bridge contract: the command no
 * longer exists or another document owns it, so replaying the same result can never apply it.
 * Transport failures, throttling, auth repair and 426 incompatibility remain queued. A later
 * compatible app/extension pair can therefore finish an ACK that was already durable here.
 */
async function drainCommandAcks(targetId = null) {
  await load();
  if (ackingCommands || commandAckOutbox.length === 0 || !token) {
    return { ok: true, pending: commandAckOutbox.length, queued: commandAckOutbox.length > 0 };
  }
  ackingCommands = true;
  let targetResult = null;
  let changed = false;
  try {
    for (const entry of [...commandAckOutbox]) {
      if (!entry || typeof entry.id !== 'string' || !entry.id) {
        commandAckOutbox = commandAckOutbox.filter((candidate) => candidate !== entry);
        changed = true;
        continue;
      }
      const inputReceipt = entry.kind === 'input';
      const withdrawn = inputReceipt && entry.withdrawnBeforeClick === true;
      const payload = inputReceipt ? { id: entry.id, owner: entry.owner, conversationId: entry.conversationId,
        ...(withdrawn ? { detail: entry.withdrawalDetail || 'send-withdrawn-before-click',
          ...(entry.withdrawalDetail === 'attachment-model-withdrawn-before-click' ? { error: 'Requested model or reasoning could not be confirmed' } : {}),
          ...(entry.draftCleared ? { draftCleared: true } : {}) }
          : { messageId: entry.messageId, ...(entry.attachmentReceipt ? { attachmentReceipt: entry.attachmentReceipt } : {}) }) } : commandAckPayload(
        entry.id,
        entry.status === 'failed' ? 'failed' : 'sent',
        entry.error,
        entry.conversationId,
        entry.agent,
        entry.client,
        entry.turnId,
        entry.detail,
        entry.messageId
      );
      const result = await call(withdrawn ? '/input/fail' : inputReceipt ? '/input/ack' : '/commands/ack', { method: 'POST', body: JSON.stringify(payload) });
      if (entry.id === targetId) targetResult = result;

      if (result.ok || result.status === 404 || result.status === 409) {
        if (!inputReceipt && result.ok && result.data?.outcome === 'terminal-failure' && payload.status === 'failed' && !payload.conversationId && entry.source) {
          await retireFailedCommandTab(entry);
        }
        commandAckOutbox = commandAckOutbox.filter((candidate) => candidate !== entry);
        changed = true;
        if (!inputReceipt && result.ok && result.data?.committed !== false && payload.status === 'sent' && !payload.agent) {
          // The app is authoritative. Settling before its ACK made a transient rejection
          // blacklist a valid superseding resume command for the rest of the browser session.
          settled = [...new Set([...settled, payload.id])].slice(-40);
        }
        continue;
      }

      // A normalized current payload should not get a permanent 4xx other than the ownership
      // answers above. Do not spin forever if the bridge explicitly rejects one, but preserve
      // the statuses that can become valid after auth/version/backoff recovery.
      if (result.status >= 400 && result.status < 500 && ![401, 408, 426, 429].includes(result.status)) {
        commandAckOutbox = commandAckOutbox.filter((candidate) => candidate !== entry);
        changed = true;
        continue;
      }
      scheduleRetry();
      break;
    }
    if (changed) await persistLive();
    if (commandAckOutbox.length > 0) scheduleRetry();
    else clearRetryIfIdle();
    if (targetResult) return { ...targetResult, pending: commandAckOutbox.length };
    return { ok: true, pending: commandAckOutbox.length, queued: commandAckOutbox.length > 0 };
  } finally {
    ackingCommands = false;
  }
}

async function ackCommand(id, status, error, conversationId, agent, client, source = null, turnId, detail, messageId) {
  await load();
  if (!id) return { ok: false, status: 400, error: 'bad_command_id' };
  const payload = commandAckPayload(id, status, error, conversationId, agent, client, turnId, detail, messageId);
  const queued = {
    ...payload,
    provisional: payload.conversationId ? null : tabKey(source),
    ...(status === 'failed' && !payload.conversationId && ownsDocument(source) ? { source: { tab: source.tab, documentId: source.documentId, navigationEpoch: source.navigationEpoch } } : {}),
    queuedAt: Date.now()
  };
  // One command has one terminal page result. Replace an earlier replay copy rather than
  // allowing duplicate storage entries to race each other after a worker restart.
  const retained = commandAckOutbox.filter((entry) => entry && (entry.kind === 'input' || entry.id !== id));
  if (retained.length >= 200) return { ok: false, error: 'receipt_journal_full' };
  commandAckOutbox = [...retained, queued];
  // Durability is established before any network attempt. If storage itself fails the message
  // handler rejects and the page is told truthfully that this worker did not take custody.
  await persistLive();
  scheduleRetry();
  return drainCommandAcks(id);
}

/** Terminal failure owns this exact pre-send document, even though no conversation
 * was created. Reuse the ACK journal's durable custody and ordinary close proof. */
async function retireFailedCommandTab(entry) {
  const source = entry.source;
  if (!ownsDocument(source)) return;
  try {
    const tab = await chrome.tabs.get(source.tab);
    if (!tab || tab.pinned || tab.pendingUrl || !ownsDocument(source)) return;
    // The only chat a failed command's tab may show is the source the app opened to follow its
    // Project link (?clf=<id>&clf_project=1); a failed Project entry left that tab open every time.
    const conversation = conversationFromUrl(tab.url) || null;
    const marked = new URL(tab.url);
    if (conversation && !(marked.searchParams.get('clf') === entry.id && marked.searchParams.get('clf_project') === '1')) return;
    const url = tab.url;
    const proof = await tabReply(source.tab, { type: 'clf-tab-close-check', conversationId: conversation,
      failedCommand: { id: entry.id, client: entry.client } }, { documentId: source.documentId });
    const latest = await chrome.tabs.get(source.tab);
    if (proof?.safe === true && proof.conversationId === conversation && proof.navigationEpoch === source.navigationEpoch &&
        latest && !latest.pinned && !latest.pendingUrl && latest.url === url && ownsDocument(source)) await chrome.tabs.remove(source.tab);
  } catch { /* A busy, edited, replaced or unreadable page stays open. */ }
}

/** A definite browser delivery outcome goes through the existing durable ACK journal.
 * Replays never read the current tab or send text: the captured owner and conversation
 * remain authoritative after navigation, MV3 suspension and browser/app restart. */
async function ackDesktopInput(id, owner, conversationId, messageId, {
  withdrawnBeforeClick = false, draftCleared = false, withdrawalDetail = null, attachmentReceipt = null
} = {}) {
  await load();
  if ((!conversationId && !(withdrawnBeforeClick && withdrawalDetail)) ||
      !withdrawnBeforeClick && (typeof messageId !== 'string' || !messageId || messageId.length > 256)) return { ok: false, error: 'missing_send_receipt' };
  // An older Companion can only offer this as an ACK. An empty native ID is
  // explicitly rejected by the existing app receipt validator on rollback.
  const receiptMessageId = withdrawnBeforeClick ? '' : messageId;
  const previous = commandAckOutbox.find(entry => entry.kind === 'input' && entry.id === id);
  if (previous && (previous.owner !== owner || previous.conversationId !== conversationId || previous.messageId !== receiptMessageId ||
      Boolean(previous.withdrawnBeforeClick) !== withdrawnBeforeClick ||
      Boolean(previous.draftCleared) !== draftCleared || (previous.withdrawalDetail ?? null) !== withdrawalDetail ||
      JSON.stringify(previous.attachmentReceipt ?? null) !== JSON.stringify(attachmentReceipt)))
    return { ok: false, error: 'conflicting_send_receipt' };
  if (!previous) {
    if (commandAckOutbox.length >= 200) return { ok: false, error: 'receipt_journal_full' };
    commandAckOutbox.push({ kind: 'input', id, owner, conversationId, messageId: receiptMessageId, queuedAt: Date.now(),
      ...(withdrawnBeforeClick ? { withdrawnBeforeClick: true, ...(draftCleared ? { draftCleared: true } : {}) } : {}),
      ...(withdrawalDetail ? { withdrawalDetail } : {}),
      ...(attachmentReceipt ? { attachmentReceipt } : {}) });
  }
  await persistLive();
  scheduleRetry();
  const result = await drainCommandAcks(id);
  if (result.ok && result.data?.ok === false) return result;
  if (!result.ok && !commandAckOutbox.some(entry => entry.kind === 'input' && entry.id === id)) return result;
  // Custody, not a network response, is the page's completion boundary.
  return { ok: true, data: { ok: true }, queued: commandAckOutbox.some(entry => entry.kind === 'input' && entry.id === id) };
}

/**
 * Bounded app command identity, shared by every marker this worker handles.
 *
 * Inert on its own: a command id names a row in the app's queue and proves nothing. Redeeming
 * it still requires the pairing bearer token, which is why a marker may travel in a URL.
 */
function commandMarkerId(value) {
  const id = typeof value === 'string' ? value.trim() : '';
  return id && id.length <= 128 ? id : null;
}

/**
 * Requested ChatGPT model slug for a worker's fresh chat, or null for the account default.
 *
 * Same vocabulary the app enforces: anything shaped like a slug passes through to the open
 * URL, anything else is dropped here rather than typed into a URL. An unknown slug is
 * ChatGPT's to ignore — the chat then opens with the default.
 */
function commandModelSlug(value) {
  const model = typeof value === 'string' ? value.trim() : '';
  return model && /^[A-Za-z0-9._-]{1,80}$/.test(model) ? model : null;
}

/**
 * Requested reasoning level for a worker's fresh chat, or null to inherit.
 *
 * Canonical vocabulary; the app's broker is the authority and this mirrors its list.
 * Anything outside it is dropped here rather than typed into a URL. Forwarded
 * independently of model: a level never selects or changes the model.
 */
const COMMAND_REASONING_EFFORTS = ['pro', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

function commandReasoningEffort(value) {
  const effort = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return effort && COMMAND_REASONING_EFFORTS.includes(effort) ? effort : null;
}

function deferredRevivalId(value) {
  return commandMarkerId(value);
}

async function rememberDeferredRevival(idValue, conversationValue, openingSpent = false) {
  await load();
  const id = deferredRevivalId(idValue);
  const conversationId = cleanConversationId(conversationValue);
  if (!id || !conversationId) return false;
  const existing = deferredRevivals.find((entry) => entry?.id === id && cleanConversationId(entry.conversationId) === conversationId);
  if (existing) {
    if (openingSpent) existing.openingSpent = true;
    await persistLive();
    return true;
  }
  // There can only be one not-yet-redeemed wake for one existing conversation. Seeing a newer
  // marker for the same chat is app-side proof that an older extension-only recovery marker is
  // obsolete. Keeping both is worse than redundant: recoverDeferredRevivals() can put the old
  // marker into the exact document's pre-redeem wait and make the current wake bounce off `busy`.
  const retiredIds = deferredRevivals
    .filter((entry) => entry && entry.id !== id && cleanConversationId(entry.conversationId) === conversationId)
    .map((entry) => deferredRevivalId(entry.id))
    .filter(Boolean);
  for (const retiredId of retiredIds) {
    deferredRevivalOffers.delete(retiredId);
    await activeTabs?.set(`revival:${retiredId}`, []).catch(() => undefined);
  }
  deferredRevivals = [
    ...deferredRevivals.filter(
      (entry) =>
        entry &&
        entry.id !== id &&
        cleanConversationId(entry.conversationId) !== conversationId
    ),
    { id, conversationId, queuedAt: Date.now(), openingSpent }
  ].slice(-100);
  await persistLive();
  return true;
}

async function forgetDeferredRevival(idValue) {
  await load();
  const id = deferredRevivalId(idValue);
  if (!id) return false;
  const before = deferredRevivals.length;
  deferredRevivals = deferredRevivals.filter((entry) => entry && entry.id !== id);
  deferredRevivalOffers.delete(id);
  await activeTabs?.set(`revival:${id}`, []).catch(() => undefined);
  if (deferredRevivals.length !== before) await persistLive();
  return deferredRevivals.length !== before;
}

/**
 * A stable key for the tab an observation came from.
 *
 * The tab id, not the page: it survives a reload, which is exactly the window where an
 * un-bound observation would otherwise be lost. Falls back to a per-worker constant if
 * Chrome does not name the sender, which only costs precision when several fresh chats
 * are opened at once and never misfiles anything that already has a conversation id.
 */
function tabKey(source) {
  return source && Number.isInteger(source.tab) && source.documentId
    ? `tab-${source.tab}:${source.documentId}`
    : 'tab-unknown';
}

function reloadProvisionalKey(tab) {
  return Number.isInteger(tab) ? `reload-tab-${tab}` : null;
}

async function carryFreshReloadProvisional(tab, documentId) {
  if (!Number.isInteger(tab) || !documentId) return 0;
  const from = `tab-${tab}:${documentId}`;
  const to = reloadProvisionalKey(tab);
  if (!to) return 0;
  let moved = 0;
  for (const entry of journal) {
    if (!entry || entry.conversationId || entry.provisional !== from) continue;
    entry.provisional = to;
    sizeCache.delete(entry);
    moved++;
  }
  let ackMoved = 0;
  for (const entry of commandAckOutbox) {
    if (!entry || entry.conversationId || entry.provisional !== from) continue;
    entry.provisional = to;
    ackMoved++;
  }
  if (moved > 0) await persistJournal();
  if (ackMoved > 0) await persistLive();
  return moved + ackMoved;
}

async function adoptFreshReloadProvisional(tab, documentId) {
  if (!Number.isInteger(tab) || !documentId) return 0;
  const from = reloadProvisionalKey(tab);
  if (!from) return 0;
  const to = `tab-${tab}:${documentId}`;
  let moved = 0;
  for (const entry of journal) {
    if (!entry || entry.conversationId || entry.provisional !== from) continue;
    entry.provisional = to;
    sizeCache.delete(entry);
    moved++;
  }
  let ackMoved = 0;
  for (const entry of commandAckOutbox) {
    if (!entry || entry.conversationId || entry.provisional !== from) continue;
    entry.provisional = to;
    ackMoved++;
  }
  if (moved > 0) await persistJournal();
  if (ackMoved > 0) await persistLive();
  return moved + ackMoved;
}

function tabId(sender) {
  return sender && sender.tab && typeof sender.tab.id === 'number' ? sender.tab.id : null;
}

function senderDocument(sender) {
  if (!sender || (sender.frameId !== undefined && sender.frameId !== 0)) return null;
  return typeof sender.documentId === 'string' && sender.documentId.length > 0 ? sender.documentId : null;
}

function messageEpoch(message) {
  const value = Number(message && message.navigationEpoch);
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/**
 * Whether a terminal lease was a wrong prediction about a document that is still running.
 *
 * `markTerminal` is speculative by construction: it fires from `chrome.tabs.onUpdated`
 * the moment Chrome says a navigation is *starting*, and stamps whichever document the tab
 * currently holds. The design then assumed a replacement document would always arrive and
 * clear the stamp. When one does not — an aborted navigation, a redirect that reports a
 * second `loading` after the replacement has already registered, a soft route change, a
 * prerender that never commits — the stamp lands on the tab's own live document, and from
 * then on `authorizeDocument` answers `tab_closed` to every message it sends while
 * `registerDocument` answers `tab_closed` to its attempt to re-register. Nothing in the
 * browser could clear it, so the tab kept reading ChatGPT perfectly and delivered none of
 * it until the user happened to reload. That is the 2026-08-21 blackout: a live tab whose
 * request-id evidence never reached the app, so `agents action=spawn` was refused with
 * UNIDENTIFIED_CALLER while the popup showed the request id it had already read.
 *
 * A message arriving here is itself the disproof. Chrome does not deliver `runtime.sendMessage`
 * from a document that no longer exists, so an inbound message from the tab's *current*
 * document means that document is alive; a tab that really went away fails `tabs.get`, and a
 * document that really was replaced is barred by `retiredDocuments`, which this never touches.
 * Only the speculative half of the lease is given up.
 */
async function terminalPredictionWrong(id, key, documentId) {
  if (!Object.prototype.hasOwnProperty.call(terminalDocuments, key)) return false;
  if (typeof tabDocuments[key] !== 'string' || tabDocuments[key] !== documentId) return false;
  let tab = null;
  try {
    tab = await chrome.tabs.get(id);
  } catch {
    return false;
  }
  if (!tab || !isChatGptUrl(tab.url)) return false;
  // A document can still send extension IPC during the overlap between navigation starting
  // and Chrome replacing that document. In that window tabs.get() may already describe the
  // destination ChatGPT URL, so the message proves only that the old document is *dying*, not
  // that the loading event was a false terminal prediction. Reopen the lease only after
  // Chrome itself says the tab is settled and has no destination still pending.
  if (tab.status === 'loading') return false;
  if (typeof tab.pendingUrl === 'string' && tab.pendingUrl !== '') return false;
  return true;
}

/**
 * Establishes one current browser document per tab from Chrome's MessageSender authority.
 *
 * A body field would be page-controlled and is not accepted. A different document can take
 * over a live tab (reload/update) and retires the old id permanently. A terminal lease still
 * rejects delayed IPC from a dying document and a document that was actually superseded;
 * what it no longer does is outlive the live document it was wrongly stamped on — see
 * `terminalPredictionWrong`.
 */
async function authorizeDocument(sender, message) {
  await load();
  const id = tabId(sender);
  const documentId = senderDocument(sender);
  if (id === null || !documentId) return { ok: false, error: 'document_identity_missing' };
  const key = String(id);
  const retired = Array.isArray(retiredDocuments[key]) ? retiredDocuments[key] : [];
  if (retired.includes(documentId)) return { ok: false, error: 'stale_document' };
  const current = typeof tabDocuments[key] === 'string' ? tabDocuments[key] : null;
  const requestedEpoch = messageEpoch(message);
  const currentEpoch = Number.isSafeInteger(tabEpochs[key]) ? tabEpochs[key] : 0;
  let terminal = Object.prototype.hasOwnProperty.call(terminalDocuments, key);
  if (terminal && (await terminalPredictionWrong(id, key, documentId))) {
    delete terminalDocuments[key];
    terminal = false;
    await persistLive();
  }
  if (terminal) {
    return { ok: false, error: !current || current === documentId ? 'tab_closed' : 'document_unregistered' };
  }
  if (current === documentId && !terminal) {
    if (requestedEpoch < currentEpoch) return { ok: false, error: 'stale_navigation' };
    if (requestedEpoch > currentEpoch) {
      tabEpochs[key] = requestedEpoch;
      await persistLive();
    }
    return { ok: true, tab: id, documentId, navigationEpoch: requestedEpoch };
  }
  if (current && current !== documentId) {
    retiredDocuments[key] = [...new Set([...retired, current])].slice(-8);
  }
  tabDocuments[key] = documentId;
  tabEpochs[key] = requestedEpoch;
  delete terminalDocuments[key];
  const opening = discardProtectedTabs[key];
  if (opening && opening !== true && !opening.documentId) opening.documentId = documentId;
  await persistLive();
  return { ok: true, tab: id, documentId, navigationEpoch: requestedEpoch };
}

async function registerDocument(sender, message) {
  await load();
  const id = tabId(sender);
  const documentId = senderDocument(sender);
  if (id === null || !documentId) return { ok: false, error: 'document_identity_missing' };
  const key = String(id);
  const retired = Array.isArray(retiredDocuments[key]) ? retiredDocuments[key] : [];
  if (retired.includes(documentId)) return { ok: false, error: 'stale_document' };
  const current = typeof tabDocuments[key] === 'string' ? tabDocuments[key] : null;
  const requestedEpoch = messageEpoch(message);
  const terminal = Object.prototype.hasOwnProperty.call(terminalDocuments, key);
  // Same rule as authorizeDocument, and it matters more here: this is the one message type
  // that bypasses authorization, so it is the only way a live document that was wrongly
  // retired can ever come back. Refusing it on the lease alone is what made the blackout
  // permanent — content.js re-sends `register_document` on every failure and simply got the
  // same `tab_closed` forever.
  if (terminal && current === documentId && !(await terminalPredictionWrong(id, key, documentId))) {
    return { ok: false, error: 'tab_closed' };
  }
  if (current && current !== documentId) await adoptFreshReloadProvisional(id, documentId);
  if (current && current !== documentId) retiredDocuments[key] = [...new Set([...retired, current])].slice(-8);
  tabDocuments[key] = documentId;
  tabEpochs[key] = requestedEpoch;
  delete terminalDocuments[key];
  const opening = discardProtectedTabs[key];
  if (opening && opening !== true && !opening.documentId) opening.documentId = documentId;
  await persistLive();
  return { ok: true, tab: id, documentId, navigationEpoch: requestedEpoch };
}

function ownsDocument(source) {
  if (!source || !Number.isInteger(source.tab) || !source.documentId) return false;
  const key = String(source.tab);
  return (
    tabDocuments[key] === source.documentId &&
    (!Number.isSafeInteger(source.navigationEpoch) || tabEpochs[key] === source.navigationEpoch) &&
    !Object.prototype.hasOwnProperty.call(terminalDocuments, key) &&
    !(Array.isArray(retiredDocuments[key]) && retiredDocuments[key].includes(source.documentId))
  );
}

async function markTerminal(id) {
  await load();
  const key = String(id);
  const documentId = typeof tabDocuments[key] === 'string' ? tabDocuments[key] : null;
  terminalDocuments[key] = documentId;
  // Do not purge provisional fresh-chat observations here. A full ChatGPT reload is a document
  // boundary too, and onUpdated deliberately calls markTerminal() before it knows whether the
  // replacement document is the same chat. releaseTab() owns the destructive purge because it
  // runs only after the tab actually closes or concretely leaves ChatGPT.
  await persistLive();
  return documentId;
}

function cleanConversationId(value) {
  const id = typeof value === 'string' ? value.trim() : '';
  if (/^claude:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return id.toLowerCase();
  return /^[0-9a-f-]{8,64}$/i.test(id) ? id.toLowerCase() : null;
}
function validClaudeQuestionId(conversationId, messageId) {
  if (typeof conversationId !== 'string' || providerForConversation(conversationId, 'gemini') !== 'claude' || typeof messageId !== 'string') return false;
  const prefix = `${conversationId}:user:`;
  return messageId.startsWith(prefix) && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(messageId.slice(prefix.length));
}

/**
 * The mode a goal was written under, as a body fragment or nothing at all.
 *
 * Two words are legal and everything else is silently absent rather than passed on, because
 * the app pins whatever arrives here as a durable per-chat switch. Absent is a real answer:
 * it means "this page named no mode", which leaves the standing switch deciding exactly as
 * it did before the two buttons existed.
 */
function goalMode(message) {
  const mode = message && typeof message.mode === 'string' ? message.mode : '';
  return mode === 'goal' || mode === 'loop' ? { mode } : {};
}

/** Records a tab's current conversation without writing storage on every poll. */
async function noteTabConversation(source, value) {
  const id = source && Number.isInteger(source.tab) ? source.tab : null;
  const conversationId = cleanConversationId(value);
  if (id === null || !conversationId) return false;
  if (!ownsDocument(source)) return false;
  const key = String(id);
  if (tabConversations[key] === conversationId) return false;
  const previous = cleanConversationId(tabConversations[key]);
  tabConversations[key] = conversationId;
  await persistLive();
  scheduleRetry();
  if (!ownsDocument(source)) return false;
  // A same-tab full navigation is not a close until the replacement document proves it is
  // a different conversation. This keeps ordinary reloads alive while still retiring A
  // when the new document eventually binds B.
  if (previous && previous !== conversationId && !conversationStillOpen(previous)) {
    await drain();
    await enqueueClose(previous);
    await drainCloses();
  }
  return true;
}

/**
 * Asks the app whether one of the chats this browser is holding needs putting back together.
 *
 * The app can prove that a chat's local tool calls have stopped being attributable to it —
 * usually that document's own reporting died mid-turn — but it cannot do anything about it:
 * the page it would instruct is the page that stopped listening, and opening the url would
 * make a second tab of a chat that is still on screen. This worker can, because the tab
 * registry here is the authority on which tab that chat is in, so the app hands out the
 * conversation id and nothing else and this decides whether there is a tab to reload.
 *
 * A match reloads, and never more than one tab of a chat exists afterwards: several copies are
 * resolved to the one this registry binds, not left alone. None opens the exact conversation.
 * The scan
 * happens immediately before the action; the content-script registry alone is too stale to
 * prevent duplicates. Only a browser action that actually happened is reported, because only
 * that is worth placing behind the app's per-chat cooldown.
 */
let backgroundWindowFlight = null;
let backgroundWindowBounds = { width: 800, height: 600 };
/** Rendering requires the browser's actual installed debugger permission. */
async function managedBackgroundCanRender() {
  if (!globalThis.chrome?.debugger?.attach || typeof chrome.permissions?.contains !== 'function') return false;
  // This is an observation, not a native mutation. An unavailable permission
  // read cannot hold the shared input scan or supply rendering authority.
  return await browserReply(() => chrome.permissions.contains({ permissions: ['debugger'] }), 1000) === true;
}
async function setManagedWindowState(id, current = () => true) {
  if (!Number.isInteger(id) || !current()) return false;
  // Read the existing window owner again: restoring an already-normal native
  // window is unnecessary presentation work, and a stale id owns no mutation.
  const window = await storedBackgroundWindow().catch(() => null);
  if (!current() || window?.id !== id || window.type !== 'normal' || window.incognito === true) return false;
  if (window.state === 'normal') return true;
  await chrome.windows.update(id, { state: 'normal', focused: false });
  return current();
}
/**
 * Where background tabs go (#128): the app's own unfocused window, or a collapsed tab group in the
 * user's last-focused window. The app publishes it in `/status`; it is kept in local storage so a
 * wake that arrives before this worker's first status pass already places tabs the chosen way.
 * Anything but 'group', including an app that does not send it, means the window.
 */
let backgroundPlacement = 'window';
function setBackgroundPlacement(value) {
  const next = value === 'group' ? 'group' : 'window';
  const changed = next !== backgroundPlacement;
  backgroundPlacement = next;
  return changed;
}
async function rememberBackgroundPlacement(value) {
  if (!setBackgroundPlacement(value)) return;
  try { await chrome.storage.local.set({ backgroundPlacement }); } catch { /* Kept in memory for this worker. */ }
}
/** Group mode needs the setting and the browser's tab-group API; anything else uses the window. */
function groupsAvailable() {
  return backgroundPlacement === 'group' && typeof chrome.tabs?.group === 'function' &&
    typeof chrome.tabGroups?.get === 'function' && typeof chrome.tabGroups?.update === 'function' &&
    typeof chrome.tabGroups?.query === 'function' && typeof chrome.windows?.getLastFocused === 'function' &&
    typeof chrome.windows?.getAll === 'function';
}
/** One serialized owner for background tab placement. */
function inBackgroundWindow(work) {
  const flight = (backgroundWindowFlight || Promise.resolve()).catch(() => undefined).then(work);
  backgroundWindowFlight = flight;
  return flight.finally(() => { if (backgroundWindowFlight === flight) backgroundWindowFlight = null; });
}
/** Only tabs OneCode placed there can keep a window under automatic management. */
async function rememberBackgroundWindow(id, tabIds) {
  if (Number.isInteger(id) && tabIds.every(Number.isInteger))
    await chrome.storage.session.set({ chatBackgroundWindow: { id, tabIds } });
}
async function storedBackgroundWindow() {
  const { chatBackgroundWindow: receipt } = await chrome.storage.session.get('chatBackgroundWindow');
  if (!Number.isInteger(receipt?.id) || !Array.isArray(receipt.tabIds)) return null;
  const window = await chrome.windows.get(receipt.id, { populate: true }).catch(() => null);
  if (window?.type !== 'normal' || window.incognito || !window.tabs?.length) return null;
  const admitted = new Set(receipt.tabIds);
  return window.tabs.every(tab => admitted.has(tab.id) && !tab.pinned && isChatGptUrl(tab.pendingUrl || tab.url)) ? window : null;
}
async function managedWindowHasTab(tab) {
  const window = await storedBackgroundWindow().catch(() => null);
  return !!window && window.id === tab.windowId && window.tabs.some(member => member.id === tab.id);
}
/**
 * The app's tab group in tab-group mode (#128). Like the window, its id is kept in session storage
 * and mirrored to local storage, because every self-update reloads this worker. A mirrored id is
 * only trusted while the group still carries the app's title: group ids are per browser session,
 * onStartup drops the mirror, and a group the user renamed is theirs now.
 */
const BACKGROUND_GROUP_TITLE = 'OneCode';
const BACKGROUND_GROUP_MIRROR = 'chatBackgroundGroupMirror';
async function rememberBackgroundGroup(id) {
  await chrome.storage.session.set({ chatBackgroundGroup: id });
  await chrome.storage.local.set({ [BACKGROUND_GROUP_MIRROR]: id });
}
async function forgetBackgroundGroup() {
  await chrome.storage.session.remove('chatBackgroundGroup');
  await chrome.storage.local.remove(BACKGROUND_GROUP_MIRROR);
}
async function storedBackgroundGroup() {
  const { chatBackgroundGroup: current } = await chrome.storage.session.get('chatBackgroundGroup');
  const id = Number.isInteger(current) ? current : (await chrome.storage.local.get(BACKGROUND_GROUP_MIRROR))[BACKGROUND_GROUP_MIRROR];
  if (!Number.isInteger(id)) return null;
  try {
    const group = await chrome.tabGroups.get(id);
    if (!Number.isInteger(group?.windowId)) throw new Error('group_without_window');
    if (!Number.isInteger(current)) {
      if (group.title !== BACKGROUND_GROUP_TITLE) { await chrome.storage.local.remove(BACKGROUND_GROUP_MIRROR); return null; }
      await chrome.storage.session.set({ chatBackgroundGroup: id });
    }
    return group;
  } catch { await forgetBackgroundGroup(); return null; }
}
/**
 * Where a new group goes: the user's last-focused normal window, never the app's own background
 * window and never an incognito one. Chrome can name the app's own window as last-focused
 * (measured on macOS), so the fallback is the eligible window whose tab was used most recently,
 * then the lowest id; with none, window mode.
 */
async function groupTargetWindow() {
  const excluded = (await storedBackgroundWindow())?.id;
  const eligible = window => Number.isInteger(window?.id) && window.type === 'normal' && window.incognito !== true && window.id !== excluded;
  try {
    const last = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
    if (eligible(last)) return last.id;
  } catch { /* No focused window yet; fall through to any eligible one. */ }
  const all = await chrome.windows.getAll({ windowTypes: ['normal'] }).catch(() => []);
  const candidates = (Array.isArray(all) ? all : []).filter(eligible);
  if (!candidates.length) return null;
  const tabs = await chrome.tabs.query({}).catch(() => []);
  const used = id => Math.max(0, ...(Array.isArray(tabs) ? tabs : [])
    .filter(tab => tab.windowId === id && Number.isFinite(tab.lastAccessed)).map(tab => tab.lastAccessed));
  const [first] = candidates.sort((a, b) => used(b.id) - used(a.id) || a.id - b.id);
  return first.id;
}
/**
 * One inactive tab in the app's group, creating the group collapsed the first time. Only a group
 * made here is collapsed: collapsing one that holds the window's active tab would switch the
 * user's tab. Null hands the tab to window mode before anything was created.
 */
async function createGroupedTab(url) {
  let group = await storedBackgroundGroup();
  const windowId = group ? group.windowId : await groupTargetWindow();
  if (!Number.isInteger(windowId)) return null;
  const members = group ? await chrome.tabs.query({ groupId: group.id }).catch(() => []) : [];
  const indexes = (Array.isArray(members) ? members : []).filter(tab => tab.windowId === windowId && Number.isInteger(tab.index)).map(tab => tab.index);
  const tab = await chrome.tabs.create({ url, windowId, active: false, ...(indexes.length ? { index: Math.max(...indexes) + 1 } : {}) });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      if (group) {
        await chrome.tabs.group({ groupId: group.id, tabIds: [tab.id] });
        return { ...tab, windowId: group.windowId };
      }
      const created = await chrome.tabs.group({ tabIds: [tab.id], createProperties: { windowId: tab.windowId ?? windowId } });
      await rememberBackgroundGroup(created);
      const titled = await chrome.tabGroups.update(created, { title: BACKGROUND_GROUP_TITLE, color: 'grey', collapsed: await managedBackgroundCanRender() });
      return { ...tab, windowId: titled?.windowId ?? tab.windowId ?? windowId };
    } catch {
      // The group vanished or moved under us. Start one fresh in the tab's window, once.
      await forgetBackgroundGroup().catch(() => undefined);
      group = null;
    }
  }
  return moveToBackgroundWindow(tab);
}
/** Last resort for a tab grouping could not place: the app's own window, never the user's strip. */
async function moveToBackgroundWindow(tab) {
  const existing = await storedBackgroundWindow();
  if (existing) {
    await chrome.tabs.move(tab.id, { windowId: existing.id, index: -1 });
    await rememberBackgroundWindow(existing.id, [...existing.tabs.map(member => member.id), tab.id]);
    if (await setManagedWindowState(existing.id) && await managedWindowHasTab({ id: tab.id, windowId: existing.id }))
      await chrome.tabs.update(tab.id, { active: true });
    return { ...tab, windowId: existing.id };
  }
  const window = await chrome.windows.create({ tabId: tab.id, type: 'normal', state: 'normal', focused: false, ...backgroundWindowBounds });
  if (!Number.isInteger(window?.id)) throw new Error('background_window_not_ready');
  await rememberBackgroundWindow(window.id, [tab.id]);
  await setManagedWindowState(window.id);
  return { ...tab, windowId: window.id };
}
/** Re-find an explicitly enabled tab group. Window mode only uses its own placement receipts. */
async function reconcileBackgroundWindow(policy) {
  const grouped = groupsAvailable();
  if (!grouped) return true;
  const managed = new Set((Array.isArray(policy.managedConversations) ? policy.managedConversations : []).map(cleanConversationId).filter(Boolean));
  const inputIds = new Set((Array.isArray(policy.inputs) ? policy.inputs : []).map(input => input?.id).filter(id => typeof id === 'string'));
  const owns = tab => {
    if (managed.has(conversationForTab(tab))) return true;
    try {
      const url = new URL(tab.pendingUrl || tab.url || '');
      const provider = providerForUrl(url);
      if (!provider) return false;
      const inputId = url.searchParams.get('cos-input') || new URLSearchParams(url.hash.slice(1)).get('cos-input');
      // Catalog markers retain ownership across browser restart so the warm empty
      // document can be handed to the first authored input without another window.
      const catalogHelper = (provider === 'claude' ? /^\/new\/?$/.test(url.pathname) : provider === 'chatgpt' ? url.pathname === '/' : /^(?:\/u\/\d+)?\/app\/?$/.test(url.pathname)) &&
        /^[a-f0-9-]{36}$/i.test(url.searchParams.get('cos-model-catalog') || '');
      return (inputId && inputIds.has(inputId)) || catalogHelper;
    } catch { return false; }
  };
  // #128: group mode never moves tabs. Tabs the user dragged out stay out, and nothing is pulled
  // into or out of the user's own window; only the group itself is re-found.
  return inBackgroundWindow(() => adoptBackgroundGroup(owns));
}
/** Re-finds the app's group after an extension reload or a browser restart that restored it. */
async function adoptBackgroundGroup(owns) {
  if (await storedBackgroundGroup()) return true;
  let groups = [];
  try { groups = await chrome.tabGroups.query({ title: BACKGROUND_GROUP_TITLE }); } catch { return false; }
  const tabs = await chrome.tabs.query({});
  // Chrome matches the title as a pattern; only the exact title counts, and the oldest group wins.
  for (const group of (Array.isArray(groups) ? groups : []).filter(group => group?.title === BACKGROUND_GROUP_TITLE).sort((a, b) => a.id - b.id)) {
    const members = tabs.filter(tab => tab.groupId === group.id);
    // Any tab the app does not own makes it the user's group.
    if (!members.length || members.some(tab => tab.incognito === true || !owns(tab))) continue;
    const window = await chrome.windows.get(group.windowId).catch(() => null);
    if (window?.type !== 'normal' || window.incognito === true) continue;
    await rememberBackgroundGroup(group.id);
    return true;
  }
  return false;
}
/** Whether this tab sits in the app's own tab group, where Chrome pauses it once collapsed (#128). */
async function inAppGroup(tab) {
  if (!groupsAvailable() || !Number.isInteger(tab?.groupId) || tab.groupId < 0) return false;
  const group = await storedBackgroundGroup();
  return group?.id === tab.groupId && group.windowId === tab.windowId;
}
/** All new app tabs go through the same placement owner. */
async function createChatTab(url, background = false, reveal = false, sourceConversationId = null, sourceTabId = null, allowAccountHome = false) {
  url = await resolveProviderUrl(url, { sourceConversationId, sourceTabId, allowAccountHome });
  return inBackgroundWindow(async () => {
    if (background && groupsAvailable()) {
      // A grouped tab is always inactive: selecting it would switch the user's own window.
      const grouped = await createGroupedTab(url);
      if (grouped) return grouped;
    }
    return placeInManagedWindow(url, !background && reveal);
  });
}

/** Called under the window placement flight. Ordinary exact chat opens share their tab. */
async function placeInManagedWindow(url, reveal) {
  const existing = await storedBackgroundWindow();
  if (existing) {
    const destination = new URL(url);
    const conversation = !destination.search && !destination.hash ? conversationFromUrl(url) : null;
    let tab = conversation && existing.tabs.find(member => conversationForTab(member) === conversation &&
      (providerForUrl(url) !== 'gemini' || geminiRouting.sameAccount(member.pendingUrl || member.url, url)));
    if (!tab) {
      tab = await chrome.tabs.create({ url, windowId: existing.id, active: false });
      await rememberBackgroundWindow(existing.id, [...existing.tabs.map(member => member.id), tab.id]).catch(() => undefined);
    }
    if (await setManagedWindowState(existing.id) && await managedWindowHasTab(tab)) {
      if (!tab.active) await chrome.tabs.update(tab.id, { active: true });
      if (reveal && await managedWindowHasTab(tab)) await chrome.windows.update(existing.id, { focused: true });
    }
    return tab;
  }
  const window = await chrome.windows.create({ url, type: 'normal', state: 'normal', focused: reveal, ...backgroundWindowBounds });
  if (!Number.isInteger(window?.id) || !window.tabs?.[0]) throw new Error('background_window_not_ready');
  await rememberBackgroundWindow(window.id, [window.tabs[0].id]).catch(() => undefined);
  await setManagedWindowState(window.id);
  return window.tabs[0];
}

/** Adopt only the exact single-tab landing window launched by the paired app. */
async function establishStartupWindow(placeholder) {
  if (typeof placeholder !== 'string' || !Number.isInteger(port)) return;
  const prefix = `http://127.0.0.1:${port}/browser-window?launch=`;
  const nonce = placeholder.startsWith(prefix) ? placeholder.slice(prefix.length) : '';
  if (!/^[a-f0-9-]{36}$/i.test(nonce)) return;
  return inBackgroundWindow(async () => {
    const isLanding = tab => !tab.pinned && !tab.incognito && (tab.pendingUrl || tab.url) === placeholder;
    const matches = (await chrome.tabs.query({})).filter(isLanding);
    if (matches.length !== 1) return;
    const tab = matches[0];
    const singleLanding = async () => {
      const window = await chrome.windows.get(tab.windowId, { populate: true }).catch(() => null);
      return window?.type === 'normal' && !window.incognito && window.tabs?.length === 1 &&
        window.tabs[0].id === tab.id && isLanding(window.tabs[0]);
    };
    if (!await singleLanding()) return;
    const claim = await call('/browser-window/claim', { method: 'POST', body: JSON.stringify({ nonce }) });
    if (!claim.ok || !providerForUrl(claim.data?.url) || !await singleLanding()) return;
    if (await storedBackgroundWindow()) {
      await placeInManagedWindow(claim.data.url, claim.data.foreground === true);
      if (await singleLanding()) await chrome.tabs.remove(tab.id);
    } else {
      await rememberBackgroundWindow(tab.windowId, [tab.id]);
      await chrome.tabs.update(tab.id, { url: claim.data.url });
      if (await setManagedWindowState(tab.windowId) && claim.data.foreground === true && await managedWindowHasTab(tab))
        await chrome.windows.update(tab.windowId, { focused: true });
    }
  });
}

/**
 * Holds discard defence for an app-opened chat until its conversation binds and the app's
 * policy set takes over.
 *
 * A tab created for an input has no conversation yet, so the policy pass in maintainOnce
 * cannot see it; a background-window chat under memory pressure could otherwise be discarded
 * before its first Send. The maintenance pass owns release once the conversation exists.
 */
async function protectCreatedTab(tab, commandId = null) {
  if (!Number.isInteger(tab?.id)) return;
  // Keep the opening identity even if Chrome temporarily refuses the policy update.
  if (commandId) {
    discardProtectedTabs[String(tab.id)] = { commandId, at: Date.now(), conversationId: null, url: tab.pendingUrl || tab.url,
      ...(tabDocuments[String(tab.id)] ? { documentId: tabDocuments[String(tab.id)] } : {}) };
    await persistLive();
  }
  try {
    await chrome.tabs.update(tab.id, { autoDiscardable: false });
    if (!commandId) discardProtectedTabs[String(tab.id)] = true;
    await persistLive();
  } catch { /* The tab changed under creation; the next maintenance pass reconciles it. */ }
}

/** Bound waiting for a page; a missing reply never grants action or replay authority. */
async function browserReply(read, timeoutMs = 3000) {
  let timer;
  try {
    return await Promise.race([
      read(),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); })
    ]);
  } catch { return null; } finally { clearTimeout(timer); }
}

function tabReply(tabId, message, options, timeoutMs = 3000) {
  return browserReply(() => chrome.tabs.sendMessage(tabId, message, options), timeoutMs);
}

function inputReuseProbe(tabId, documentId) {
  return tabReply(tabId, { type: 'clf-input-reuse-state' }, { documentId });
}

function prepareDesktopInputReceipt(tabId, id, documentId, modelSurface) {
  // The content-side maximum is 13s: sidebar, New Chat, then the requested surface.
  // Timeout keeps `preparing` custody; it never authorizes another tab or Send.
  return tabReply(tabId, { type: 'clf-prepare-desktop-input', id,
    ...(['chat', 'work'].includes(modelSurface) ? { modelSurface } : {}) }, { documentId }, 15000);
}

/** An input's existing election/document can select its owned tab, never OS focus. */
async function renderElectedInput(id, source) {
  const current = () => ownsDocument(source) && inputOpenings[id]?.tab === source.tab;
  if (!current()) return false;
  const tab = await chrome.tabs.get(source.tab).catch(() => null);
  if (!current() || !tab || tab.pendingUrl || !isChatGptUrl(tab.url)) return false;
  if (!await prepareNativeWork(`input:${id}`, tab, current)) return false;
  const visibleTab = await chrome.tabs.get(source.tab).catch(() => null);
  return current() && visibleTab?.id === tab.id && !visibleTab.pendingUrl && visibleTab.url === tab.url;
}

const desktopInputOffers = new Map();
function offerDesktopInput(tabId, message) {
  // The reply is not a delivery receipt: the content script synchronously owns
  // one desktopInputBusy slot, then the app's durable browser claim and one-time
  // sendAuthorizedAt fence every later offer. Waiting here only starves repairs.
  if (desktopInputOffers.has(message.id)) return;
  const intent = connectionEpoch, epoch = tabEpochs[String(tabId)];
  let steerAcknowledged = false;
  const current = () => intent === connectionEpoch && Boolean(token) && !disconnected &&
    inputOpenings[message.id]?.tab === tabId && tabEpochs[String(tabId)] === epoch;
  const work = (async () => {
    // Extension reload can leave an exact live tab without a registered document.
    // Restore its observer now, rather than racing the 60s pickup deadline with
    // the 60s background sweep. Registration owns the next offer; no tab opens.
    const documentId = tabDocuments[String(tabId)];
    if (typeof documentId !== 'string') { await restoreChatgptTab(tabId, current); return; }
    const source = { tab: tabId, documentId, navigationEpoch: epoch };
    if (!ownsDocument(source)) { await restoreChatgptTab(tabId, current); return; }
    const ready = await renderElectedInput(message.id, source);
    if (!ready || !current() || !ownsDocument(source)) return;
    try {
      const result = await chrome.tabs.sendMessage(tabId, message, { documentId });
      steerAcknowledged = result?.ok === true && (message.steerNow === true || !!message.steerTurnId);
    }
    catch {
      // A lost isolated world is distinct from an absent provider page. The
      // existing restoration owner preserves a healthy/busy recorder and all
      // exclusive claim/Send receipts. A failed offer never authorizes replay.
      if (current()) await restoreChatgptTab(tabId, current);
    }
  })().catch(() => undefined).finally(() => {
    if (desktopInputOffers.get(message.id) === work) desktopInputOffers.delete(message.id);
    // The page has released its composer slot. An earlier wake from the ACK
    // can arrive before that release and find the next Steer still busy.
    if (steerAcknowledged && intent === connectionEpoch && !disconnected) void offerLiveSteers().catch(() => undefined);
  });
  desktopInputOffers.set(message.id, work);
}

/** A retained worker/continuation marker belongs to that opening's lifecycle,
 * even when its command has expired and its page currently looks empty. */
function desktopInputReuseCandidate(tab) {
  try {
    const url = new URL(tab?.pendingUrl || tab?.url || '');
    const hash = new URLSearchParams(url.hash.slice(1));
    return providerForUrl(url) !== null && !url.searchParams.has('clf') && !hash.has('clf') &&
      !url.searchParams.has('cos-input') && !hash.has('cos-input');
  } catch { return false; }
}

// A status snapshot taken before a live Steer election cannot retire that
// newer election. The next full snapshot can retire it normally.
let liveSteerElectionRevision = 0;
const liveSteerElections = new Map();
function desktopInputOffer(input, target) {
  return { type: 'clf-desktop-input', id: input.id, conversationId: target,
    ...(input.warmupRecovery ? { warmupRecovery: input.warmupRecovery } : {}),
    ...(!target && typeof input.project === 'string' && /^g-p-[0-9a-f]{32}$/.test(input.project) ? { project: input.project } : {}),
    ...(input.recovery ? { recovery: input.recovery } : {}),
    ...(input.silenceTurnId ? { silenceTurnId: input.silenceTurnId } : {}),
    ...(input.steerTurnId ? { steerTurnId: input.steerTurnId } : {}), ...(input.steerNow ? { steerNow: true } : {}),
    ...(input.directTurn ? { directTurn: input.directTurn } : {}), ...(input.lifetime ? { lifetime: input.lifetime } : {}) };
}
async function deliverDesktopInputs(inputs, background, reusableConversations = [], activeIds, existingTabs, snapshotRevision = liveSteerElectionRevision) {
  if (!Array.isArray(inputs)) return;
  // A stale app offer must not route an API/unknown transport through Gemini's
  // native fallback. Reject it before querying, electing, reusing or opening tabs.
  inputs = inputs.filter(input => input &&
    (input.chatProvider === undefined || ['gemini', 'chatgpt', 'claude'].includes(input.chatProvider)) &&
    (input.conversationId == null || !!cleanConversationId(input.conversationId)));
  // Only the app's complete outbox projection retires spent opening authority.
  if (Array.isArray(activeIds)) {
    const active = new Set(activeIds);
    const releases = [];
    for (const id of Object.keys(inputOpenings)) if (!active.has(id) && (liveSteerElections.get(id)?.revision ?? 0) <= snapshotRevision) {
      delete inputOpenings[id];
      liveSteerElections.delete(id);
      releases.push(activeTabs?.set(`input:${id}`, []).catch(() => undefined));
    }
    await Promise.all(releases);
    await persistLive();
  }
  if (!inputs.length) return;
  let tabs = existingTabs ?? await chrome.tabs.query({ url: CHATGPT_TAB_URLS });
  const elections = inputOpenings;
  const elect = async (id, record) => {
    elections[id] = record;
    await persistLive();
    // Reuse and normal offers acquire the exact tab's own rendering lease
    // before touching its editor. Election never waits for unrelated tabs.
  };
  const matchesInput = (input, tab) => {
    if (!input || !/^[a-f0-9-]{36}$/i.test(input.id)) return false;
    const target = cleanConversationId(input.conversationId);
    if (providerForUrl(tab.pendingUrl || tab.url) !== providerForConversation(target, input.chatProvider ?? selectedProvider)) return false;
    if (target) return conversationForTab(tab) === target;
    try {
      const url = new URL(tab.pendingUrl || tab.url || '');
      return url.searchParams.get('cos-input') === input.id || new URLSearchParams(url.hash.slice(1)).get('cos-input') === input.id;
    } catch { return false; }
  };
  for (const input of inputs.slice(0, 50)) {
    if (!input || !/^[a-f0-9-]{36}$/i.test(input.id)) continue;
    const target = cleanConversationId(input.conversationId);
    const marker = `cos-input=${encodeURIComponent(input.id)}`;
    const candidates = tabs.filter(tab => matchesInput(input, tab));
    const ownWindow = candidates.length > 1 ? await storedBackgroundWindow() : null;
    const placed = candidate => ownWindow?.tabs.some(tab => tab.id === candidate.id) === true;
    let tab = candidates.sort((a, b) => Number(placed(b)) - Number(placed(a)) || a.id - b.id)[0];
    let elected = elections[input.id];
    let recoveredReuse = null;
    // A fresh app offer can follow a session rebind or the user's actual return.
    // Transfer to an existing exact-chat document only. Opening authority stays
    // spent, and main still owns the exclusive claim and final Send permission.
    const returned = target && elected?.conversationId === target &&
      !candidates.some(candidate => candidate.id === elected.tab);
    if (target && elected && tab && (returned || (cleanConversationId(input.supersededConversationId) &&
        input.supersededConversationId !== target && elected.conversationId !== target))) {
      await elect(input.id, { tab: tab.id, stage: 'ready', conversationId: target });
      elected = elections[input.id];
    }
    const projectInput = !target && typeof input.project === 'string' && /^g-p-[0-9a-f]{32}$/.test(input.project) ? input.project : null;
    // An opening made for another Project (the person retried after the earlier one was gone)
    // is spent on that one; this Project gets its own tab.
    if (projectInput && elected && elected.project !== projectInput) {
      delete elections[input.id];
      await persistLive();
      elected = null;
    }
    if (!target && elected && elected.tab == null && candidates.length === 1 && tab) {
      const source = { tab: tab.id, documentId: tabDocuments[String(tab.id)], navigationEpoch: tabEpochs[String(tab.id)] };
      // A crash can follow Chrome creation but precede persistence of its tab id.
      // One exact marked document restores that spent election, never another opening.
      if (ownsDocument(source)) {
        await elect(input.id, { ...elected, tab: tab.id, stage: 'ready', conversationId: null });
        elected = elections[input.id];
      }
    }
    if (elected?.tab != null) tab = candidates.find(candidate => candidate.id === elected.tab);
    if (existingTabs && !tab) continue;
    // The tab opened on this linked Project's page for this new chat finished on ChatGPT's home,
    // its marker gone: ChatGPT sends a deleted or unavailable Project there (measured 2026-10-10).
    // Say so instead of leaving the message waiting with nothing on screen.
    if (projectInput && !tab && elected?.stage === 'ready' && elected.project === projectInput && Number.isInteger(elected.tab)) {
      const landed = tabs.find(row => row.id === elected.tab);
      let home = false;
      try { home = providerHomeDocument(landed?.url || '', 'chatgpt'); } catch {}
      if (landed && !landed.pendingUrl && landed.status === 'complete' && home) {
        await call('/project-create', { method: 'POST', body: JSON.stringify({ action: 'gone', inputId: input.id, chatgptId: projectInput }) });
        continue;
      }
    }
    // A prepare receipt can be lost after its exact document changes nothing. Do
    // not replay from elapsed time: only the still-elected, still-owned document
    // can prove that it is idle again and therefore no old preparation is live.
    if (!tab && !target && providerForConversation(target, input.chatProvider ?? selectedProvider) !== 'claude' &&
        elected?.stage === 'preparing' && Number.isInteger(elected.tab)) {
      const candidate = tabs.find(row => row.id === elected.tab);
      const reusable = new Set(reusableConversations);
      // A completed conversation registry entry can survive New Chat and an
      // extension reload. Only a concrete current/pending /c URL may protect a
      // different conversation here; an unmarked home must reach the exact
      // document/epoch/idle probe instead of deadlocking on stale metadata.
      const concreteConversation = conversationFromUrl(candidate?.url) || conversationFromUrl(candidate?.pendingUrl);
      if (candidate) {
        if (candidate.pinned || candidate.pendingUrl || !desktopInputReuseCandidate(candidate) || modelCatalogTarget?.tab === candidate.id ||
            (concreteConversation && !reusable.has(concreteConversation))) continue;
        const source = { tab: candidate.id, documentId: tabDocuments[String(candidate.id)], navigationEpoch: tabEpochs[String(candidate.id)] };
        if (!ownsDocument(source)) continue;
        const proof = await inputReuseProbe(candidate.id, source.documentId);
        const current = await chrome.tabs.get(candidate.id).catch(() => null);
        if (proof?.safe !== true || proof.navigationEpoch !== source.navigationEpoch || !ownsDocument(source) ||
            !current || current.pinned || current.pendingUrl || current.url !== candidate.url) continue;
        // Logically clear this pass for one same-tab retry while the durable row
        // remains custody if the document changes before preparation begins.
        elected = null;
        recoveredReuse = source;
      }
    }
    if (input.close === true && input.lifetime === 'temporary-planner') {
      if (!tab || tab.pinned) continue;
      const documentId = tabDocuments[String(tab.id)];
      const source = { tab: tab.id, documentId, navigationEpoch: tabEpochs[String(tab.id)] };
      try {
        const proof = await tabReply(tab.id, { type: 'clf-close-temporary-planner', id: input.id, owner: input.owner }, { documentId });
        const current = await chrome.tabs.get(tab.id);
        const currentUrl = new URL(current.url);
        const nativeProvider = providerForUrl(current.url);
        const helperUrl = currentUrl.searchParams.get('temporary-chat') === 'true' &&
          (currentUrl.searchParams.get('cos-input') === input.id || /^\/c\/[0-9a-f-]{36}$/i.test(currentUrl.pathname)) ||
          ['gemini', 'claude'].includes(nativeProvider) &&
          (currentUrl.searchParams.get('cos-helper') === 'planner' && currentUrl.searchParams.get('cos-input') === input.id ||
            input.conversationId && conversationFromUrl(current.url) === input.conversationId);
        if (proof?.safe === true && ownsDocument(source) && !current.pinned && !current.pendingUrl && helperUrl) await chrome.tabs.remove(tab.id);
      } catch { /* only the exact still-owned temporary document may close */ }
      continue;
    }
    // An existing target spends the same opening authority as a newly created tab.
    // Losing it never authorizes another creation or a transfer to a different chat.
    if (tab && !elected) {
      // A live Steer can elect the already-open document while this pass is
      // awaiting Chrome. Never overwrite its newer custody or input receipt.
      const newer = elections[input.id];
      if (newer && (newer.tab !== tab.id || newer.stage !== 'ready' || newer.conversationId !== target)) continue;
      if (!newer) await elect(input.id, { tab: tab.id, stage: 'ready', conversationId: target });
    }
    if (!tab) {
      // Handout is opening authority, not a missing delivery receipt. A closed or
      // unresponsive elected document never grants another opening attempt.
      if (elections[input.id] && !recoveredReuse) continue;
      if (Object.keys(elections).length >= 1000) continue;
      // A new chat of a project with a native ChatGPT Project opens on that Project's own page;
      // borrowing another tab would go through ChatGPT's New chat, which is the root.
      const provider = providerForConversation(target, input.chatProvider ?? selectedProvider);
      const project = provider === 'chatgpt' ? projectInput : null;
      let url = target ? providerConversationUrl(target)
        : project ? `https://chatgpt.com/g/${project}/project?${marker}#${marker}`
        : `${providerHome(provider)}?${input.lifetime === 'temporary-planner' ? (provider === 'chatgpt' ? 'temporary-chat=true&' : 'cos-helper=planner&') : ''}${marker}#${marker}`;
      // Choose the observed native account before borrowing a page or spending
      // new opening authority. An already elected recovery keeps its own source.
      if (provider === 'gemini') {
        try {
          url = await resolveProviderUrl(url, { sourceTabId: recoveredReuse?.tab ?? null, allowAccountHome: !target && !recoveredReuse });
        } catch (error) {
          if (!['gemini_account_context_required', 'gemini_selected_account_changed', 'gemini_conversation_account_unknown',
            'gemini_conversation_account_ambiguous'].includes(error?.message)) throw error;
          await call('/input/routing', { method: 'POST', body: JSON.stringify({ id: input.id, provider, issue: error.message }) });
          continue;
        }
        await call('/input/routing', { method: 'POST', body: JSON.stringify({ id: input.id, provider, issue: null }) });
      } else if (!target) url = await resolveProviderUrl(url, { sourceTabId: recoveredReuse?.tab ?? null });
      // Fresh Claude tasks get their own marked /new document. A prior idle
      // home or completed native chat is not an opening owner for this input.
      // Existing UUID chats and exact same-input recovery stay above; other
      // providers retain their native reusable-page preparation.
      if (provider !== 'claude' && !target && !project && input.lifetime !== 'temporary-planner') {
        const reusable = new Set(reusableConversations);
        const managedWindow = await storedBackgroundWindow();
        const managedGroup = background && groupsAvailable() ? await storedBackgroundGroup() : null;
        const managed = candidate => managedWindow?.tabs.some(tab => tab.id === candidate.id) ||
          !!managedGroup && managedGroup.windowId === candidate.windowId && managedGroup.id === candidate.groupId;
        const choices = tabs.filter(candidate => !candidate.pinned && !candidate.pendingUrl && desktopInputReuseCandidate(candidate) &&
          providerForUrl(candidate.url) === provider && (provider !== 'gemini' || geminiRouting.sameAccount(candidate.url, url)) && modelCatalogTarget?.tab !== candidate.id &&
          (recoveredReuse ? candidate.id === recoveredReuse.tab :
            (managed(candidate) &&
              (!conversationForTab(candidate) || reusable.has(conversationForTab(candidate))))))
          .sort((a, b) => Number(!!conversationForTab(a)) - Number(!!conversationForTab(b)) || a.id - b.id);
        // These are read-only document observations. Start them together so
        // frozen earlier candidates cost one timeout budget, not one per tab.
        // Consume in the original rank order; only the elected winner below
        // may prepare/navigate, after its fresh document and Chrome checks.
        const probes = choices.map(candidate => {
          const source = { tab: candidate.id, documentId: tabDocuments[String(candidate.id)], navigationEpoch: tabEpochs[String(candidate.id)] };
          if (!ownsDocument(source)) return Promise.resolve(null);
          const proof = recoveredReuse?.tab === source.tab && recoveredReuse.documentId === source.documentId && recoveredReuse.navigationEpoch === source.navigationEpoch
            ? Promise.resolve({ safe: true, navigationEpoch: source.navigationEpoch })
            : inputReuseProbe(candidate.id, source.documentId);
          return proof.then(proof => ({ candidate, source, proof }));
        });
        for (const pending of probes) {
          const observed = await pending;
          if (!observed) continue;
          const { candidate, source, proof } = observed;
          const current = await chrome.tabs.get(candidate.id).catch(() => null);
          if (proof?.safe !== true || proof.navigationEpoch !== source.navigationEpoch || !ownsDocument(source) ||
              !current || current.pinned || current.pendingUrl || current.url !== candidate.url || modelCatalogTarget?.tab === candidate.id) continue;
          if (!recoveredReuse && !await managedWindowHasTab(current) &&
              !(background && await inAppGroup(current).catch(() => false))) continue;
          const borrowed = conversationForTab(candidate);
          if (borrowed) tabReuses[String(candidate.id)] = { documentId: source.documentId, conversationId: borrowed, at: Date.now() };
          await elect(input.id, { ...source, url: current.url, stage: 'preparing' });
          const leased = await chrome.tabs.get(candidate.id).catch(() => null);
          if (!ownsDocument(source) || !leased || leased.pinned || leased.pendingUrl || leased.url !== current.url || !token || disconnected) break;
          const owner = (await chrome.storage.session.get('modelCatalogOwner')).modelCatalogOwner;
          if (owner?.tab === candidate.id) await chrome.storage.session.set({ modelCatalogOwner: { ...owner, handedToInput: input.id } });
          if (!await renderElectedInput(input.id, source)) break;
          const prepared = await prepareDesktopInputReceipt(candidate.id, input.id, source.documentId, input.modelSurface);
          const latest = await chrome.tabs.get(candidate.id).catch(() => null);
          if (!latest || latest.pendingUrl || tabDocuments[String(candidate.id)] !== source.documentId) break;
          if (prepared?.ready === true && matchesInput(input, latest)) {
            await elect(input.id, { tab: candidate.id, stage: 'ready' });
            tab = latest;
            offerDesktopInput(tab.id, { type: 'clf-desktop-input', id: input.id, conversationId: null });
          } else if (prepared?.fallback === true && prepared.preSend === true) {
            // Explicit native transition failure, before claim/insertion/send, owns
            // exactly one replacement. Persist that expenditure before Chrome awaits.
            await elect(input.id, { tab: null, stage: 'opening', fallbackUsed: true });
            tab = await createChatTab(url, background);
            await protectCreatedTab(tab);
            await elect(input.id, { tab: tab.id, stage: 'ready', fallbackUsed: true });
            tabs.push(tab);
            // A failed New Chat transition can leave the borrowed managed page
            // empty. Its conversation ownership is gone, so ordinary pruning can
            // never retire it. The same preparation owns this exact one-hop home;
            // close it only after the replacement exists and a fresh draft check.
            if (reusable.has(conversationFromUrl(candidate.url)) && providerHomeDocument(latest.url, providerForUrl(candidate.url)) &&
                tabEpochs[String(candidate.id)] === source.navigationEpoch + 1) {
              const abandoned = { ...source, navigationEpoch: source.navigationEpoch + 1 };
              const abandonedUrl = latest.url;
              try {
                const proof = await tabReply(candidate.id, { type: 'clf-tab-close-check', conversationId: null }, { documentId: source.documentId });
                const current = await chrome.tabs.get(candidate.id);
                if (proof?.safe === true && proof.conversationId === null && proof.navigationEpoch === abandoned.navigationEpoch &&
                    ownsDocument(abandoned) && current && !current.pinned && !current.pendingUrl && current.url === abandonedUrl) {
                  await chrome.tabs.remove(candidate.id);
                  tabs = tabs.filter(row => row.id !== candidate.id);
                }
              } catch { /* A draft, navigation or missing proof keeps the document. */ }
            }
          }
          break;
        }
        if (elections[input.id]) continue;
      }
      await elect(input.id, { tab: null, stage: 'opening', conversationId: target, ...(project ? { project } : {}) });
      tab = provider === 'gemini' && !target
        ? await createChatTab(url, background, false, null, null, true)
        : await createChatTab(url, background);
      await protectCreatedTab(tab);
      await elect(input.id, { tab: tab.id, stage: 'ready', conversationId: target, ...(project ? { project } : {}),
        ...(input.lifetime === 'temporary-planner' ? { helper: 'gemini-normal-history' } : {}) });
      tabs.push(tab);
      // Registration and load completion also re-offer this election. If the
      // new document already registered during tab placement, deliver now.
      if (!tabDocuments[String(tab.id)]) continue;
    }
    offerDesktopInput(tab.id, desktopInputOffer(input, target));
  }
}

// A read-only catalog inspection must never hold the recovery maintenance flight.
const stopOffers = new Set();
async function offerStopTurns(requests, background = false) {
  if (!Array.isArray(requests)) return;
  await load();
  for (const [id, row] of Object.entries(stopOpenings)) if (row.expiresAt <= Date.now()) delete stopOpenings[id];
  const offers = [];
  for (const request of requests.slice(0, 40)) {
    if (!request || !commandMarkerId(request.id) || !cleanConversationId(request.conversationId) ||
        typeof request.turnId !== 'string' || !request.turnId || request.turnId.length > 256 || stopOffers.has(request.id)) continue;
    stopOffers.add(request.id);
    offers.push((async () => {
      const current = () => !Number.isFinite(request.expiresAt) || request.expiresAt > Date.now();
      if (!current()) return;
      const tabs = await chrome.tabs.query({ url: CHATGPT_TAB_URLS });
      if (!current()) return;
      let election = stopOpenings[request.id];
      if (election && (election.conversationId !== request.conversationId || election.turnId !== request.turnId)) return;
      const matches = tab => conversationFromUrl(tab.pendingUrl || tab.url) === request.conversationId;
      let tab = election ? tabs.find(candidate => candidate.id === election.tab && matches(candidate)) : tabs.find(matches);
      if (!election) {
        // Old app versions may offer an existing document without an absolute lifetime.
        // They cannot authorize an opening that would outlive the owning Stop command.
        if (!Number.isFinite(request.expiresAt)) {
          if (!tab) return;
        } else {
          if (Object.keys(stopOpenings).length >= 1000) return;
          election = { tab: tab?.id ?? null, conversationId: request.conversationId, turnId: request.turnId, expiresAt: request.expiresAt };
          stopOpenings[request.id] = election;
          await persistLive();
          if (!current()) return;
          if (!tab) {
            // Spend before Chrome awaits; a lost creation reply must not open another tab.
            const opened = await createChatTab(providerConversationUrl(request.conversationId), background);
            election.tab = opened.id;
            await persistLive();
            return; // the new document must register and adopt its exact native turn first
          }
        }
      }
      if (!tab) return;
      const key = String(tab.id), documentId = tabDocuments[key], navigationEpoch = tabEpochs[key];
      if (!documentId || tabConversations[key] !== request.conversationId) return;
      const source = { tab: tab.id, documentId, navigationEpoch };
      const latest = await chrome.tabs.get(tab.id);
      if (!current() || !ownsDocument(source) || latest.pendingUrl || conversationFromUrl(latest.url) !== request.conversationId) return;
      await chrome.tabs.sendMessage(tab.id, { type: 'clf-stop-turn', id: request.id,
        conversationId: request.conversationId, turnId: request.turnId }, { documentId });
    })().catch(() => undefined).finally(() => stopOffers.delete(request.id)));
  }
  await Promise.all(offers);
}

let modelCatalogFlight = null;
let modelCatalogFlightNonce = null;
let modelCatalogQueuedRequest = null;
let modelCatalogTarget = null;
let pluginRefreshFlight = null;
const MODEL_CATALOG_TARGET_KEY = 'modelCatalogTarget';
function validModelCatalogTarget(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value) &&
    /^[a-f0-9-]{36}$/i.test(value.nonce || '') && Number.isInteger(value.tab) && value.tab > 0 &&
    typeof value.url === 'string' && value.url.length > 0 && value.url.length <= 4096 &&
    (value.documentId === undefined || (typeof value.documentId === 'string' && value.documentId.length > 0 && value.documentId.length <= 200)) &&
    (value.navigationEpoch === undefined || (Number.isSafeInteger(value.navigationEpoch) && value.navigationEpoch >= 0));
}
/** holzhaker1's #251: the exact picker observation survives MV3 suspension. */
async function holdModelCatalogTarget(target) {
  modelCatalogTarget = target;
  try { await chrome.storage.session.set({ [MODEL_CATALOG_TARGET_KEY]: target }); }
  catch { /* A live worker still owns its in-memory observation; app nonce remains authority. */ }
}
async function currentModelCatalogTarget(nonce) {
  if (modelCatalogTarget) return modelCatalogTarget.nonce === nonce ? modelCatalogTarget : null;
  try {
    const stored = (await chrome.storage.session.get(MODEL_CATALOG_TARGET_KEY))[MODEL_CATALOG_TARGET_KEY];
    // Another request may have acquired custody while storage was read.
    if (modelCatalogTarget) return modelCatalogTarget.nonce === nonce ? modelCatalogTarget : null;
    if (!validModelCatalogTarget(stored) || stored.nonce !== nonce) return null;
    modelCatalogTarget = stored;
    return stored;
  } catch { return null; }
}
async function releaseModelCatalogTarget(nonce) {
  if (modelCatalogTarget?.nonce === nonce) modelCatalogTarget = null;
  try {
    const stored = (await chrome.storage.session.get(MODEL_CATALOG_TARGET_KEY))[MODEL_CATALOG_TARGET_KEY];
    if (validModelCatalogTarget(stored) && stored.nonce === nonce) await chrome.storage.session.remove(MODEL_CATALOG_TARGET_KEY);
  } catch { /* Stale observations still require the app's current nonce and exact document. */ }
}
/**
 * ChatGPT's Plugins settings, under either route. The older shell kept them in a hash
 * (`/#settings/Plugins/plugin_<app>`); the newer one redirects that to a real path
 * (`/settings/plugins-settings/plugin_<app>`), keeping our query, and in English reloads it as
 * `/plugins/plugin_<app>`. Reading only the old form made
 * every helper tab unrecognisable once it landed: measured 2026-09-26, five helper tabs for one
 * request, one more per extension restart, none ever reused or closed.
 */
function pluginSettingsRoute(url) {
  return url.origin === 'https://chatgpt.com' && (
    (url.pathname === '/' && /^#settings\/Plugins(?:\/plugin_asdk_app_[a-zA-Z0-9_-]+)?$/.test(url.hash)) ||
    /^\/(?:settings\/plugins-settings(?:\/plugin_asdk_app_[a-zA-Z0-9_-]+)?|plugins\/plugin_asdk_app_[a-zA-Z0-9_-]+)$/.test(url.pathname));
}
function pluginRefreshMarker(tab) {
  try { const url = new URL(tab?.pendingUrl || tab?.url || ''); return pluginSettingsRoute(url) ? url.searchParams.get('cos-plugin-refresh') : null; } catch { return null; }
}
/**
 * A new CoS project's native ChatGPT Project, created in one helper tab through ChatGPT's own
 * dialog. The tab is in the foreground: the dialog needs a laid-out page, and the person has just
 * added the project. One request at a time; the tab is closed once its request is no longer
 * pending and the page proves it holds nothing of the person's.
 */
let projectCreateFlight = null;
/** A helper the person closed is opened again, but not more often than this. */
const PROJECT_CREATE_REOPEN_MS = 120_000;
function inspectProjectCreates(requests) {
  if (projectCreateFlight) return projectCreateFlight;
  // A page that just finished a creation answers after the app has already asked for the next pass,
  // which this flight then turned away; so a flight that asked a page runs one more pass itself, or a
  // second project added right after the first waited for an unrelated wake (measured 2026-10-10).
  let asked = false;
  projectCreateFlight = (async () => {
    const list = (Array.isArray(requests) ? requests : [])
      .filter(request => request && /^[a-f0-9-]{36}$/i.test(String(request.id)) && typeof request.name === 'string' && request.name);
    const owner = (await chrome.storage.session.get('projectCreateOwner')).projectCreateOwner;
    if (owner && !list.some(request => request.id === owner.id)) {
      const tab = await chrome.tabs.get(owner.tab).catch(() => null);
      if (tab && !tab.pinned && !tab.pendingUrl) {
        let timer;
        const proof = await Promise.race([chrome.tabs.sendMessage(tab.id, { type: 'clf-project-create-state', id: owner.id }).catch(() => null),
          new Promise(resolve => { timer = setTimeout(() => resolve(null), 3000); })]).finally(() => clearTimeout(timer));
        if (proof?.safe === true) await chrome.tabs.remove(tab.id).catch(() => undefined);
      }
      await chrome.storage.session.remove('projectCreateOwner');
    }
    // Not maintenance: the person just added the project, so this opens its helper even when
    // maintenance may not open tabs (browserOnly).
    if (!list.length) return;
    // One at a time: the helper's own request while its page works on it, otherwise the first
    // one nobody holds. A claim whose page is gone (no helper here) does not block the others;
    // it comes back as `requested` when it lapses.
    const owned = owner ? list.find(request => request.id === owner.id) : null;
    if (owned && owned.state !== 'requested') return;
    const request = owned || list.find(candidate => candidate.state === 'requested');
    if (!request) return;
    const mine = owner && owner.id === request.id ? owner : null;
    const tab = mine ? await chrome.tabs.get(mine.tab).catch(() => null) : null;
    if (!tab) {
      // A helper the person closed comes back, at most every two minutes: never a tab on every
      // status pass, and never a request left waiting for good.
      if (mine && Date.now() - (mine.openedAt ?? 0) < PROJECT_CREATE_REOPEN_MS) return;
      const created = await createChatTab(`https://chatgpt.com/?cos-project-create=${request.id}`, false);
      await chrome.storage.session.set({ projectCreateOwner: { id: request.id, tab: created.id, openedAt: Date.now() } });
      return;
    }
    let timer;
    try {
      asked = true;
      await Promise.race([chrome.tabs.sendMessage(tab.id, { type: 'clf-project-create', request: { id: request.id, name: request.name } }).catch(() => undefined),
        new Promise(resolve => { timer = setTimeout(resolve, 30000); })]);
    } finally { clearTimeout(timer); }
  })().catch(() => undefined).finally(() => { projectCreateFlight = null; if (asked) void maintain(); });
  return projectCreateFlight;
}

function inspectRequestedPluginRefresh(publications, background, browserOnly = false) {
  if (pluginRefreshFlight || !Array.isArray(publications) || !publications.length) return pluginRefreshFlight;
  pluginRefreshFlight = (async () => {
    const pending = await call('/plugin-refresh', { method: 'POST', body: JSON.stringify({ action: 'pending' }) });
    if (!pending.ok || !Array.isArray(pending.data?.requests)) return;
    const requests = pending.data.requests.slice(0, 2);
    const tabs = await chrome.tabs.query({ url: CHATGPT_TAB_URLS });
    const saved = (await chrome.storage.session.get('pluginRefreshOwner')).pluginRefreshOwner;
    const owner = saved && typeof saved.id === 'string' && Number.isInteger(saved.tab) ? saved : null;
    // A provider SPA transition strips our query. The operation still owns the same
    // tab: preserve that identity across MV3 suspension before inspecting its URL.
    if (owner && requests.some(request => request.id === owner.id)) {
      const current = await chrome.tabs.get(owner.tab).catch(() => null);
      if (!current) return; // A user-closed helper is not permission to reopen it every poll.
      if (pluginRefreshMarker(current) !== owner.id) {
        const url = new URL(current.pendingUrl || current.url || '');
        if (!pluginSettingsRoute(url)) return;
        url.searchParams.set('cos-plugin-refresh', owner.id);
        await chrome.tabs.update(current.id, { url: url.href });
        return;
      }
    }
    for (const tab of tabs) {
      const id = pluginRefreshMarker(tab);
      if (!id || tab.pinned || requests.some(request => request.id === id)) continue;
      let timer;
      const proof = await Promise.race([chrome.tabs.sendMessage(tab.id, { type: 'clf-plugin-refresh-state', id }).catch(() => null), new Promise(resolve => { timer = setTimeout(() => resolve(null), 3000); })]).finally(() => clearTimeout(timer));
      if (proof?.safe !== true) return;
      const current = await chrome.tabs.get(tab.id).catch(() => null);
      if (current && !current.pinned && !current.pendingUrl && pluginRefreshMarker(current) === id) await chrome.tabs.remove(tab.id);
    }
    if (!requests.length) return;
    const held = tabs.find(tab => requests.some(request => request.id === pluginRefreshMarker(tab)));
    const request = requests.find(request => request.id === pluginRefreshMarker(held)) || requests[0];
    if (!held) {
      if (browserOnly) return;
      try {
        const tab = await createChatTab(request.appId && request.observeOnly !== true
          ? `https://chatgpt.com/?cos-plugin-refresh=${request.id}#settings/Plugins/plugin_${request.appId}`
          : `https://chatgpt.com/settings/plugins-settings?cos-plugin-refresh=${request.id}`, background);
        await chrome.storage.session.set({ pluginRefreshOwner: { id: request.id, tab: tab.id } });
      }
      catch {
        // Preserve the pre-claim obligation and expose the failed browser boundary.
        // Swallowing this error made a due request look as if its wake never arrived.
        await call('/plugin-refresh', { method: 'POST', body: JSON.stringify({ action: 'fail', id: request.id, error: 'The background plugin refresh tab could not be created' }) });
      }
      return;
    }
    await chrome.storage.session.set({ pluginRefreshOwner: { id: request.id, tab: held.id } });
    let timer;
    try {
      await Promise.race([chrome.tabs.sendMessage(held.id, { type: 'clf-plugin-refresh', request }), new Promise(resolve => { timer = setTimeout(resolve, 25000); })]);
    } finally { clearTimeout(timer); }
  })().catch(() => undefined).finally(() => { pluginRefreshFlight = null; });
  return pluginRefreshFlight;
}
async function catalogProbe(tabId, nonce) {
  let timer;
  try {
    return await Promise.race([chrome.tabs.sendMessage(tabId, { type: 'clf-model-catalog-state', nonce }), new Promise(resolve => { timer = setTimeout(() => resolve(null), 3000); })]);
  } catch { return null; } finally { clearTimeout(timer); }
}
function catalogTabNonce(tab) {
  try {
    const url = new URL(tab?.pendingUrl || tab?.url || '');
    const nonce = url.searchParams.get('cos-model-catalog');
    const home = providerForUrl(url.href) === 'claude' ? url.origin === 'https://claude.ai' && /^\/new\/?$/.test(url.pathname) : providerForUrl(url.href) === 'chatgpt'
      ? url.origin === 'https://chatgpt.com' && url.pathname === '/'
      : url.origin === 'https://gemini.google.com' && /^(?:\/u\/\d+)?\/app\/?$/.test(url.pathname);
    return home && /^[a-f0-9-]{36}$/i.test(nonce || '') ? nonce : null;
  } catch { return null; }
}

/** Discovery borrows native app composers, never setup pages or command-owned openings. */
function catalogCandidateTab(tab, provider = selectedProvider) {
  try {
    const url = new URL(tab?.pendingUrl || tab?.url || '');
    if (provider === 'chatgpt') {
      if (url.origin !== 'https://chatgpt.com' || !/^(?:\/(?:g\/[^/]+\/)?c\/[0-9a-f-]{8,64})?\/?$/i.test(url.pathname)) return false;
    } else if (provider === 'claude') {
      if (url.origin !== 'https://claude.ai' || !/^\/(?:new|chat\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/i.test(url.pathname)) return false;
    } else if (url.origin !== 'https://gemini.google.com' || !/^(?:\/u\/\d+)?\/app(?:\/[0-9a-f]{16})?\/?$/i.test(url.pathname)) return false;
  } catch { return false; }
  // Native setup pages can establish account presentation for createChatTab,
  // but they never own a chat composer or a model inspection election.
  const custody = discardProtectedTabs[String(tab?.id)];
  return !(custody && custody !== true && commandMarkerId(custody.commandId));
}

function inspectRequestedModels(request) {
  if (modelCatalogFlight) {
    // A new explicit Refresh may retire the old app nonce while its exact native
    // inspector is still unwinding. Preserve the new read intent, then run it
    // only after the predecessor releases its document/picker lease.
    if (request && request.nonce !== modelCatalogFlightNonce && /^[a-f0-9-]{36}$/i.test(request.nonce) &&
        Number.isFinite(request.expiresAt) && Date.now() < request.expiresAt)
      modelCatalogQueuedRequest = { request, epoch: connectionEpoch };
    return modelCatalogFlight;
  }
  const intent = connectionEpoch;
  const wanted = request && /^[a-f0-9-]{36}$/i.test(request.nonce) && Number.isFinite(request.expiresAt) && Date.now() < request.expiresAt ? request : null;
  const provider = ['gemini', 'chatgpt', 'claude'].includes(wanted?.provider) ? wanted.provider : selectedProvider;
  const current = () => wanted && intent === connectionEpoch && token && !disconnected && Date.now() < wanted.expiresAt;
  const waiting = async reason => {
    if (!current()) return;
    // Bounded machine reasons, never page text. Progress cannot publish model choices.
    const known = ['generating', 'input_busy', 'draft', 'attachments', 'composer_missing', 'composer_hidden',
      'inspection_busy', 'page_unreachable', 'page_changed', 'opening', 'inspecting', 'inspection_failed', 'result_unconfirmed', 'picker_unreadable'];
    try { await call('/models', { method: 'POST', body: JSON.stringify({ nonce: wanted.nonce, waiting: known.includes(reason) ? reason : 'inspection_failed' }) }); }
    catch { /* The original app deadline still owns a broken transport. */ }
  };
  let targetNonce = null;
  modelCatalogFlightNonce = wanted?.nonce || null;
  modelCatalogFlight = (async () => {
    // A worker/resume tab gets command custody before it has a provider conversation. A passive
    // catalog refresh can arrive in the same maintenance pass that created that tab; borrowing
    // its still-loading composer races the bootstrap that owns it. Keep command-owned openings
    // out of discovery until their command custody is released.
    const accountHome = wanted && provider === 'gemini' ? await resolveProviderUrl(providerHome(provider)) : null;
    const observed = (await chrome.tabs.query({ url: CHATGPT_TAB_URLS })).filter(tab => catalogCandidateTab(tab, provider) &&
      (!accountHome || geminiRouting.sameAccount(tab.url, accountHome)));
    const owner = (await chrome.storage.session.get('modelCatalogOwner')).modelCatalogOwner;
    if (wanted && !current()) return;
    if (wanted && owner?.nonce === wanted.nonce && owner.opening) { await waiting('opening'); return; }
    // One request retains its elected tab through MV3 suspension. A missing or
    // navigated-away tab is an unfinished request, never another create instruction.
    if (owner?.nonce === wanted?.nonce && Number.isInteger(owner?.tab) &&
        (owner.handedToInput || !observed.some(tab => tab.id === owner.tab))) { await waiting('page_changed'); return; }
    const targeted = provider === 'claude' && typeof wanted?.model === 'string';
    // Selecting a requested model is explicit preparation for the next OneCode
    // choice, never permission to change an unrelated borrowed native chat.
    const tabs = wanted ? targeted ? observed.filter(tab => owner?.nonce === wanted.nonce && owner.tab === tab.id && catalogTabNonce(tab) === wanted.nonce) : observed
      : observed.filter(tab => catalogTabNonce(tab));
    if (!wanted && !tabs.length) return;
    // Reuse a loaded idle document without navigation. A dedicated helper marker
    // identifies cleanup ownership if its prior request ended before safe retirement.
    const focused = wanted ? await chrome.windows?.getLastFocused?.().catch(() => null) : null;
    const selected = tab => tab.active === true && (!focused || tab.windowId === focused.id);
    // An old helper may still show the previous account's native model state.
    // Refresh reads the person's selected page first on both providers.
    tabs.sort((a, b) => Number(selected(b)) - Number(selected(a)) ||
      Number(!!catalogTabNonce(b)) - Number(!!catalogTabNonce(a)) || a.id - b.id);
    const proofs = await Promise.all(tabs.map(candidate => catalogProbe(candidate.id, catalogTabNonce(candidate))));
    let tab = tabs.find((candidate, index) => proofs[index]?.ready === true &&
      (!owner || owner.nonce !== wanted?.nonce || candidate.id === owner.tab));
    if (wanted && !current()) return;
    if (!wanted && !tab) return;
    if (!tab) {
      // A chat on a model the account no longer lists cannot be read; Refresh opens a fresh page instead.
      const blocked = ['generating', 'input_busy', 'draft', 'attachments', 'composer_hidden', 'picker_unreadable'];
      const proof = owner?.nonce === wanted.nonce ? proofs[tabs.findIndex(candidate => candidate.id === owner.tab)] : proofs[0];
      await waiting(proof?.reason || 'page_unreachable');
      // Only an explicit Refresh may bypass positively identified busy user pages.
      // A missing recorder, hydrating page, retained helper or spent election never
      // grants another tab. One persisted reservation survives repeated clicks/MV3.
      const bypassBusy = wanted.allowOpen === true && tabs.length > 0 &&
        tabs.every((candidate, index) => !catalogTabNonce(candidate) && proofs[index]?.ready === false && blocked.includes(proofs[index]?.reason));
      if (!current() || wanted.allowOpen === false || owner?.nonce === wanted.nonce || (tabs.length && !bypassBusy)) return;
      await chrome.storage.session.set({ modelCatalogOwner: { nonce: wanted.nonce, opening: true } });
      if (!current()) return;
      tab = await createChatTab(`${providerHome(provider)}?cos-model-catalog=${wanted.nonce}`, true);
      await chrome.storage.session.set({ modelCatalogOwner: { nonce: wanted.nonce, tab: tab.id } });
      await chrome.tabs.update(tab.id, { autoDiscardable: false });
      await waiting('opening');
      return;
    }
    // Keep the elected warm document for another discovery or the first authored
    // input. Only redundant empty helpers retire; borrowed user documents never do.
    const retireCatalogTabs = async () => {
      for (const candidate of tabs) {
        if (candidate.id === tab.id || candidate.pinned || !catalogTabNonce(candidate) || candidate.pendingUrl) continue;
        const source = { tab: candidate.id, documentId: tabDocuments[String(candidate.id)], navigationEpoch: tabEpochs[String(candidate.id)] };
        if (!ownsDocument(source)) continue;
        try {
          let timer;
          const proof = await Promise.race([
            chrome.tabs.sendMessage(candidate.id, { type: 'clf-tab-close-check', conversationId: null }, { documentId: source.documentId }),
            new Promise(resolve => { timer = setTimeout(() => resolve(null), 3000); })
          ]).finally(() => clearTimeout(timer));
          const latest = await chrome.tabs.get(candidate.id);
          if (proof?.safe !== true || proof.conversationId !== null || proof.navigationEpoch !== source.navigationEpoch || !ownsDocument(source) ||
            latest.pinned || latest.pendingUrl || latest.url !== candidate.url) continue;
          await chrome.tabs.remove(candidate.id);
        } catch { /* Busy, drafting or changed documents keep their tab for ordinary maintenance. */ }
      }
    };
    if (!wanted) { await retireCatalogTabs(); return; }
    const held = { ...(owner?.nonce === wanted.nonce ? owner : {}), nonce: wanted.nonce, tab: tab.id };
    await chrome.storage.session.set({ modelCatalogOwner: held });
    const send = async (message, documentId) => {
      let timer;
      try {
        return await Promise.race([
          documentId ? chrome.tabs.sendMessage(tab.id, message, { documentId }) : chrome.tabs.sendMessage(tab.id, message),
          // The app's deadline already bounds this non-blocking flight. A separate
          // 35-second cutoff discarded exact observation custody while a slow native
          // version scan was still running, making its later valid result unreceivable.
          new Promise(resolve => { timer = setTimeout(resolve, Math.max(0, wanted.expiresAt - Date.now())); })
        ]);
      } finally { clearTimeout(timer); }
    };
    targetNonce = wanted.nonce;
    const key = String(tab.id);
    await holdModelCatalogTarget({ tab: tab.id, nonce: wanted.nonce, url: tab.url || tab.pendingUrl,
      ...(typeof tabDocuments[key] === 'string' ? { documentId: tabDocuments[key] } : {}),
      ...(Number.isSafeInteger(tabEpochs[key]) ? { navigationEpoch: tabEpochs[key] } : {}) });
    if (intent !== connectionEpoch || !token || disconnected || Date.now() >= wanted.expiresAt) return;
    const catalogSource = { tab: tab.id, documentId: tabDocuments[key], navigationEpoch: tabEpochs[key] };
    if (!await prepareNativeWork(`catalog:${wanted.nonce}`, tab, () => current() && ownsDocument(catalogSource) &&
        modelCatalogTarget?.tab === tab.id && modelCatalogTarget?.nonce === wanted.nonce)) {
      await waiting('document_changed'); return;
    }
    await waiting('inspecting');
    if (!current()) return;
    const inspected = await send({ type: 'clf-model-catalog', nonce: wanted.nonce, expiresAt: wanted.expiresAt,
      ...(targeted ? { model: wanted.model } : {}) });
    // Work->Chat is an in-document transition owned by the content script.
    // Failure never grants navigation to New Chat or a replacement helper tab.
    if (inspected === true || inspected?.ok === true) await retireCatalogTabs();
    else await waiting(inspected?.reason || 'result_unconfirmed');
  })().catch(() => waiting('inspection_failed')).finally(async () => {
    if (targetNonce) await activeTabs?.set(`catalog:${targetNonce}`, []).catch(() => undefined);
    if (targetNonce) await releaseModelCatalogTarget(targetNonce);
    modelCatalogFlight = null;
    modelCatalogFlightNonce = null;
    const next = modelCatalogQueuedRequest;
    modelCatalogQueuedRequest = null;
    if (next && next.epoch === connectionEpoch && token && !disconnected && Date.now() < next.request.expiresAt)
      void inspectRequestedModels(next.request);
  });
  return modelCatalogFlight;
}

let maintenanceFlight = null;
let maintenanceAgain = false;
// In-memory observation of the existing flight only. It cannot authorize,
// cancel, resume or replay browser work and carries no page/task data.
let maintenancePhase = null, maintenancePhaseSequence = 0;
function maintenanceSnapshot() {
  const phase = maintenancePhase;
  return phase ? { stage: phase.stage, since: phase.since,
    ageMs: Math.min(86_400_000, Math.max(0, Date.now() - phase.since)) } : null;
}
// In-flight scheduling only. Main's repair token and native document checks
// remain the authority; a slow chat cannot own the shared outbox scan.
const browserRepairFlights = new Map();
const browserRepairActions = new Set();
const steersWaitingForRepair = new Set();
let steeringChats = new Set();
function repairYieldsToSteer(reason) {
  return reason !== 'no-tab' && reason !== 'stalled';
}
let browserRepairCursor = 0;
let wakeSocket = null;
// MV3 service workers require static imports; import() rejects before registration.
// Instantiate the backend only on hosts exposing Chrome's debugger API.
// Credentials stay in call(); pages/content scripts cannot submit browser commands.
let browserController;
function getBrowserController() {
  if (!globalThis.chrome?.debugger) return Promise.resolve(null);
  browserController ||= Promise.resolve(createBrowserControl(chrome, call,
    (tabId, url, caller) => {
      const conversation = conversationFromUrl(url);
      return activeTabs?.owns(tabId) || Boolean(conversation && (conversation === caller || discardProtectedTabs[String(tabId)]));
    }));
  return browserController;
}
function pumpBrowserControl() { return getBrowserController().then(controller => controller?.pump()); }
globalThis.chrome?.debugger?.onEvent.addListener((source, method, params) => {
  void getBrowserController().then(controller => controller?.event(source, method, params)).catch(() => undefined);
});
globalThis.chrome?.debugger?.onDetach.addListener(source => {
  void getBrowserController().then(controller => controller?.detached(source)).catch(() => undefined);
});
function closeWakeSocket() {
  const previous = wakeSocket; wakeSocket = null;
  if (previous) previous.close();
}
function connectWakeSocket() {
  if (!token || disconnected || !port || typeof WebSocket === 'undefined') return;
  // Which copy this is, never a credential: the token goes in the first message, below.
  const url = `ws://127.0.0.1:${port}/wake?host=${globalThis.__cosBrowserWorker ? 'cos' : 'browser'}&browser=${encodeURIComponent(browserId)}`;
  if (wakeSocket?.url === url && wakeSocket.readyState <= 1) return;
  closeWakeSocket();
  const connection = new WebSocket(url);
  wakeSocket = connection;
  connection.onopen = () => {
    if (wakeSocket !== connection || !token || disconnected) { connection.close(); return; }
    // Pairing credentials never enter a URL, content script or page.
    connection.send(token);
  };
  connection.onmessage = (event) => {
    if (wakeSocket !== connection) return;
    if (event.data === 'ping') connection.send('pong');
    else if (event.data === 'browser-control') void pumpBrowserControl().catch(() => undefined);
    else if (event.data === 'wake') {
      void pumpBrowserControl().catch(() => undefined);
      // Diagnostics observes the current maintenance wait independently. Waiting
      // until that flight reaches rendering would hide the very stall being read.
      void publishCompanionDiagnostics();
      void maintain(true).catch(() => undefined);
    }
  };
  connection.onerror = () => connection.close();
  connection.onclose = () => {
    if (wakeSocket === connection) {
      wakeSocket = null;
      void activeTabs?.revoke().catch(() => undefined);
    }
  };
  // Existing startup/maintenance reconnects after app/browser restart. No retry timer.
}
async function applyRequestedBrowserPreferences(request) {
  if (!request || !/^[a-f0-9-]{36}$/i.test(request.nonce) || !Number.isFinite(request.expiresAt) ||
      request.expiresAt <= Date.now() || request.expiresAt > Date.now() + 70000 || !request.patch ||
      Object.keys(request.patch).some(key => !['overwrite', 'durations'].includes(key) || typeof request.patch[key] !== 'boolean')) return;
  const key = 'browserPreferenceReceipt';
  const stored = await chrome.storage.session.get(key);
  let receipt = stored[key];
  if (!receipt || receipt.nonce !== request.nonce) {
    // Reserve before the write: a worker crash must not replay an ambiguous change
    // over a newer popup choice. Report uncertainty through this same request.
    receipt = { nonce: request.nonce, values: null, error: 'The previous preference write was not confirmed. Refresh before changing it again.' };
    await chrome.storage.session.set({ [key]: receipt });
    try {
      const patch = {};
      if (typeof request.patch.overwrite === 'boolean') patch.renderStreamEnabled = request.patch.overwrite;
      if (typeof request.patch.durations === 'boolean') patch.showStreamTimes = request.patch.durations;
      if (Object.keys(patch).length) await chrome.storage.local.set(patch);
      const actual = await chrome.storage.local.get(['renderStreamEnabled', 'showStreamTimes']);
      receipt = { nonce: request.nonce, values: { overwrite: actual.renderStreamEnabled !== false, durations: actual.showStreamTimes === true } };
      await chrome.storage.session.set({ [key]: receipt });
      if (request.patch.overwrite === true) await HANDLERS.overwriteNow();
    } catch {
      receipt = { nonce: request.nonce, values: null, error: 'The extension could not confirm its saved preferences. Refresh before retrying.' };
      await chrome.storage.session.set({ [key]: receipt });
    }
  }
  await call('/browser/preferences', { method: 'POST', body: JSON.stringify(receipt) });
}

/** Retire idle app-owned documents and redundant copies, preserving exact unsent drafts. */

async function pruneManagedTabs(tabs, policy, protectedChats, closable, current = () => true, mayClose = async () => true) {
  const retired = new Set((Array.isArray(policy.retiredConversations) ? policy.retiredConversations : []).map(cleanConversationId).filter(Boolean));
  const managed = new Set((Array.isArray(policy.managedConversations) ? policy.managedConversations : []).map(cleanConversationId).filter(Boolean));
  for (const id of closable) managed.add(id);
  const owned = tab => managed.has(conversationForTab(tab));
  // Keep the selected/recent copy. The oldest surplus goes first, independent of query order.
  const ordered = [...tabs].sort((a, b) => Number(b.active === true) - Number(a.active === true) || (b.lastAccessed || 0) - (a.lastAccessed || 0) || a.id - b.id);
  const keeper = new Map();
  for (const tab of ordered) if (owned(tab) && !keeper.has(conversationForTab(tab))) keeper.set(conversationForTab(tab), tab.id);
  const activity = policy.conversationActivityAt || {};
  // Order by model work. Recent user access separately vetoes ordinary idle closure;
  // reading an old chat must not make its model work look active or change reuse policy.
  const reading = tab => {
    if (tab.active) return true;
    const age = Date.now() - tab.lastAccessed;
    return Number.isFinite(tab.lastAccessed) && tab.lastAccessed > 0 && age >= 0 &&
      Number.isFinite(policy.idleCloseAfterMs) && policy.idleCloseAfterMs > 0 && age < policy.idleCloseAfterMs;
  };
  const candidates = ordered.filter(owned).sort((a, b) =>
    Number(keeper.get(conversationForTab(b)) !== b.id) - Number(keeper.get(conversationForTab(a)) !== a.id) ||
    (activity[conversationForTab(a)] || 0) - (activity[conversationForTab(b)] || 0) || a.id - b.id);
  let remaining = [...tabs];
  for (const tab of candidates) {
    if (!current()) return remaining;
    const conversationId = conversationForTab(tab);
    if (!Number.isInteger(tab.id) || tab.pinned) continue;
    const duplicate = keeper.get(conversationId) !== tab.id && remaining.some(other => other.id !== tab.id && conversationForTab(other) === conversationId);
    if (protectedChats.has(conversationId)) continue;
    // App policy can release an idle page without retiring its durable worker/chat.
    // Keep a selected or recently read page; terminal/duplicate cleanup keeps its own rules.
    if (!duplicate && !retired.has(conversationId) && !closable.has(conversationId)) continue;
    const idlePage = !duplicate && !retired.has(conversationId);
    if (idlePage && reading(tab)) continue;
    const source = { tab: tab.id, documentId: tabDocuments[String(tab.id)], navigationEpoch: tabEpochs[String(tab.id)] };
    if (!ownsDocument(source) || journalCountForConversation(conversationId) > 0) continue;
    const cancelledClaims = (Array.isArray(policy.cancelledDecisionClaims) ? policy.cancelledDecisionClaims : [])
      .filter(claim => claim.conversationId === conversationId);
    const cancelledDecisions = cancelledClaims.filter(claim => claim.owner === `${source.tab}:${source.documentId}:${source.navigationEpoch}`);
    // Cancellation names a document, not every future tab that happens to reopen its chat.
    if (cancelledClaims.length && !cancelledDecisions.length) continue;
    try {
      const observed = await chrome.tabs.get(tab.id);
      if (!current()) return remaining;
      if (observed.pinned || (idlePage && reading(observed)) || conversationFromUrl(observed.url) !== conversationId || observed.pendingUrl) continue;

      const proof = await tabReply(tab.id, { type: 'clf-tab-close-check', conversationId,
        ...(cancelledDecisions.length ? { cancelledDecisions } : {}) }, { documentId: source.documentId });
      if (!current()) return remaining;
      if (proof?.safe !== true || proof.conversationId !== conversationId || proof.navigationEpoch !== source.navigationEpoch || !ownsDocument(source)) continue;
      // Tidying is this extension's decision, not the user's: report it as such, so the app does
      // not pause the chat's recovery as if its owner had closed it (2026-09-26: a stopped prime
      // was pruned four times and each close read as "closed deliberately", which blocked its
      // automatic restart for good).
      // Queue onRemoved behind the actual API result (the Internal host may emit it
      // before remove resolves). An attempted/rejected removal is not origin proof.
      const removed = await serializeTab(tab.id, async () => {
        const latest = await chrome.tabs.get(tab.id);
        if (!current() || latest.pinned || (idlePage && reading(latest)) || latest.pendingUrl || conversationFromUrl(latest.url) !== conversationId || !ownsDocument(source) || journalCountForConversation(conversationId) > 0) return false;
        if (!await mayClose(latest) || !current() || !ownsDocument(source)) return false;
        await chrome.tabs.remove(tab.id);
        tabRemovals[String(tab.id)] = { ...source, conversationId };
        tabRemovals = Object.fromEntries(Object.entries(tabRemovals).slice(-1000));
        await persistLive();
        return true;
      });
      if (removed) remaining = remaining.filter(other => other.id !== tab.id);
    } catch { /* Missing document, navigation or unreadable draft state is not close permission. */ }
  }
  return remaining;
}

/**
 * Pairs a worker that has no token yet, unless the user disconnected it on purpose.
 *
 * Nothing else pairs on its own: `/pair` used to run only from the popup or from a request a
 * ChatGPT page triggered. A freshly loaded extension (new id, empty storage) therefore stayed
 * unpaired until someone opened the popup (#568). Once paired, the open ChatGPT pages get their
 * recorders back, since they had nothing to report to until now.
 */
async function ensurePaired() {
  if (token !== null || disconnected) return false;
  const result = await provision();
  if (!result || !result.ok) return false;
  // Attach the wake channel now rather than on the next 30-second maintenance pass.
  try { connectWakeSocket(); } catch { /* The next maintenance pass attaches it. */ }
  await restoreOpenChatgptTabs().catch(() => undefined);
  return true;
}

let liveSteerFlight = null;
let liveSteerAgain = false;
function offerLiveSteers() {
  if (liveSteerFlight) { liveSteerAgain = true; return liveSteerFlight; }
  liveSteerFlight = (async () => {
    do {
      liveSteerAgain = false;
      const intent = connectionEpoch;
      const current = () => intent === connectionEpoch && Boolean(token) && !disconnected;
      if (!current()) return;
      const reply = await call('/input/steers');
      if (!current() || !reply.ok || !Array.isArray(reply.data?.inputs) || !reply.data.inputs.length) continue;
      let timer;
      let tabs;
      try {
        tabs = await Promise.race([chrome.tabs.query({ url: CHATGPT_TAB_URLS }),
          new Promise(resolve => { timer = setTimeout(() => resolve(null), 5000); })]);
      } finally { clearTimeout(timer); }
      if (!current() || !Array.isArray(tabs)) return;
      for (const input of reply.data.inputs.slice(0, 50)) {
        const target = cleanConversationId(input?.conversationId);
        if (!target || providerForConversation(target) !== 'chatgpt' || !/^[a-f0-9-]{36}$/i.test(input.id) ||
            !(input.steerNow === true || input.steerTurnId && input.directTurn?.questionId && input.steerTurnId === input.directTurn.id)) continue;
        if (browserRepairActions.has(target)) { steersWaitingForRepair.add(target); continue; }
        const matching = tabs.filter(tab => !tab.pendingUrl && !tab.frozen && !tab.discarded && conversationFromUrl(tab.url) === target);
        const elected = inputOpenings[input.id];
        const tab = elected ? matching.find(tab => elected.tab === tab.id && elected.stage === 'ready' && elected.conversationId === target) :
          matching.length === 1 ? matching[0] : null;
        if (!tab || !current()) continue;
        const documentId = tabDocuments[String(tab.id)];
        const source = { tab: tab.id, documentId, navigationEpoch: tabEpochs[String(tab.id)] };
        if (!documentId || !ownsDocument(source)) continue;
        // Reuse the normal election and single offer owner. No fresh tab,
        // navigation, repair bypass, claim or Send is allowed in this lane.
        if (!elected) {
          if (Object.keys(inputOpenings).length >= 1000) continue;
          inputOpenings[input.id] = { tab: tab.id, stage: 'ready', conversationId: target };
        }
        liveSteerElections.set(input.id, { revision: ++liveSteerElectionRevision, target });
        steeringChats.add(target);
        await persistLive();
        if (!current() || !ownsDocument(source) || inputOpenings[input.id]?.tab !== tab.id) continue;
        if (browserRepairActions.has(target)) { steersWaitingForRepair.add(target); continue; }
        offerDesktopInput(tab.id, desktopInputOffer(input, target));
      }
    } while (liveSteerAgain);
  })().finally(() => { liveSteerFlight = null; });
  return liveSteerFlight;
}

function maintain(woken = false) {
  // Alarm, observation-drain and startup can arrive while tabs.create is awaiting Chrome.
  // Share the whole scan/create pass so one outbox UUID cannot acquire two tabs before ACK.
  if (maintenanceFlight) {
    maintenanceAgain ||= woken;
    if (woken) void offerLiveSteers().catch(() => undefined);
    return maintenanceFlight;
  }
  maintenanceFlight = (async () => {
    do { maintenanceAgain = false; await maintainOnce(); } while (maintenanceAgain);
  })().finally(() => { maintenanceFlight = null; });
  return maintenanceFlight;
}

/**
 * Reloads this extension into the newer build the app ships, when nothing would be cut off.
 *
 * Chrome keeps running the old service worker after the folder changes, so an app update used to
 * leave every user on the old extension until they found Reload in chrome://extensions. The app
 * now offers the newer build in `/status`; this waits until the app runs no tool call, no input
 * or command is in flight and every ChatGPT page answers that it is idle, then has the app update
 * the folder and reloads at once. `onInstalled` re-injects the open ChatGPT tabs afterwards.
 * One attempt per (running build, offered build): an extension loaded from some other folder
 * would come back as the same old build, and must not reload again and again.
 */
/**
 * The extension follows the app it is paired with.
 *
 * Its texts use the app's interface language (i18n.js reads `appLanguage`), not Chrome's. And a
 * reinstalled extension, whose new id starts with empty storage, takes back the preferences the
 * app kept for it; values stored here always win over the app's copy.
 */
const APP_LANGUAGE_KEY = 'appLanguage';
const APP_LANGUAGES = new Set(['en', 'de', 'es', 'fr', 'pt-BR', 'pt-PT', 'ru', 'tr', 'vi', 'ja', 'ko', 'zh-CN', 'zh-TW']);
async function followApp(data) {
  const stored = await chrome.storage.local.get([APP_LANGUAGE_KEY, RENDER_STREAM_KEY, SHOW_TIMES_KEY]);
  const patch = {};
  if (APP_LANGUAGES.has(data?.language) && stored[APP_LANGUAGE_KEY] !== data.language) patch[APP_LANGUAGE_KEY] = data.language;
  const kept = data?.browserPreferences;
  if (kept && typeof kept.overwrite === 'boolean' && typeof kept.durations === 'boolean' &&
      !(RENDER_STREAM_KEY in stored) && !(SHOW_TIMES_KEY in stored)) {
    patch[RENDER_STREAM_KEY] = kept.overwrite;
    patch[SHOW_TIMES_KEY] = kept.durations;
  }
  if (Object.keys(patch).length) await chrome.storage.local.set(patch);
}

/**
 * "Open in ChatGPT" from the app, shown in this browser: the chat's tab if it has one, else a new
 * one. The app asks here rather than the OS, which can pick another browser or account (#882).
 */
/** Exports this worker has already handed to a page, so the next /status does not hand them out twice. */
const imageExportsInFlight = new Set();
const videoExportsInFlight = new Set();
const videoExportClaims = new Map();
/** How long a page may take to fetch and encode one original image. */
const IMAGE_EXPORT_PAGE_MS = 45_000;
const VIDEO_EXPORT_PAGE_MS = 170_000;

/**
 * A generated image's original for the app's image export (#889): the tab showing the chat fetches
 * the image its own page shows, and this worker posts the bytes, or the page's refusal, to the app.
 */
async function runImageExports(jobs) {
  if (!Array.isArray(jobs)) return;
  for (const job of jobs.slice(0, 4)) {
    const nonce = typeof job?.nonce === 'string' && /^[0-9a-f-]{36}$/i.test(job.nonce) ? job.nonce : null;
    const conversationId = cleanConversationId(job?.conversationId);
    const messageId = typeof job?.messageId === 'string' && /^[A-Za-z0-9_:.-]{1,190}$/.test(job.messageId) ? job.messageId : '';
    const assetId = typeof job?.assetId === 'string' && /^(?:[A-Za-z0-9_-]{1,160}|sandbox:\/mnt\/data\/[^\s\\?#]{1,500}\.(?:png|jpe?g|webp))$/i.test(job.assetId) &&
      !job.assetId.split('/').some(part => part === '.' || part === '..') ? job.assetId : '';
    if (!nonce || !conversationId || !messageId || !assetId || imageExportsInFlight.has(nonce)) continue;
    imageExportsInFlight.add(nonce);
    void (async () => {
      let answer = null;
      try {
        const tabs = await chrome.tabs.query({ url: CHATGPT_TAB_URLS });
        const [tab] = tabs.filter(candidate => conversationForTab(candidate) === conversationId).sort((a, b) => a.id - b.id);
        answer = tab
          ? await tabReply(tab.id, { type: 'clf-image-export', conversationId, messageId, assetId }, undefined, IMAGE_EXPORT_PAGE_MS)
          : { error: 'not_open' };
      } catch { answer = null; }
      const body = answer && typeof answer.data === 'string'
        ? { nonce, data: answer.data }
        : { nonce, error: typeof answer?.error === 'string' ? answer.error.slice(0, 40) : 'not_rendered' };
      await call('/image-export', { method: 'POST', body: JSON.stringify(body) });
    })().catch(() => undefined).finally(() => setTimeout(() => imageExportsInFlight.delete(nonce), 120_000));
  }
}

/** Original generated videos are streamed by the exact chat document in bounded chunks. */
async function runVideoExports(jobs) {
  if (!Array.isArray(jobs)) return;
  for (const job of jobs.slice(0, 2)) {
    const nonce = typeof job?.nonce === 'string' && /^[0-9a-f-]{36}$/i.test(job.nonce) ? job.nonce : null;
    const conversationId = cleanConversationId(job?.conversationId);
    const messageId = typeof job?.messageId === 'string' && /^[A-Za-z0-9_:.-]{1,190}$/.test(job.messageId) ? job.messageId : '';
    const assetId = typeof job?.assetId === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(job.assetId) ? job.assetId : '';
    const mimeType = job?.mimeType === 'video/mp4' || job?.mimeType === 'video/webm' ? job.mimeType : null;
    const maxBytes = Number.isSafeInteger(job?.maxBytes) && job.maxBytes > 0 && job.maxBytes <= 256 * 1024 * 1024 ? job.maxBytes : 0;
    const chunkBytes = Number.isSafeInteger(job?.chunkBytes) && job.chunkBytes >= 64 * 1024 && job.chunkBytes <= 1024 * 1024 ? job.chunkBytes : 0;
    if (!nonce || !conversationId || !messageId || !assetId || !mimeType || !maxBytes || !chunkBytes || videoExportsInFlight.has(nonce)) continue;
    videoExportsInFlight.add(nonce);
    void (async () => {
      let answer = null;
      try {
        const tabs = await chrome.tabs.query({ url: CHATGPT_TAB_URLS });
        const [tab] = tabs.filter(candidate => conversationForTab(candidate) === conversationId).sort((a, b) => a.id - b.id);
        const source=tab?{tab:tab.id,documentId:tabDocuments[String(tab.id)],navigationEpoch:tabEpochs[String(tab.id)]}:null;
        if(source&&ownsDocument(source)){
          const claim={...source,nonce,conversationId,messageId,assetId,mimeType,maxBytes,chunkBytes,provider:providerForUrl(tab.url)};
          videoExportClaims.set(nonce,claim);
          answer=await tabReply(tab.id,{type:'clf-video-export',nonce,conversationId,messageId,assetId,mimeType,maxBytes,chunkBytes},{documentId:source.documentId},VIDEO_EXPORT_PAGE_MS);
        }else answer={error:'not_open'};
      } catch { answer = null; }
      if (!answer?.ok) await call('/video-export/chunk', { method: 'POST', body: JSON.stringify({ nonce, error: typeof answer?.error === 'string' ? answer.error.slice(0, 40) : 'not_rendered' }) });
    })().catch(() => undefined).finally(() => {videoExportClaims.delete(nonce);setTimeout(() => videoExportsInFlight.delete(nonce), 240_000)});
  }
}

/**
 * Keeps the app's grouped pages from being paused (#128).
 *
 * Chrome freezes the tabs of a collapsed tab group within seconds, and a frozen page neither
 * sends nor records. A page told to keep awake holds a Web Lock, which Chrome's freezing rules
 * exempt. This pass tells each ChatGPT page in the app's group to hold it and each page that
 * left the group (or a placement switched back to the window) to let go, once per document.
 * A page Chrome froze before it could take the lock cannot hear anything, so the group is opened
 * for it (which unfreezes it); once every grouped page holds its lock, a group opened that way
 * is collapsed again unless the user is reading one of its tabs.
 */
let keepAwakeTabs = null;
let groupOpenedForWake = null;
let keepAwakeFlight = null;
let keepAwakePending = null;
async function keepAwakeState() {
  if (!keepAwakeTabs) {
    const stored = (await chrome.storage.session.get('keepAwakeTabs')).keepAwakeTabs;
    keepAwakeTabs = stored && typeof stored === 'object' ? stored : {};
  }
  return keepAwakeTabs;
}
async function noteKeepAwake(tabId, documentId, on) {
  const told = await keepAwakeState();
  if (on) told[String(tabId)] = documentId;
  else delete told[String(tabId)];
  await chrome.storage.session.set({ keepAwakeTabs: told });
}
function syncKeepAwake(tabs, everyTab = true) {
  // Coalesce group bookkeeping behind one owner. A sleeping document must not
  // hold maintenance (and the next outbox publication) through N reply budgets.
  const pending = everyTab || !keepAwakePending ? { tabs: new Map(), everyTab, observation: maintenancePhaseSequence, intent: connectionEpoch } : keepAwakePending;
  for (const tab of tabs) if (Number.isInteger(tab?.id)) pending.tabs.set(tab.id, { ...tab });
  keepAwakePending = pending;
  if (keepAwakeFlight) return keepAwakeFlight;
  keepAwakeFlight = (async () => {
    while (keepAwakePending) {
      const request = keepAwakePending; keepAwakePending = null;
      const current = () => request.intent === connectionEpoch;
      const latest = () => request.observation === maintenancePhaseSequence && !keepAwakePending;
      await syncKeepAwakeNow([...request.tabs.values()], request.everyTab, current, latest);
    }
  })().finally(() => { keepAwakeFlight = null; });
  return keepAwakeFlight;
}
async function syncKeepAwakeNow(tabs, everyTab, current, latest) {
  const told = await keepAwakeState();
  const group = groupsAvailable() ? await storedBackgroundGroup() : null;
  if (!current()) return;
  let waiting = false;
  for (const observed of tabs) {
    if (!current()) return;
    if (!Number.isInteger(observed?.id)) continue;
    const tab = await chrome.tabs.get(observed.id).catch(() => null);
    if (!current()) return;
    if (!tab) continue;
    const key = String(tab.id);
    const documentId = tabDocuments[key];
    const source = { tab: tab.id, documentId, navigationEpoch: tabEpochs[key] };
    const want = groupsAvailable() && Boolean(group) && tab.groupId === group.id;
    const stillWants = async expected => {
      const live = await chrome.tabs.get(tab.id).catch(() => null);
      const activeGroup = groupsAvailable() ? await storedBackgroundGroup() : null;
      return current() && ownsDocument(source) && Boolean(live) &&
        (Boolean(activeGroup) && live.groupId === activeGroup.id) === expected &&
        (!expected || activeGroup.id === group.id);
    };
    if (want && (!documentId || told[key] !== documentId)) {
      if (tab.frozen === true || !documentId) {
        waiting = true;
        if (tab.frozen === true && group.collapsed === true && groupOpenedForWake === null) {
          const activeGroup = groupsAvailable() ? await storedBackgroundGroup() : null;
          if (!current() || activeGroup?.id !== group.id) continue;
          await chrome.tabGroups.update(group.id, { collapsed: false }).then(() => { groupOpenedForWake = group.id; }, () => undefined);
        }
        continue;
      }
      if (!ownsDocument(source) || !await stillWants(true)) { waiting = true; continue; }
      const reply = await tabReply(tab.id, { type: 'clf-keep-awake', on: true }, { documentId });
      if (!current()) return;
      if (!ownsDocument(source) || !await stillWants(true)) { waiting = true; continue; }
      if (reply?.ok === true) await noteKeepAwake(tab.id, documentId, true);
      else waiting = true;
    } else if (!want && told[key] !== undefined) {
      const previous = told[key];
      if (documentId && previous === documentId) {
        if (!ownsDocument(source)) continue;
        await tabReply(tab.id, { type: 'clf-keep-awake', on: false }, { documentId });
        if (!current() || !ownsDocument(source) || told[key] !== previous || !await stillWants(false)) continue;
      }
      if (!current() || told[key] !== previous) continue;
      await noteKeepAwake(tab.id, null, false);
    }
  }
  if (everyTab && latest()) {
    for (const key of Object.keys(told)) if (!tabs.some(tab => String(tab.id) === key)) {
      if (!current() || !latest()) return;
      await noteKeepAwake(key, null, false);
    }
  }
  if (everyTab && groupOpenedForWake !== null && !waiting && current() && latest()) {
    const id = groupOpenedForWake;
    const activeGroup = groupsAvailable() ? await storedBackgroundGroup() : null;
    const live = await chrome.tabs.query({ groupId: id }).catch(() => null);
    if (!current() || !latest() || !Array.isArray(live)) return;
    groupOpenedForWake = null;
    if (activeGroup?.id === id && !live.some(tab => tab.groupId === id && tab.active === true)) {
      await chrome.tabGroups.update(id, { collapsed: true }).catch(() => undefined);
    }
  }
}

async function revealChats(ids) {
  if (!Array.isArray(ids)) return;
  for (const raw of ids.slice(0, 5)) {
    const conversationId = cleanConversationId(raw);
    if (!conversationId) continue;
    await createChatTab(providerConversationUrl(conversationId), false, true, conversationId);
  }
}

/**
 * The chat selected in the app becomes the selected tab of the app's Background chats window
 * (#1249). Selecting a tab never focuses its window, and nothing is opened or moved: a chat
 * without a tab there, or a tab in the user's own windows, is left as it is.
 */
async function followChat(raw) {
  // #128: in tab-group mode a selection in the app never changes the user's window.
  if (backgroundPlacement === 'group') return;
  const conversationId = cleanConversationId(raw);
  if (!conversationId) return;
  const window = await storedBackgroundWindow();
  if (!Number.isInteger(window?.id)) return;
  const tabs = await chrome.tabs.query({ url: CHATGPT_TAB_URLS, windowId: window.id });
  const [tab] = tabs.filter(candidate => candidate.windowId === window.id && conversationForTab(candidate) === conversationId)
    .sort((a, b) => a.id - b.id);
  if (tab && !tab.active && await managedWindowHasTab(tab)) await chrome.tabs.update(tab.id, { active: true });
}

const selectedChatFlights = new Map();
let selectedChatOpenings = {};
function ensureSelectedChat(request) {
  const conversationId = cleanConversationId(request?.conversationId), selectionToken = request?.token;
  if (!conversationId || typeof selectionToken !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(selectionToken)) return;
  if (selectedChatFlights.has(conversationId)) return;
  const flight = (async () => {
    await load();
    const report = (phase, retryAt, reason) => call('/selected-chat/readiness', { method: 'POST',
      body: JSON.stringify({ token: selectionToken, phase, ...(retryAt ? { retryAt } : {}), ...(reason ? { reason } : {}) }) });
    try {
    const tabs = await chrome.tabs.query({ url: CHATGPT_TAB_URLS });
    const candidates = tabs.filter(tab => conversationForTab(tab) === conversationId).sort((a, b) => a.id - b.id);
    let tab = candidates.find(tab => tabConversations[String(tab.id)] === conversationId) || candidates[0];
    if (!tab) {
      // One explicit selection can open once. Closing it (or an ambiguous
      // creation during worker shutdown) needs a new selection/Send intent.
      if (selectedChatOpenings[selectionToken]) { await report('refused', null, 'opening-spent'); return; }
      selectedChatOpenings[selectionToken] = { conversationId, opening: true };
      await persistLive();
      try { tab = await createChatTab(providerConversationUrl(conversationId), true, false, conversationId); }
      catch { await report('refused', null, 'opening-failed'); return; }
    }
    if (Number.isInteger(tab?.id)) {
      selectedChatOpenings[selectionToken] = { ...selectedChatOpenings[selectionToken], conversationId, tabId: tab.id };
      await persistLive();
    }
    if (!Number.isInteger(tab?.id)) { await report('refused', null, 'opening-failed'); return; }
    const latest = await chrome.tabs.get(tab.id).catch(() => null);
    if (!latest || conversationForTab(latest) !== conversationId) { await report('refused', null, 'tab-changed'); return; }
    if (latest.discarded || latest.frozen) {
      // One explicit selection may wake its exact suspended tab. Persist before
      // activation; status polling cannot repeatedly switch tabs or reload work.
      if (!selectedChatOpenings[selectionToken].awakened && !latest.pendingUrl && await managedWindowHasTab(latest)) {
        selectedChatOpenings[selectionToken].awakened = true; await persistLive();
        const before = await chrome.tabs.get(tab.id).catch(() => null);
        if (!before || before.pendingUrl || conversationForTab(before) !== conversationId) { await report('refused', null, 'tab-changed'); return; }
        if (await managedWindowHasTab(before)) await chrome.tabs.update(tab.id, { active: true });
      }
      await report('reconnecting', null, 'tab-suspended'); return;
    }
    // A pending navigation is not the same as a subresource keeping Chrome's
    // loading flag set. An already elected, exact live recorder can prove readiness
    // without reloading or injecting anything into the old document.
    if (latest.pendingUrl) { await report('loading', null, 'page-loading'); return; }
    const documentId = tabDocuments[String(tab.id)];
    if (latest.status === 'loading') {
      if (!documentId || conversationFromUrl(latest.url) !== conversationId || tabConversations[String(tab.id)] !== conversationId) {
        await report('loading', null, 'page-loading'); return;
      }
      const ready = await tabReply(tab.id, { type: 'clf-selection-ready', conversationId }, { documentId });
      const after = await chrome.tabs.get(tab.id).catch(() => null);
      if (!after || after.pendingUrl || after.discarded || after.frozen || conversationFromUrl(after.url) !== conversationId ||
          tabDocuments[String(tab.id)] !== documentId || tabConversations[String(tab.id)] !== conversationId) {
        await report('reconnecting', null, 'companion-document'); return;
      }
      await report(ready?.ok === true && ready.recorderVersion === PAGE_RECORDER_VERSION && ready.conversationId === conversationId
        ? 'ready' : ready?.retryAt > Date.now() ? 'history-wait' : 'loading', ready?.retryAt,
        ready?.ok === true && ready.recorderVersion === PAGE_RECORDER_VERSION && ready.conversationId === conversationId ? null : 'page-loading');
      return;
    }
    if (!documentId) { await restoreChatgptTab(tab.id); await report('reconnecting', null, 'companion-document'); return; }
    const current = () => tabDocuments[String(tab.id)] === documentId && tabConversations[String(tab.id)] === conversationId;
    if (!await restoreChatgptTab(tab.id, current, documentId) || !current()) { await report('reconnecting', null, 'companion-document'); return; }
    const ready = await tabReply(tab.id, { type: 'clf-selection-ready', conversationId }, { documentId });
    if (!current()) { await report('reconnecting', null, 'companion-document'); return; }
    await report(ready?.ok === true && ready.recorderVersion === PAGE_RECORDER_VERSION ? 'ready'
      : ready?.retryAt > Date.now() ? 'history-wait' : 'loading', ready?.retryAt, ready?.ok === true ? null : 'provider-unconfirmed');
    } catch { await report('refused', null, 'probe-failed').catch(() => undefined); }
  })().finally(() => { if (selectedChatFlights.get(conversationId) === flight) selectedChatFlights.delete(conversationId); });
  selectedChatFlights.set(conversationId, flight);
  void flight.catch(() => undefined);
}

let extensionReloadPending = false;
/**
 * Why an offered extension update has not happened yet, reported with the next `/status` so the
 * app can log it once. Without it, an update that never ran left no trace anywhere: on 2026-10-03
 * an idle browser kept the old build after the app updated, and nothing said which check held it.
 */
let extensionUpdateHold = null;
/**
 * Firefox runs the signed add-on installed from its .xpi and updates it through its own update
 * manifest; the folder the app keeps for Chromium is not what Firefox loads, so reloading would
 * only reload the same build. `runtime.getBrowserInfo` exists only in Firefox.
 */
function updatedByBrowser() {
  return typeof chrome.runtime.getBrowserInfo === 'function';
}

async function reloadForExtensionUpdate(offer, liveOpenings, liveCommands) {
  if (extensionReloadPending) return;
  if (updatedByBrowser()) { extensionUpdateHold = offer ? 'browser-updates-itself' : null; return; }
  if (!offer || typeof offer.build !== 'string' || !/^[0-9a-f]{12}$/.test(offer.build)) { extensionUpdateHold = null; return; }
  await workerStampReady;
  if (!workerStampValue || workerStampValue === offer.build) { extensionUpdateHold = null; return; }
  // A chat with an agent or an active Goal is usually just waiting; only running work counts.
  if (offer.busy !== false) { extensionUpdateHold = 'app-busy'; return; }
  // A queued request with no elected page has not started sending. It must not
  // prevent the Companion update that may be needed to deliver that request.
  if ([...liveOpenings].some(id => inputOpenings[id])) { extensionUpdateHold = 'sending'; return; }
  if (liveCommands.size) { extensionUpdateHold = 'commands'; return; }
  const attempt = `${workerStampValue}>${offer.build}`;
  if ((await chrome.storage.local.get('extensionReloadAttempt')).extensionReloadAttempt === attempt) { extensionUpdateHold = 'already-tried'; return; }
  for (const tab of await chrome.tabs.query({ url: CHATGPT_TAB_URLS })) {
    if (!Number.isInteger(tab.id) || tab.discarded === true) continue;
    const ping = await tabReply(tab.id, { type: 'clf-recorder-ping' }).catch(() => null);
    // A page that cannot answer has nothing running here. One that answers without `busy` runs an
    // older recorder that cannot say, so it is treated as busy.
    if (ping && ping.busy !== false) { extensionUpdateHold = 'chat-busy'; return; }
  }
  extensionReloadPending = true;
  try {
    const prepared = await call('/extension/update', { method: 'POST', body: '{}' });
    if (!prepared.ok || prepared.data?.ready !== true || prepared.data.build !== offer.build) { extensionUpdateHold = 'folder-not-ready'; return; }
    extensionUpdateHold = null;
    await chrome.storage.local.set({ extensionReloadAttempt: attempt });
    chrome.runtime.reload();
  } finally {
    extensionReloadPending = false;
  }
}

async function maintainOnce() {
  const snapshotRevision = liveSteerElectionRevision;
  const observation = ++maintenancePhaseSequence;
  const phase = stage => {
    if (maintenancePhase?.observation === observation)
      maintenancePhase = { observation, stage, since: Date.now() };
  };
  maintenancePhase = { observation, stage: 'starting', since: Date.now() };
  try {
  // The app decides whether there is recovery work; a worker holding no tabs is not a worker
  // with nothing to do, it is the one that has to open the chat the app is owed.
  if (token === null) {
    phase('render-release');
    await activeTabs?.revoke();
    phase('pairing');
    if (!(await ensurePaired().catch(() => false)) || token === null) return;
  }
  const intent = connectionEpoch;
  let observedTabs = [];
  phase('tabs-query');
  // A read-only Chrome query can remain pending across suspend/resume. Do not let it
  // pin this single maintenance owner forever, and do not treat an unknown tab list
  // as an empty list (which could open or prune the wrong document).
  let tabQueryTimer;
  try {
    const tabs = await Promise.race([
      chrome.tabs.query({ url: CHATGPT_TAB_URLS }),
      new Promise(resolve => { tabQueryTimer = setTimeout(() => resolve(null), 5000); })
    ]);
    if (!Array.isArray(tabs)) return;
    observedTabs = tabs;
  } catch { return; }
  finally { clearTimeout(tabQueryTimer); }
  phase('account-routing');
  await geminiRouting.observe(observedTabs.filter(tab => providerForUrl(tab.url) === 'gemini'));
  const openConversations = [...new Set(observedTabs.map(conversationForTab).filter(Boolean))];
  // Observe login in an existing regular-profile page; extension pairing alone is not login.
  const loginTab = observedTabs.find(tab => providerForUrl(tab.url) === selectedProvider && !tab.incognito && !tab.discarded && !tab.frozen && tab.status !== 'loading' &&
    typeof tab.id === 'number' && typeof tabDocuments[String(tab.id)] === 'string' && providerLoginDocument(tab.url));
  const loginEpoch = loginTab ? tabEpochs[String(loginTab.id)] : undefined;
  const loginDocument = loginTab ? tabDocuments[String(loginTab.id)] : undefined;
  phase('login-check');
  const loginResult = loginTab
    ? await chatGptSignedIn(loginTab.id).catch(() => null) : null;
  const chatGptSignedInState = loginTab && loginDocument && tabDocuments[String(loginTab.id)] === loginDocument &&
    tabEpochs[String(loginTab.id)] === loginEpoch ? loginResult : null;
  if (intent !== connectionEpoch || !token || disconnected) return;
  // A discarded or frozen tab still answers the query with its URL, but its page is gone or
  // suspended: nothing the app owes that chat — recording, input, a wake — can arrive until
  // it is reloaded, and no close or silence path will ever say so. Report the shells
  // separately so the app can tell "open" from "alive". (`frozen` exists on Chrome 132+;
  // older versions simply report undefined.)
  const stalledConversations = [...new Set(observedTabs
    .filter((tab) => tab && (tab.discarded === true || tab.frozen === true))
    .map(conversationForTab)
    .filter(Boolean))];
  // Without access to chatgpt.com no content script runs, so nothing on a page could ever answer:
  // a revoked Firefox permission, or Chrome's site access "On click". The app says so in Setup.
  const selectedOrigin = selectedProvider === 'claude' ? 'https://claude.ai/*' : selectedProvider === 'chatgpt' ? 'https://chatgpt.com/*' : 'https://gemini.google.com/*';
  phase('site-access');
  const chatgptAccess = typeof chrome.permissions?.contains === 'function'
    ? await chrome.permissions.contains({ origins: [selectedOrigin] }).catch(() => undefined) : undefined;
  if (intent !== connectionEpoch || !token || disconnected) return;
  // Transport support is independent of the preference for NEW chats. The app's native-output
  // registry gates each provider exporter; switching that preference cannot disable old media.
  phase('http-status');
  const reply = await call('/status', { method: 'POST', body: JSON.stringify({ openConversations, stalledConversations, canReveal: true, canExportImages: true, canExportVideos: true,
    managedWindows: true, provider: selectedProvider, chatGptSignedIn: chatGptSignedInState, ...(typeof chatgptAccess === 'boolean' ? { chatgptAccess } : {}),
    ...(extensionUpdateHold ? { updateHold: extensionUpdateHold } : {}) }) });
  if (intent !== connectionEpoch || !token || disconnected) return;
  if (!reply.ok || !reply.data) { phase('render-release'); await activeTabs?.revoke(); return; }
  const offeredInputs = Array.isArray(reply.data.inputs) ? reply.data.inputs : [];
  const isSteer = input => input?.steerNow === true || input?.steerTurnId && input.directTurn?.questionId &&
    input.steerTurnId === input.directTurn.id;
  steeringChats = new Set([...offeredInputs.filter(isSteer).map(input => cleanConversationId(input.conversationId)).filter(Boolean),
    ...[...liveSteerElections.values()].filter(row => row.revision > snapshotRevision).map(row => row.target)]);
  const nextProvider = ['chatgpt', 'gemini', 'claude'].includes(reply.data.provider) ? reply.data.provider : 'gemini';
  if (nextProvider !== selectedProvider) {
    selectedProvider = nextProvider;
    // Re-run this same owner with the newly selected provider; no app or extension restart.
    void maintain(true);
  }
  phase('background-placement');
  await rememberBackgroundPlacement(reply.data.backgroundPlacement);
  await establishStartupWindow(reply.data.windowStartup).catch(() => undefined);
  const liveChats = new Set(Array.isArray(reply.data.nonDiscardableConversations) ? reply.data.nonDiscardableConversations : []);
  const liveOpenings = new Set(Array.isArray(reply.data.inputOpeningIds) ? reply.data.inputOpeningIds : []);
  const liveCommands = new Set(Array.isArray(reply.data.commandIds) ? reply.data.commandIds : []);
  void reloadForExtensionUpdate(reply.data.extensionUpdate, liveOpenings, liveCommands).catch(() => undefined);
  void followApp(reply.data).catch(() => undefined);
  void revealChats(reply.data.reveals).catch(() => undefined);
  void followChat(reply.data.follow).catch(() => undefined);
  for (const request of Array.isArray(reply.data.selectedChats) ? reply.data.selectedChats : []) ensureSelectedChat(request);
  void runImageExports(reply.data.imageExports).catch(() => undefined);
  void runVideoExports(reply.data.videoExports).catch(() => undefined);
  const renderingWanted = tab => {
    if (intent !== connectionEpoch || !token || disconnected) return false;
    if (liveChats.has(conversationForTab(tab))) return true;
    try {
      const url = new URL(tab.url);
      // A worker/resume owns a command before it owns a provider conversation.
      // Discard protection alone does not let a minimized page paint its editor.
      // Reuse the created-tab custody and the app's current command publication.
      const custody = discardProtectedTabs[String(tab.id)];
      const queryCommand = url.searchParams.get('clf'), hashCommand = new URLSearchParams(url.hash.slice(1)).get('clf');
      if (custody && custody !== true && liveCommands.has(custody.commandId) &&
          Date.now() >= custody.at && Date.now() - custody.at < COMMAND_TAB_PROTECTION_MS &&
          !Object.prototype.hasOwnProperty.call(terminalDocuments, String(tab.id)) &&
          (!custody.documentId || custody.documentId === tabDocuments[String(tab.id)])) {
        // Once the provider conversation is bound, its ordinary live-chat grant
        // takes over. A manual move to another chat cannot borrow this opening.
        const start = custody.url ? new URL(custody.url) : null;
        if (!conversationFromUrl(tab.url) && providerForUrl(url) === providerForUrl(start) &&
            url.pathname === (start?.pathname || '/') &&
            (!queryCommand || !hashCommand || queryCommand === hashCommand) &&
            (queryCommand || hashCommand) === custody.commandId) return true;
      }
      const id = url.searchParams.get('cos-input') || new URLSearchParams(url.hash.slice(1)).get('cos-input');
      if (liveOpenings.has(id) && inputOpenings[id]?.tab === tab.id) return true;
      // Reuse has no input marker until native New Chat/Work -> Chat finishes.
      // Its elected document owns that one transition, including the home render.
      return Object.entries(inputOpenings).some(([inputId, opening]) =>
        liveOpenings.has(inputId) && opening.stage === 'preparing' && opening.tab === tab.id &&
        opening.documentId === tabDocuments[String(tab.id)] &&
        !Object.prototype.hasOwnProperty.call(terminalDocuments, String(tab.id)) &&
        (tab.url === opening.url && tabEpochs[String(tab.id)] === opening.navigationEpoch ||
          conversationFromUrl(opening.url) && providerHomeDocument(url, providerForUrl(opening.url)) && !id &&
          tabEpochs[String(tab.id)] >= opening.navigationEpoch && tabEpochs[String(tab.id)] <= opening.navigationEpoch + 1));
    } catch { return false; }
  };
  const refreshRendering = async (tabs) => {
    if (intent !== connectionEpoch || !token || disconnected) return;
    if (!await managedBackgroundCanRender()) { await activeTabs?.revoke().catch(() => undefined); renderingIssue = null; return; }
    const controller = getActiveRendering();
    if (!controller) { renderingIssue = 'debugger_unavailable'; return; }
    tabs ||= await chrome.tabs.query({ url: CHATGPT_TAB_URLS });
    if (intent === connectionEpoch && token && !disconnected) {
      try { await controller.set('policy', tabs.filter(renderingWanted), renderingWanted); }
      catch { renderingIssue = 'release_pending'; }
    }
    // Canonical active-session policy is installed before retiring a committed
    // command projection, so warm-up -> real ACK cannot suspend native rendering.
    const releases = [];
    for (const [id, receipt] of commandRenderingScopes) {
      if (liveCommands.has(id) && Date.now() < receipt.expiresAt) continue;
      commandRenderingScopes.delete(id);
      releases.push(controller.set(`command:${id}`, []).catch(() => { renderingIssue = 'release_pending'; }));
    }
    await Promise.all(releases);
  };
  // Quoted back exactly as they arrived. A token names the handout being answered, so that a
  // receipt this pass sends late cannot close a repair the app has since raised for a different
  // turn. An entry missing either half is not actionable and is dropped rather than guessed at.
  const repairs = (Array.isArray(reply.data.repairs) ? reply.data.repairs : [])
    .map((entry) => ({
      conversationId: cleanConversationId(entry && entry.conversationId),
      token: entry && typeof entry.token === 'string' ? entry.token : '',
      reason: typeof entry?.reason === 'string' ? entry.reason : '',
      requiresClaim: entry?.requiresClaim === true,
      continueFollows: entry?.continueFollows === true,
      suspended: entry?.reason === 'stalled',
      focus: Boolean(entry && entry.focus === true)
    }))
    .filter((entry) => entry.conversationId && entry.token &&
      (!repairYieldsToSteer(entry.reason) || !steeringChats.has(entry.conversationId)));
  // Fulfilling a due repair must not wait behind window layout, input preparation
  // or serial idle-tab probes. Keep the same single maintenance owner and receipt.
  dispatchBrowserRepairs(repairs, reply.data);
  // An open prime needs only its own document and rendering lease. A group-wide
  // layout or rendering pass can still be servicing workers in other tabs.
  const steerTabs = observedTabs.filter(tab => !tab.pendingUrl && !tab.frozen && !tab.discarded &&
    steeringChats.has(conversationForTab(tab)));
  const repairConversations = new Set([...repairs.map(entry => entry.conversationId), ...browserRepairFlights.keys()]);
  const earlySteers = offeredInputs.filter(input => isSteer(input) &&
    !browserRepairActions.has(cleanConversationId(input.conversationId)) &&
    steerTabs.some(tab => conversationForTab(tab) === cleanConversationId(input.conversationId)));
  if (earlySteers.length) {
    phase('input-delivery');
    await deliverDesktopInputs(earlySteers, reply.data.background === true, [], undefined, steerTabs);
  }
  const earlyInputs = offeredInputs.filter(input => ['gemini', 'chatgpt'].includes(input?.chatProvider) && !isSteer(input) &&
    !input.lifetime && !input.warmupRecovery && !input.recovery && !input.silenceTurnId &&
    !repairConversations.has(cleanConversationId(input.conversationId)));
  if (earlyInputs.length) {
    phase('input-delivery');
    await deliverDesktopInputs(earlyInputs, reply.data.background === true,
      Array.isArray(reply.data.reusableConversations) ? reply.data.reusableConversations.filter(id => !repairConversations.has(id)) : []);
  }
  const earlyIds = new Set([...earlySteers, ...earlyInputs].map(input => input.id));
  // Reuse the app's current work policy. Old history, pins and tab presence do not qualify.
  phase('render-policy');
  await refreshRendering(observedTabs);
  publishCompanionDiagnostics();
  connectWakeSocket();
  void pumpBrowserControl().catch(() => undefined);
  // Reuse this maintenance scan/cadence; recorder repair must never delay owed actions.
  void restoreSilentRecorders(observedTabs, intent).catch(() => undefined);
  phase('browser-preferences');
  await applyRequestedBrowserPreferences(reply.data.browserPreferenceRequest);
  void offerStopTurns(reply.data.stopTurns, reply.data.background === true);
  const bounds = reply.data.browserWindowBounds;
  if (bounds && Number.isInteger(bounds.width) && bounds.width > 0 && bounds.width <= 800 &&
      Number.isInteger(bounds.height) && bounds.height > 0 && bounds.height <= 600) {
    backgroundWindowBounds = { width: bounds.width, height: bounds.height,
      ...(Number.isInteger(bounds.left) && Number.isInteger(bounds.top) ? { left: bounds.left, top: bounds.top } : {}) };
  }
  phase('window-layout');
  const backgroundReady = await reconcileBackgroundWindow(reply.data);
  if (reply.data.placement) {
    phase('successor-placement');
    await placeSuccessorChat(reply.data.placement, null);
    phase('render-policy');
    await refreshRendering();
  }
  inspectRequestedModels(reply.data.modelCatalogRequest);
  phase('connector-identity');
  await rememberConnectorNames(reply.data.connectorNames);
  phase('connector-identity');
  await rememberConnectorApps(reply.data.connectorApps);
  inspectRequestedPluginRefresh(reply.data.pluginRefreshRequests, reply.data.background === true, reply.data.browserOnly === true);
  void inspectProjectCreates(reply.data.projectCreateRequests);
  // A repair's read-only page probe must yield to Steer. Once the repair
  // requests the action lease, let it settle before offering that same chat.
  const inputs = offeredInputs.filter(input => {
    if (earlyIds.has(input?.id)) return false;
    const conversation = cleanConversationId(input?.conversationId);
    if (!isSteer(input)) return !repairConversations.has(conversation);
    if (!browserRepairActions.has(conversation)) return true;
    steersWaitingForRepair.add(conversation);
    return false;
  }).sort((a, b) => Number(Boolean(isSteer(b))) - Number(Boolean(isSteer(a))));
  phase('input-delivery');
  await deliverDesktopInputs(inputs, reply.data.background === true,
    Array.isArray(reply.data.reusableConversations) ? reply.data.reusableConversations.filter(id => !repairConversations.has(id)) : [],
    reply.data.inputOpeningIds, undefined, snapshotRevision);
  // An elected input applies its own rendering policy before preparation or
  // offering. Group-wide lock bookkeeping must not queue its delivery behind
  // unrelated sleeping documents that each need a bounded browser reply.
  phase('keep-awake');
  void syncKeepAwake(observedTabs).catch(() => undefined);
  if (!backgroundReady) { phase('window-layout'); await reconcileBackgroundWindow(reply.data); }
  const monitoring = reply.data.recoveryMonitoring === true;
  if (monitoring !== recoveryMonitoring) {
    recoveryMonitoring = monitoring;
    phase('monitoring-state');
    await persistLive().catch(() => undefined);
  }
  phase('revival-discovery');
  if (await acceptBrowserRevivals(reply.data)) { phase('revival-delivery'); await recoverDeferredRevivals(); }
  const nonDiscardable = new Set(
    (Array.isArray(reply.data.nonDiscardableConversations) ? reply.data.nonDiscardableConversations : [])
      .map(cleanConversationId)
      .filter(Boolean)
  );
  const protectionWork = nonDiscardable.size > 0 || Object.keys(discardProtectedTabs).length > 0;
  // Chats the app has finished with: compacted source chats and stopped worker chats beyond
  // the ones the prime is likely to come back to. Their tabs are memory and nothing else.
  const closable = new Set(
    (Array.isArray(reply.data.closableConversations) ? reply.data.closableConversations : [])
      .map(cleanConversationId)
      .filter((conversationId) => conversationId && !nonDiscardable.has(conversationId))
  );
  const managedWork = Array.isArray(reply.data.managedConversations) && reply.data.managedConversations.length > 0;
  if (!protectionWork && !managedWork && closable.size === 0 && repairs.length === 0) return clearRetryIfIdle();
  let tabs = [];
  phase('managed-tabs-query');
  try {
    tabs = await chrome.tabs.query({ url: CHATGPT_TAB_URLS });
  } catch {
    return;
  }
  // Include this pass's newly elected input tab. The outbox projection, not its old marker,
  // keeps the opening eligible until the conversation's normal activity grant takes over.
  phase('render-policy');
  await refreshRendering(tabs);
  phase('tab-pruning');
  const ownWindow = await storedBackgroundWindow();
  const ownGroup = groupsAvailable() ? await storedBackgroundGroup() : null;
  const placed = tabs.filter(tab => ownWindow?.tabs.some(member => member.id === tab.id) ||
    !!ownGroup && tab.windowId === ownGroup.windowId && tab.groupId === ownGroup.id);
  const placedIds = new Set(placed.map(tab => tab.id));
  const remaining = await pruneManagedTabs(placed, reply.data, nonDiscardable, closable,
    () => intent === connectionEpoch && Boolean(token) && !disconnected && !maintenanceAgain,
    async tab => await managedWindowHasTab(tab) || await inAppGroup(tab));
  const remainingIds = new Set(remaining.map(tab => tab.id));
  tabs = tabs.filter(tab => !placedIds.has(tab.id) || remainingIds.has(tab.id));
  if (protectionWork) {
    phase('tab-protection');
    let changed = false;
    for (const tab of tabs) {
      if (!Number.isInteger(tab && tab.id)) continue;
      const key = String(tab.id);
      const custody = discardProtectedTabs[key];
      const ours = Boolean(custody);
      const conversation = conversationForTab(tab);
      const carrying = custody && custody !== true && Array.isArray(reply.data.commandIds) &&
        reply.data.commandIds.includes(custody.commandId) && Date.now() >= custody.at &&
        Date.now() - custody.at < COMMAND_TAB_PROTECTION_MS &&
        (!custody.conversationId || custody.conversationId === conversation) &&
        (!tab.pendingUrl || tab.pendingUrl === tab.url ||
          !conversation && tab.pendingUrl === custody.url);
      if (carrying && conversation && !custody.conversationId) {
        custody.conversationId = conversation;
        changed = true;
      }
      // Legacy input openings still use their marker; a retired command cannot borrow it.
      const opening = custody === true && !conversation && /[?&#](?:clf|cos-input)=/.test(tab.pendingUrl || tab.url || '');
      const protect = opening || carrying || nonDiscardable.has(conversation);
      if (custody && custody !== true && !carrying && protect) {
        discardProtectedTabs[key] = true;
        changed = true;
      }
      if (protect && tab.autoDiscardable !== false) {
        try {
          await chrome.tabs.update(tab.id, { autoDiscardable: false });
          if (!ours) {
            discardProtectedTabs[key] = true;
            changed = true;
          }
        } catch {
          // The tab changed after the scan. Its lifecycle event or the next pass reconciles it.
        }
      } else if (!protect && ours) {
        try {
          await chrome.tabs.update(tab.id, { autoDiscardable: true });
          delete discardProtectedTabs[key];
          changed = true;
        } catch {
          // Keep ownership so a transient failure cannot leave the tab protected forever.
        }
      }
    }
    if (changed) await persistLive().catch(() => undefined);
  }
  if (repairs.length === 0) return clearRetryIfIdle();
  } finally {
    // A late completion must never clear a newer pass's diagnostic projection.
    if (maintenancePhase?.observation === observation) maintenancePhase = null;
  }
}

/** "changed-progress:app-progress" from a second repair check that saw the page move. */
function repairChangeDetail(latest) {
  const part = ['turn', 'question', 'progress'].includes(latest.changed) ? latest.changed : 'unknown';
  const by = part === 'progress' && typeof latest.progressBy === 'string' && /^[a-z_-]{1,32}$/.test(latest.progressBy)
    ? `:${latest.progressBy}` : '';
  return `changed-${part}${by}`;
}

// A tabs.reload promise acknowledges the request, not the replacement document.
// Confirm the new recorder and flush its history before main snapshots Continue.
async function confirmReloadedPage(tabId, conversationId, oldDocument, oldRun, waitMs = 45_000, expectedQuestion = null) {
  // Keep an unresolved spent receipt across worker restarts even if the old
  // recorder was unreachable. Without an old document/run fence we cannot
  // prove replacement, and must neither confirm nor navigate again.
  if (!oldDocument && !oldRun) return false;
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab || conversationForTab(tab) !== conversationId) return false;
    const documentId = tabDocuments[String(tabId)];
    if (!tab.pendingUrl && tab.status !== 'loading' && documentId && documentId !== oldDocument) {
      const ready = await tabReply(tabId, { type: 'clf-repair-ready', conversationId }, { documentId });
      if (ready?.ok === true && ready.conversationId === conversationId && ready.runId && ready.runId !== oldRun &&
          (!expectedQuestion || ready.questionId === expectedQuestion)) return true;
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  return false;
}

const pendingRepairReadiness = new Map();
// Small control metadata lives outside navigated documents. One elected
// document may reserve a native history retry; another tab/reload inherits its
// deadline and cannot reset the escalation by replacing its content script.
let historyLedgerQueue = Promise.resolve();
function historyLedger(message, source) {
  const run = historyLedgerQueue.then(async () => {
    await load();
    const conversationId = cleanConversationId(message.conversationId);
    if (!conversationId || !ownsDocument(source) || tabConversations[String(source.tab)] !== conversationId)
      return { ok: false };
    const key = `historyRetry:${conversationId}`;
    const stored = (await chrome.storage.local.get([key]))[key];
    const now = Date.now();
    let row = stored && stored.version === 1 && stored.conversationId === conversationId &&
      Number.isSafeInteger(stored.attempts) && stored.attempts >= 0 && Number.isFinite(stored.nextAt)
      ? { ...stored } : { version: 1, conversationId, attempts: 0, limited: false, nextAt: 0 };
    if (!ownsDocument(source)) return { ok: false };
    let allowed = false;
    if (message.action === 'limited') {
      const retryAt = Number(message.retryAt), observedAt = Number(message.observedAt);
      if (!Number.isFinite(retryAt) || !Number.isFinite(observedAt) || retryAt <= observedAt ||
          retryAt - observedAt > 24 * 60 * 60_000 || retryAt <= now) return { ok: false };
      row = { ...row, limited: true, observedAt, providerRetryAt: Math.max(row.providerRetryAt || 0, retryAt),
        nextAt: Math.max(row.nextAt, retryAt + 5_000) };
    } else if (message.action === 'success') {
      // Only the current exact document may report a rendered native history.
      row = { version: 1, conversationId, attempts: 0, limited: false, nextAt: 0, succeededAt: now };
    } else if (message.action === 'acquire') {
      if (now >= row.nextAt) {
        allowed = true;
        const backoff = row.limited ? [120_000, 240_000, 480_000, 900_000] : [15_000, 30_000, 60_000];
        row = { ...row, attempts: row.attempts + 1, attemptedAt: now,
          documentId: source.documentId, nextAt: now + 5_000 + backoff[Math.min(row.attempts, backoff.length - 1)] };
      }
    } else if (message.action !== 'read') return { ok: false };
    // Persist a reservation before the native click. A lost reply may postpone
    // a read; it never authorizes another request inside the reserved interval.
    if (message.action !== 'read') await chrome.storage.local.set({ [key]: row });
    return ownsDocument(source) ? { ok: true, data: { ledger: row, allowed } } : { ok: false };
  });
  historyLedgerQueue = run.then(() => undefined, () => undefined);
  return run;
}
async function refundUnconfirmedInputRefresh(token, receipt, definiteFailure = false) {
  if (!receipt.input || pendingRepairReadiness.get(token) !== receipt) return false;
  if (!definiteFailure) {
    const tab = await chrome.tabs.get(receipt.tabId).catch(() => null);
    const currentConversation = tab ? conversationForTab(tab) : null;
    const oldDocumentStillCurrent = !!tab && !tab.pendingUrl && tab.status !== 'loading' &&
      currentConversation === receipt.conversationId && tabDocuments[String(receipt.tabId)] === receipt.documentId;
    const departed = !tab || currentConversation !== receipt.conversationId;
    if (!oldDocumentStillCurrent && !departed) return false;
  }
  const ack = await call('/input/claim', { method: 'POST', body: JSON.stringify({
    id: receipt.input.id, owner: receipt.input.owner, conversationId: receipt.conversationId, refreshAction: 'retry' }) });
  if (!ack.ok) return false;
  if (pendingRepairReadiness.get(token) === receipt) {
    pendingRepairReadiness.delete(token);
    await persistLive();
  }
  return ack.data?.ok === true;
}
function watchReloadedRepair(token, receipt) {
  if (receipt.checking) return;
  receipt.checking = true;
  // Readiness must not hold the shared status poll: other chats, Stop and the
  // queued Continue keep using their ordinary transport while this page hydrates.
  void confirmReloadedPage(receipt.tabId, receipt.conversationId, receipt.documentId, receipt.runId, 45_000, receipt.questionId).then(async ready => {
    if (pendingRepairReadiness.get(token) !== receipt) return;
    if (ready) {
      const ack = receipt.input ? await call('/input/claim', { method: 'POST', body: JSON.stringify({
        id: receipt.input.id, owner: receipt.input.owner, conversationId: receipt.conversationId, refreshAction: 'ready' }) })
        : await call(`/status?repaired=${encodeURIComponent(token)}&repairAction=reloaded`);
      // An unavailable bridge cannot consume the browser's only spent-action
      // receipt. Retry confirmation, never navigation, after reconnect.
      if (ack.ok) { pendingRepairReadiness.delete(token); await persistLive(); }
      else receipt.checking = false;
    } else {
      receipt.checking = false;
      if (receipt.input) {
        await refundUnconfirmedInputRefresh(token, receipt);
      } else if (!receipt.reported) {
        const ack = await call(`/status?repairFailed=${encodeURIComponent(token)}&repairAction=reloaded&why=unready`);
        if (ack.ok) { receipt.reported = true; await persistLive(); }
      }
    }
  }).catch(() => { receipt.checking = false; });
}
function dispatchBrowserRepairs(repairs, policy) {
  const intent = connectionEpoch;
  const current = () => intent === connectionEpoch && token !== null && !disconnected;
  if (!current()) return;
  if (pendingRepairReadiness.size) void performBrowserRepairs([], policy, current).catch(() => undefined);
  const first = repairs.length ? browserRepairCursor % repairs.length : 0;
  for (let offset = 0; offset < repairs.length; offset++) {
    const index = (first + offset) % repairs.length;
    const repair = repairs[index];
    if (!repair.conversationId || browserRepairFlights.has(repair.conversationId)) continue;
    if (browserRepairFlights.size >= 4) break;
    browserRepairCursor = (index + 1) % repairs.length;
    let advanced = false;
    const canYield = repairYieldsToSteer(repair.reason);
    const beginAction = () => {
      if (!current() || (canYield && steeringChats.has(repair.conversationId))) return false;
      browserRepairActions.add(repair.conversationId);
      return true;
    };
    if (!canYield && !beginAction()) continue;
    const work = performBrowserRepairs([repair], policy, current, beginAction)
      .then(result => { advanced = result === true; }).catch(() => undefined).finally(() => {
        if (browserRepairFlights.get(repair.conversationId) === work) browserRepairFlights.delete(repair.conversationId);
        browserRepairActions.delete(repair.conversationId);
        const steerWaiting = steersWaitingForRepair.delete(repair.conversationId);
        if (current() && (advanced || steerWaiting)) {
          void maintain(true).catch(() => undefined);
        }
      });
    browserRepairFlights.set(repair.conversationId, work);
  }
}

async function performBrowserRepairs(repairs, policy, current = () => true, beginAction = current) {
  let advanced = false;
  const acknowledge = async (route, expectedToken) => {
    const receipt = await call(route);
    // Wake a follow-up only after fresh main policy withdraws this token.
    // An ambiguous ACK or a still-owed repair cannot authorize another action.
    if (receipt?.ok && Array.isArray(receipt.data?.repairs) &&
        !receipt.data.repairs.some(repair => repair?.token === expectedToken)) advanced = true;
  };
  if (!current()) return advanced;
  // A slow replacement may become ready after the initial wait. Keep only the
  // original spent receipt; this path never dispatches another reload or Send.
  for (const [token, receipt] of pendingRepairReadiness) {
    watchReloadedRepair(token, receipt);
  }
  for (const { conversationId, token, reason, focus, requiresClaim, continueFollows, suspended } of repairs) {
    if (!current()) return advanced;
    let reloadDispatched = false;
    // Re-scanned per repair rather than reused from above. Earlier entries in this same batch
    // may have created a tab, and the scan has to be the state immediately before the action or
    // the duplicate rule below is deciding on a tab list that no longer exists.
    let live = [];
    try {
      live = await chrome.tabs.query({ url: CHATGPT_TAB_URLS });
    } catch {
      return;
    }
    if (!current()) return advanced;
    const candidates = live.filter((tab) => conversationForTab(tab) === conversationId &&
      (!suspended || tab.discarded === true || tab.frozen === true));
    // One chat is one tab. Bailing out on two copies left the chat broken *and* left the
    // duplicate sitting there, so the ambiguity is resolved instead: reload the copy this
    // worker's registry already binds to the conversation, falling back to the lowest tab id so
    // two passes never pick differently. A tab is only ever created when the chat has none.
    const owned = candidates.filter((tab) => tabConversations[tab.id] === conversationId);
    const [target] = (owned.length > 0 ? owned : candidates).sort((a, b) => a.id - b.id);
    const repairAction = target ? 'reloaded' : 'reopened';
    try {
      const documentId = target ? tabDocuments[String(target.id)] : null;
      // Suspension grants a reload of a still-suspended shell, never a new tab.
      if (suspended) {
        if (!target) continue;
        const documentId = tabDocuments[String(target.id)];
        const current = await chrome.tabs.get(target.id);
        if (current.pendingUrl || conversationForTab(current) !== conversationId ||
            (current.discarded !== true && current.frozen !== true) ||
            tabDocuments[String(target.id)] !== documentId) continue;
      }
      if (!target && policy.browserOnly === true) continue;
      // The tab scan can yield while attribution recovers or a final/new question
      // retires an interrupted-response repair. Claim only at the action boundary.
      if (requiresClaim) {
        // A responsive document flushes native progress and manual Stop before
        // main revalidates its original grant. A slow recorder can be answering
        // even when its safety check times out.
        // A compaction pickup is authorized by its exact WAL token/phase. Its
        // own busy page is what it may recover, not an ordinary turn to keep idle.
        const inspectTurn = target && !suspended;
        const draftOnly = reason === 'compaction';
        const protectStreaming = !draftOnly && ['chatgpt', 'claude'].includes(providerForConversation(conversationId));
        const check = inspectTurn ? await tabReply(target.id,
          { type: 'clf-repair-check', conversationId, draftOnly, protectStreaming }, documentId ? { documentId } : undefined) : null;
        if (check?.safe === false) {
          // The repair stays handed for the next pass; the app logs once why the page held it.
          if (check.why === 'streaming')
            await call(`/status?repairFailed=${encodeURIComponent(token)}&repairAction=${repairAction}&why=streaming`);
          else await call(`/status?repairHeld=${encodeURIComponent(token)}&why=${encodeURIComponent(check.why || 'unknown')}`);
          continue;
        }
        if (!beginAction()) continue;
        const claim = await call('/repairs/claim', { method: 'POST', body: JSON.stringify({ token }) });
        if (!claim.ok || claim.data?.allowed !== true) continue;
        if (target && !suspended) {
          const latest = inspectTurn ? await tabReply(target.id, { type: 'clf-repair-check', conversationId, draftOnly, protectStreaming,
            ...(check?.safe === true ? { expected: { revision: check.revision, turnId: check.turnId, questionId: check.questionId } } : {}) },
            documentId ? { documentId } : undefined) : null;
          const tab = await chrome.tabs.get(target.id);
          // What exactly stopped the action, so the app's log can say it (#1086): the second
          // check's own reason, a first check the page never answered, or the tab itself.
          const changed = tab.pendingUrl ? 'navigating'
            : conversationForTab(tab) !== conversationId ? 'other-chat'
            : tabDocuments[String(target.id)] !== documentId ? 'new-document'
            : !inspectTurn ? null
            : latest?.safe === false ? (latest.why === 'changed' ? repairChangeDetail(latest) : latest.why || 'unknown')
            : !check?.safe && latest?.safe === true ? 'first-unanswered'
            : protectStreaming && !documentId ? 'unknown-document'
            : protectStreaming && latest?.safe !== true ? 'last-unanswered' : null;
          if (changed) {
            // No browser action occurred. Release only this exact claim; a
            // concurrently retired episode cannot be reconstructed by this ACK.
            const outcome = changed === 'streaming' ? 'why=streaming' : `why=changed&detail=${encodeURIComponent(changed)}`;
            await call(`/status?repairFailed=${encodeURIComponent(token)}&repairAction=${repairAction}&${outcome}`);
            continue;
          }
        }
      } else if (!beginAction()) continue;
      if (target && suspended && requiresClaim) {
        const tab = await chrome.tabs.get(target.id);
        const changed = tab.pendingUrl ? 'navigating' : conversationForTab(tab) !== conversationId ? 'other-chat'
          : tab.discarded !== true && tab.frozen !== true ? 'woke-up'
          : tabDocuments[String(target.id)] !== documentId ? 'new-document' : null;
        if (changed) {
          await call(`/status?repairFailed=${encodeURIComponent(token)}&repairAction=${repairAction}&why=changed&detail=${encodeURIComponent(changed)}`);
          continue;
        }
      }
      if (target && reason === 'compaction' && requiresClaim) {
        // A responsive source already owns the durable compaction ticket. Reloading that exact
        // document destroys an in-progress settle/Stop attempt and can create a two-minute loop
        // where the watchdog keeps interrupting the recovery it is meant to help. Ask the current
        // document to retry its own ticket first; only an unavailable/stale page falls through to
        // the reload path below. The content script still has to pass every source Stop/Send fence.
        const resumed = await tabReply(target.id,
          { type: 'clf-resume-compaction', conversationId }, documentId ? { documentId } : undefined);
        if (resumed?.accepted === true) {
          await acknowledge(`/status?repaired=${encodeURIComponent(token)}&repairAction=resumed`, token);
          continue;
        }
      }
      if (target && (reason === 'unattributed' || reason === 'blind' || reason === 'assistant-error' ||
          (reason === 'silence' && !suspended && ['chatgpt', 'claude'].includes(providerForConversation(conversationId))))) {
        // An attribution refresh exists to make a live page report again, not to rescue a
        // broken one, and a reload in the middle of a stream ends that stream: ChatGPT answers
        // it with "Resume stream unavailable" or "could not be loaded", and the turn is lost.
        // Reported in #393 and measured on 2026-09-26. Interrupted-response recovery has the
        // same destructive edge once ChatGPT has already recovered: keep a resumed stream queued
        // for another pass, and retire the episode without navigation only after its exact
        // transport error has disappeared. A still-visible error keeps the existing reload path.
        const status = await tabReply(target.id, { type: 'clf-page-status' },
          documentId ? { documentId } : undefined);
        if (status?.ok === true && status.streaming === true &&
            (reason !== 'silence' || status.conversationId === conversationId) &&
            ((reason !== 'assistant-error' && reason !== 'silence') || status.assistantError === false)) {
          // Not a failure: ChatGPT is answering, and the app says so instead of "Reload failed".
          await call(`/status?repairFailed=${encodeURIComponent(token)}&repairAction=${repairAction}&why=streaming`);
          continue;
        }
        if (reason === 'assistant-error' && status?.ok === true && status.assistantError === false) {
          await acknowledge(`/status?repaired=${encodeURIComponent(token)}&repairAction=preserved`, token);
          continue;
        }
      }
      if (target && reason === 'no-tab') {
        // A no-tab repair exists to give the chat a tab. When it has one again by now, it is
        // usually the tab a worker wake or another command just opened for it, and reloading that
        // tab cut its page off in the middle of the send (#864, #882). A tab that is still loading
        // or answers is the repair; only a silent one is reloaded.
        const tab = await chrome.tabs.get(target.id);
        const loading = tab.status === 'loading' || Boolean(tab.pendingUrl);
        const status = loading ? null : await tabReply(target.id, { type: 'clf-page-status' },
          documentId ? { documentId } : undefined);
        if (loading || status?.ok === true) {
          await acknowledge(`/status?repaired=${encodeURIComponent(token)}&repairAction=present`, token);
          continue;
        }
      }
      if (target) {
        if (focus && await managedWindowHasTab(target) && current())
          await chrome.tabs.update(target.id, { active: true });
        // A reload receipt is not a replacement-document receipt. Assistant-error and
        // compaction both have follow-up work that may type as soon as main hears "repaired",
        // so they must wait for the replacement content script to register and answer the
        // readiness probe. Otherwise Compact & Resume can advance while Chrome is still between
        // documents, leaving the handoff parked until the user happens to type or reload by hand.
        // A queued Continue cannot use a broken document. Keep the spent reload
        // receipt until its replacement is ready, including history rate limits.
        const waitForReplacement = reason === 'assistant-error' || reason === 'compaction' ||
          (reason === 'silence' && continueFollows);
        const before = waitForReplacement
          ? await tabReply(target.id, { type: 'clf-page-status' }, documentId ? { documentId } : undefined) : null;
        if (!current()) return advanced;
        // Persist custody before requesting navigation. If the worker stops at
        // that boundary, its successor reconciles the replacement, never reloads.
        if (waitForReplacement) {
          const receipt = { tabId: target.id, conversationId, documentId, runId: before?.runId, dispatchedAt: Date.now() };
          pendingRepairReadiness.set(token, receipt);
          await persistLive();
          if (!current()) {
            if (pendingRepairReadiness.get(token) === receipt) pendingRepairReadiness.delete(token);
            await persistLive();
            return advanced;
          }
          try {
            await chrome.tabs.reload(target.id);
            reloadDispatched = true;
          } catch (error) {
            // A rejected tabs.reload call did not buy a navigation. Do not leave a durable
            // readiness receipt waiting for a replacement document that can never arrive.
            if (pendingRepairReadiness.get(token) === receipt) pendingRepairReadiness.delete(token);
            await persistLive();
            throw error;
          }
          watchReloadedRepair(token, receipt);
          // A later exact replacement acknowledgement, not tabs.reload, owns confirmation.
          continue;
        }
        reloadDispatched = true;
        await chrome.tabs.reload(target.id);
      }
      else {
        if (!current()) return advanced;
        await createChatTab(providerConversationUrl(conversationId), policy.background === true);
      }
    } catch {
      // A tab changed between the scan and action, or Chrome refused it. Report the exact failed
      // handout so the app can show the failure while keeping the same repair retryable. The
      // rest of the batch is unaffected: these are separate chats and separate failures.
      await call(`/status?repairFailed=${encodeURIComponent(token)}&repairAction=${repairAction}&why=${reloadDispatched ? 'unready' : 'error'}`);
      continue;
    }
    await acknowledge(`/status?repaired=${encodeURIComponent(token)}&repairAction=${repairAction}`, token);
  }
  return advanced;
}

function conversationStillOpen(conversationId) {
  return Object.values(tabConversations).some((value) => value === conversationId);
}

async function enqueueClose(conversationId, byExtension = false) {
  const id = cleanConversationId(conversationId);
  if (!id) return false;
  // Publish the final departure and let the existing maintenance pass revoke its protection.
  // The close itself never grants a replacement tab.
  recoveryMonitoring = true;
  const previous = closeOutbox.find((entry) => entry && entry.conversationId === id);
  if (!previous || (!byExtension && previous.byExtension === true)) {
    // A later user close must supersede an unacknowledged automatic departure.
    // Replace the entry so an older in-flight response cannot retire the new fact.
    closeOutbox = closeOutbox.filter((entry) => entry !== previous);
    closeOutbox.push({ conversationId: id, queuedAt: Date.now(), ...(byExtension ? { byExtension: true } : {}) });
    closeOutbox = closeOutbox.slice(-200);
    await persistLive();
  }
  scheduleRetry();
  return true;
}

async function drainCloses() {
  await load();
  if (closing || closeOutbox.length === 0 || !token) return { ok: true, pending: closeOutbox.length };
  closing = true;
  let changed = false;
  try {
    for (const entry of [...closeOutbox]) {
      const conversationId = cleanConversationId(entry && entry.conversationId);
      if (!conversationId) {
        closeOutbox = closeOutbox.filter((candidate) => candidate !== entry);
        changed = true;
        continue;
      }
      if (conversationStillOpen(conversationId)) continue;
      const result = await call('/closed', {
        method: 'POST',
        // Only a proven managed removal is non-manual; legacy/unknown departures stay conservative.
        body: JSON.stringify({ conversationId, manual: entry.byExtension !== true })
      });
      if (!result.ok) {
        scheduleRetry();
        break;
      }
      closeOutbox = closeOutbox.filter((candidate) => candidate !== entry);
      changed = true;
    }
    if (changed) await persistLive();
    clearRetryIfIdle();
    return { ok: true, pending: closeOutbox.length };
  } finally {
    closing = false;
  }
}

/**
 * Removes one tab's ownership and closes the app-side conversation only if it was last.
 *
 * `expected` protects an old page's delayed close from deleting a mapping that the same
 * tab has already replaced with a new conversation.
 */
/** A borrowed page leaves its chat within seconds; an older record belongs to a borrow that was abandoned. */
const TAB_REUSE_MS = 2 * 60_000;
/**
 * Whether this chat leaving this exact document was the borrow recorded in `tabReuses`. Spent on
 * first use: once the chat has left, any later departure of it is the user's again.
 */
function spendTabReuse(tab, conversationId, documentId) {
  const key = String(tab), row = tabReuses[key];
  if (!row || !documentId || row.documentId !== documentId || row.conversationId !== cleanConversationId(conversationId)) return false;
  delete tabReuses[key];
  void persistLive().catch(() => undefined);
  if (!(Date.now() - row.at < TAB_REUSE_MS)) return false;
  return true;
}

async function releaseTab(tab, expected = null, expectedDocument = null, expectedEpoch = null, byExtension = false) {
  await load();
  if (typeof tab !== 'number') return { ok: true, closed: false };
  const key = String(tab);
  const stillOwned = () =>
    (!expectedDocument || tabDocuments[key] === expectedDocument) &&
    (!Number.isSafeInteger(expectedEpoch) || tabEpochs[key] === expectedEpoch);
  if (!stillOwned()) return { ok: true, closed: false };
  // A fresh chat can have durable provisional observations before ChatGPT assigns /c/<id>.
  // Once this browser tab concretely leaves ChatGPT (or closes), those observations cannot be
  // safely rebound to a later unrelated chat that happens to reuse the same tab id.
  const provisional = expectedDocument ? `tab-${tab}:${expectedDocument}` : null;
  const reloadProvisional = reloadProvisionalKey(tab);
  const beforeJournal = journal.length;
  journal = journal.filter(
    (entry) =>
      (!provisional || entry.provisional !== provisional) &&
      (!reloadProvisional || entry.provisional !== reloadProvisional)
  );
  if (journal.length !== beforeJournal) await persistJournal();
  if (!stillOwned()) return { ok: true, closed: false };
  const current = cleanConversationId(tabConversations[key]);
  const wanted = cleanConversationId(expected);
  const protectedHere = Boolean(discardProtectedTabs[key]);
  if (current && (!wanted || current === wanted)) {
    delete tabConversations[key];
  }
  if (protectedHere) {
    try {
      await chrome.tabs.update(tab, { autoDiscardable: true });
    } catch {
      // A closed tab needs no restoration; navigation races are reconciled on the next pass.
    }
    delete discardProtectedTabs[key];
  }
  if ((current && (!wanted || current === wanted)) || protectedHere) await persistLive();
  if (!stillOwned()) return { ok: true, closed: false };
  const conversationId = wanted || current;
  if (!conversationId || conversationStillOpen(conversationId)) {
    return { ok: true, closed: false };
  }
  // Deliver anything still queued before telling the app the final browser view is gone.
  await drain();
  if (!stillOwned() || conversationStillOpen(conversationId)) return { ok: true, closed: false };
  await enqueueClose(conversationId, byExtension);
  const delivered = await drainCloses();
  // Closing runs inside this tab's ownership queue. Maintenance can offer input to
  // the same document and await its claim through that queue: awaiting it here
  // deadlocks New Chat reuse. Request the existing flight's next pass, then release
  // tab ownership so the elected document can claim its queued input.
  if (delivered.pending === 0) void maintain(true).catch(() => undefined);
  return { ok: true, closed: delivered.pending === 0, pendingClose: delivered.pending };
}

function conversationFromUrl(value) {
  try {
    const url = new URL(String(value || ''));
    if (url.protocol !== 'https:' || url.port || url.username || url.password) return null;
    if (url.hostname === 'gemini.google.com') {
      const match = /^(?:\/u\/\d+)?\/app\/([0-9a-f]{16})\/?$/i.exec(url.pathname);
      return match ? match[1].toLowerCase() : null;
    }
    if (url.hostname === 'claude.ai') {
      const match = /^\/chat\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/i.exec(url.pathname);
      return match ? `claude:${match[1].toLowerCase()}` : null;
    }
    if (url.hostname === 'chatgpt.com' || url.hostname === 'chat.openai.com') {
      const match = /^\/(?:g\/[^/]+\/)?c\/([0-9a-f-]{8,64})(?:\/|$)/i.exec(url.pathname);
      return match ? match[1].toLowerCase() : null;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * The ChatGPT Project a URL belongs to, or null.
 *
 * Matches src/main/session/continuation.ts's
 * normalizeProjectId: only `g-p-` plus 32 hex digits counts. A Project chat's path appends the
 * Project's display name to that id, so the name is stripped here rather than carried into an
 * address that a rename would invalidate. Custom GPTs are also served from `/g/`, and their
 * slugs do not have this shape, so they are correctly not Projects.
 */
function projectFromUrl(value) {
  try {
    const url = new URL(String(value || ''));
    if (url.protocol !== 'https:' || (url.hostname !== 'chatgpt.com' && url.hostname !== 'chat.openai.com') || url.pathname.length > 512) return null;
    const match = /^\/g\/(g-p-[0-9a-f]{32})(?:-[^/]*)?\//i.exec(url.pathname);
    return match ? match[1].toLowerCase() : null;
  } catch { return null; }
}

function isChatGptUrl(value) {
  return providerForUrl(value) !== null;
}

/** Serializes every ownership transition and owned side effect for one browser tab. */
const tabOperationQueues = new Map();

/**
 * Which checkpoint fields may cross to the app, and what each one has to look like.
 *
 * Named in one list rather than eight hand-copied ternaries, because this body is rebuilt
 * field by field and a field nobody remembered to list is dropped in silence with both ends
 * of the feature looking correct. `destinationLost` did exactly that: content.js sends it and
 * bridge.ts acts on it, so the page could prove a brief never left it and the app would have
 * retired the lease and re-offered the brief at once — but the relay never carried the field,
 * so that path could not run and the chat waited out the whole lease instead.
 *
 * Still an allowlist, not a passthrough: nothing reaches the app unless it is named here, and
 * every field stays token-paired, because the field only says anything about the transaction
 * the token names.
 */
const COMPACT_CHECKPOINT_FLAGS = [
  'sourceAttempt',
  'sourceDispatch',
  'sourceUndelivered',
  'sourceLost',
  'sourceDeferred',
  'destinationAttempt',
  'destinationDispatch',
  'destinationLost'
];
const COMPACT_CHECKPOINT_TEXT = ['summary', 'sourceMessageId', 'destinationMessageId', 'sourceError', 'sourceWaitReason', 'before', 'newestUserMessage'];
// Not a checkpoint of its own: it qualifies `sourceMessageId` by saying how far that exact
// marked response has grown. Sent only alongside the field it describes, so a bare count can
// never move a deadline by itself. `documentSince` likewise only qualifies the newest message a
// document reports for `sourceUndelivered`.
const COMPACT_CHECKPOINT_COUNTS = { sourceProgress: 'sourceMessageId', documentSince: 'newestUserMessage' };

function compactCheckpointFields(message) {
  if (!message || typeof message.token !== 'string') return {};
  const fields = {};
  for (const flag of COMPACT_CHECKPOINT_FLAGS) {
    if (message[flag] === true) fields[flag] = true;
  }
  for (const name of COMPACT_CHECKPOINT_TEXT) {
    if (typeof message[name] === 'string') fields[name] = message[name];
  }
  for (const [name, requires] of Object.entries(COMPACT_CHECKPOINT_COUNTS)) {
    if (Number.isSafeInteger(message[name]) && typeof fields[requires] === 'string') fields[name] = message[name];
  }
  return Object.keys(fields).length > 0 ? { token: message.token, ...fields } : {};
}

function serializeTab(tab, operation) {
  if (!Number.isInteger(tab)) return operation();
  const prior = tabOperationQueues.get(tab) || Promise.resolve();
  const current = prior.then(operation, operation);
  const tracked = current.finally(() => {
    if (tabOperationQueues.get(tab) === tracked) tabOperationQueues.delete(tab);
  });
  tabOperationQueues.set(tab, tracked);
  return tracked;
}

async function currentConversationDocument(source, conversationId) {
  if (!conversationId || !ownsDocument(source)) return false;
  const tab = await chrome.tabs.get(source.tab).catch(() => null);
  return Boolean(tab && !tab.pendingUrl && ownsDocument(source) && conversationFromUrl(tab.url) === conversationId);
}

/** Bind the exact accepted opening before any path can publish its first recorder evidence. */
async function bindPendingInputProject(message, source, conversationId) {
  const claim = message.projectInput;
  if (!claim) return { ok: true, projectBound: undefined };
  const ownerPrefix = `${source.tab}:${source.documentId}:`;
  if (!conversationId || !/^[a-f0-9-]{36}$/i.test(String(claim.id || '')) ||
      typeof claim.owner !== 'string' || !claim.owner.startsWith(ownerPrefix)) {
    return { ok: false, error: 'project_binding_pending' };
  }
  // A fresh Send legitimately promotes the same document from no route to /c/<id> and its
  // navigation epoch can advance. The stable document plus the input ledger's exact owner is
  // the authority; re-read Chrome around the app await so a later document/route cannot inherit it.
  if (!(await currentConversationDocument(source, conversationId))) return { ok: false, error: 'project_binding_pending' };
  const bound = await call('/input/bind', {
    method: 'POST', body: JSON.stringify({ id: claim.id, owner: claim.owner, conversationId })
  });
  if (!bound.ok || bound.data?.ok !== true || !(await currentConversationDocument(source, conversationId))) {
    return { ok: false, error: 'project_binding_pending' };
  }
  return { ok: true, projectBound: claim.id };
}

/**
 * The approval card's words and an answer's outcome, as this document reported them (2.1.38): the
 * person answers ChatGPT's card in the app, and only the page that shows the card presses it.
 * Bounded and reshaped here, so a page can send nothing else through these two parameters.
 */
function approvalQuery(message) {
  let query = '';
  const card = message.approvalCard;
  if (card && typeof card === 'object' && typeof card.id === 'string' && Array.isArray(card.lines)) {
    const lines = card.lines.filter(line => typeof line === 'string').slice(0, 8).map(line => line.slice(0, 300));
    query += `&approvalCard=${encodeURIComponent(JSON.stringify({ id: card.id.slice(0, 64), lines, allow: card.allow === true, always: card.always === true }))}`;
  }
  const result = message.approvalResult;
  if (result && typeof result === 'object' && typeof result.token === 'string' && typeof result.outcome === 'string')
    query += `&approvalResult=${encodeURIComponent(JSON.stringify({ token: result.token.slice(0, 64), outcome: result.outcome.slice(0, 20) }))}`;
  return query;
}

let geminiCommandWrites = Promise.resolve();
function warmupMarker(value, kind, id) {
  if (typeof id !== 'string' || !(kind === 'command' ? /^[a-f0-9]{16}$/i : /^[a-f0-9-]{36}$/i).test(id)) return false;
  try {
    const url = new URL(value), key = kind === 'command' ? 'clf' : 'cos-input';
    return url.origin === 'https://gemini.google.com' &&
      (url.searchParams.get(key) === id || new URLSearchParams(url.hash.slice(1)).get(key) === id);
  } catch { return false; }
}
function rememberGeminiCommandDocument(id, client, source) {
  const operation = geminiCommandWrites.catch(() => undefined).then(async () => {
    if (!ownsDocument(source)) return false;
    const owners = (await chrome.storage.session.get('geminiCommandDocuments')).geminiCommandDocuments || {};
    if (!ownsDocument(source)) return false;
    owners[id] = { ...(owners[id]?.tab === source.tab ? owners[id] : {}), client, tab: source.tab, documentId: source.documentId };
    await chrome.storage.session.set({ geminiCommandDocuments: Object.fromEntries(Object.entries(owners).slice(-200)) });
    return ownsDocument(source);
  });
  geminiCommandWrites = operation;
  return operation;
}

/** MessageSender URLs can retain /app across Gemini's SPA warm-up. Chrome's
 * current tab plus an injection into the exact authenticated document prove
 * the live top frame. A replacement document cannot answer this target. */
async function currentGeminiDocument(source, id, openingId = null) {
  if (!ownsDocument(source)) return false;
  const matches = value => {
    if (id) return conversationFromUrl(value) === id && providerForUrl(value) === 'gemini';
    try { return warmupMarker(value, 'input', openingId) && /^(?:\/u\/\d+)?\/app\/?$/.test(new URL(value).pathname); }
    catch { return false; }
  };
  const tab = await chrome.tabs.get(source.tab).catch(() => null);
  if (!ownsDocument(source) || tab?.pendingUrl || !matches(tab?.url)) return false;
  const frames = await chrome.scripting.executeScript({
    target: { tabId: source.tab, documentIds: [source.documentId] },
    injectImmediately: true,
    func: () => location.href
  }).catch(() => []);
  if (!ownsDocument(source) || frames.length !== 1 || frames[0].frameId !== 0 ||
      frames[0].documentId !== source.documentId || !matches(frames[0].result)) return false;
  const latest = await chrome.tabs.get(source.tab).catch(() => null);
  return ownsDocument(source) && !latest?.pendingUrl && matches(latest?.url);
}

// Display-only native control receipts. No body text, credentials, permission or
// task ownership is retained here. Only the current isolated-world recorder may
// submit its observed click receipt, under Chrome's document and account route.
let geminiApprovalWrites = Promise.resolve();
async function geminiApprovalScope(source, id) {
  if (!ownsDocument(source)) return null;
  const routeOf = value => {
    try {
      const url = new URL(value), route = /^(\/u\/\d+)?\/app\/([0-9a-f]{16})\/?$/i.exec(url.pathname);
      return url.origin === 'https://gemini.google.com' && route?.[2].toLowerCase() === id
        ? `${route[1] || ''}/app/${id}` : null;
    } catch { return null; }
  };
  const tab = await chrome.tabs.get(source.tab).catch(() => null), scope = routeOf(tab?.url);
  if (!scope || tab.pendingUrl || !ownsDocument(source)) return null;
  const frames = await chrome.scripting.executeScript({ target: { tabId: source.tab, documentIds: [source.documentId] },
    func: () => location.href }).catch(() => []);
  if (!ownsDocument(source) || frames.length !== 1 || frames[0].frameId !== 0 ||
      frames[0].documentId !== source.documentId || routeOf(frames[0].result) !== scope) return null;
  const latest = await chrome.tabs.get(source.tab).catch(() => null);
  return ownsDocument(source) && !latest?.pendingUrl && routeOf(latest?.url) === scope ? scope : null;
}
async function geminiApprovalReceipts(message, _sender, source) {
  const id = cleanConversationId(message.conversationId), scope = id && await geminiApprovalScope(source, id);
  if (!scope) return { ok: false, error: 'conversation_changed' };
  const valid = row => row?.provider === 'gemini' && typeof row.scope === 'string' &&
    /^(?:\/u\/\d+)?\/app\/[0-9a-f]{16}$/.test(row.scope) && /^[0-9a-f]{16}$/.test(row.sourceId) &&
    /^[0-9a-f]{16}$/.test(row.replyId) && row.sourceId !== row.replyId && /^(Allow|Allow once|Always allow|Deny|Don't allow)$/.test(row.decision);
  if (message.receipts !== undefined && (!Array.isArray(message.receipts) || message.receipts.length > 2000 ||
      message.receipts.some(row => !valid({ ...row, provider: 'gemini', scope })))) return { ok: false, error: 'invalid_receipt' };
  const operation = geminiApprovalWrites.catch(() => undefined).then(async () => {
    const stored = (await chrome.storage.local.get('geminiApprovalReceipts')).geminiApprovalReceipts;
    let rows = Array.isArray(stored) ? stored.filter(valid).slice(-2000) : [];
    if (await geminiApprovalScope(source, id) !== scope) return { ok: false, error: 'conversation_changed' };
    if (message.receipts?.length) {
      const byId = new Map(rows.map(row => [`${row.scope}:${row.replyId}`, row]));
      for (const row of message.receipts) byId.set(`${scope}:${row.replyId}`,
        { provider: 'gemini', scope, sourceId: row.sourceId, replyId: row.replyId, decision: row.decision });
      rows = [...byId.values()].slice(-2000);
      await chrome.storage.local.set({ geminiApprovalReceipts: rows });
    }
    if (await geminiApprovalScope(source, id) !== scope) return { ok: false, error: 'conversation_changed' };
    return { ok: true, receipts: rows.filter(row => row.scope === scope)
      .map(({ sourceId, replyId, decision }) => ({ sourceId, replyId, decision })) };
  });
  geminiApprovalWrites = operation;
  return operation;
}

// A durable journal handoff releases tab custody before waiting on transport,
// while retaining the caller's original reply and error semantics.
const DEFERRED_REPLY = Symbol('deferred-reply');
const HANDLERS = {
  async gemini_warmup_state(message, _sender, source) {
    if (!ownsDocument(source) || !['command', 'input'].includes(message.kind)) return { ok: false };
    const tab = await chrome.tabs.get(source.tab).catch(() => null);
    if (!tab || tab.pendingUrl || providerForUrl(tab.url) !== 'gemini' || !warmupMarker(tab.url, message.kind, message.id)) return { ok: false };
    const held = message.kind === 'command'
      ? ((await chrome.storage.session.get('geminiCommandDocuments')).geminiCommandDocuments || {})[message.id]
      : inputOpenings[message.id];
    const recovery = held?.warmupRecovery;
    if (!ownsDocument(source) || held?.tab !== source.tab || recovery?.spent !== true ||
        Date.now() >= recovery.expiresAt || !geminiRouting.sameAccount(recovery.sourceUrl, tab.url)) return { ok: false };
    return { ok: true, warmupRecovery: recovery };
  },
  async gemini_warmup_refresh(message, _sender, source) {
    if (!ownsDocument(source) || !['command', 'input'].includes(message.kind) || typeof message.owner !== 'string') return { ok: false };
    const tab = await chrome.tabs.get(source.tab).catch(() => null);
    if (!tab || tab.pinned || tab.pendingUrl || providerForUrl(tab.url) !== 'gemini' || conversationFromUrl(tab.url) ||
        !warmupMarker(tab.url, message.kind, message.id)) return { ok: false };
    await geminiCommandWrites.catch(() => undefined);
    const commands = (await chrome.storage.session.get('geminiCommandDocuments')).geminiCommandDocuments || {};
    const held = message.kind === 'command' ? commands[message.id] : inputOpenings[message.id];
    if (!held || held.tab !== source.tab || held.warmupRecovery?.spent ||
        (message.kind === 'command' ? held.client !== message.owner || held.documentId !== source.documentId
          : held.inputOwner !== message.owner || held.inputDocumentId !== source.documentId)) return { ok: false };
    const current = async () => {
      const latest = await chrome.tabs.get(source.tab).catch(() => null);
      return ownsDocument(source) && latest && !latest.pinned && !latest.pendingUrl && latest.url === tab.url;
    };
    const proof = await tabReply(source.tab, { type: 'clf-gemini-warmup-refresh-check',
      kind: message.kind, id: message.id, owner: message.owner, questionId: message.questionId ?? null,
      deadline: message.deadline }, { documentId: source.documentId });
    if (proof?.safe !== true || proof.kind !== message.kind || proof.id !== message.id || proof.owner !== message.owner ||
        (proof.questionId ?? null) !== (message.questionId ?? null) || !Number.isFinite(proof.deadline) ||
        proof.deadline !== message.deadline || Date.now() >= proof.deadline || !await current()) return { ok: false };
    const permit = await call('/gemini/warmup-refresh', { method: 'POST', body: JSON.stringify({
      kind: message.kind, id: message.id, owner: message.owner, questionId: message.questionId ?? null,
      deadline: proof.deadline, tab_id: source.tab, document_id: source.documentId }) });
    const recovery = permit?.data?.warmupRecovery;
    if (!permit.ok || permit.data?.ok !== true || recovery?.spent !== true || !Number.isFinite(recovery.expiresAt)) return { ok: false };
    const projected = { ...recovery, sourceUrl: tab.url, sourceDocumentId: source.documentId };
    // This is a projection of Main's spent preparation, persisted before navigation.
    // A lost reply, worker restart or failed reload cannot buy another refresh.
    if (message.kind === 'command') {
      commands[message.id] = { ...held, warmupRecovery: projected };
      await chrome.storage.session.set({ geminiCommandDocuments: commands });
    } else {
      inputOpenings[message.id] = { ...held, warmupRecovery: projected };
      await persistLive();
    }
    const finalProof = await tabReply(source.tab, { type: 'clf-gemini-warmup-refresh-check',
      kind: message.kind, id: message.id, owner: message.owner, questionId: message.questionId ?? null,
      deadline: message.deadline }, { documentId: source.documentId });
    if (finalProof?.safe !== true || finalProof.kind !== message.kind || finalProof.id !== message.id ||
        finalProof.owner !== message.owner || finalProof.deadline !== proof.deadline ||
        (finalProof.questionId ?? null) !== (message.questionId ?? null) || Date.now() >= recovery.expiresAt)
      return { ok: false, spent: true };
    // Gemini can finish creating its route while the permit is in flight. Adopt
    // that exact original document through Main's spent receipt before allowing
    // the task to proceed; READY text alone supplies no conversation authority.
    if (finalProof.conversationId) {
      const latest = await chrome.tabs.get(source.tab).catch(() => null);
      const conversationId = conversationFromUrl(latest?.url);
      if (!ownsDocument(source) || !latest || latest.pinned || latest.pendingUrl ||
          !geminiRouting.sameAccount(tab.url, latest.url) ||
          conversationId !== finalProof.conversationId || !/^[a-f0-9]{16}$/i.test(conversationId || ''))
        return { ok: false, spent: true };
      const adopted = message.kind === 'command'
        ? await redeemCommand(message.id, message.owner, conversationId, false, source)
        : await call('/input/claim', { method: 'POST', body: JSON.stringify({
          id: message.id, owner: message.owner, conversationId, requiresAuthorization: true,
          tab_id: source.tab, document_id: source.documentId }) });
      const accepted = message.kind === 'command' ? adopted?.command : adopted?.data?.input;
      const after = await chrome.tabs.get(source.tab).catch(() => null);
      if (!ownsDocument(source) || after?.pendingUrl || after?.url !== latest.url ||
          !adopted?.ok || accepted?.id !== message.id || accepted?.warmupRecovery?.spent !== true ||
          (message.kind === 'input' && !(accepted.opening === true &&
            (accepted.conversationId === null || accepted.conversationId === conversationId))))
        return { ok: false, spent: true };
      return { ok: true, recovered: true, warmupRecovery: projected };
    }
    if (!await current()) return { ok: false, spent: true };
    await chrome.tabs.reload(source.tab);
    return { ok: true, dispatched: true, warmupRecovery: projected };
  },
  async gemini_warmup_initialize(message, _sender, source) {
    if (!ownsDocument(source) || !['command', 'input'].includes(message.kind) || typeof message.owner !== 'string') return { ok: false };
    const tab = await chrome.tabs.get(source.tab).catch(() => null);
    if (!tab || tab.pinned || tab.pendingUrl || providerForUrl(tab.url) !== 'gemini' || conversationFromUrl(tab.url) ||
        !warmupMarker(tab.url, message.kind, message.id)) return { ok: false };
    await geminiCommandWrites.catch(() => undefined);
    const commands = (await chrome.storage.session.get('geminiCommandDocuments')).geminiCommandDocuments || {};
    const held = message.kind === 'command' ? commands[message.id] : inputOpenings[message.id];
    const recovery = held?.warmupRecovery;
    const ownerMatches = value => value?.tab === source.tab &&
      (message.kind === 'command' ? value.client === message.owner && value.documentId === source.documentId
        : value.inputOwner === message.owner && value.inputDocumentId === source.documentId);
    if (!ownerMatches(held) || recovery?.spent !== true || recovery.initialization ||
        recovery.sourceDocumentId === source.documentId || Date.now() >= recovery.expiresAt ||
        message.deadline !== recovery.expiresAt || !geminiRouting.sameAccount(recovery.sourceUrl, tab.url)) return { ok: false };
    const current = async () => {
      const latest = await chrome.tabs.get(source.tab).catch(() => null);
      return ownsDocument(source) && latest && !latest.pinned && !latest.pendingUrl && latest.url === tab.url;
    };
    const proofRequest = { type: 'clf-gemini-warmup-initialize-check', kind: message.kind,
      id: message.id, owner: message.owner, deadline: recovery.expiresAt };
    const safeProof = proof => proof?.safe === true && proof.kind === message.kind && proof.id === message.id &&
      proof.owner === message.owner && proof.deadline === recovery.expiresAt;
    if (!safeProof(await tabReply(source.tab, proofRequest, { documentId: source.documentId })) || !await current()) return { ok: false };
    const permit = await call('/gemini/warmup-initialize', { method: 'POST', body: JSON.stringify({
      kind: message.kind, id: message.id, owner: message.owner, tab_id: source.tab, document_id: source.documentId }) });
    const granted = permit?.data?.warmupRecovery;
    if (!permit.ok || permit.data?.ok !== true || permit.data.allowed !== true || granted?.spent !== true ||
        granted.at !== recovery.at || granted.expiresAt !== recovery.expiresAt ||
        (granted.questionId ?? null) !== (recovery.questionId ?? null) || !Number.isFinite(granted.initialization?.at)) return { ok: false };
    const projected = { ...recovery, initialization: { at: granted.initialization.at } };
    // Main has already spent this exact child attempt. Preserve its projection
    // before replying; unknown transport/dispatch cannot buy another click.
    if (message.kind === 'command') {
      const write = geminiCommandWrites.catch(() => undefined).then(async () => {
        const latest = (await chrome.storage.session.get('geminiCommandDocuments')).geminiCommandDocuments || {};
        if (!ownerMatches(latest[message.id])) return false;
        latest[message.id] = { ...latest[message.id], warmupRecovery: projected };
        await chrome.storage.session.set({ geminiCommandDocuments: latest }); return true;
      });
      geminiCommandWrites = write;
      if (!await write) return { ok: false, spent: true };
    } else {
      if (inputOpenings[message.id] !== held || !ownerMatches(held)) return { ok: false, spent: true };
      inputOpenings[message.id] = { ...held, warmupRecovery: projected }; await persistLive();
    }
    const finalProof = await tabReply(source.tab, proofRequest, { documentId: source.documentId });
    if (!safeProof(finalProof) || Date.now() >= recovery.expiresAt || !await current() ||
        Date.now() >= recovery.expiresAt) return { ok: false, spent: true };
    return { ok: true, allowed: true, warmupRecovery: projected };
  },
  async native_video_export(message, sender, source) {
    const claim=videoExportClaims.get(message.nonce);
    if(!claim||claim.provider!=='gemini'||claim.tab!==source?.tab||claim.documentId!==source?.documentId||claim.conversationId!==message.conversationId||claim.messageId!==message.messageId||claim.assetId!==message.assetId||claim.mimeType!==message.mimeType)return{error:'identity_changed'};
    if(claim.transferStarted)return{error:'identity_changed'};
    claim.transferStarted=true;
    const current=async()=>{
      if(videoExportClaims.get(claim.nonce)!==claim||!ownsDocument(source)||!await currentConversationDocument(source,claim.conversationId))return false;
      const reply=await tabReply(source.tab,{type:'clf-video-export-verify',nonce:claim.nonce,conversationId:claim.conversationId},{documentId:source.documentId});
      return reply?.ok===true&&videoExportClaims.get(claim.nonce)===claim&&ownsDocument(source);
    };
    return streamNativeVideoDownload(claim,message.sourceUrl,{current,fetch:(...args)=>fetch(...args),send:async body=>{
      const reply=await call('/video-export/chunk',{method:'POST',body:JSON.stringify(body)});return{ok:!!(reply.ok&&reply.data?.ok)};
    }});
  },
  async native_canvas_snapshot(message, sender, source) {
    const id = cleanConversationId(message.conversationId), responseId = message.responseId;
    if (!id || !/^[0-9a-f]{16}$/i.test(id) || !/^[0-9a-f]{16}$/i.test(responseId || '') || !ownsDocument(source) || !await currentConversationDocument(source,id)) return {ok:false};
    try {
      const result=await chrome.scripting.executeScript({target:{tabId:source.tab,documentIds:[source.documentId]},world:'MAIN',func:readGeminiCanvasSnapshot,args:[{conversationId:id,responseId}]});
      if (!ownsDocument(source) || !await currentConversationDocument(source,id) || result.length!==1) return {ok:false};
      return {ok:true,snapshot:result[0].result};
    } catch { return {ok:false}; }
  },
  async native_gemini_upload(message, sender) {
    const tabId = sender.tab?.id, documentId = senderDocument(sender);
    const conversationId = conversationFromUrl(sender.url);
    if (!Number.isInteger(tabId) || !documentId || providerForUrl(sender.url) !== 'gemini' || !conversationId) return { data: null };
    const current = async () => {
      const tab = await chrome.tabs.get(tabId);
      if (tab.pendingUrl || tab.url !== sender.url) return false;
      const results = await chrome.scripting.executeScript({ target: { tabId, documentIds: [documentId] },
        func: geminiUploadVisible, args: [conversationId, message.sourceUrl] });
      return results.length === 1 && results[0].result === true;
    };
    return { data: await readGeminiUpload(message.sourceUrl, { current, fetch: (...args) => fetch(...args) }) };
  },
  async video_export_chunk(message, sender, source) {
    if (!ownsDocument(source)) return { ok: false, error: 'document_mismatch' };
    const conversationId = cleanConversationId(message.conversationId);
    if (!conversationId || !await currentConversationDocument(source, conversationId)) return { ok: false, error: 'conversation_changed' };
    const nonce = typeof message.nonce === 'string' && /^[0-9a-f-]{36}$/i.test(message.nonce) ? message.nonce : null;
    if (!nonce) return { ok: false, error: 'invalid_nonce' };
    const claim=videoExportClaims.get(nonce);
    if(!claim||claim.tab!==source.tab||claim.documentId!==source.documentId||claim.conversationId!==conversationId)return{ok:false,error:'document_mismatch'};
    const body = { nonce };
    if (typeof message.error === 'string') body.error = message.error.slice(0, 40);
    else if (message.done === true) {
      if (!Number.isSafeInteger(message.totalBytes) || message.totalBytes <= 0) return { ok: false, error: 'invalid_total' };
      body.done = true; body.totalBytes = message.totalBytes;
    } else {
      if (!Number.isSafeInteger(message.offset) || message.offset < 0 || typeof message.data !== 'string' || message.data.length > 1_500_000 || !/^[A-Za-z0-9+/]*={0,2}$/.test(message.data))
        return { ok: false, error: 'invalid_chunk' };
      body.offset = message.offset; body.data = message.data;
    }
    const reply = await call('/video-export/chunk', { method: 'POST', body: JSON.stringify(body) });
    return reply.ok && reply.data?.ok ? { ok: true } : { ok: false, error: 'app_rejected' };
  },
  gemini_approval_receipts: geminiApprovalReceipts,
  async gemini_input_thinking(message, _sender, source) {
    const { id, owner } = message, held = inputOpenings[id];
    const current = () => ownsDocument(source) && held?.tab === source.tab &&
      inputOpenings[id] === held && held.inputOwner === owner && held.inputDocumentId === source.documentId;
    if (!current()) return { ok: false };
    const conversationId = cleanConversationId(message.conversationId);
    if (!await currentGeminiDocument(source, conversationId, id) || !current()) return { ok: false };
    return call('/input/progress', { method: 'POST', body: JSON.stringify({ id, owner, conversationId, thinking: true }) });
  },
  /** Only Chrome's current Gemini document may request its scoped MCP credential. */
  async gemini_binding(message, sender, source) {
    const id = cleanConversationId(message.conversation_id);
    const openingId = message.conversation_id === null && message.opening?.id === message.input?.id ? message.opening?.id : null;
    const policyOnly = message.policy_only === true;
    let senderOrigin = null;
    try { senderOrigin = new URL(sender?.url).origin; } catch { /* Invalid sender cannot bind. */ }
    if (!ownsDocument(source) || (!id && !openingId) || senderOrigin !== 'https://gemini.google.com') return { ok: false, error: 'conversation_mismatch' };
    if (!await currentGeminiDocument(source, id, openingId))
      return { ok: false, error: 'conversation_changed' };
    let opening = null;
    let command = null;
    let input = null;
    let goal = null;
    let inputCurrent = () => true;
    if ((policyOnly && (!id || message.opening || message.input || message.command || message.goal)) ||
        ((message.opening !== undefined || message.input !== undefined) && message.command !== undefined) ||
        (message.goal !== undefined && (message.opening !== undefined || message.input !== undefined || message.command !== undefined)))
      return { ok: false, error: 'binding_claim_ambiguous' };
    if (message.goal !== undefined) {
      if (!message.goal || typeof message.goal.token !== 'string' || !/^goal-[a-z0-9-]{1,80}$/.test(message.goal.token))
        return { ok: false, error: 'goal_claim_mismatch' };
      goal = { token: message.goal.token, client: String(source.tab), tab_id: source.tab, document_id: source.documentId };
    }
    if (message.opening !== undefined) {
      const claim = message.opening;
      if (!claim || typeof claim.id !== 'string' || !/^[a-f0-9-]{36}$/i.test(claim.id) || typeof claim.owner !== 'string' ||
          !claim.owner.startsWith(`${source.tab}:${source.documentId}:`) || inputOpenings[claim.id]?.tab !== source.tab)
        return { ok: false, error: 'opening_claim_mismatch' };
      opening = { id: claim.id, owner: claim.owner, tab_id: source.tab, document_id: source.documentId };
    }
    if (message.input !== undefined) {
      const claim = message.input, held = claim && inputOpenings[claim.id];
      inputCurrent = () => ownsDocument(source) && held && inputOpenings[claim.id] === held && held.tab === source.tab &&
        held.inputOwner === claim.owner && held.inputDocumentId === source.documentId;
      if (!claim || typeof claim.id !== 'string' || !/^[a-f0-9-]{36}$/i.test(claim.id) || typeof claim.owner !== 'string' ||
          !claim.owner.startsWith(`${source.tab}:${source.documentId}:`) || !inputCurrent() ||
          (opening && (opening.id !== claim.id || opening.owner !== claim.owner)))
        return { ok: false, error: 'input_claim_mismatch' };
      input = { id: claim.id, owner: claim.owner, tab_id: source.tab, document_id: source.documentId };
    }
    if (message.command !== undefined) {
      const claim = message.command;
      await geminiCommandWrites.catch(() => undefined);
      const owners = (await chrome.storage.session.get('geminiCommandDocuments')).geminiCommandDocuments || {};
      const owner = claim && owners[claim.id];
      if (!ownsDocument(source) || !claim || typeof claim.id !== 'string' || !/^[a-f0-9]{16}$/i.test(claim.id) ||
          typeof claim.client !== 'string' || !claim.client || claim.client.length > 64 ||
          owner?.client !== claim.client || owner?.tab !== source.tab || owner?.documentId !== source.documentId)
        return { ok: false, error: 'command_claim_mismatch' };
      command = { id: claim.id, client: claim.client, tab_id: source.tab, document_id: source.documentId };
    }
    const result = await call('/gemini/binding', { method: 'POST', body: JSON.stringify({ conversation_id: id,
      ...(opening ? { opening } : {}), ...(command ? { command } : {}), ...(input ? { input } : {}), ...(goal ? { goal } : {}),
      ...(policyOnly ? { policy_only: true } : {}) }) });
    if (!await currentGeminiDocument(source, id, openingId))
      return { ok: false, error: 'conversation_changed' };
    if (!inputCurrent()) return { ok: false, error: 'input_claim_mismatch' };
    return result;
  },
  // Only the tab this worker opened for that exact request may report on it. Creating the Project
  // navigates that tab to the Project's own page, which drops the marker, so the owner is kept.
  async project_create(message, _sender, source) {
    if (!ownsDocument(source) || !/^[a-f0-9-]{36}$/i.test(String(message.id || '')) || !source.documentId) return { ok: false };
    if (!['claim', 'arm', 'done', 'fail'].includes(message.action)) return { ok: false };
    const owner = (await chrome.storage.session.get('projectCreateOwner')).projectCreateOwner;
    if (!owner || owner.id !== message.id || owner.tab !== source.tab || !ownsDocument(source)) return { ok: false };
    const body = JSON.stringify({ action: message.action, id: message.id, client: String(source.documentId).slice(0, 64),
      ...(typeof message.chatgptId === 'string' ? { chatgptId: message.chatgptId } : {}),
      ...(typeof message.error === 'string' ? { error: message.error.slice(0, 500) } : {}) });
    const result = await call('/project-create', { method: 'POST', body });
    if (['done', 'fail'].includes(message.action) && result.ok && result.data?.ok) void maintain();
    return result;
  },
  async plugin_refresh(message, _sender, source) {
    if (!ownsDocument(source) || !/^[a-f0-9-]{36}$/i.test(String(message.id || ''))) return { ok: false };
    const tab = await chrome.tabs.get(source.tab);
    if (!ownsDocument(source) || pluginRefreshMarker(tab) !== message.id) return { ok: false };
    if (!['claim', 'current', 'manual', 'complete', 'fail'].includes(message.action)) return { ok: false };
    // `tunnelId` is the connector's own tunnel from ChatGPT's plugin page; the app accepts it as
    // enrollment proof only when it equals the tunnel it serves for that surface.
    const tunnelId = typeof message.tunnelId === 'string' && /^tunnel_[a-zA-Z0-9]{8,80}$/.test(message.tunnelId) ? message.tunnelId : undefined;
    const body = JSON.stringify({ action: message.action, id: message.id, appId: message.appId, connectorName: message.connectorName, tools: message.tools, versionId: message.versionId, error: message.error, tunnelId });
    if (body.length > 310000) return { ok: false };
    const result = await call('/plugin-refresh', { method: 'POST', body });
    if (!ownsDocument(source) || pluginRefreshMarker(await chrome.tabs.get(source.tab)) !== message.id) return { ok: false };
    if (['current', 'manual', 'complete', 'fail'].includes(message.action) && result.ok && result.data?.ok) void maintain();
    return result;
  },
  async model_catalog(message, _sender, source) {
    if (!ownsDocument(source) || typeof message.nonce !== 'string' || !/^[a-f0-9-]{36}$/i.test(message.nonce)) return { ok: false };
    const tab = await chrome.tabs.get(source.tab);
    const target = await currentModelCatalogTarget(message.nonce);
    const latest = await chrome.tabs.get(source.tab);
    if (providerForUrl(latest.url) === 'gemini') {
      const home = await resolveProviderUrl(providerHome('gemini')).catch(() => null);
      if (!home || !geminiRouting.sameAccount(latest.url, home)) return { ok: false, error: 'account_changed' };
    }
    if (!ownsDocument(source) || !target || target.tab !== source.tab || target.url !== (tab.url || tab.pendingUrl) ||
        target.url !== (latest.url || latest.pendingUrl) ||
        (target.documentId !== undefined && target.documentId !== source.documentId) ||
        (target.navigationEpoch !== undefined && target.navigationEpoch !== source.navigationEpoch)) return { ok: false };
    const body = JSON.stringify({ nonce: message.nonce, models: message.models, error: message.error });
    if (body.length > 12000) return { ok: false };
    const result = await call('/models', { method: 'POST', body });
    return result;
  },
  /**
   * This page shows ChatGPT's "could not be loaded" surface for its chat. Its Retry (pressed by the
   * page's own recovery or by the user) can take the tab to ChatGPT's home page; that chat leaving
   * this document is then not the user deciding to close it (#1086, 2026-10-06). Recorded like a
   * borrowed tab, so the departure reaches the app as non-manual and recovery is not paused.
   */
  async load_failure(message, _sender, source) {
    await load();
    const conversationId = cleanConversationId(message.conversationId);
    const key = String(source.tab);
    if (!conversationId || !ownsDocument(source) || tabConversations[key] !== conversationId) return { ok: false };
    tabReuses[key] = { documentId: source.documentId, conversationId, at: Date.now() };
    tabReuses = Object.fromEntries(Object.entries(tabReuses).slice(-200));
    void persistLive().catch(() => undefined);
    return { ok: true };
  },
  async history_retry(message, _sender, source) {
    const reply = await historyLedger(message, source);
    if (reply?.ok === true && message.action === 'success') {
      const conversationId = cleanConversationId(message.conversationId);
      if (conversationId) {
        // The ledger accepted this only from the currently elected exact document.
        // Mirror that stronger fact to the app so an old Retry-After fence cannot
        // keep blocking recovery after native history has visibly rendered again.
        await call('/history-recovered', {
          method: 'POST',
          body: JSON.stringify({ conversationId, recoveredAt: reply.data?.ledger?.succeededAt })
        }).catch(() => undefined);
      }
    }
    return reply;
  },
  async core_plugin(message, _sender, source) {
    if (!ownsDocument(source)) return { ok: false };
    // The complete plugins list without this install's Core: the app takes its proof back.
    if (message.missing === true) {
      await rememberOwnCoreApp(null);
      return call('/core-plugin', { method: 'POST', body: JSON.stringify({ missing: true }) });
    }
    if (typeof message.appId !== 'string' || !/^asdk_app_[A-Za-z0-9_-]{1,160}$/.test(message.appId)) return { ok: false };
    // The page reports only the app listed under this install's own Core name.
    if (connectorNames?.core) await rememberOwnCoreApp({ appId: message.appId, name: connectorNames.core });
    return call('/core-plugin', { method: 'POST', body: JSON.stringify({ appId: message.appId }) });
  },
  // A page read ChatGPT's own `conversation_deleted` answer for this chat (usage.js).
  async conversation_deleted(message, _sender, source) {
    const conversationId = String(message.conversationId || '').toLowerCase();
    if (!ownsDocument(source) || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(conversationId)) return { ok: false };
    return call('/conversation-deleted', { method: 'POST', body: JSON.stringify({ conversationId }) });
  },
  async usage_observation(message, _sender, source) {
    if (!ownsDocument(source) || !Array.isArray(message.rows) || message.rows.length > 80) return { ok: false };
    const body = JSON.stringify({ rows: message.rows, observedAt: message.observedAt });
    if (body.length > 24000) return { ok: false };
    return call('/usage', { method: 'POST', body });
  },
  async desktop_input(message, sender, source) {
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const id = String(message.id || '');
    if (!/^[a-f0-9-]{36}$/i.test(id)) return { ok: false };
    const tab = await chrome.tabs.get(source.tab);
    const conversationId = conversationFromUrl(tab.url);
    const prefix = `${source.tab}:${sender.documentId}:`;
    if (message.rejectedRetry === 'retry' || message.rejectedRetry === 'send') {
      const opening = inputOpenings[id], owner = String(message.owner || '');
      const url = new URL(tab.url);
      const retryPage = url.pathname === '/' || /^\/c\/local-chatgpt(?:%3A|:)[0-9a-f-]{36}$/i.test(url.pathname);
      if (!retryPage || providerForUrl(tab.url) !== 'chatgpt' || conversationId || tab.pendingUrl ||
          opening?.tab !== source.tab || opening.inputOwner !== owner || opening.inputDocumentId !== source.documentId ||
          !owner.startsWith(prefix) || !ownsDocument(source)) return { ok: false };
      const result = await call('/input/claim', { method: 'POST', body: JSON.stringify({
        id, owner, conversationId: null, rejectedRetry: message.rejectedRetry }) });
      return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
    }
    const completed = message.ack === true || message.fail === true || typeof message.response === 'string' || typeof message.partial === 'string';
    const owner = completed || message.authorize === true ? String(message.owner || '') : `${prefix}${source.navigationEpoch}`;
    if (message.authorize === true && !owner.startsWith(prefix)) return { ok: false, error: 'stale_input_owner' };
    if (completed) {
      if (!owner.startsWith(prefix) || !ownsDocument(source)) return { ok: false };
      if (message.lifetime === 'temporary-planner' && (owner !== `${prefix}${source.navigationEpoch}` ||
          !(inputOpenings[id]?.tab === source.tab && inputOpenings[id]?.helper === 'gemini-normal-history')))
        return { ok: false };
    } else {
      if (!conversationId && !String(tab.url || '').includes(`cos-input=${id}`)) return { ok: false };
      if (message.conversationId !== conversationId || !ownsDocument(source)) return { ok: false };
    }
    if (message.ack === true && message.lifetime !== 'temporary-planner') {
      if (message.conversationId !== conversationId || !ownsDocument(source)) return { ok: false, error: 'stale_send_receipt' };
      if (providerForUrl(tab.url) === 'gemini')
        return { [DEFERRED_REPLY]: () => ackDesktopInput(id, owner, conversationId, message.messageId) };
      return ackDesktopInput(id, owner, conversationId, message.messageId, { attachmentReceipt: message.attachmentReceipt });
    }
    if (message.fail === true && message.detail === 'send-withdrawn-before-click') {
      const held = inputOpenings[id];
      const provider = providerForUrl(tab.url);
      if (!(provider === 'gemini' || (provider === 'chatgpt' && conversationId)) || tab.pendingUrl || !ownsDocument(source) ||
          (!conversationId && (held?.inputOwner !== owner || held.inputDocumentId !== source.documentId ||
            !await currentGeminiDocument(source, null, id))))
        return { ok: false, error: 'stale_send_receipt' };
      if (!conversationId) return call('/input/fail', { method: 'POST', body: JSON.stringify({ id, owner, conversationId, detail: message.detail }) });
      return ackDesktopInput(id, owner, conversationId, undefined,
        { withdrawnBeforeClick: true, draftCleared: provider === 'chatgpt' && message.draftCleared === true });
    }
    if (message.fail === true && ['attachment-withdrawn-before-click', 'attachment-model-withdrawn-before-click'].includes(message.detail)) {
      const held = inputOpenings[id];
      if (providerForUrl(tab.url) !== 'chatgpt' || tab.pendingUrl || owner !== `${prefix}${source.navigationEpoch}` ||
          (!conversationId && (new URL(tab.url).searchParams.get('cos-input') !== id || held?.tab !== source.tab ||
            held.inputOwner !== owner || held.inputDocumentId !== source.documentId)))
        return { ok: false, error: 'stale_send_receipt' };
      return ackDesktopInput(id, owner, conversationId, undefined, { withdrawnBeforeClick: true, withdrawalDetail: message.detail });
    }
    if (typeof message.attachmentId === 'string') {
      if (message.owner !== owner || !ownsDocument(source)) return { ok: false };
      const result = await call('/input/attachment', { method: 'POST', body: JSON.stringify({ id, owner, conversationId, attachmentId: message.attachmentId, offset: message.offset }) });
      return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
    }
    if ((message.recoveryAction || message.authorizeSteerStop === true) && message.owner !== owner) return { ok: false };
    if (message.recoveryAction === 'close') {
      if (!conversationId || tab.pinned || tab.pendingUrl || !ownsDocument(source)) return { ok: false };
      const proof = await tabReply(source.tab, { type: 'clf-recovery-close-check', conversationId, id }, { documentId: source.documentId });
      if (!ownsDocument(source) || proof?.safe !== true) return { ok: false };
      const permit = await call('/input/claim', { method: 'POST', body: JSON.stringify({ id, owner, conversationId, recoveryAction: 'close' }) });
      if (!permit.ok || permit.data?.ok !== true || !ownsDocument(source)) return { ok: false };
      const latest = await chrome.tabs.get(source.tab);
      if (latest.pinned || latest.pendingUrl || conversationForTab(latest) !== conversationId || !ownsDocument(source)) return { ok: false };
      await chrome.tabs.remove(source.tab);
      // onRemoved is serialized behind this owned document handler, so this
      // successful removal can be recorded before it publishes the departure.
      tabRemovals[String(source.tab)] = { ...source, conversationId };
      await persistLive();
      return permit;
    }
    if (message.refreshAction === 'dispatch') {
      if (message.owner !== owner || !conversationId || typeof message.questionId !== 'string' || message.questionId.length > 256)
        return { ok: false };
      const readiness = await tabReply(source.tab, { type: 'clf-repair-ready', conversationId }, { documentId: source.documentId });
      if (!ownsDocument(source) || tab.pendingUrl || readiness?.ok !== true || readiness.questionId !== message.questionId)
        return { ok: false, error: 'source_not_settled' };
      const receiptToken = `input-${id}`;
      if (pendingRepairReadiness.has(receiptToken)) return { ok: true, data: { ok: true } };
      const receipt = { tabId: source.tab, conversationId, documentId: source.documentId, runId: readiness.runId,
        questionId: message.questionId, input: { id, owner }, dispatchedAt: Date.now() };
      // Reserve browser custody before consuming the canonical stage. Neither a
      // worker restart nor a lost reply can mint a second navigation.
      pendingRepairReadiness.set(receiptToken, receipt);
      await persistLive();
      const permit = await call('/input/claim', { method: 'POST', body: JSON.stringify({ id, owner, conversationId, refreshAction: 'dispatch' }) });
      if (!permit.ok || permit.data?.ok !== true) {
        pendingRepairReadiness.delete(receiptToken); await persistLive(); return { ok: false };
      }
      try {
        const latest = await chrome.tabs.get(source.tab);
        if (ownsDocument(source) && !latest.pendingUrl && conversationForTab(latest) === conversationId) {
          await chrome.tabs.reload(source.tab);
        }
      } catch {
        // Main spent only navigation authority, never Send. A definite reload
        // failure may refund that exact stage; bridge loss keeps the receipt.
        await refundUnconfirmedInputRefresh(receiptToken, receipt, true);
        return { ok: false, error: 'refresh_not_dispatched' };
      }
      // The source can begin navigating between the permit and reload. Watch that
      // replacement too; an unchanged source is explicitly refunded after the
      // readiness window instead of leaving main refresh-dispatched forever.
      watchReloadedRepair(receiptToken, receipt);
      return permit;
    }
    const result = await call(typeof message.partial === 'string' ? '/input/progress' : typeof message.response === 'string' ? '/input/answer' : message.fail === true ? '/input/fail' : message.ack === true ? '/input/ack' : '/input/claim', {
      method: 'POST', body: JSON.stringify({ id, owner, conversationId, tab_id: source.tab, document_id: source.documentId, recoveryAction: ['stop', 'stopped', 'settled'].includes(message.recoveryAction) ? message.recoveryAction : undefined, silenceBusyTurnId: typeof message.silenceBusyTurnId === 'string' ? message.silenceBusyTurnId : undefined,
        recoveryVeto: ['page-final', 'terminal-unconfirmed'].includes(message.recoveryVeto) ? message.recoveryVeto : undefined,
        requiresAuthorization: message.requiresAuthorization === true, authorize: message.authorize === true,
        ...(message.authorizeSteerStop === true ? { authorizeSteerStop: true } : {}),
        ...(message.authorize === true && providerForUrl(tab.url) === 'claude' && typeof message.nativeSkillSelected === 'boolean' ? { nativeSkillSelected: message.nativeSkillSelected } : {}),
        ...(message.offeredTurnId === null || typeof message.offeredTurnId === 'string' ? { offeredTurnId: message.offeredTurnId } : {}),
        ...(message.offeredQuestionId === null || typeof message.offeredQuestionId === 'string' ? { offeredQuestionId: message.offeredQuestionId } : {}),
        partial: typeof message.partial === 'string' ? message.partial.slice(-8000) : undefined, messageId: typeof message.messageId === 'string' ? message.messageId : undefined, error: message.error, detail: typeof message.detail === 'string' && /^[a-z-]{1,40}$/.test(message.detail) ? message.detail : undefined, response: typeof message.response === 'string' ? message.response.slice(0, 16001) : undefined, project: typeof message.project === 'string' && /^g-p-[0-9a-f]{32}$/.test(message.project) ? message.project : undefined })
    });
    const claimed = result.ok && result.data?.input;
    if (!completed && message.authorize !== true && message.requiresAuthorization === true && claimed?.id === id &&
        claimed.owner === owner && claimed.purpose !== 'decision' && claimed.requiresAuthorization === true &&
        ownsDocument(source) && inputOpenings[id]?.tab === source.tab) {
      // Projection of the canonical claim, retained in its existing opening
      // election. The backend still owns the lease and all later authorization.
      inputOpenings[id] = { ...inputOpenings[id], inputOwner: owner, inputDocumentId: source.documentId };
      await persistLive();
      if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    }
    if (typeof message.response === 'string' && message.lifetime === 'temporary-planner' && result.ok && result.data?.ok === true && ownsDocument(source)) {
      // Acceptance retires this exact helper immediately. Fresh page proof still
      // protects generation, a user draft, pinning and document/navigation changes.
      try {
        const current = await chrome.tabs.get(source.tab);
        if (!current.pinned && !current.pendingUrl && ownsDocument(source) && current.url === tab.url) {
          const proof = await tabReply(source.tab, { type: 'clf-close-temporary-planner', id, owner }, { documentId: source.documentId });
          const latest = await chrome.tabs.get(source.tab);
          // The page proved it still holds this exact decision; after Send ChatGPT has usually
          // moved it to /c/<id>?temporary-chat=true, which no longer carries cos-input.
          const latestUrl = new URL(latest.url);
          const helperUrl = latestUrl.searchParams.get('cos-input') === id ||
            (inputOpenings[id]?.tab === source.tab && inputOpenings[id]?.helper === 'gemini-normal-history' &&
              Boolean(conversationFromUrl(latest.url)));
          if (proof?.safe === true && ownsDocument(source) && !latest.pinned && !latest.pendingUrl && latest.url === tab.url &&
              helperUrl) await chrome.tabs.remove(source.tab);
        }
      } catch { /* terminal outbox maintenance can retry the same exact safe close */ }
    }
    if (typeof message.response === 'string' && message.lifetime !== 'temporary-planner' && result.ok && result.data?.ok === true && ownsDocument(source)) {
      // Accepting the answer retires the helper's work, not the user's tab or draft.
      // Use the same live page proof as maintenance before the final physical close.
      try {
        const current = await chrome.tabs.get(source.tab);
        if (!current.pinned && !current.pendingUrl && ownsDocument(source) && conversationFromUrl(current.url) === conversationId) {
          const proof = await tabReply(source.tab, { type: 'clf-tab-close-check', conversationId,
            completedDecision: { id, owner } }, { documentId: source.documentId });
          const latest = await chrome.tabs.get(source.tab);
          if (proof?.safe === true && proof.conversationId === conversationId && proof.navigationEpoch === source.navigationEpoch &&
              !latest.pinned && !latest.pendingUrl && ownsDocument(source) && conversationFromUrl(latest.url) === conversationId &&
              journalCountForConversation(conversationId) === 0) await chrome.tabs.remove(source.tab);
        }
      } catch { /* already closed; the accepted app-side answer remains authoritative */ }
    }
    // The exact claim must not race this new document's asynchronous status
    // restoration. Use the same app-owned identity projection as worker redeem;
    // native selection still has to prove its exact configured checked row.
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    return !completed && message.authorize !== true && result.ok && claimed?.id === id && claimed.owner === owner
      ? { ...result, identity: { connectorNames, connectorApps, ownCoreApp } } : result;
  },
  async i18n_catalog(message) {
    const messages = await globalThis.CLF_I18N?.catalogFor?.(String(message?.language || '')).catch(() => null);
    return messages ? { ok: true, messages } : { ok: false };
  },
  async register_document(_message, sender) {
    let result = await registerDocument(sender, _message);
    if (result?.ok === true) {
      // A page in the app's tab group holds its keep-awake lock from the start (#128).
      const tab = await chrome.tabs.get(result.tab).catch(() => null);
      const keepAwake = await inAppGroup(tab).catch(() => false);
      if (keepAwake) await noteKeepAwake(result.tab, result.documentId, true);
      result = { ...result, keepAwake };
      // An elected Gemini or ChatGPT opening can reach document registration while the
      // maintenance flight is still refreshing other tabs. Offer this one
      // marked document without waiting for another full browser scan.
      if (['gemini', 'chatgpt'].includes(providerForUrl(tab?.url)) && !tab.pendingUrl && !conversationForTab(tab)) {
        const marker = new URL(tab.url).searchParams.get('cos-input');
        const elected = marker && inputOpenings[marker];
        if (elected?.stage === 'ready' && elected.tab === result.tab && !elected.conversationId && !elected.project &&
            !elected.helper && !elected.warmupRecovery && !elected.inputOwner)
          offerDesktopInput(result.tab, { type: 'clf-desktop-input', id: marker, conversationId: null });
      }
    }
    if (result?.ok === true) void maintain(true).catch(() => undefined);
    if (result && result.ok === true) void recoverDeferredRevivals().catch(() => undefined);
    return result;
  },
  async cos_sign_in_transfer() {
    // Google account sign-in stays in the browser; no cookie extraction.
    return { ok: false, error: 'gemini_sign_in_in_browser' };
  },
  async status() {
    await load();
    const found = await discover();
    // Provisioning here as well as in call() is what makes the popup show "Connected"
    // the first time it is opened, rather than a truthful but useless "not paired".
    // Not after a deliberate disconnect: opening the popup to check is not a request to
    // undo the thing the popup was opened to check.
    if (found && !token && !disconnected) await provision();
    if (found && token) {
      void drainCommandAcks()
        .then(() => drain())
        .then(() => drainCloses())
        .catch(() => undefined);
    }
    // This read runs only while a person has the popup open, never in maintenance. The app owns
    // the expiring offer, so suspension/restart cannot restore an old transfer grant.
    const signIn = found && token && !disconnected && !globalThis.__cosBrowserWorker
      ? await call('/cos-browser/sign-in') : null;
    // The transfer button is for a finished login only: the active tab must be ChatGPT, and
    // ChatGPT itself must confirm an account there. An offer alone does not show it.
    const offer = signIn?.ok ? signIn.data?.offer ?? null : null;
    const ready = offer ? await (async () => {
      for (const tab of await signInTabs()) {
        if (signInStage(tab.url || '') !== 'done') continue;
        if (await chatGptSignedIn(tab.id, { fresh: true }).catch(() => null) === true) return true;
      }
      return false;
    })().catch(() => false) : false;
    return {
      connected: found !== null,
      port: found ? found.port : null,
      paired: token !== null,
      disconnected,
      connectorNames,
      connectorApps,
      ownCoreApp,
      backgroundRendering: { granted: await managedBackgroundCanRender(), issue: renderingIssue, leases: activeTabs?.snapshot() || [] },
      pending: journal.length,
      pendingCommandAcks: commandAckOutbox.length,
      compatible: found ? found.compatible !== false : null,
      appVersion: found ? found.version : null,
      appProtocol: found ? found.bridge : null,
      provider: selectedProvider,
      extensionVersion: chrome.runtime.getManifest().version,
      extensionProtocol: BRIDGE_PROTOCOL,
      maintenance: maintenanceSnapshot(),
      signInOffer: ready ? offer : null,
      ...(pairingError ? { pairError: pairingError } : {})
    };
  },
  async pair() {
    await load();
    // This message exists only behind the popup's Connect/Retry control. Advance the intent
    // generation so an older silent provision already on the wire cannot win after this
    // explicit reconnect, then tell the app this /pair is allowed to clear its durable latch.
    connectionEpoch++;
    const result = await provision(true);
    if (result && result.ok) {
      void drainCommandAcks()
        .then(() => drain())
        .then(() => drainCloses())
        .catch(() => undefined);
    }
    return result;
  },
  async unpair() {
    await load();
    closeWakeSocket();
    if (browserController) await (await browserController).revoke();
    // Invalidate any `/pair` already on the wire before changing the visible/persisted state.
    connectionEpoch++;
    token = null;
    // Remembered, not just cleared. Otherwise the next request — two seconds away in any
    // open tab — provisions a new token and the browser is connected again.
    disconnected = true;
    await activeTabs?.revoke().catch(() => undefined);
    pairingError = null;
    await persist();
    return { ok: true };
  },
  /** Ask every eligible ChatGPT tab to rebuild its OneCode activity stream now. */
  async overwriteNow() {
    await load();
    const known = Object.keys(tabConversations)
      .map((value) => Number(value))
      .filter((value) => Number.isInteger(value));
    // The registry is authoritative for session lifetime, but it is populated only after a
    // page has bound/observed something. A valid ChatGPT tab can therefore be absent at the
    // exact moment the user turns Overwrite on. Discover the same host allowlist used by
    // extension-reload recovery and union it with the durable registry. Host permissions in
    // manifest.json already authorize URL-filtered tabs.query on these origins.
    let discovered = [];
    try {
      discovered = await chrome.tabs.query({ url: CHATGPT_TAB_URLS });
    } catch {
      discovered = [];
    }
    const tabs = [
      ...new Set([
        ...known,
        ...discovered
          .map((tab) => (tab && typeof tab.id === 'number' ? tab.id : NaN))
          .filter((value) => Number.isInteger(value))
      ])
    ];
    let applied = 0;
    for (const id of tabs) {
      try {
        const result = await chrome.tabs.sendMessage(id, { type: 'clf-overwrite-now' });
        if (result && result.ok === true) applied += 1;
      } catch {
        // A tab may be between navigations/reloads and temporarily have no receiver. The
        // registry is tab-lifetime state, so do not retire it merely because one send raced.
      }
    }
    return { ok: true, tabs: applied, attempted: tabs.length };
  },
  /**
   * Everything this worker and the visible page know about the chat in front of the user.
   *
   * Read-only and popup-only. It exists because the three questions people actually have
   * — did it pick up this chat, what is the chat called, is anything reaching the app —
   * were previously unanswerable without opening the app's log next to the browser's.
   */
  async tabStatus() {
    await load();
    let active = null;
    try {
      const found = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      active = found && found.length > 0 ? found[0] : null;
    } catch {
      active = null;
    }
    const tab = active && typeof active.id === 'number' ? active.id : null;
    const key = tab === null ? null : String(tab);
    const isChat = isChatGptUrl(active && active.url);
    const bound = key ? cleanConversationId(tabConversations[key]) : null;
    const documentId = key && typeof tabDocuments[key] === 'string' ? tabDocuments[key] : null;
    const navigationEpoch = key ? tabEpochs[key] : null;
    const provisional = tab !== null && documentId ? `tab-${tab}:${documentId}` : null;
    const terminal = key ? Object.prototype.hasOwnProperty.call(terminalDocuments, key) : false;

    let page = null;
    if (tab !== null && isChat) {
      try {
        page = await tabReply(tab, { type: 'clf-page-status' }, documentId ? { documentId } : undefined);
        if (key && ((documentId !== null && tabDocuments[key] !== documentId) ||
            tabEpochs[key] !== navigationEpoch || terminalDocuments[key])) page = null;
      } catch {
        // No live recorder in that document: an unreloaded tab from before this extension
        // was loaded, or a page still starting up. Reported as such rather than as an error.
        page = null;
      }
    }

    let chatTabs = 0;
    try {
      chatTabs = (await chrome.tabs.query({ url: CHATGPT_TAB_URLS })).length;
    } catch {
      chatTabs = 0;
    }

    const conversationId = bound || (page && cleanConversationId(page.conversationId)) || conversationFromUrl(active && active.url);
    return {
      tab,
      isChat,
      provider: providerForUrl(active?.url),
      url: isChat ? String((active && active.url) || '') : null,
      conversationId,
      bound: bound !== null,
      documentId,
      epoch: key && Number.isSafeInteger(tabEpochs[key]) ? tabEpochs[key] : null,
      terminal,
      recorder: page !== null,
      page,
      chatTabs,
      pending: journal.filter(
        (entry) =>
          (conversationId && entry.conversationId === conversationId) ||
          (provisional && entry.provisional === provisional)
      ).length,
      pendingAll: journal.length,
      pendingCloses: closeOutbox.length,
      pendingCommandAcks: commandAckOutbox.length,
      delivery
    };
  },
  /**
   * Takes observations off a content script's hands.
   *
   * Answering ok means "journalled here", not "the app has it". That is the point: the
   * page can be reloaded a moment later, and this worker will keep retrying delivery.
   * Entries with no conversation id yet are journalled too, under the tab that saw
   * them, so the very first message of a fresh chat is durable before ChatGPT has
   * decided what to call the conversation.
   */
  async events(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const conversationId = cleanConversationId(message.conversationId);
    const binding = await bindPendingInputProject(message, source, conversationId);
    if (!binding.ok) return binding;
    await noteTabConversation(source, message.conversationId);
    if (!ownsDocument(source) || (binding.projectBound && !await currentConversationDocument(source, conversationId)))
      return { ok: false, error: 'stale_document' };
    const key = tabKey(source);
    const entries = (Array.isArray(message.entries) ? message.entries : []).map((entry) =>
      entry && !entry.conversationId ? { ...entry, provisional: key } : entry
    );
    enqueue(entries);
    let ackBound = 0;
    if (message.conversationId) {
      bindProvisional(key, message.conversationId);
      ackBound = bindCommandAckProvisional(key, message.conversationId);
    }
    const stored = await persistJournal();
    if (ackBound > 0) await persistLive();
    if (!ownsDocument(source) || (binding.projectBound && !await currentConversationDocument(source, conversationId)))
      return { ok: false, error: 'stale_document' };
    if (stored) {
      // Browser journal custody is already durable. Its HTTP delivery must not
      // hold this document's mutation queue: a slow event response otherwise
      // blocks the next input claim, Send authorization and native ACK behind it.
      // Preserve command-before-transcript ordering and await the same initial
      // drain for the runtime reply, outside the document's mutation queue.
      return { [DEFERRED_REPLY]: async () => {
        if (ackBound > 0) await drainCommandAcks();
        const result = await drain();
        if (!ownsDocument(source) || (binding.projectBound && !await currentConversationDocument(source, conversationId)))
          return { ok: false, error: 'stale_document' };
        return { ok: true, pending: result.pending, durable: true, projectBound: binding.projectBound };
      } };
    }
    if (ackBound > 0) await drainCommandAcks();
    const result = await drain();
    if (!ownsDocument(source) || (binding.projectBound && !await currentConversationDocument(source, conversationId)))
      return { ok: false, error: 'stale_document' };
    return { ok: true, pending: result.pending, durable: stored, projectBound: binding.projectBound };
  },

  /**
   * The tab now knows which conversation it is in.
   *
   * Everything it observed beforehand belongs to that conversation, including anything
   * journalled during a page load that happened before the id existed — the tab key
   * survives a reload, which is the whole reason it is the tab and not the page.
   */
  async bind(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const conversationId = cleanConversationId(message.conversationId);
    const binding = await bindPendingInputProject(message, source, conversationId);
    if (!binding.ok) return binding;
    await noteTabConversation(source, message.conversationId);
    if (!ownsDocument(source) || (binding.projectBound && !await currentConversationDocument(source, conversationId)))
      return { ok: false, error: 'stale_document' };
    const key = tabKey(source);
    const bound = bindProvisional(key, String(message.conversationId || ''));
    const ackBound = bindCommandAckProvisional(key, String(message.conversationId || ''));
    if (bound > 0) {
      await persistJournal();
    }
    if (ackBound > 0) await persistLive();
    if (!ownsDocument(source) || (binding.projectBound && !await currentConversationDocument(source, conversationId)))
      return { ok: false, error: 'stale_document' };
    if (ackBound > 0) await drainCommandAcks();
    if (bound > 0) await drain();
    if (!ownsDocument(source) || (binding.projectBound && !await currentConversationDocument(source, conversationId)))
      return { ok: false, error: 'stale_document' };
    return { ok: true, bound, ackBound, projectBound: binding.projectBound };
  },
  async drain() {
    return drain();
  },
  /**
   * Registers exact request-id ownership for the currently live ChatGPT turn.
   *
   * Unlike normal transcript events this is an acknowledged identity operation: the app
   * creates/reuses the conversation session, stores the request-id join, reads it back, and
   * tells the page which ids are actually confirmed. content.js retries unconfirmed ids on a
   * later Fiber scan, so a sleeping worker/app can delay attribution but cannot silently turn a
   * known request into a permanent Unattributed call.
   */
  async correlate(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const conversationId = cleanConversationId(message.conversationId);
    if (!conversationId) return { ok: false, error: 'bad_conversation_id' };
    const binding = await bindPendingInputProject(message, source, conversationId);
    if (!binding.ok) return binding;
    await noteTabConversation(source, conversationId);
    if (!(await currentConversationDocument(source, conversationId))) return { ok: false, error: 'stale_document' };
    const calls = Array.isArray(message.calls) ? message.calls : [];
    if (calls.length === 0) return { ok: false, error: 'bad_request_evidence' };
    const agent = typeof message.agent === 'string' && /^[a-z0-9-]{1,40}$/i.test(message.agent) ? message.agent : null;
    const agentCommandId = agent && typeof message.agentCommandId === 'string' && message.agentCommandId.length <= 200
      ? message.agentCommandId
      : null;
    const result = await call('/correlations', {
      method: 'POST',
      body: JSON.stringify({ conversationId, calls, ...(agent && agentCommandId ? { agent, agentCommandId } : {}) })
    });
    if (!(await currentConversationDocument(source, conversationId))) return { ok: false, error: 'stale_document' };
    return binding.projectBound && result.data && typeof result.data === 'object'
      ? { ...result, data: { ...result.data, projectBound: binding.projectBound } }
      : result;
  },
  async activity(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const nativeQuestionId = message.generating === true && typeof message.nativeQuestionId === 'string' && message.nativeQuestionId.length <= 128 &&
      providerForConversation(message.conversationId) === 'claude'
      ? message.nativeQuestionId : null;
    if (nativeQuestionId && !await currentConversationDocument(source, message.conversationId)) return { ok: false, error: 'stale_document' };
    await noteTabConversation(source, message.conversationId);
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    // Goal drafts are conversation-scoped in the app but browser writes are tab-scoped. Tell
    // the app which tab is polling so two tabs showing the same chat cannot both receive and
    // submit one ready Goal draft.
    const query =
      `?conversationId=${encodeURIComponent(message.conversationId)}` +
      `&since=${Number(message.since) || 0}` +
      `&goalClient=${encodeURIComponent(String(source.tab))}` +
      // Forward only the helper states this document may report; these are diagnostics.
      (['absent', 'empty', 'ok'].includes(message.fiber) ? `&fiber=${message.fiber}` : '') +
      (typeof message.generating === 'boolean' ? `&generating=${message.generating ? 1 : 0}` : '') +
      (nativeQuestionId ? `&nativeQuestionId=${encodeURIComponent(nativeQuestionId)}` : '') +
      (typeof message.approval === 'boolean' ? `&approval=${message.approval ? 1 : 0}` : '') +
      approvalQuery(message);
    const result = await call(`/activity${query}`);
    if (ownsDocument(source) && result.ok && result.data && await acceptBrowserRevivals(result.data)) {
      await recoverDeferredRevivals();
    }
    // A fresh chat the app wants opened beside this one. Offered only to the home chat's own
    // poll, so the window this tab is in is the window its successor is created in.
    if (ownsDocument(source) && result.ok && result.data && result.data.placement) {
      await placeSuccessorChat(result.data.placement, source.tab);
    }
    return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
  },
  /** Reads one already-recorded call only for the exact currently bound page document. */
  async activity_detail(message, _sender, source) {
    await load();
    const conversationId = cleanConversationId(message.conversationId);
    const callId = typeof message.callId === 'string' && message.callId.length > 0 && message.callId.length <= 200
      ? message.callId
      : null;
    const detailRevision = Number.isSafeInteger(message.detailRevision) && message.detailRevision > 0
      ? message.detailRevision
      : null;
    if (!conversationId || !callId || detailRevision === null) {
      return { ok: false, status: 400, error: 'bad_activity_detail' };
    }
    const current = async () => {
      if (!ownsDocument(source) || cleanConversationId(tabConversations[String(source.tab)]) !== conversationId) return false;
      const tab = await chrome.tabs.get(source.tab).catch(() => null);
      return Boolean(
        tab && !tab.pendingUrl && tab.status !== 'loading' && ownsDocument(source) &&
        cleanConversationId(tabConversations[String(source.tab)]) === conversationId &&
        conversationFromUrl(tab.url) === conversationId
      );
    };
    if (!(await current())) return { ok: false, error: 'stale_document' };
    const result = await call('/activity/detail', {
      method: 'POST',
      body: JSON.stringify({ conversationId, callId, detailRevision })
    });
    return await current() ? result : { ok: false, error: 'stale_document' };
  },
  /** Repair both sides of the reader protocol in this exact browser document. */
  async repair_fiber(_message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    // An unpacked extension can retain a cached recorder while executeScript reads
    // a newer helper from disk. Repairing only MAIN repeats that protocol mismatch
    // forever, so Continue never obtains its required fresh native-final check.
    const repaired = await restoreChatgptTab(source.tab, () => ownsDocument(source), source.documentId);
    return !ownsDocument(source) ? { ok: false, error: 'stale_document' } :
      repaired ? { ok: true } : { ok: false, error: 'fiber_repair_failed' };
  },
  async closed(message, _sender, source) {
    // releaseTab drains the queue and posts /closed itself, and only when this was the
    // last live tab on the conversation.
    return releaseTab(source.tab, message.conversationId, source.documentId, source.navigationEpoch,
      spendTabReuse(source.tab, message.conversationId, source.documentId));
  },
  async compact(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    await noteTabConversation(source, message.conversationId);
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    // MessageSender.url can still name the document's initial New Chat address after
    // ChatGPT assigns /c/B through an SPA transition. Read Chrome's current tab and
    // retain the exact document/epoch lease across that await before accepting its route.
    const tab = await chrome.tabs.get(source.tab).catch(() => null);
    if (!ownsDocument(source) || !tab || !isChatGptUrl(tab.url))
      return { ok: false, error: 'stale_document' };
    const named = cleanConversationId(message.conversationId);
    // ChatGPT destination permits precede the first Send and have no chat route.
    // Gemini's verified tool-free warm-up already names its concrete conversation.
    // Loading that same leased document is normal; leaving it for another route is not.
    // Named source checkpoints still require a fully settled matching conversation.
    if (named
      ? ((tab.pendingUrl && tab.pendingUrl !== tab.url) || conversationFromUrl(tab.url) !== named)
      : (conversationFromUrl(tab.url) !== null ||
          (tab.pendingUrl && tab.pendingUrl !== tab.url)))
      return { ok: false, error: 'stale_document' };
    // The exact source can mount its editor before Chrome finishes loading. No
    // app checkpoint ran; this live page may wait locally instead of relying on
    // a minutes-later watchdog reload. A foreign route is still refused above.
    if (named && (tab.status === 'loading' || tab.pendingUrl))
      return { ok: false, error: 'source_page_loading', notForwarded: true };
    const sourceUrl = tab.url;
    const sourceProvider = providerForUrl(sourceUrl);
    const result = await call('/compact', {
      method: 'POST',
      body: JSON.stringify({
        conversationId: message.conversationId,
        ...(sourceUrl ? { project: projectFromUrl(sourceUrl) } : {}),
        resume: message.resume !== false,
        cancel: message.cancel === true,
        ticket: message.ticket === true,
        automatic: message.automatic === true,
        // Native question custody comes from Chrome's validated sender, never model arguments.
        ...((message.sourceAttempt === true || message.sourceDispatch === true || typeof message.sourceMessageId === 'string' || typeof message.summary === 'string')
          ? { sourceDocument: { provider: sourceProvider, tabId: source.tab, documentId: source.documentId,
            accountPath: sourceProvider === 'gemini'
              ? new URL(sourceUrl).pathname.match(/^(\/u\/[0-9]+)\/app(?:\/|$)/)?.[1] || '' : '' } } : {}),
        ...((message.destinationAttempt === true || message.destinationDispatch === true || message.destinationLost === true)
          ? { commandId: String(message.commandId || ''), client: String(message.client || '') } : {}),
        // The capture. `token` names the transaction the page was given when it marked the
        // compaction turn, and `summary` is that turn's own answer. Both are forwarded
        // verbatim and only together: the app refuses a brief whose token does not name an
        // open continuation for this chat, which is what keeps some other tab's text from
        // ever becoming this session's handoff.
        ...compactCheckpointFields(message)
      })
    });
    // Chat B, for this window. The app produced it inside this very request precisely so that
    // the browser holding chat A is the browser that opens its successor — see
    // placeSuccessorChat for what the operating system does with the URL instead.
    if (ownsDocument(source) && result.ok && result.data && result.data.placement) {
      await placeSuccessorChat(result.data.placement, source.tab);
    }
    return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
  },
  /**
   * The goal loop: this page saw its turn genuinely finish and wants the next user message.
   *
   * The API key never comes near this worker. The app is handed the conversation id and the
   * generation id and answers with a draft — which is also why `turnId` is forwarded
   * verbatim: it is the app's idempotency key, and a retried send must not become a second
   * message in somebody's chat.
   */
  async goal_draft(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const conversationId = cleanConversationId(message.conversationId);
    if (!conversationId) return { ok: false, status: 400, error: 'bad_conversation_id' };
    await noteTabConversation(source, conversationId);
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    // Goal builds its prompt from the app's durable session transcript. The final assistant
    // row that caused this request can still be only in this worker's storage.session journal
    // when an earlier /events call was delayed or failed. Spend no OpenRouter request until
    // that row has crossed the same /events boundary normal transcript delivery uses.
    if (!(await deliverConversationJournal(conversationId))) {
      return { ok: false, status: 503, error: 'transcript_not_delivered', retryable: true };
    }
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const result = await call('/goal/draft', {
      method: 'POST',
      body: JSON.stringify({
        conversationId,
        turnId: String(message.turnId || ''),
        clientId: String(source.tab),
        ...(message.nativeBusy === true ? { nativeBusy: true } : {}),
        ...(message.terminalRequired === true ? { terminalRequired: true } : {})
      })
    });
    return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
  },
  /**
   * Selects the exact tab whose owned document is about to act on its own — a Goal draft, an
   * automatic Compact & Resume.
   *
   * The sender is the locator. Never search by conversation and never open a fallback: focus is
   * only presentation after the content script has independently decided to act. That keeps
   * background visibility out of completion/draft/compaction authority and makes a duplicate
   * tab impossible on this path.
   */
  async focus_tab(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const conversationId = cleanConversationId(message.conversationId);
    if (!conversationId) return { ok: false, status: 400, error: 'bad_conversation_id' };
    const key = String(source.tab);
    const registeredConversation = cleanConversationId(tabConversations[key]);
    if (registeredConversation && registeredConversation !== conversationId) {
      return { ok: false, error: 'stale_conversation' };
    }
    if (!registeredConversation) {
      await noteTabConversation(source, conversationId);
      if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    }
    // Automatic Goal and Resume focus only applies to a proven dedicated window.
    const placed = await chrome.tabs.get(source.tab).catch(() => null);
    if (!placed || !await managedWindowHasTab(placed) || !ownsDocument(source)) {
      return ownsDocument(source) ? { ok: true, focused: false } : { ok: false, error: 'stale_document' };
    }
    try {
      await chrome.tabs.update(source.tab, { active: true });
    } catch {
      // Focus is a courtesy. The page owns Goal regardless, so browser/UI refusal must not turn
      // a valid hidden completion into a failed continuation.
      return ownsDocument(source) ? { ok: false, error: 'focus_failed' } : { ok: false, error: 'stale_document' };
    }
    return ownsDocument(source) ? { ok: true, focused: true } : { ok: false, error: 'stale_document' };
  },
  /** Prepare this exact Claude Goal question's capability before any native edit. */
  async goal_prepare(message, _sender, source) {
    const conversationId = cleanConversationId(message.conversationId);
    if (!conversationId || providerForConversation(conversationId) !== 'claude' ||
        typeof message.token !== 'string' || !/^goal-[a-z0-9-]{1,80}$/.test(message.token) ||
        !await currentConversationDocument(source, conversationId)) return { ok: false, error: 'goal_claim_mismatch' };
    const result = await call('/goal/authorize', { method: 'POST', body: JSON.stringify({ conversationId,
      prepare: true, token: message.token, clientId: String(source.tab), tab_id: source.tab, document_id: source.documentId }) });
    return await currentConversationDocument(source, conversationId) ? result : { ok: false, error: 'conversation_changed' };
  },
  /** An exact ready native draft authorizes only this document's immediate Send. */
  async goal_authorize(message, _sender, source) {
    const conversationId = cleanConversationId(message.conversationId);
    if (!conversationId || typeof message.token !== 'string' || !/^goal-[a-z0-9-]{1,80}$/.test(message.token) ||
        typeof message.text !== 'string' || !message.text || message.text.length > 240000)
      return { ok: false, error: 'goal_claim_mismatch' };
    const current = () => providerForConversation(conversationId) === 'claude' ? currentConversationDocument(source, conversationId) : currentGeminiDocument(source, conversationId);
    if (!await current()) return { ok: false, error: 'conversation_changed' };
    const result = await call('/goal/authorize', { method: 'POST', body: JSON.stringify({ conversationId,
      token: message.token, text: message.text, clientId: String(source.tab), tab_id: source.tab, document_id: source.documentId }) });
    return await current() ? result : { ok: false, error: 'conversation_changed' };
  },
  /** Typed, or given up on. Actual Gemini Send receipts retain their exact native message. */
  async goal_ack(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const conversationId = cleanConversationId(message.conversationId);
    const claude = providerForConversation(conversationId) === 'claude';
    const current = () => claude ? currentConversationDocument(source, conversationId) : currentGeminiDocument(source, conversationId);
    const nativeUser = claude ? validClaudeQuestionId(conversationId, message.messageId)
      : typeof message.messageId === 'string' && new RegExp(`^gemini:${conversationId}:user:[a-f0-9]{16}$`).test(message.messageId);
    if (message.sent === true && (!conversationId || typeof message.token !== 'string' || !/^goal-[a-z0-9-]{1,80}$/.test(message.token) ||
        !nativeUser || !await current())) return { ok: false, error: 'goal_receipt_mismatch' };
    const result = await call('/goal/ack', {
      method: 'POST',
      body: JSON.stringify({
        conversationId: message.conversationId,
        token: String(message.token || ''),
        ...(message.nativeBusy === true ? { nativeBusy: true } : {}),
        ...(message.sent === true ? { sent: true, messageId: message.messageId, tab_id: source.tab, document_id: source.documentId } : {}),
        clientId: String(source.tab)
      })
    });
    if (message.sent === true && !await current()) return { ok: false, error: 'conversation_changed' };
    return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
  },
  /**
   * This chat's specific goal, set or cleared from the settings sheet.
   *
   * The text is the user's own and goes straight through; the app trims it and answers with
   * what it actually stored, which is what the sheet then draws.
   *
   * `mode` is the button the goal was written under — "add specific goal" or "add specific
   * loop" — and the app pins it as this chat's own switch in the same write. Only those two
   * words cross; anything else is dropped rather than passed on, so a malformed sheet cannot
   * put a third mode into a durable file.
   */
  async goal_objective(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const conversationId = cleanConversationId(message.conversationId);
    if (!conversationId) return { ok: false, status: 400, error: 'bad_conversation_id' };
    await noteTabConversation(source, conversationId);
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const result = await call('/goal/objective', {
      method: 'POST',
      body: JSON.stringify({ conversationId, text: String(message.text || ''), ...goalMode(message) })
    });
    return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
  },
  /**
   * The opening message for a chat ChatGPT has not named yet.
   *
   * No conversation id, because there is none to send: this is the request whose answer
   * becomes the message that causes ChatGPT to issue one. Everything else about it is an
   * ordinary goal draft, and the key stays in the app exactly as it does for those.
   */
  async goal_open(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const result = await call('/goal/open', {
      method: 'POST',
      timeoutMs: MODEL_REQUEST_TIMEOUT_MS,
      body: JSON.stringify({ text: String(message.text || ''), ...goalMode(message) })
    });
    return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
  },
  /**
   * The same two settings, for a chat that has no feed to read them from.
   *
   * `/activity` carries them otherwise, and it needs a conversation id. A New Chat has none
   * and is still somewhere a goal can be written, so the sheet above that composer asks for
   * them directly. Read-only, and conversation-free by construction.
   */
  async settings_get(_message, sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const provider = providerForUrl(sender.url);
    const result = await call(provider ? '/settings?provider=' + provider : '/settings', { method: 'GET' });
    return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
  },
  /** The composer's settings menu, which owns exactly two switches. */
  async settings_set(message, sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const requestedConversation = cleanConversationId(message.conversationId);
    const key = String(source.tab);
    const registeredConversation = cleanConversationId(tabConversations[key]);
    if (requestedConversation && registeredConversation && requestedConversation !== registeredConversation) {
      return { ok: false, error: 'stale_conversation' };
    }
    if (requestedConversation && !registeredConversation) {
      await noteTabConversation(source, requestedConversation);
      if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    }
    // A named chat's auto-compaction switch is not anonymous global authority. Pass the
    // document's proven conversation to the app so worker-role policy is enforced there even
    // if stale UI state somehow reaches this handler.
    const conversationId = cleanConversationId(tabConversations[key]) ?? requestedConversation;
    const body = {};
    const provider = providerForUrl(sender.url);
    if (provider) body.provider = provider;
    if (typeof message.autoCompact === 'boolean') body.autoCompact = message.autoCompact;
    if (typeof message.loopAfterTurn === 'boolean') body.loopAfterTurn = message.loopAfterTurn;
    // Goal and Loop are one setting behind two switches, and the app refuses a body carrying
    // both. Pass through whichever one the sheet actually moved.
    if (typeof message.goal === 'boolean') body.goal = message.goal;
    else if (typeof message.loop === 'boolean') body.loop = message.loop;
    // The conversation, whichever switch moved. Auto-compaction needs it so worker-role policy
    // is enforced in the app; Goal and Loop need it because they are now that chat's own setting,
    // and a sheet drawn beside one conversation is answering about that conversation. A New Chat
    // has none, and moves the app-wide default it would have inherited.
    if (conversationId) body.conversationId = conversationId;
    const result = await call('/settings', { method: 'POST', body: JSON.stringify(body) });
    return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
  },
  async stop_redeem(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const tab = await chrome.tabs.get(source.tab);
    if (!ownsDocument(source) || conversationFromUrl(tab.url) !== message.conversationId) return { ok: false, error: 'wrong_conversation' };
    const result = await redeemCommand(String(message.id || ''), String(message.client || ''), message.conversationId);
    return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
  },
  async stop_ack(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const tab = await chrome.tabs.get(source.tab);
    if (!ownsDocument(source) || conversationFromUrl(tab.url) !== message.conversationId ||
        typeof message.turnId !== 'string' || !message.turnId || message.turnId.length > 256) return { ok: false, error: 'wrong_turn' };
    return ackCommand(String(message.id || ''), message.status === 'sent' ? 'sent' : 'failed', message.error,
      message.conversationId, null, message.client, source, message.turnId);
  },
  async stop_close(message, _sender, source) {
    const heldConnection = connectionEpoch, heldToken = token, heldPort = port;
    const current = () => !disconnected && connectionEpoch === heldConnection && token === heldToken &&
      port === heldPort && ownsDocument(source);
    if (!current() || !/^[a-f0-9-]{36}$/i.test(String(message.inputId || ''))) return { ok: false };
    const tab = await chrome.tabs.get(source.tab);
    const conversationId = conversationForTab(tab);
    if (!conversationId || conversationId !== message.conversationId || tab.pinned || tab.pendingUrl) return { ok: false };
    const proof = await tabReply(source.tab, { type: 'clf-recovery-close-check', conversationId, id: message.inputId }, { documentId: source.documentId });
    if (proof?.safe !== true || !current()) return { ok: false };
    const permit = await call('/input/claim', { method: 'POST', body: JSON.stringify({
      id: message.inputId, owner: `${source.tab}:${source.documentId}:${source.navigationEpoch}`, conversationId,
      steeringCloseCommand: message.id, stopClient: message.client }) });
    if (!permit.ok || permit.data?.ok !== true || !current()) return { ok: false };
    const latest = await chrome.tabs.get(source.tab);
    if (latest.pinned || latest.pendingUrl || conversationForTab(latest) !== conversationId || !current()) return { ok: false };
    const finalProof = await tabReply(source.tab, { type: 'clf-recovery-close-check', conversationId, id: message.inputId }, { documentId: source.documentId });
    if (finalProof?.safe !== true || !current()) return { ok: false };
    // Keep the exact tab instead of removing it before a replacement can open.
    // This one-shot navigation belongs to the queued Steer, independently of
    // automatic tab recovery. Its replacement observer must still prove Stop.
    await chrome.tabs.reload(source.tab);
    return permit;
  },
  /**
   * How far a redeemed command's page got: a step name only, never its text. The app keeps the
   * last one so a command that runs out of time can say where it stopped. Best effort.
   */
  async command_step(message) {
    const id = typeof message.id === 'string' ? message.id.slice(0, 128) : '';
    const step = typeof message.step === 'string' ? message.step.slice(0, 32) : '';
    if (!id || !step) return { ok: false };
    const result = await call('/commands/step', { method: 'POST',
      body: JSON.stringify({ id, client: String(message.client || '').slice(0, 64), step }) });
    return { ok: result.ok === true };
  },
  /** The marked page asking for the one command it was opened for. */
  async redeem(message, _sender, source) {
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const result = await redeemCommand(
      String(message.id || ''),
      String(message.client || ''),
      typeof message.conversationId === 'string' ? message.conversationId : null,
      message.projectEntry === true,
      source
    );
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    if (result.ok === true && result.command && /^[a-f0-9]{16}$/i.test(String(result.command.id || '')) &&
        result.command.id === message.id && typeof message.client === 'string' && message.client.length > 0 && message.client.length <= 64) {
      if (!await rememberGeminiCommandDocument(result.command.id, message.client, source)) return { ok: false, error: 'stale_document' };
      if (Number.isFinite(result.command.expiresAt)) {
        if (!await leaseRedeemedCommand(result.command, source)) return { ok: false, error: 'stale_document' };
      }
    }
    return result;
  },
  /**
   * A revival page has positively identified the exact target chat but it is not submit-ready
   * yet. Persist only its inert correlation marker so a service-worker/browser restart can put
   * the same durable app command back in front of that conversation. No command text is copied.
   */
  async defer_revival(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const conversationId = cleanConversationId(message.conversationId);
    if (!conversationId) return { ok: false, error: 'bad_conversation_id' };
    await noteTabConversation(source, conversationId);
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const id = deferredRevivalId(message.id);
    if (!id) return { ok: false, error: 'bad_command_id' };
    const senderTabId = Number.isInteger(source?.tab) ? source.tab : null;
    const remembered = await rememberDeferredRevival(id, conversationId, true);
    if (remembered && senderTabId !== null) deferredRevivalOffers.set(id, senderTabId);
    return remembered ? { ok: true, deferred: true } : { ok: false, error: 'bad_command_id' };
  },
  async forget_revival(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    await forgetDeferredRevival(message.id);
    return { ok: true };
  },
  async ack(message, _sender, source) {
    if (message.status !== 'failed' && providerForConversation(message.conversationId) === 'claude' &&
        (!validClaudeQuestionId(message.conversationId, message.messageId) || !await currentConversationDocument(source, message.conversationId)))
      return { ok: false, error: 'command_receipt_mismatch' };
    const result = await ackCommand(
      String(message.id || ''),
      message.status === 'failed' ? 'failed' : 'sent',
      message.error,
      message.conversationId,
      message.agent,
      message.client,
      source,
      undefined,
      message.detail,
      message.messageId
    );
    // ackCommand first made this irreversible page result durable in the browser-owned outbox.
    // From that point recovery must never reopen the pre-send marker, even if the bridge HTTP
    // response itself was lost; the outbox is now the sole retry path.
    await forgetDeferredRevival(message.id);
    return result;
  }
};

/** Snapshot sent only to the current paired bridge; it does not grant work or recovery. */
async function companionDiagnosticSnapshot(found) {
  const preferences = await chrome.storage.local.get([RENDER_STREAM_KEY, SHOW_TIMES_KEY]);
  return {
    capturedAt: Date.now(),
    status: {
      connected: found !== null,
      port: found ? found.port : null,
      paired: token !== null,
      disconnected,
      pending: journal.length,
      pendingCommandAcks: commandAckOutbox.length,
      compatible: found ? found.compatible !== false : null,
      appVersion: found ? found.version : null,
      appProtocol: found ? found.bridge : null,
      extensionVersion: chrome.runtime.getManifest().version,
      extensionProtocol: BRIDGE_PROTOCOL,
      maintenance: maintenanceSnapshot(),
      pairError: pairingError
        ? { error: String(pairingError.error || ''), message: String(pairingError.message || '') }
        : null
    },
    preferences: { overwrite: preferences[RENDER_STREAM_KEY] !== false, durations: preferences[SHOW_TIMES_KEY] === true },
    // Defaults on a fresh install are not choices; the app keeps only values someone stored.
    preferencesStored: RENDER_STREAM_KEY in preferences || SHOW_TIMES_KEY in preferences,
    tab: await HANDLERS.tabStatus()
  };
}

function publishCompanionDiagnostics() {
  if (companionDiagnosticsFlight || !token || disconnected) return companionDiagnosticsFlight;
  const intent = connectionEpoch, credential = token, endpoint = port;
  const work = (async () => {
    const found = await discover();
    if (!found) return;
    const snapshot = await companionDiagnosticSnapshot(found);
    if (intent !== connectionEpoch || credential !== token || endpoint !== port || disconnected) return;
    await call('/diagnostics', { method: 'POST', body: JSON.stringify(snapshot) });
  })().catch(() => undefined).finally(() => {
    if (companionDiagnosticsFlight === work) companionDiagnosticsFlight = null;
  });
  companionDiagnosticsFlight = work;
  return work;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const handler = message && typeof message.type === 'string' ? HANDLERS[message.type] : null;
  if (!handler) {
    sendResponse({ ok: false, error: 'unknown_message' });
    return false;
  }
  const owned = new Set([
    'gemini_warmup_state',
    'gemini_warmup_refresh',
    'gemini_warmup_initialize',
    'gemini_approval_receipts',
    'gemini_binding',
    'gemini_input_thinking',
    'stop_redeem',
    'stop_ack',
    'stop_close',
    'desktop_input',
    'model_catalog',
    'plugin_refresh',
    'project_create',
    'core_plugin',
    'load_failure',
    'history_retry',
    'conversation_deleted',
    'usage_observation',
    'video_export_chunk', 'native_canvas_snapshot', 'native_video_export',
    'events',
    'bind',
    'activity',
    'activity_detail',
    'correlate',
    'closed',
    'compact',
    'goal_draft',
    'goal_authorize',
    'goal_prepare',
    'focus_tab',
    'goal_ack',
    'goal_objective',
    'goal_open',
    'settings_set',
    'settings_get',
    'repair_fiber',
    'redeem',
    'command_step',
    'defer_revival',
    'forget_revival',
    'ack'
  ]);
  const run = async () => {
    let source = null;
    if (owned.has(message.type)) {
      source = await authorizeDocument(sender, message);
      if (!source.ok) return source;
    }
    return handler(message, sender, source);
  };
  const id = tabId(sender);
  // A bounded media stream revalidates its document/claim at every chunk. Holding the ordinary
  // per-tab mutation queue for its lifetime would delay Stop, steering ACKs and observations.
  const operation = (owned.has(message.type) || message.type === 'register_document') && message.type !== 'native_video_export' ? serializeTab(id, run) : run();
  operation.then(result => typeof result?.[DEFERRED_REPLY] === 'function' ? result[DEFERRED_REPLY]() : result).then(sendResponse, (err) =>
    sendResponse({ ok: false, error: String(err && err.message ? err.message : err) })
  );
  return true;
});

/**
 * Best current conversation identity for one ChatGPT tab.
 *
 * A concrete `/c/<id>` URL wins. During full reload/startup Chrome can temporarily expose only
 * the ChatGPT root, a pending URL, or no URL at all while our tab registry still durably knows
 * which conversation this numeric tab represents. That transient shape must count as "the exact
 * worker tab is present" for revival routing, otherwise recovery creates a duplicate tab ~at
 * random depending on which lifecycle event won the race.
 *
 * The registry is deliberately ignored when a concrete *different* conversation is in the URL;
 * that is a real A->B navigation and stale registry state must not keep A artificially present.
 */
function conversationForTab(tab) {
  if (!tab || typeof tab.id !== 'number') return null;
  const current = conversationFromUrl(tab.url);
  if (current) return current;
  const pending = conversationFromUrl(tab.pendingUrl);
  if (pending) return pending;
  const urls = [tab.url, tab.pendingUrl].filter((value) => typeof value === 'string' && value);
  if (urls.some((value) => !isChatGptUrl(value))) return null;
  return cleanConversationId(tabConversations[String(tab.id)]);
}

// Document unload is not conversation lifetime. A real tab close is: reload keeps the
// same tab id, while closing it wakes the service worker and retires only that tab's claim.
chrome.tabs.onRemoved.addListener((id) => {
  void activeTabs?.navigation(id).catch(() => undefined);
  clearDeferredRevivalOffersForTab(id);
  if (discardProtectedTabs[String(id)]) {
    delete discardProtectedTabs[String(id)];
    void persistLive().catch(() => undefined);
  }
  void serializeTab(id, async () => {
    await load();
    const key = String(id), removal = tabRemovals[key];
    const byExtension = Boolean(removal && removal.documentId === tabDocuments[key] &&
      removal.navigationEpoch === tabEpochs[key] && removal.conversationId === tabConversations[key]);
    const documentId = await markTerminal(id);
    const result = await releaseTab(id, null, documentId, null, byExtension);
    if (removal && tabRemovals[key] === removal) {
      delete tabRemovals[key];
      await persistLive();
    }
    return result;
  }).catch(() => undefined);
});

// A tab can survive while its ChatGPT document does not: navigating it to another site kills
// the content script, so neither pagehide nor any later observer can retire this conversation.
// onRemoved never fires because the tab itself still exists. A URL outside ChatGPT is terminal
// here, and so is a full document load of any ChatGPT URL that is concretely not chat A's own:
// the root, another chat, a project page. The user typing chatgpt.com into a Prime's tab used to
// leave A bound to that tab until some later chat happened to be given an id there, so the app
// never heard that A's page was gone and never reopened it (2026-09-03). A same-chat reload
// carries A's own URL and stays ambiguous until the replacement document binds. Chrome also
// emits loading+URL for history.replaceState; only its exact document can prove that route.
chrome.tabs.onUpdated.addListener((id, changeInfo, tab) => {
  if (!changeInfo) return;
  const documentId = tabDocuments[String(id)];
  // Chrome's InjectionResult owns document identity. Reading the new location in
  // that exact document distinguishes SPA routing from a dying page or reload,
  // without relying on tab loading/focus or running any provider handlers.
  const sameDocument = typeof changeInfo.url === 'string' && isChatGptUrl(changeInfo.url) &&
    documentId && tab?.url === changeInfo.url && !tab.pendingUrl
    ? browserReply(() => chrome.scripting.executeScript({ target: { tabId: id, documentIds: [documentId] },
      injectImmediately: true, func: () => location.href })).then(results =>
      ownsDocument({ tab: id, documentId }) && Array.isArray(results) && results.some(result => result.frameId === 0 &&
        result.documentId === documentId && result.result === changeInfo.url)).catch(() => false)
    : Promise.resolve(false);
  if (changeInfo.status === 'loading' || typeof changeInfo.url === 'string') {
    const rendering = activeTabs?.owns(id);
    void sameDocument.then(async same => {
      if (documentId && tabDocuments[String(id)] !== documentId) return;
      // The page's own once-a-second check can run far less often in a hidden tab (Firefox's
      // minimized window for app-opened chats, 2026-10-15); a Send waiting there on its new
      // chat's address learns it now. Messages reach such a page at once; its timers do not.
      if (same) void tabReply(id, { type: 'clf-route-changed' }, { documentId }).catch(() => undefined);
      await activeTabs?.navigation(id, same ? tab : null);
      if (rendering && same) return maintain(true);
    }).catch(() => undefined);
  }
  const fullNavigation = changeInfo.status === 'loading';
  const completedNavigation = changeInfo.status === 'complete';
  const leftChatGpt = typeof changeInfo.url === 'string' && !isChatGptUrl(changeInfo.url);
  if (!fullNavigation && !completedNavigation && !leftChatGpt) return;
  // An unproved loading transition conservatively retires the old document.
  // A replacement must register its own MessageSender.documentId before IPC.
  if (completedNavigation && !leftChatGpt) {
    // Registration can offer input before this page is usable. Loading completion
    // must re-read the outbox instead of leaving that unclaimed offer until the
    // 30-second alarm. Reuse the elected tab and single maintenance flight; the
    // app's current claim/receipt still decides whether anything may be sent.
    void load().then(async () => {
      if (Object.values(inputOpenings).some(opening => opening.tab === id) ||
          discardProtectedTabs[String(id)]?.commandId) return maintain(true);
      const owner = (await chrome.storage.session.get('modelCatalogOwner')).modelCatalogOwner;
      if (owner?.tab === id && !owner.handedToInput) return maintain(true);
    }).catch(() => undefined);
    void (async () => {
      const key = String(id);
      const { documentId, epoch, conversation } = await serializeTab(id, async () => ({
        documentId: tabDocuments[key], epoch: tabEpochs[key],
        conversation: cleanConversationId(tabConversations[key])
      }));
      // With ChatGPT-only host permission Chrome hides an external destination's URL.
      // Loading alone is ambiguous. A completed tab absent from a successful ChatGPT
      // query proves departure without requesting access to the user's other sites.
      const stillDeparting = () => Boolean(documentId) && tabDocuments[key] === documentId &&
        tabEpochs[key] === epoch && terminalDocuments[key] === documentId;
      if (!conversation || !stillDeparting()) return;
      try {
        const tab = await chrome.tabs.get(id);
        const targetUrl = tab?.pendingUrl || tab?.url;
        if (tab?.status !== 'complete' || (targetUrl && isChatGptUrl(targetUrl))) return;
        const present = await chrome.tabs.query({ url: CHATGPT_TAB_URLS });
        if (!Array.isArray(present) || present.some((tab) => tab.id === id) || !stillDeparting()) return;
      } catch {
        // Query failure is unknown presence, never permission to detach a live chat.
        return;
      }
      // Let replacement-document registration proceed while the browser query is pending.
      // Re-enter the tab's mutation queue only to commit the still-current departure.
      return serializeTab(id, () => stillDeparting() ?
        releaseTab(id, conversation, documentId, epoch) : undefined);
    })().catch(() => undefined);
    return;
  }
  void serializeTab(id, async () => {
    if (await sameDocument || (documentId && tabDocuments[String(id)] !== documentId)) return;
    if (fullNavigation || leftChatGpt) clearDeferredRevivalOffersForTab(id);
    // A brand-new chat can be reloaded before ChatGPT has assigned /c/<id>. Keep only that
    // id-less root reload's provisional journal across the document swap. It is parked under
    // a reload-only key and adopted by the replacement document when it registers. Known-chat
    // navigations do not use this path, so chat A cannot hand its provisional observations to B.
    // The known chat this tab is concretely leaving for another ChatGPT URL, or null.
    let departed = null;
    if (fullNavigation && !leftChatGpt) {
      const key = String(id);
      const knownConversation = cleanConversationId(tabConversations[key]);
      let targetUrl = typeof changeInfo.url === 'string' ? changeInfo.url : '';
      if (!targetUrl) {
        try {
          const tab = await chrome.tabs.get(id);
          targetUrl = typeof tab?.pendingUrl === 'string' && tab.pendingUrl ? tab.pendingUrl :
            typeof tab?.url === 'string' ? tab.url : '';
        } catch {
          targetUrl = '';
        }
      }
      let rootReload = false;
      try {
        const url = new URL(targetUrl);
        const provider = providerForUrl(targetUrl);
        rootReload = provider === 'claude' ? /^\/new\/?$/.test(url.pathname) : provider === 'chatgpt' ? url.pathname === '/' :
          provider === 'gemini' && /^(?:\/u\/\d+)?\/app\/?$/.test(url.pathname);
      } catch {
        rootReload = false;
      }
      const documentId = typeof tabDocuments[key] === 'string' ? tabDocuments[key] : null;
      // Not an ambiguous reload: Chrome is replacing known chat A's document with a URL that is
      // not A's. releaseTab() below retires A here and now — its provisional observations are
      // too old to be adopted by whatever loads next, and its final tab leaving is the app's
      // cue to bring it back if a turn is still running in it.
      if (knownConversation && targetUrl && (!isChatGptUrl(targetUrl) || conversationFromUrl(targetUrl) !== knownConversation)) {
        departed = knownConversation;
      } else if (!knownConversation && rootReload && documentId) {
        await carryFreshReloadProvisional(id, documentId);
      }
    }
    const departedDocument = await markTerminal(id);
    // A full ChatGPT navigation may be a normal reload of the same conversation. Block the
    // dying document immediately, but preserve the conversation until the replacement page
    // binds and proves whether it is the same chat or a different one.
    if (fullNavigation && !leftChatGpt && !departed) return { ok: true, closed: false };
    return releaseTab(id, departed, departedDocument, null, spendTabReuse(id, departed, departedDocument));
  }).catch(() => undefined);
});

// -------------------------------------------------------------------- recovery

/**
 * Restores the page half of the bridge after this extension itself is updated/reloaded.
 *
 * Chrome invalidates an extension's isolated content-script world when the extension is
 * reloaded, but it does not reload the user's already-open ChatGPT document. The dead
 * content.js then cannot send observations, request-id evidence or even the conversation's
 * first /events batch, while fiber.js can remain visibly alive in the page's MAIN world.
 * That exact split produces a healthy MCP tunnel plus a permanently growing Unattributed
 * session and no session at all for the ChatGPT tab.
 *
 * runtime.onInstalled fires for unpacked Reload as an update, so repair only at that real
 * lifecycle boundary — never from the service worker's ordinary wake/sleep cycle. The
 * isolated content script has its own one-instance guard because a newly loading page can
 * receive both its static manifest injection and this recovery injection.
 */
const CHATGPT_TAB_URLS = ['https://gemini.google.com/*', 'https://chatgpt.com/*', 'https://chat.openai.com/*', 'https://claude.ai/*'];
const PAGE_RECORDER_VERSION = 189;

let deferredRecoveryWork = null;

function clearDeferredRevivalOffersForTab(tabId) {
  if (!Number.isInteger(tabId)) return;
  for (const [id, offeredTab] of [...deferredRevivalOffers.entries()]) {
    if (offeredTab === tabId) deferredRevivalOffers.delete(id);
  }
}

/** A live, exact revival can select only its owned tab without OS focus.
 * This supplies native presentation, never redeem/Send authority. */
async function renderDeferredRevival(entry, source) {
  const current = () => ownsDocument(source) && deferredRevivalOffers.get(entry.id) === source.tab &&
    deferredRevivals.some(row => row.id === entry.id && row.conversationId === entry.conversationId);
  if (!current()) return false;
  const tab = await chrome.tabs.get(source.tab).catch(() => null);
  if (!current() || !tab || tab.pendingUrl || conversationFromUrl(tab.url) !== entry.conversationId) return false;
  if (!await prepareNativeWork(`revival:${entry.id}`, tab, current)) return false;
  const visible = await chrome.tabs.get(source.tab).catch(() => null);
  return current() && visible?.id === tab.id &&
    !visible.pendingUrl && visible.url === tab.url;
}

function offerDeferredRevivalToTab(entry, tab) {
  if (!entry || !tab || typeof tab.id !== 'number') return false;
  const id = deferredRevivalId(entry.id);
  const conversationId = cleanConversationId(entry.conversationId);
  if (!id || !conversationId) return false;
  if (deferredRevivalOffers.get(id) === tab.id) return true;
  deferredRevivalOffers.set(id, tab.id);
  try {
    const source = { tab: tab.id, documentId: tabDocuments[String(tab.id)], navigationEpoch: tabEpochs[String(tab.id)] };
    const offered = (async () => {
      if (!await renderDeferredRevival(entry, source)) return { ok: false, claimed: false };
      if (!ownsDocument(source) || deferredRevivalOffers.get(id) !== tab.id ||
          !deferredRevivals.some(row => row.id === id && row.conversationId === conversationId)) return { ok: false, claimed: false };
      return chrome.tabs.sendMessage(tab.id, {
      type: 'clf-run-command',
      id,
      conversationId,
      // This is browser-restart recovery of a marker that may already have been superseded by a
      // later app wake. content.js may abandon it only while it is still pre-redeem; a fresh
      // reuse handoff is never allowed to preempt an already redeeming/owned command.
        deferredRecovery: true
      }, { documentId: source.documentId });
    })();
    void Promise.resolve(offered).then(
      (reply) => {
        // A claimed response means this document crossed the durable bridge lease and remains
        // the sole owner until ACK. Every other response means this offer did not take custody;
        // allow a later document-registration/recovery signal to retry the same existing tab.
        if (!reply || reply.ok !== true || reply.claimed !== true) {
          if (deferredRevivalOffers.get(id) === tab.id) deferredRevivalOffers.delete(id);
        }
      },
      () => {
        if (deferredRevivalOffers.get(id) === tab.id) deferredRevivalOffers.delete(id);
      }
    );
    return true;
  } catch {
    if (deferredRevivalOffers.get(id) === tab.id) deferredRevivalOffers.delete(id);
    return false;
  }
}

function deferredRevivalUrl(entry) {
  if (!entry || !deferredRevivalId(entry.id) || !cleanConversationId(entry.conversationId)) return null;
  const url = new URL(providerConversationUrl(entry.conversationId));
  url.searchParams.set('clf', entry.id);
  url.hash = `clf=${encodeURIComponent(entry.id)}`;
  return url.toString();
}

/**
 * Opens a fresh ChatGPT chat in the window of the chat it succeeds.
 *
 * The app can name which chat a resume's chat B — or a worker's first chat — belongs beside,
 * but it cannot open a tab there. Handing the URL to the operating system resolves to whichever
 * Chrome instance the platform picks, which is the one that last had focus. With two instances
 * running, the successor of a chat that had just finished in the background one was created in
 * the foreground one instead — a browser this extension was not even loaded in, so nothing ever
 * redeemed the command and the handoff died with nothing connected to it.
 *
 * Only the browser holding the home tab can put the successor in the same window, and a tab
 * this worker creates is by construction in a browser that has the extension. That is the whole
 * reason this decision lives here rather than in the app.
 *
 * The offer is spent by the app on handout, so this runs once per command; a second poll, from
 * this tab or another tab of the same chat, is never given the same id. Missing redemption
 * ends at the command deadline; it never grants another browser-opening attempt.
 */
/** Only the continuation's captured Project chooses a successor's scope. */
function successorChatBase(offered, source) {
  const project = typeof offered === 'string' && /^g-p-[0-9a-f]{32}$/.test(offered) ? offered : null;
  const conversation = cleanConversationId(source);
  const provider = providerForConversation(conversation, selectedProvider);
  return project && conversation && provider === 'chatgpt' ? providerConversationUrl(conversation) : providerHome(provider);
}

async function placeSuccessorChat(raw, tabId) {
  const id = commandMarkerId(raw?.id);
  if (!id) return;
  const source = groupsAvailable() && raw.background !== true
    ? Number.isInteger(tabId) ? await chrome.tabs.get(tabId).catch(() => null)
      : raw.homeConversationId ? (await chrome.tabs.query({ url: CHATGPT_TAB_URLS }).catch(() => []))
        .find(tab => conversationForTab(tab) === raw.homeConversationId) : null
    : null;
  const background = raw.background === true || await inAppGroup(source).catch(() => false);
  const provider = providerForConversation(raw.homeConversationId, selectedProvider);
  const base = background ? providerHome(provider) : successorChatBase(raw.project, raw.homeConversationId);
  const marker = `clf=${encodeURIComponent(id)}${base !== providerHome(provider) ? '&clf_project=1' : ''}`;
  const model = commandModelSlug(raw.model), effort = commandReasoningEffort(raw.reasoningEffort);
  const query = [marker];
  if (model) query.push(`model=${encodeURIComponent(model)}`);
  if (effort) query.push(`reasoning_effort=${encodeURIComponent(effort)}`);
  let created;
  try {
    created = await createChatTab(`${base}?${query.join('&')}#${marker}`, background, false, raw.homeConversationId, tabId);
  } catch (error) {
    const reason = error && typeof error.message === 'string' && error.message ? error.message : String(error);
    await ackCommand(id, 'failed', `successor_tab_create_failed: ${reason}`, null, null, null).catch(() => undefined);
    return;
  }
  // The marked tab redeems its own command, even if discard protection is unavailable.
  await protectCreatedTab(created, id).catch(() => undefined);
}

/** Accepts only the inert app command identity; the browser still decides the target tab. */
async function acceptBrowserRevival(raw) {
  const id = deferredRevivalId(raw?.id);
  const conversationId = cleanConversationId(raw?.conversationId);
  return id && conversationId ? rememberDeferredRevival(id, conversationId) : false;
}

/**
 * Takes every wake an app reply hands out (#882). An app older than 2.1.27 sends only the oldest
 * one as `revival`; taking just that one held the others behind it until their deadline.
 */
async function acceptBrowserRevivals(data) {
  const list = Array.isArray(data?.revivals) ? data.revivals.slice(0, 16) : data?.revival ? [data.revival] : [];
  let accepted = false;
  for (const raw of list) if (await acceptBrowserRevival(raw)) accepted = true;
  return accepted;
}

/**
 * Reconciles browser-persisted wake markers with the app before recovery can create a tab.
 *
 * The marker deliberately survives a browser restart, while the corresponding app command can
 * be cancelled, committed, superseded or retired during the same interval. Treating the marker
 * itself as proof of live work lets a dead id reopen its old ChatGPT conversation on every
 * browser startup. The app owns command truth, so ask it once for the whole bounded set and fail
 * closed on transport/version errors: keeping an inert marker for a later retry is harmless;
 * opening an unproven tab is not.
 */
async function reconcileDeferredRevivalsWithApp() {
  if (deferredRevivals.length === 0) return true;
  const entries = deferredRevivals
    .map((entry) => ({ id: deferredRevivalId(entry?.id), conversationId: cleanConversationId(entry?.conversationId) }))
    .filter((entry) => entry.id && entry.conversationId)
    .slice(-100);
  const result = await call('/commands/revivals/pending', {
    method: 'POST',
    body: JSON.stringify({ entries })
  });
  if (!result.ok || !Array.isArray(result.data?.pending)) return false;

  const pending = new Set(result.data.pending.filter((id) => typeof id === 'string'));
  const before = deferredRevivals.length;
  deferredRevivals = deferredRevivals.filter((entry) => pending.has(entry?.id));
  if (deferredRevivals.length !== before) await persistLive();
  return true;
}

/**
 * Re-presents deferred revival markers after MV3/document/browser lifetime loss.
 *
 * There is deliberately no command text here and no local "sent" decision. An existing exact
 * conversation gets first chance to install the content-side readiness waiter. A marked exact
 * chat is created only after the app confirms a live command and the scan proves absence.
 * Either path still has to win `/commands/redeem`, so several recovery
 * triggers cannot duplicate or cross-deliver text.
 */
function recoverDeferredRevivals() {
  if (deferredRecoveryWork) return deferredRecoveryWork;
  const work = (async () => {
    await load();
    // A durable terminal page result supersedes its pre-send recovery marker. This matters on a
    // browser restart between ChatGPT accepting the message and the app accepting the ACK.
    const ackIds = new Set(commandAckOutbox.map((entry) => deferredRevivalId(entry?.id)).filter(Boolean));
    const before = deferredRevivals.length;
    deferredRevivals = deferredRevivals.filter(
      (entry) => deferredRevivalId(entry?.id) && cleanConversationId(entry?.conversationId) && !ackIds.has(entry.id)
    );
    if (deferredRevivals.length !== before) await persistLive();
    if (deferredRevivals.length === 0) return;

    if (!(await reconcileDeferredRevivalsWithApp()) || deferredRevivals.length === 0) return;

    let tabs = [];
    try {
      tabs = await chrome.tabs.query({ url: CHATGPT_TAB_URLS });
    } catch {
      return;
    }

    for (const entry of [...deferredRevivals]) {
      const exact = tabs
        .filter((tab) => tab && typeof tab.id === 'number' && conversationForTab(tab) === entry.conversationId)
        .sort((a, b) => a.id - b.id);
      if (!entry.openingSpent) {
        entry.openingSpent = true;
        await persistLive();
      } else if (!exact.length) continue;
      // A discarded tab still answers for its conversation URL, but its page is gone: the
      // ping and the injection in restoreChatgptTab both fail on it, and reading that failure
      // as "the exact tab is still there" parked the revival until its deadline. Reload the
      // shell back to life instead; the reloaded document's registration re-enters this flow
      // for the offer, and the exact conversation remains the only target.
      let reloaded = false;
      for (const tab of exact) {
        if (tab.discarded !== true) continue;
        reloaded = true;
        try {
          const current = await chrome.tabs.get(tab.id);
          if (!current.pendingUrl && current.discarded === true && conversationForTab(current) === entry.conversationId)
            await chrome.tabs.reload(tab.id);
        } catch { /* The tab changed under the scan; the next pass re-reads it. */ }
      }
      if (reloaded) continue;
      let routed = false;
      for (const tab of exact) {
        if (await restoreChatgptTab(tab.id)) {
          offerDeferredRevivalToTab(entry, tab);
          routed = true;
          break;
        }
      }
      // A failed receiver/injection is not proof that its tab is absent. Keep the exact
      // conversation as the only target, including complete but temporarily inaccessible pages.
      if (routed || exact.length) continue;

      const url = deferredRevivalUrl(entry);
      if (!url) continue;
      try {
        // Reuse the same owned native-rendering placement as fresh helpers. A
        // missing worker must not be recreated as an inert hidden personal tab.
        const created = await createChatTab(url, true);
        await protectCreatedTab(created, entry.id);
        if (created && typeof created.id === 'number') tabs.push({ ...created, url });
      } catch {
        // Opening authority stays spent even if Chrome rejects creation. The app's command
        // deadline reports failure; a browser/service-worker restart cannot mint another tab.
      }
    }
  })();
  const tracked = work.finally(() => {
    if (deferredRecoveryWork === tracked) deferredRecoveryWork = null;
  });
  deferredRecoveryWork = tracked;
  return tracked;
}

async function restoreChatgptTab(id, current = () => true, documentId = null) {
  // Adapter globals and recorder callbacks form one pair. Two recovery owners
  // must not inject a second adapter after the first recorder has retained its
  // healthy peer. Serialize per tab, preserving each caller's document fence.
  const flights = restoreChatgptTab.flights ||= new Map();
  const held = flights.get(id);
  if (held) {
    const ready = await held.work;
    if (!current()) return false;
    return held.documentId === documentId ? ready : restoreChatgptTab(id, current, documentId);
  }
  const flight = { documentId, work: null };
  flight.work = restoreChatgptTabNow(id, current, documentId).finally(() => {
    if (flights.get(id) === flight) flights.delete(id);
  });
  flights.set(id, flight);
  return flight.work;
}

async function restoreChatgptTabNow(id, current, documentId) {
  if (!current()) return false;
  const page = await chrome.tabs.get(id).catch(() => null);
  const provider = providerForUrl(page?.url || page?.pendingUrl);
  if (!provider) return false;
  const target = { tabId: id, ...(documentId ? { documentIds: [documentId] } : {}) };
  try {
    // Probe the requested document too. Replacing its adapter while content.js
    // retains a healthy recorder erases state such as the Gemini binding resolver.
    const live = await tabReply(id, { type: 'clf-recorder-ping' }, documentId ? { documentId } : undefined);
    if (!current()) return false;
    if (live && live.ok === true && live.recorderVersion === PAGE_RECORDER_VERSION) {
      // Healthy content.js does not prove the independently running MAIN-world helper is
      // still present. Request-id ownership depends on fiber.js, and re-executing it is
      // idempotent because the helper keeps one listener per protocol version.
      try {
        if (provider === 'chatgpt') await chrome.scripting.executeScript({ target, world: 'MAIN', files: ['usage.js', 'fiber.js'] });
        if (provider === 'claude') await chrome.scripting.executeScript({ target, world: 'MAIN', files: ['claude-native.js'] });
      } catch {
        // The tab can navigate between the ping and repair. Static injection covers it.
      }
      return true;
    }
  } catch {
    // No receiver is the expected signature of an already-open tab whose isolated world
    // was invalidated by an extension reload. Fall through to deterministic recovery.
  }
  try {
    if (!current()) return false;
    // Rebuild localization before the isolated-world DOM adapter and recorder that consume it.
    // Static manifest injection has the same ordering. Keeping recovery identical matters after
    // an extension reload, when the old isolated world (including its i18n helper) is invalidated.
    await chrome.scripting.executeScript({ target, files: ['i18n.js'] });
    if (!current()) return false;
    if (provider === 'gemini') {
      await chrome.scripting.executeScript({ target, files: ['gemini-markdown.js', 'user-image-capture.js'] });
      if (!current()) return false;
      await chrome.scripting.executeScript({ target, files: ['gemini-dom.js'] });
    } else if (provider === 'claude') {
      await chrome.scripting.executeScript({ target, world: 'MAIN', files: ['claude-native.js'] });
      if (!current()) return false;
      await chrome.scripting.executeScript({ target, files: ['gemini-markdown.js', 'user-image-capture.js', 'claude-models.js', 'claude-dom.js'] });
    } else {
      await chrome.scripting.executeScript({ target, files: ['gemini-markdown.js', 'user-image-capture.js', 'chatgpt-dom.js'] });
    }
    if (!current()) return false;
    // Keep the React/Fiber reader in ChatGPT's own world, exactly like the static manifest
    // declaration. An older helper may still answer too; the nonce/version gate in
    // content.js makes those replies harmless, and a future version bump rejects them.
    if (provider === 'chatgpt') await chrome.scripting.executeScript({ target, world: 'MAIN', files: ['usage.js', 'fiber.js'] });
    if (!current()) return false;
    await chrome.scripting.executeScript({ target, files: ['content.js'] });
    if (!current()) return false;
    await chrome.scripting.insertCSS({ target, files: ['overlay.css'] });
    // Successful injection means this exact tab is recovering. Its document registration will
    // re-run revival routing; opening a second tab during that handoff recreates the race.
    return current();
  } catch {
    // Injection failure does not transfer ownership to a replacement tab.
    return false;
  }
}

// The existing maintenance owner repairs missing observers without reloading or opening pages.
const RECORDER_CHECK_EVERY_MS = 60_000;
let lastRecorderCheckAt = 0;
let recorderCheckRunning = false;
async function restoreSilentRecorders(tabs, intent) {
  if (recorderCheckRunning || Date.now() - lastRecorderCheckAt < RECORDER_CHECK_EVERY_MS) return;
  lastRecorderCheckAt = Date.now();
  recorderCheckRunning = true;
  const current = () => intent === connectionEpoch && Boolean(token) && !disconnected;
  try {
    for (const tab of tabs.slice(0, 64)) {
      if (!current()) return;
      if (!Number.isInteger(tab?.id) || tab.pendingUrl || tab.status === 'loading' || tab.discarded || tab.frozen) continue;
      const latest = await chrome.tabs.get(tab.id).catch(() => null);
      if (!current()) return;
      if (!latest || latest.url !== tab.url || !isChatGptUrl(latest.url) || latest.pendingUrl ||
          latest.status === 'loading' || latest.discarded || latest.frozen) continue;
      // A healthy isolated recorder cannot prove that the separate MAIN helper survived.
      await restoreChatgptTab(tab.id, current);
    }
  } finally { recorderCheckRunning = false; }
}

/**
 * Brings the MAIN-world usage observer of an already-open tab up to the updated code.
 *
 * Re-injection replaces content.js and fiber.js, but usage.js keeps its running instance at the
 * same protocol version — on 2026-09-26 open tabs went on reading request ids with the code from
 * before the update that fixed that reader. usage.js now swaps itself when asked. Disposal
 * cancels the reader of a response in flight, so ask only while the page says it is not
 * streaming; a busy or silent page is asked again later, bounded, instead of being reloaded.
 */
const USAGE_REPLACE_RETRY_MS = 20_000;
const USAGE_REPLACE_ATTEMPTS = 90;
async function replaceUsageObserver(tabId, attempt = 0) {
  const later = () => {
    if (attempt + 1 < USAGE_REPLACE_ATTEMPTS) setTimeout(() => { void replaceUsageObserver(tabId, attempt + 1); }, USAGE_REPLACE_RETRY_MS);
    return false;
  };
  if (typeof chrome.tabs?.get === 'function') {
    const page = await chrome.tabs.get(tabId).catch(() => null);
    if (page && providerForUrl(page.url || page.pendingUrl) !== 'chatgpt') return true;
  }
  let status = null;
  try { status = await tabReply(tabId, { type: 'clf-page-status' }); } catch { status = null; }
  if (status?.ok !== true || status.streaming !== false) return later();
  try {
    await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: () => { window.__cosUsageReplace = true; } });
    await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', files: ['usage.js'] });
    return true;
  } catch {
    // A tab that closed or navigated gets a fresh usage.js from its own document start.
    return false;
  }
}

async function restoreOpenChatgptTabs() {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: CHATGPT_TAB_URLS });
  } catch {
    return;
  }
  for (const tab of tabs) {
    const id = tab && typeof tab.id === 'number' ? tab.id : null;
    if (id === null) continue;
    await restoreChatgptTab(id);
    if (providerForUrl(tab.url || tab.pendingUrl) === 'chatgpt') void replaceUsageObserver(id);
  }
}

chrome.runtime.onInstalled.addListener(() => {
  void restoreOpenChatgptTabs().then(() => recoverDeferredRevivals()).catch(() => undefined);
  void load().then(() => scheduleRetry()).catch(() => undefined);
  void load()
    .then(() => ensurePaired())
    .catch(() => undefined)
    .then(() => scheduleRetry());
});

if (chrome.runtime.onStartup && typeof chrome.runtime.onStartup.addListener === 'function') {
  chrome.runtime.onStartup.addListener(() => {
    // Tab-group ids are per browser session too (#128).
    void chrome.storage.local.remove(BACKGROUND_GROUP_MIRROR).catch(() => undefined);
    // Arm recovery independently of pairing, journal drains and Chrome tab APIs.
    void load().then(() => scheduleRetry()).catch(() => undefined);
    void load()
      .then(() => drainCommandAcks())
      .then(() => drain())
      .then(() => drainCloses())
      .then(() => recoverDeferredRevivals())
      // The browser just came back; the app may have been waiting the whole time it was gone.
      .then(() => maintain())
      .catch(() => undefined)
      .then(() => scheduleRetry());
  });
}

/**
 * Archives one retired worker chat the app has queued (#1460), from any ChatGPT page of this
 * extension: the archive is an account-level request, so it needs no tab of that chat. At most
 * one per pass. Without such a page the app hears `deferred`, which costs no attempt.
 */
async function drainWorkerArchive() {
  await load();
  const next = await call('/worker-archive/next', { method: 'POST', body: '{}' });
  const conversationId = next.ok ? cleanConversationId(next.data?.conversationId) : null;
  if (!conversationId) return;
  if (providerForConversation(conversationId) !== 'chatgpt') return;
  let outcome = 'deferred';
  for (const tab of await chrome.tabs.query({ url: ['https://chatgpt.com/*', 'https://chat.openai.com/*'] })) {
    const documentId = tab.id === undefined ? null : tabDocuments[String(tab.id)];
    if (!documentId) continue;
    let reply;
    try { reply = await chrome.tabs.sendMessage(tab.id, { type: 'clf-archive-chat', conversationId }, { documentId }); }
    catch { continue; } // that document is gone; another page may still do it
    outcome = reply?.outcome === 'archived' ? 'archived' : 'failed';
    break;
  }
  await call('/worker-archive/result', { method: 'POST', body: JSON.stringify({ conversationId, outcome }) });
}

if (chrome.alarms && chrome.alarms.onAlarm && typeof chrome.alarms.onAlarm.addListener === 'function') {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (!alarm || alarm.name !== RETRY_ALARM) return;
    // Keep the fallback alive even if a browser API in this pass never resolves.
    // A stalled maintenance flight is still owned by that flight and is not replayed.
    retryAlarmScheduled = false;
    scheduleRetry();
    void load().then(() => connectWakeSocket()).catch(() => undefined);
    // Independent of the command passes below: a failure in either never holds up the other.
    void drainWorkerArchive().catch(() => undefined);
    void drainCommandAcks()
      .then(() => drain())
      .then(() => drainCloses())
      .then(() => maintain())
      .catch(() => undefined);
  });
}

// A Google sign-in the CoS browser handed to this browser runs through ChatGPT's auth pages and
// lands back on chatgpt.com. When a tab finishes that way and the app still has its transfer
// offer, the popup opens on the transfer button, so the person does not have to find the
// extension. Opening it transfers nothing: only the button does. Tabs in flight survive worker
// suspension in session storage, because 2FA easily outlasts an idle worker.
const SIGN_IN_FLOWS = 'cosSignInFlowTabs';
const SIGN_IN_FLOW_MS = 15 * 60_000;
/** Tabs whose watched login finished while the app waited: the only tabs a transfer may close. */
const SIGN_IN_FINISHED = 'cosSignInFinishedTabs';
/** Long enough to see the popup's receipt before its tab, and with it the popup, goes. */
const SIGN_IN_CLOSE_DELAY_MS = 1500;
/** One read-modify-write of the flows at a time: a URL change and its completion arrive together. */
let signInFlowQueue = Promise.resolve();

function signInStage(url) {
  try {
    const { protocol, hostname, pathname } = new URL(url);
    if (protocol !== 'https:') return null;
    if (hostname === 'accounts.google.com' || hostname === 'auth.openai.com') return 'auth';
    if (hostname === 'gemini.google.com') return /^\/(?:api\/)?auth\//.test(pathname) ? 'auth' : 'done';
    if (hostname === 'chatgpt.com' || hostname === 'chat.openai.com') return /^\/(?:api\/)?auth\//.test(pathname) ? 'auth' : 'done';
  } catch { /* Not a URL this flow passes through. */ }
  return null;
}

/**
 * Whether ChatGPT in this tab has an account signed in, asked of ChatGPT itself with that tab's
 * own cookies. Landing on chatgpt.com proves nothing: a logout also ends there. null: unknown.
 *
 * One page load asks this from several places (the login watcher, Setup's presence report,
 * maintenance), and a sign-in passes through several loads in a row. They share one answer for
 * that load, for a few seconds at most; the popup passes fresh, because a person is looking.
 */
const SESSION_ANSWER_MS = 5000;
const sessionAnswers = new Map();
function chatGptSignedIn(tabId, { fresh = false } = {}) {
  const held = sessionAnswers.get(tabId);
  if (!fresh && held && Date.now() - held.at < SESSION_ANSWER_MS) return held.answer;
  const answer = askChatGptSignedIn(tabId);
  const entry = { at: Date.now(), answer };
  sessionAnswers.set(tabId, entry);
  // Unknown is not an answer to share: the next caller asks again.
  answer.then(result => { if (result === null && sessionAnswers.get(tabId) === entry) sessionAnswers.delete(tabId); },
    () => { if (sessionAnswers.get(tabId) === entry) sessionAnswers.delete(tabId); });
  return answer;
}

if (chrome.tabs?.onUpdated && typeof chrome.tabs.onUpdated.addListener === 'function') {
  // A navigation is a new page: whatever the last one said no longer holds.
  chrome.tabs.onUpdated.addListener((id, changeInfo) => {
    if (changeInfo.url || changeInfo.status === 'loading') sessionAnswers.delete(id);
  });
}
if (chrome.tabs?.onRemoved && typeof chrome.tabs.onRemoved.addListener === 'function') {
  chrome.tabs.onRemoved.addListener(id => sessionAnswers.delete(id));
}

async function askChatGptSignedIn(tabId) {
  // Account presentation must not hold the single maintenance owner while an
  // older native page is suspended. A missing read is unknown, never sign-in
  // evidence; a late result cannot amend this bounded observation.
  const frames = await browserReply(() => chrome.scripting.executeScript({ target: { tabId }, func: () => {
    // Read only rendered account controls on this page's actual provider. ChatGPT also
    // offers a signed-out composer, so its composer alone cannot prove an account.
    const visible = node => {
      if (!node?.isConnected || node.closest('[hidden],[aria-hidden="true"],[inert]')) return false;
      for (let current = node; current; current = current.parentElement) {
        const style = getComputedStyle(current);
        if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
      }
      return true;
    };
    if (location.hostname === 'chatgpt.com' || location.hostname === 'chat.openai.com') {
      const login = [...document.querySelectorAll('a[href*="/auth/login"], button[data-testid="login-button"], button[data-testid="signup-button"]')].some(visible);
      const account = [...document.querySelectorAll('[data-testid="accounts-profile-button"], [data-testid="profile-button"], button[aria-label="Open profile menu"], button[aria-label="Open account menu"]')].some(visible);
      if (login) return account ? null : false;
      return account ? true : null;
    }
    // Claude's adapter owns its observed native account controls. This does not
    // enter the separate Google/CoS account-transfer workflow or read cookies.
    if (location.hostname === 'claude.ai') return typeof globalThis.CLF_DOM?.signedIn === 'function' ? globalThis.CLF_DOM.signedIn() : null;
    if (location.hostname !== 'gemini.google.com') return null;
    const box = document.querySelector('rich-textarea [contenteditable="true"][role="textbox"]');
    if (box && visible(box) && box.getAttribute('aria-disabled') !== 'true') return true;
    return [...document.querySelectorAll('a,button')].some(node => visible(node) && /^Sign in$/i.test(node.textContent.trim())) ? false : null;
  } }));
  const frame = frames?.[0];
  return typeof frame?.result === 'boolean' ? frame.result : null;
}

/**
 * The tabs a transfer may read from, best first: a login tab the watcher saw finish, then the
 * active tab of the last focused window. The CoS browser opens its login in a window of its own
 * that need not have focus, so the active tab alone can be some other page.
 */
async function signInTabs() {
  const finished = (await chrome.storage.session.get(SIGN_IN_FINISHED))[SIGN_IN_FINISHED] || {};
  const ids = Object.entries(finished).filter(([, at]) => Date.now() - at < SIGN_IN_FLOW_MS).map(([id]) => Number(id));
  const tabs = (await Promise.all(ids.map(id => chrome.tabs.get(id).catch(() => null)))).filter(Boolean);
  const active = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (active.length === 1 && !tabs.some(tab => tab.id === active[0].id)) tabs.push(active[0]);
  return tabs.filter(tab => Number.isInteger(tab.id) && !tab.incognito && !tab.pendingUrl &&
    /^https:\/\/gemini\.google\.com\//.test(tab.url || ''));
}

async function signInFinished(tab) {
  const finished = (await chrome.storage.session.get(SIGN_IN_FINISHED))[SIGN_IN_FINISHED] || {};
  await chrome.storage.session.set({ [SIGN_IN_FINISHED]: { ...finished, [String(tab.id)]: Date.now() } });
  try { await chrome.action.openPopup({ windowId: tab.windowId }); }
  catch {
    // Browsers before Chrome 127 cannot open it: mark the button on this tab instead.
    await chrome.action.setBadgeBackgroundColor({ color: '#1fbf75', tabId: tab.id }).catch(() => undefined);
    await chrome.action.setBadgeText({ text: '1', tabId: tab.id }).catch(() => undefined);
  }
}

/**
 * After a transfer, the login tab this worker watched has done its job: it was opened in a window
 * of its own by the CoS browser, so closing it closes that window. A tab the person signed in
 * from by hand was never recorded and stays open.
 */
async function closeSignInTab(tabId) {
  const finished = (await chrome.storage.session.get(SIGN_IN_FINISHED))[SIGN_IN_FINISHED] || {};
  const at = finished[String(tabId)];
  if (!at) return;
  delete finished[String(tabId)];
  await chrome.storage.session.set({ [SIGN_IN_FINISHED]: finished });
  if (Date.now() - at > SIGN_IN_FLOW_MS) return;
  await new Promise(resolve => setTimeout(resolve, SIGN_IN_CLOSE_DELAY_MS));
  await chrome.tabs.remove(tabId);
}

if (!globalThis.__cosBrowserWorker) {
  chrome.tabs.onUpdated.addListener((id, changeInfo, tab) => {
    const url = changeInfo.url || (changeInfo.status === 'complete' ? tab?.url : null);
    if (!url || tab?.incognito) return;
    const stage = signInStage(url);
    signInFlowQueue = signInFlowQueue.then(async () => {
      const flows = (await chrome.storage.session.get(SIGN_IN_FLOWS))[SIGN_IN_FLOWS] || {};
      const key = String(id);
      const flow = flows[key];
      const save = () => chrome.storage.session.set({ [SIGN_IN_FLOWS]: flows });
      if (stage === 'auth') {
        if (!flow) { flows[key] = { at: Date.now(), retried: false }; await save(); }
        return;
      }
      if (!flow || (stage === 'done' && changeInfo.status !== 'complete')) return;
      const drop = () => { delete flows[key]; return save(); };
      if (stage !== 'done' || Date.now() - flow.at >= SIGN_IN_FLOW_MS) return drop();
      const reply = await call('/cos-browser/sign-in');
      if (!reply.ok || !reply.data?.offer) return drop();
      const signedIn = await chatGptSignedIn(id).catch(() => null);
      if (signedIn === true) {
        await drop();
        void signInFinished(tab).catch(() => undefined);
      } else if (signedIn === false && !flow.retried) {
        // A stale session sends auth/login through auth/logout to ChatGPT's signed-out home.
        // The CoS browser asked for the login form, so go back to it, once.
        flows[key] = { ...flow, retried: true };
        await save();
        await chrome.tabs.update(id, { url: providerHome(selectedProvider) });
      }
      // Otherwise keep watching: signing in from here passes through auth again.
    }).catch(() => undefined);
  });
}

// `chrome://extensions` Reload does not provide a dependable install/update event across
// development/reload paths. The service worker itself *must* start, though. Ping first, so
// ordinary worker wake-ups are one cheap message per ChatGPT tab and inject nothing; only a
// dead or stale recorder pays the scripting cost.
void restoreOpenChatgptTabs().then(() => recoverDeferredRevivals()).catch(() => undefined);
/**
 * Tells the app this browser has the extension, and whether ChatGPT is signed in here, without
 * asking for work. Setup waits for exactly this, and a browser that was just set up has no chat
 * for the bridge to hear about. The CoS browser's own copy never reports: it is not the person's
 * browser. Only a yes/no about the session leaves the page, never the session itself.
 */
let presenceFlight = null;
function reportPresence() {
  if (globalThis.__cosBrowserWorker) return Promise.resolve();
  presenceFlight ??= (async () => {
    let tabs = [];
    try { tabs = await chrome.tabs.query({ url: CHATGPT_TAB_URLS }); } catch { /* Report presence without a login answer. */ }
    const tab = tabs.find(candidate => providerForUrl(candidate.url) === selectedProvider && !candidate.incognito && !candidate.discarded && candidate.status === 'complete' &&
      typeof candidate.id === 'number' && providerLoginDocument(candidate.url || ''));
    const signedIn = tab ? await chatGptSignedIn(tab.id).catch(() => null) : null;
    await call('/browser/presence', { method: 'POST', body: JSON.stringify({ provider: selectedProvider, chatGptSignedIn: signedIn }) });
  })().catch(() => undefined).finally(() => { presenceFlight = null; });
  return presenceFlight;
}

if (!globalThis.__cosBrowserWorker) {
  chrome.tabs.onUpdated.addListener((_id, changeInfo, tab) => {
    if (changeInfo.status === 'complete' && signInStage(tab?.url || '') === 'done') void reportPresence();
  });
}
// A tab moved into or out of the app's tab group is told at once: Chrome pauses a collapsed
// group's tabs within seconds, long before the next maintenance pass (#128).
chrome.tabs.onUpdated.addListener((_id, changeInfo, tab) => {
  if (changeInfo.groupId === undefined || !tab || !isChatGptUrl(tab.pendingUrl || tab.url || '')) return;
  void load().then(() => syncKeepAwake([tab], false)).catch(() => undefined);
});

// A blocked presence or pairing operation must not prevent the fallback wake.
void load().then(() => scheduleRetry()).catch(() => undefined);
void load()
  .then(() => ensurePaired())
  .catch(() => undefined)
  .then(() => reportPresence())
  .then(() => scheduleRetry());
