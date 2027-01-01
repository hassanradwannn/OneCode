import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { app, screen, session, nativeImage, BrowserWindow, WebContentsView, type NativeImage, type Rectangle, type Session } from 'electron';
import { BROWSER_LIMITS, type BrowserCommand, type BrowserResult } from '../shared/browser-control.js';
import { isWorkbenchViewportMode, localWorkbenchUrl, workbenchAddress, workbenchBrowserContentBounds, workbenchLoopbackPort,
  workbenchPageViewport, type WorkbenchBrowserBounds, type WorkbenchBrowserContext, type WorkbenchBrowserPreview,
  type WorkbenchBrowserState, type WorkbenchBrowserTab, type WorkbenchViewportDevice, type WorkbenchViewportMode } from '../shared/workbench-browser.js';
import { browserControl, type InternalBrowserClient } from './browser-control.js';
import { readDurable, writeDurableSoon } from './durable.js';
import { workbenchBrowserBoundedValue, workbenchBrowserPage } from './workbench-browser-page.js';
import { getSession } from './session/store.js';

const BROWSER_NAME = 'OneCode Workbench';
const SESSION_ID = /^[0-9a-z-]{8,64}$/i;
const MAX_TABS = 24;
const STATE_NAME = 'workbench-browser';
const BACKGROUND_VIEWPORT = { x: 0, y: 0, width: 1200, height: 780 };
const DRAG_STEP_DELAY_MS = 20;
const CHROMIUM_VERSION = process.versions.chrome ?? '0.0.0.0';
const MOBILE_USER_AGENT = `Mozilla/5.0 (Linux; Android 13; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROMIUM_VERSION} Mobile Safari/537.36`;
type RestoredTab = { url: string; active: boolean; managed?: boolean; viewport?: WorkbenchViewportMode };
interface BrowserRestoreState { version: 1; tabs: Array<RestoredTab & { sessionId: string }> }

interface BrowserConsoleRow { seq: number; pageId: string; level: string; message: string; url?: string; timestamp: number }
interface BrowserNetworkRow { seq: number; requestId: string; pageId: string; url: string; method?: string; status?: number; mimeType?: string; failed?: string; finished?: boolean }
interface ScreenshotState { id: string; pageId: string; width: number; height: number; scale: number; fullPage: boolean; viewport: Record<string, number> }
type MouseInput = {
  type: 'mouseMoved' | 'mousePressed' | 'mouseReleased' | 'mouseWheel';
  x: number; y: number; button?: string; buttons?: number; clickCount?: number; deltaX?: number; deltaY?: number;
};
interface BrowserTab {
  id: number;
  sessionId: string;
  requestedUrl: string;
  loadGeneration: number;
  pendingLoad?: { url: string; started: boolean };
  nativeLoad?: Promise<void>;
  loadFailure?: { url: string; code: string };
  managed: boolean;
  presentedUrl?: string;
  view: WebContentsView;
  parent: BrowserWindow | null;
  available: Rectangle;
  bounds: Rectangle;
  viewport: WorkbenchViewportMode;
  device: WorkbenchViewportDevice;
  viewportVersion: number;
  desktopUserAgent: string;
  documentReady: boolean;
  primaryDocumentReady: boolean;
  bootstrap?: Promise<void>;
  discardBlank?: boolean;
  viewportSetup?: Promise<void>;
  file?: { path: string; url: string };
  previewCapture?: Promise<NativeImage | null>;
  pageId: string;
  frameId: string | null;
  contextId: number | null;
  attached: boolean;
  debuggerOwned: boolean;
  cursorSequence: number;
  seq: number;
  console: BrowserConsoleRow[];
  network: Map<string, BrowserNetworkRow>;
  screenshot: ScreenshotState | null;
  dialog: { type: string; message: string; defaultPrompt?: string } | null;
}

function safeUrl(value: string): string {
  const raw = String(value || 'about:blank').trim();
  if (raw === 'about:blank') return raw;
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error('BROWSER_URL_INVALID'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('BROWSER_URL_UNSUPPORTED: use an HTTP(S) page without embedded credentials.');
  }
  return url.href;
}

async function allowedFile(file: string): Promise<NonNullable<BrowserTab['file']>> {
  const path = await realpath(file);
  if (!(await stat(path)).isFile()) throw new Error('Choose a regular file to open in Workbench.');
  return { path, url: pathToFileURL(path).href };
}

function ownerSession(command: BrowserCommand): string | null {
  if (!command.owner.startsWith('session:')) return null;
  const id = command.owner.slice('session:'.length);
  return SESSION_ID.test(id) ? id : null;
}

function boundedRect(value: WorkbenchBrowserBounds, window: BrowserWindow): Rectangle {
  const content = window.getContentBounds();
  return workbenchBrowserContentBounds(value, window.webContents.getZoomFactor(), content);
}

function keyEvent(chord: string): { key: string; code: string; windowsVirtualKeyCode: number; modifiers: number; text?: string } {
  if (!chord) throw new Error('BROWSER_KEY_REQUIRED');
  const parts = chord.split('+'), supplied = parts.at(-1)!; let modifiers = 0;
  for (const name of parts.slice(0, -1)) {
    const bit = ({ control: 2, ctrl: 2, shift: 8, alt: 1, meta: 4, command: 4 } as Record<string, number>)[name.toLowerCase()];
    if (!bit) throw new Error('BROWSER_KEY_INVALID: use Control/Shift/Alt/Meta plus one key.'); modifiers |= bit;
  }
  const aliases: Record<string, string> = { return: 'Enter', esc: 'Escape', spacebar: 'Space', left: 'ArrowLeft', right: 'ArrowRight', up: 'ArrowUp', down: 'ArrowDown' };
  const canonical = aliases[supplied.toLowerCase()] ?? supplied;
  const special: Record<string, [string, number]> = { Enter: ['Enter', 13], Tab: ['Tab', 9], Escape: ['Escape', 27], Backspace: ['Backspace', 8],
    Delete: ['Delete', 46], ArrowLeft: ['ArrowLeft', 37], ArrowRight: ['ArrowRight', 39], ArrowUp: ['ArrowUp', 38], ArrowDown: ['ArrowDown', 40],
    Home: ['Home', 36], End: ['End', 35], PageUp: ['PageUp', 33], PageDown: ['PageDown', 34], Space: ['Space', 32] };
  const named = Object.entries(special).find(([name]) => name.toLowerCase() === canonical.toLowerCase())?.[1];
  if (!named && canonical.length !== 1) throw new Error('BROWSER_KEY_INVALID');
  const key = named?.[0] === 'Space' ? ' ' : named?.[0] ?? canonical;
  const code = named?.[0] ?? (/^[a-z]$/i.test(canonical) ? `Key${canonical.toUpperCase()}` : /^\d$/.test(canonical) ? `Digit${canonical}` : '');
  const windowsVirtualKeyCode = named?.[1] ?? canonical.toUpperCase().charCodeAt(0);
  return { key, code, windowsVirtualKeyCode, modifiers, ...(!(modifiers & 7) && (key.length === 1 || key === 'Enter') ? { text: key === 'Enter' ? '\r' : key } : {}) };
}

export class WorkbenchBrowserController {
  private readonly browserId = randomUUID();
  private readonly partitions = new Map<string, Session>();
  private readonly previews = new Map<number, Array<{ sessionId: string; url: string; isRunning: () => boolean }>>();
  private readonly tabs = new Map<number, BrowserTab>();
  private readonly active = new Map<string, number>();
  private readonly listeners = new Set<(sessionId: string, reveal: boolean) => void>();
  private unregisterClient: (() => void) | null = null;
  private presentation: { sessionId: string; tabId: number; bounds: WorkbenchBrowserBounds; visible: boolean } | null = null;
  private readonly restored = new Map<string, RestoredTab[]>();
  private readonly restorePromise: Promise<void>;
  private parkingWindow: BrowserWindow | null = null;
  private mainWindow: BrowserWindow | null = null;
  private readonly updateMainPresentation = (): void => this.syncPresentation();
  private readonly positionParkingWindow = (): void => {
    const window = this.parkingWindow;
    if (!window || window.isDestroyed() || !this.offDesktopParking()) return;
    const displays = screen.getAllDisplays();
    if (!displays.length) { window.hide(); return; }
    const left = Math.min(...displays.map(display => display.bounds.x));
    window.setPosition(left - Math.max(10_000, window.getBounds().width + 32), 0);
    const bounds = window.getBounds();
    // A mapped surface keeps producing frames even when the main app is hidden.
    // If the window manager relocates the surface onto a monitor, hide it.
    if (bounds.x + bounds.width > left) { window.hide(); return; }
    if (!window.isVisible()) window.showInactive();
    const placed = window.getBounds();
    if (placed.x + placed.width > left) window.hide();
  };
  private disposing = false;

  constructor(private readonly getWindow: () => BrowserWindow | null) {
    this.restorePromise = this.restoreMetadata();
    this.ensureClient();
    if (this.offDesktopParking()) {
      screen.on('display-added', this.positionParkingWindow);
      screen.on('display-removed', this.positionParkingWindow);
      screen.on('display-metrics-changed', this.positionParkingWindow);
    }
    app.once('before-quit', () => this.dispose());
  }

  private partition(sessionId: string): Session {
    const current = this.partitions.get(sessionId);
    if (current) return current;
    const isolated = session.fromPartition(`persist:onecode-workbench-${sessionId}`);
    isolated.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    isolated.setPermissionCheckHandler(() => false);
    isolated.on('will-download', event => event.preventDefault());
    isolated.webRequest.onBeforeRequest((details, done) => {
      if (details.url.startsWith('file:')) {
        const tab = details.webContentsId === undefined ? undefined : this.tabs.get(details.webContentsId);
        const file = tab?.file;
        if (!tab || !file || tab.sessionId !== sessionId || details.url !== file.url) { done({ cancel: true }); return; }
        void realpath(file.path).then(path => done({ cancel: path !== file.path || this.tabs.get(tab.id) !== tab }), () => done({ cancel: true }));
        return;
      }
      done({ cancel: this.foreignPreviewPort(sessionId, details.url) !== null });
    });
    this.partitions.set(sessionId, isolated);
    return isolated;
  }

  onChange(listener: (sessionId: string, reveal: boolean) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  private notify(sessionId: string, reveal = false): void { for (const listener of this.listeners) listener(sessionId, reveal); }

  private ensureClient(): void {
    if (this.unregisterClient || this.disposing) return;
    const client: InternalBrowserClient = { id: this.browserId, name: BROWSER_NAME, enabled: true,
      execute: (command, allowed) => this.execute(command, allowed),
      presentLocal: (sessionId, url, allowed) => this.presentLocal(sessionId, url, allowed),
      trackLocalPreview: (sessionId, url, isRunning) => this.trackLocalPreview(sessionId, url, isRunning) };
    this.unregisterClient = browserControl.registerInternalClient(client);
  }

  state(sessionId: string): WorkbenchBrowserState {
    if (!SESSION_ID.test(sessionId)) throw new Error('Invalid session id');
    const tabs = [...this.tabs.values()].filter(tab => tab.sessionId === sessionId).map(tab => this.publicTab(tab));
    const active = this.active.get(sessionId);
    return { sessionId, tabs, activeId: active && tabs.some(tab => tab.id === active) ? active : tabs[0]?.id ?? null };
  }

  private publicTab(tab: BrowserTab): WorkbenchBrowserTab {
    const contents = tab.view.webContents;
    const url = contents.getURL();
    const displayed = tab.pendingLoad?.url ?? tab.loadFailure?.url ?? (url || 'about:blank');
    const title = displayed === 'about:blank' ? 'New tab' : (displayed === url && !tab.loadFailure ? contents.getTitle() : '') || displayed;
    const loading = this.loading(tab), hasPage = this.hasPage(tab);
    return { id: tab.id, sessionId: tab.sessionId, title, url: displayed, loading,
      canGoBack: contents.navigationHistory.canGoBack(),
      canGoForward: contents.navigationHistory.canGoForward(), modelControlled: tab.attached, viewport: tab.viewport, device: tab.device,
      hasPage, contextReady: hasPage && !loading && !contents.isLoadingMainFrame(),
      ...(tab.loadFailure ? { loadError: tab.loadFailure.code } : {}),
      ...(this.previewConflict(tab) ? { previewConflict: true } : {}) };
  }

  private hasPage(tab: BrowserTab): boolean {
    return !tab.loadFailure && /^(?:https?|file):/.test(tab.view.webContents.getURL());
  }

  private loading(tab: BrowserTab): boolean {
    // The toolbar and preview follow the usable top document. Embedded frames may stay open
    // indefinitely after its DOM is ready.
    return !tab.loadFailure && (!!tab.pendingLoad || !!tab.bootstrap ||
      (!tab.primaryDocumentReady && tab.view.webContents.isLoadingMainFrame()));
  }

  private restoreSessionTabs(sessionId: string): void {
    const entries = this.restored.get(sessionId);
    if (!entries?.length) return;
    this.restored.delete(sessionId);
    for (const { url, active, managed, viewport } of entries.slice(0, MAX_TABS - this.tabs.size)) {
      const destination = this.foreignPreviewPort(sessionId, url) === null ? url : 'about:blank';
      this.createTab(sessionId, destination, active, { managed, viewport });
    }
  }

  async ensure(sessionId: string, url = 'about:blank'): Promise<WorkbenchBrowserState> {
    await this.restorePromise;
    this.restoreSessionTabs(sessionId);
    if (!this.active.has(sessionId)) this.createTab(sessionId, url, true);
    return this.state(sessionId);
  }

  async newTab(sessionId: string, url = 'about:blank'): Promise<WorkbenchBrowserState> {
    await this.restorePromise;
    this.restoreSessionTabs(sessionId);
    this.createTab(sessionId, url, true);
    return this.state(sessionId);
  }

  async openAddress(sessionId: string, value?: string): Promise<WorkbenchBrowserState> {
    await this.restorePromise;
    this.restoreSessionTabs(sessionId);
    const active = this.active.get(sessionId);
    if (value && active !== undefined) return this.navigate(sessionId, active, value);
    if (active === undefined) this.createTab(sessionId, value ? workbenchAddress(value) : 'about:blank', true);
    return this.state(sessionId);
  }

  async openFile(sessionId: string, path: string): Promise<WorkbenchBrowserState> {
    await this.restorePromise;
    const file = await allowedFile(path);
    this.restoreSessionTabs(sessionId);
    this.createTab(sessionId, file.url, true, { file });
    return this.state(sessionId);
  }

  private findLocalTab(sessionId: string, url: string, viewport?: WorkbenchViewportMode): BrowserTab | undefined {
    const matches = [...this.tabs.values()].filter(tab => tab.sessionId === sessionId &&
      tab.requestedUrl === url && (viewport === undefined || tab.viewport === viewport));
    return matches.find(tab => this.active.get(sessionId) === tab.id) ?? matches[0];
  }

  private async presentLocal(sessionId: string, url: string, allowed: () => Promise<boolean>): Promise<boolean> {
    await this.restorePromise;
    if (!await allowed() || this.disposing || this.foreignPreviewPort(sessionId, url) !== null) return false;
    this.restoreSessionTabs(sessionId);
    const tab = this.findLocalTab(sessionId, url) ?? this.createTab(sessionId, url, true, { managed: true });
    tab.managed = true;
    this.persistMetadata();
    this.reveal(tab, url);
    return true;
  }

  private trackLocalPreview(sessionId: string, url: string, isRunning: () => boolean): void {
    const port = workbenchLoopbackPort(url);
    if (port === null) return;
    for (const [key, rows] of this.previews) {
      const live = rows.filter(row => row.isRunning());
      if (live.length) this.previews.set(key, live); else this.previews.delete(key);
    }
    const entries = this.previews.get(port) ?? [];
    this.previews.set(port, [...entries, { sessionId, url, isRunning }]);
    this.syncPresentation();
    for (const tab of this.tabs.values()) {
      if (workbenchLoopbackPort(tab.requestedUrl) === port) this.notify(tab.sessionId);
    }
  }

  private foreignPreviewPort(sessionId: string, url: string): number | null {
    const port = workbenchLoopbackPort(url);
    if (port === null) return null;
    const terminal = this.previews.get(port)?.some(row => row.sessionId !== sessionId && row.isRunning());
    const tab = [...this.tabs.values()].some(row => row.managed && row.sessionId !== sessionId &&
      (workbenchLoopbackPort(row.requestedUrl) === port || workbenchLoopbackPort(row.view.webContents.getURL()) === port));
    return terminal || tab ? port : null;
  }

  private previewConflict(tab: BrowserTab): boolean {
    return this.foreignPreviewPort(tab.sessionId, tab.requestedUrl) !== null ||
      this.foreignPreviewPort(tab.sessionId, tab.view.webContents.getURL()) !== null;
  }

  private requireOwnPreview(sessionId: string, url: string): void {
    const port = this.foreignPreviewPort(sessionId, url);
    if (port !== null) throw new Error(`BROWSER_PREVIEW_PORT_IN_USE: Port ${port} is in use by another chat’s preview. Use the actual URL of this chat’s own server on a different port.`);
  }

  private reveal(tab: BrowserTab, url: string, repeat = false): void {
    if (!repeat && tab.presentedUrl === url) return;
    tab.presentedUrl = url;
    this.active.set(tab.sessionId, tab.id);
    this.syncPresentation();
    this.notify(tab.sessionId, true);
  }

  select(sessionId: string, tabId: number): WorkbenchBrowserState {
    const tab = this.requireTab(sessionId, tabId); this.active.set(sessionId, tab.id); this.syncPresentation(); this.notify(sessionId); return this.state(sessionId);
  }

  async setViewport(sessionId: string, tabId: number, viewport: WorkbenchViewportMode): Promise<WorkbenchBrowserState> {
    const tab = this.requireTab(sessionId, tabId);
    if (tab.viewport !== viewport) {
      tab.viewport = viewport;
      this.syncPresentation();
      this.persistMetadata();
      this.notify(sessionId);
    }
    await tab.bootstrap;
    await tab.viewportSetup;
    return this.state(sessionId);
  }

  close(sessionId: string, tabId: number): WorkbenchBrowserState {
    const tab = this.requireTab(sessionId, tabId); this.destroyTab(tab); return this.state(sessionId);
  }

  navigate(sessionId: string, tabId: number, value: string): WorkbenchBrowserState {
    const tab = this.requireTab(sessionId, tabId); const url = safeUrl(workbenchAddress(value));
    this.requireOwnPreview(sessionId, url);
    this.load(tab, url); return this.state(sessionId);
  }

  history(sessionId: string, tabId: number, action: 'back' | 'forward' | 'reload' | 'stop'): WorkbenchBrowserState {
    const tab = this.requireTab(sessionId, tabId), contents = tab.view.webContents;
    if (action !== 'stop') {
      const navigation = contents.navigationHistory;
      const index = navigation.getActiveIndex() + (action === 'back' ? -1 : action === 'forward' ? 1 : 0);
      const url = action === 'reload' ? tab.loadFailure?.url ?? tab.pendingLoad?.url ?? navigation.getEntryAtIndex(index)?.url
        : navigation.getEntryAtIndex(index)?.url;
      if (url) this.requireOwnPreview(sessionId, url);
    }
    const activeTarget = tab.loadFailure?.url ?? tab.pendingLoad?.url;
    if (action === 'reload' && activeTarget) this.load(tab, activeTarget);
    else if (action === 'reload' || action === 'stop' ||
      (action === 'back' && contents.navigationHistory.canGoBack()) || (action === 'forward' && contents.navigationHistory.canGoForward())) {
      tab.loadGeneration++;
      tab.pendingLoad = undefined;
      tab.loadFailure = undefined;
      tab.requestedUrl = contents.getURL() || 'about:blank';
      if (action === 'back') contents.navigationHistory.goBack();
      else if (action === 'forward') contents.navigationHistory.goForward();
      else if (action === 'reload') contents.reload();
      else contents.stop();
      this.syncPresentation();
      this.notify(sessionId);
    }
    return this.state(sessionId);
  }

  present(sessionId: string, tabId: number, bounds: WorkbenchBrowserBounds, visible: boolean): WorkbenchBrowserState {
    this.requireTab(sessionId, tabId);
    if (this.active.get(sessionId) !== tabId) return this.state(sessionId);
    this.presentation = { sessionId, tabId, bounds, visible }; this.syncPresentation(); return this.state(sessionId);
  }

  hide(sessionId?: string): void {
    if (!this.presentation || (sessionId && this.presentation.sessionId !== sessionId)) return;
    this.presentation.visible = false; this.syncPresentation();
  }

  dispose(): void {
    this.presentation = null; this.disposing = true;
    this.watchMainWindow(null);
    if (this.offDesktopParking()) {
      screen.off('display-added', this.positionParkingWindow);
      screen.off('display-removed', this.positionParkingWindow);
      screen.off('display-metrics-changed', this.positionParkingWindow);
    }
    for (const tab of [...this.tabs.values()]) this.destroyTab(tab);
    this.unregisterClient?.(); this.unregisterClient = null; this.listeners.clear();
  }

  private offDesktopParking(): boolean {
    return process.platform === 'win32' || (process.platform === 'linux' && !!process.env.DISPLAY &&
      process.env.XDG_SESSION_TYPE !== 'wayland' && !process.env.WAYLAND_DISPLAY);
  }

  private backgroundWindow(): BrowserWindow {
    if (this.parkingWindow && !this.parkingWindow.isDestroyed()) return this.parkingWindow;
    this.parkingWindow = new BrowserWindow({ width: BACKGROUND_VIEWPORT.width, height: BACKGROUND_VIEWPORT.height,
      show: false, frame: false, focusable: false, skipTaskbar: true, paintWhenInitiallyHidden: true,
      webPreferences: { sandbox: true, backgroundThrottling: false } });
    if (this.offDesktopParking()) {
      this.parkingWindow.setIgnoreMouseEvents(true);
      this.positionParkingWindow();
    }
    return this.parkingWindow;
  }

  private createTab(sessionId: string, requested: string, activate: boolean,
    { managed = false, viewport = 'auto', file }: { managed?: boolean; viewport?: WorkbenchViewportMode; file?: BrowserTab['file'] } = {}): BrowserTab {
    if (!SESSION_ID.test(sessionId)) throw new Error('Invalid session id');
    if (this.tabs.size >= MAX_TABS) throw new Error('Workbench browser tab limit reached');
    const url = file?.url ?? safeUrl(requested);
    this.requireOwnPreview(sessionId, url);
    const view = new WebContentsView({ webPreferences: { session: this.partition(sessionId), contextIsolation: true,
      nodeIntegration: false, sandbox: true, plugins: true, backgroundThrottling: false } });
    const tab: BrowserTab = { id: view.webContents.id, sessionId, requestedUrl: url, loadGeneration: 0, managed, view, parent: null, file,
      available: BACKGROUND_VIEWPORT, bounds: { x: 0, y: 0, width: 0, height: 0 }, viewport, device: 'desktop', viewportVersion: 0,
      desktopUserAgent: view.webContents.getUserAgent(), documentReady: false, primaryDocumentReady: false,
      pageId: randomUUID(), frameId: null, contextId: null, attached: false, debuggerOwned: false,
      cursorSequence: 0, seq: 0, console: [], network: new Map(), screenshot: null, dialog: null };
    this.tabs.set(tab.id, tab); if (activate || !this.active.has(sessionId)) this.active.set(sessionId, tab.id);
    view.webContents.setWindowOpenHandler(details => {
      if (!this.disposing && this.active.get(sessionId) === tab.id &&
          ['foreground-tab', 'background-tab'].includes(details.disposition) && /^https?:/i.test(details.url)) {
        const activateTab = details.disposition === 'foreground-tab';
        try {
          const opened = this.createTab(sessionId, details.url, activateTab, { managed: tab.managed, viewport: tab.viewport });
          if (activateTab) this.reveal(opened, details.url);
        } catch { /* URL, workspace ownership or tab limit refused this new tab. */ }
      }
      return { action: 'deny' };
    });
    const checkNavigation = (event: { preventDefault(): void }, next: string, redirect = false) => {
      try {
        const target = tab.file?.url === next ? next : safeUrl(next);
        this.requireOwnPreview(sessionId, target);
        if (!tab.pendingLoad || tab.pendingLoad.started) tab.requestedUrl = target;
        if (redirect && tab.pendingLoad?.started) tab.pendingLoad.url = target;
      } catch { event.preventDefault(); }
    };
    view.webContents.on('will-navigate', event => checkNavigation(event, event.url));
    view.webContents.on('will-redirect', event => { if (event.isMainFrame) checkNavigation(event, event.url, true); });
    view.webContents.on('did-start-loading', () => this.notify(sessionId));
    view.webContents.on('dom-ready', () => {
      tab.primaryDocumentReady = true;
      if (!tab.documentReady) {
        tab.documentReady = true;
        tab.bounds = { ...tab.bounds, width: 0 };
        this.syncPresentation();
        if (tab.device === 'mobile' && !tab.viewportSetup && !tab.debuggerOwned) this.configureViewportEmulation(tab);
      }
      this.removeInitialBlank(tab);
      this.notify(sessionId);
    });
    view.webContents.on('did-stop-loading', () => {
      if (tab.bootstrap) return;
      this.removeInitialBlank(tab);
      this.persistMetadata(); this.syncPresentation(); this.notify(sessionId);
    });
    const committed = (url: string): void => {
      if (tab.bootstrap) return;
      if (tab.pendingLoad?.started && tab.pendingLoad.url === url) tab.pendingLoad = undefined;
      if (!tab.pendingLoad && !tab.loadFailure) tab.requestedUrl = url;
      this.syncPresentation(); this.notify(sessionId);
    };
    view.webContents.on('did-navigate', (_event, url) => committed(url));
    view.webContents.on('did-fail-load', (_event, code, reason, url, main) => {
      if (!main || code === -3 || tab.bootstrap ||
          (tab.pendingLoad ? !tab.pendingLoad.started || tab.pendingLoad.url !== url : tab.requestedUrl !== url)) return;
      this.failLoad(tab, url, reason);
    });
    view.webContents.on('page-title-updated', () => this.notify(sessionId));
    view.webContents.on('did-start-navigation', event => {
      if (!event.isMainFrame || event.isSameDocument) return;
      tab.primaryDocumentReady = false;
      if (!tab.bootstrap && !tab.pendingLoad) {
        tab.requestedUrl = event.url;
        tab.loadFailure = undefined;
      }
      this.invalidate(tab);
    });
    view.webContents.on('did-navigate-in-page', (_event, url, main) => { if (main) { this.invalidate(tab); committed(url); } });
    view.webContents.on('render-process-gone', () => {
      tab.documentReady = tab.primaryDocumentReady = false;
      tab.loadGeneration++; this.invalidate(tab);
      this.failLoad(tab, tab.pendingLoad?.url ?? tab.requestedUrl, 'ERR_RENDERER_GONE');
    });
    view.webContents.debugger.on('message', (_event, method, params, childSessionId) => this.debuggerEvent(tab, method, params as Record<string, any>, childSessionId));
    view.webContents.debugger.on('detach', () => {
      tab.debuggerOwned = false;
      if (tab.attached) { tab.attached = false; tab.contextId = null; tab.frameId = null; this.notify(sessionId); }
    });
    if (viewport === 'mobile' || url === 'about:blank') {
      // Start a fresh renderer for the blank tab and explicit mobile emulation. Address input
      // arriving immediately after New must wait for this navigation to settle.
      tab.discardBlank = true;
      tab.bootstrap = Promise.resolve().then(async () => {
        if (this.tabs.get(tab.id) === tab) await view.webContents.loadURL('about:blank');
      }).catch(() => undefined).finally(() => {
        tab.bootstrap = undefined;
        if (this.tabs.get(tab.id) === tab) this.notify(sessionId);
      });
    }
    this.ensureClient(); this.syncPresentation();
    if (url !== 'about:blank') this.load(tab, url);
    this.persistMetadata(); this.notify(sessionId);
    return tab;
  }

  private removeInitialBlank(tab: BrowserTab): void {
    if (!tab.discardBlank || tab.bootstrap || !this.hasPage(tab)) return;
    const history = tab.view.webContents.navigationHistory;
    if (history.getActiveIndex() > 0 && history.getEntryAtIndex(0)?.url === 'about:blank' && !history.removeEntryAtIndex(0)) return;
    tab.discardBlank = false;
  }

  private failLoad(tab: BrowserTab, url: string, reason: string): void {
    const code = /\bERR_[A-Z0-9_]+\b/.exec(reason)?.[0] ?? 'ERR_FAILED';
    tab.loadFailure = { url, code };
    tab.pendingLoad = undefined;
    tab.requestedUrl = tab.view.webContents.getURL() || 'about:blank';
    this.syncPresentation(); this.persistMetadata(); this.notify(tab.sessionId);
  }

  private load(tab: BrowserTab, url: string): void {
    const generation = ++tab.loadGeneration;
    const previous = tab.nativeLoad;
    const intent = { url, started: false };
    tab.pendingLoad = intent;
    tab.requestedUrl = url;
    tab.loadFailure = undefined;
    this.notify(tab.sessionId);
    const current = () => this.tabs.get(tab.id) === tab && tab.loadGeneration === generation;
    const run = (async () => {
      await tab.bootstrap;
      if (!current()) return;
      if (previous && tab.view.webContents.isLoadingMainFrame()) {
        // Electron can abort a second loadURL while the previous navigation is committing.
        tab.view.webContents.stop();
        await Promise.race([previous, delay(600, undefined, { ref: false })]);
      }
      if (tab.viewportSetup) await Promise.race([tab.viewportSetup, delay(600, undefined, { ref: false })]);
      if (!current()) return;
      this.requireOwnPreview(tab.sessionId, url);
      intent.started = true;
      await tab.view.webContents.loadURL(url);
    })().catch(error => {
      if (current() && tab.pendingLoad === intent) this.failLoad(tab, intent.url, String(error));
    }).finally(() => {
      if (tab.nativeLoad === run) tab.nativeLoad = undefined;
      if (current() && tab.pendingLoad === intent) { tab.pendingLoad = undefined; this.notify(tab.sessionId); }
    });
    tab.nativeLoad = run;
  }

  private attachParent(tab: BrowserTab, window: BrowserWindow): void {
    if (tab.parent === window) return;
    if (tab.parent && !tab.parent.isDestroyed()) tab.parent.contentView.removeChildView(tab.view);
    window.contentView.addChildView(tab.view); tab.parent = window;
  }

  private destroyTab(tab: BrowserTab): void {
    if (!this.tabs.has(tab.id)) return;
    this.tabs.delete(tab.id);
    if (tab.parent && !tab.parent.isDestroyed()) tab.parent.contentView.removeChildView(tab.view);
    if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close();
    if (this.active.get(tab.sessionId) === tab.id) {
      const next = [...this.tabs.values()].find(candidate => candidate.sessionId === tab.sessionId);
      if (next) this.active.set(tab.sessionId, next.id); else this.active.delete(tab.sessionId);
    }
    if (this.presentation?.tabId === tab.id) this.presentation = null;
    if (!this.tabs.size && this.parkingWindow) {
      if (!this.parkingWindow.isDestroyed()) this.parkingWindow.destroy();
      this.parkingWindow = null;
    }
    this.persistMetadata(); this.syncPresentation(); this.notify(tab.sessionId);
  }

  private requireTab(sessionId: string, tabId: number): BrowserTab {
    const tab = this.tabs.get(tabId); if (!tab || tab.sessionId !== sessionId) throw new Error('Workbench browser tab was not found'); return tab;
  }

  private watchMainWindow(window: BrowserWindow | null): void {
    if (this.mainWindow === window) return;
    this.mainWindow?.off('show', this.updateMainPresentation);
    this.mainWindow?.off('hide', this.updateMainPresentation);
    this.mainWindow?.off('minimize', this.updateMainPresentation);
    this.mainWindow?.off('restore', this.updateMainPresentation);
    window?.on('show', this.updateMainPresentation);
    window?.on('hide', this.updateMainPresentation);
    window?.on('minimize', this.updateMainPresentation);
    window?.on('restore', this.updateMainPresentation);
    this.mainWindow = window;
  }

  private syncPresentation(): void {
    const presentation = this.presentation, window = this.getWindow();
    this.watchMainWindow(window?.isDestroyed() ? null : window);
    for (const tab of this.tabs.values()) {
      const visible = !!presentation?.visible && presentation.tabId === tab.id && presentation.sessionId === tab.sessionId &&
        this.active.get(tab.sessionId) === tab.id && !!window && !window.isDestroyed() && window.isVisible() &&
        !window.isMinimized() && this.hasPage(tab) && !this.previewConflict(tab);
      if (visible && window) {
        const area = boundedRect(presentation!.bounds, window);
        if (area.width > 0 && area.height > 0) tab.available = area;
        this.attachParent(tab, window);
      } else {
        this.attachParent(tab, this.backgroundWindow());
      }
      this.applyViewport(tab, visible ? tab.available : { ...tab.available, x: 0, y: 0 });
    }
  }

  private applyViewport(tab: BrowserTab, available: Rectangle): void {
    const { bounds, device } = workbenchPageViewport(tab.viewport, available);
    const dimensionsChanged = bounds.width !== tab.bounds.width || bounds.height !== tab.bounds.height;
    const deviceChanged = device !== tab.device;
    if (dimensionsChanged || bounds.x !== tab.bounds.x || bounds.y !== tab.bounds.y) tab.view.setBounds(bounds);
    tab.bounds = bounds;
    if (!tab.documentReady) return;
    if (!dimensionsChanged && !deviceChanged) return;
    tab.viewportVersion++;
    tab.screenshot = null;
    if (deviceChanged) {
      tab.device = device;
      tab.view.webContents.setUserAgent(device === 'mobile' ? MOBILE_USER_AGENT : tab.desktopUserAgent);
      this.notify(tab.sessionId);
    }
    if (deviceChanged || device === 'mobile') this.configureViewportEmulation(tab);
  }

  private configureViewportEmulation(tab: BrowserTab): void {
    const version = tab.viewportVersion;
    const pending = Promise.resolve(tab.viewportSetup).then(async () => {
      if (this.tabs.get(tab.id) !== tab || tab.viewportVersion !== version) return;
      const mobile = tab.device === 'mobile';
      if (mobile) this.ensureDebugger(tab);
      if (!tab.debuggerOwned) return;
      const client = tab.view.webContents.debugger;
      if (mobile) {
        const { width, height } = tab.bounds;
        await client.sendCommand('Emulation.setDeviceMetricsOverride', { width, height, screenWidth: width,
          screenHeight: height, deviceScaleFactor: 1, mobile: true });
      } else {
        await client.sendCommand('Emulation.clearDeviceMetricsOverride');
      }
      await client.sendCommand('Emulation.setTouchEmulationEnabled', { enabled: mobile });
      await client.sendCommand('Emulation.setUserAgentOverride', mobile ? {
        userAgent: MOBILE_USER_AGENT, platform: 'Linux armv8l',
        userAgentMetadata: { platform: 'Android', platformVersion: '13.0.0', architecture: '', model: '', mobile: true,
          brands: [{ brand: 'Chromium', version: CHROMIUM_VERSION.split('.')[0] }],
          fullVersionList: [{ brand: 'Chromium', version: CHROMIUM_VERSION }] }
      } : { userAgent: '' });
    }).catch(() => { /* The view stays usable if an external debugger already owns the target. */ });
    tab.viewportSetup = pending;
    void pending.then(() => {
      if (tab.viewportSetup !== pending) return;
      tab.viewportSetup = undefined;
      this.detachIdleDebugger(tab);
    });
  }

  async context(sessionId: string, tabId: number): Promise<WorkbenchBrowserContext> {
    const tab = this.requireTab(sessionId, tabId), pageId = tab.pageId;
    const contents = tab.view.webContents, url = contents.getURL();
    // Electron's isolated script API waits for loading to stop, even after the DOM is ready.
    if (!this.hasPage(tab) || this.loading(tab) || contents.isLoadingMainFrame() ||
      (!/^https?:/.test(url) && tab.file?.url !== url.split('#', 1)[0])) throw new Error('Wait for the page to finish loading.');
    this.requireOwnPreview(sessionId, url);
    const pageText = await contents.executeJavaScriptInIsolatedWorld(1003, [{
      code: `(() => {
        const selection = String(globalThis.getSelection() ?? '').trim().slice(0, 6000);
        if (selection) return { selection };
        const body = document.querySelector('main, [role="main"]') ?? document.body;
        return { selection: '', excerpt: (body?.innerText ?? '').trim().slice(0, 6000) };
      })()`
    }]);
    if (this.tabs.get(tabId) !== tab || tab.pageId !== pageId) throw new Error('The page changed. Add its context again.');
    return { title: tab.view.webContents.getTitle().slice(0, 300), url, ...pageText };
  }

  async preview(sessionId: string): Promise<WorkbenchBrowserPreview> {
    await this.restorePromise;
    this.restoreSessionTabs(sessionId);
    const state = this.state(sessionId);
    const tab = state.activeId === null ? undefined : this.tabs.get(state.activeId);
    if (!tab || !this.hasPage(tab) || this.previewConflict(tab) || this.loading(tab)) return { ...state, image: null };
    const pageId = tab.pageId, viewportVersion = tab.viewportVersion;
    await tab.viewportSetup;
    const image = await this.capturePreview(tab);
    if (!image || image.isEmpty() || !this.tabs.has(tab.id) || this.active.get(sessionId) !== tab.id ||
        tab.pageId !== pageId || tab.viewportVersion !== viewportVersion || this.loading(tab) || this.previewConflict(tab) || !this.hasPage(tab)) {
      return { ...this.state(sessionId), image: null };
    }
    const sized = image.getSize().width > 1000 ? image.resize({ width: 1000 }) : image;
    return { ...this.state(sessionId), image: { tabId: tab.id, src: `data:image/jpeg;base64,${sized.toJPEG(72).toString('base64')}` } };
  }

  private async capturePreview(tab: BrowserTab): Promise<NativeImage | null> {
    const contents = tab.view.webContents;
    const image = await contents.capturePage(undefined, { stayHidden: true }).catch(() => null);
    if (image && !image.isEmpty()) return image;
    if (contents.isDestroyed()) return null;
    if (tab.previewCapture) return tab.previewCapture;
    // Chromium can defer the PDF viewer's first background frame until the surface
    // receives a compositor capture request. Borrow CDP for that capture only.
    const capture = (async () => {
      try {
        this.ensureDebugger(tab);
        const result = await contents.debugger.sendCommand('Page.captureScreenshot', { format: 'jpeg', quality: 72, fromSurface: true });
        return result.data ? nativeImage.createFromBuffer(Buffer.from(result.data, 'base64')) : null;
      } catch { return null; }
    })();
    tab.previewCapture = capture;
    try { return await capture; }
    finally { tab.previewCapture = undefined; this.detachIdleDebugger(tab); }
  }

  private invalidate(tab: BrowserTab): void { tab.pageId = randomUUID(); tab.contextId = null; tab.frameId = null; tab.screenshot = null; tab.dialog = null; }

  private async restoreMetadata(): Promise<void> {
    const saved = await readDurable<unknown>(STATE_NAME);
    if (!saved || typeof saved !== 'object' || (saved as Partial<BrowserRestoreState>).version !== 1 || !Array.isArray((saved as BrowserRestoreState).tabs)) return;
    for (const entry of (saved as BrowserRestoreState).tabs.slice(0, MAX_TABS)) {
      if (!entry || !SESSION_ID.test(entry.sessionId) || typeof entry.url !== 'string' || typeof entry.active !== 'boolean') continue;
      try { safeUrl(entry.url); } catch { continue; }
      if (!await getSession(entry.sessionId)) continue;
      const rows = this.restored.get(entry.sessionId) ?? [];
      rows.push({ url: entry.url, active: entry.active, managed: entry.managed === true,
        viewport: isWorkbenchViewportMode(entry.viewport) ? entry.viewport : 'auto' });
      this.restored.set(entry.sessionId, rows);
    }
  }

  private persistMetadata(): void {
    if (this.disposing) return;
    const liveSessions = new Set([...this.tabs.values()].map(tab => tab.sessionId));
    const tabs: BrowserRestoreState['tabs'] = [];
    for (const [sessionId, entries] of this.restored) if (!liveSessions.has(sessionId)) {
      for (const entry of entries) tabs.push({ sessionId, ...entry });
    }
    for (const tab of this.tabs.values()) {
      const raw = this.publicTab(tab).url; let url: string; try { url = safeUrl(raw); } catch { continue; }
      tabs.push({ sessionId: tab.sessionId, url, active: this.active.get(tab.sessionId) === tab.id, managed: tab.managed, viewport: tab.viewport });
    }
    writeDurableSoon(STATE_NAME, { version: 1, tabs: tabs.slice(0, MAX_TABS) } satisfies BrowserRestoreState);
  }

  private async authorize(command: BrowserCommand, allowed: () => Promise<boolean>): Promise<void> {
    if (command.expiresAt <= Date.now() || !await allowed().catch(() => false)) throw new Error('BROWSER_PERMISSION_REVOKED: remaining input was not dispatched.');
  }

  private modelTab(command: BrowserCommand, requireAttached = true): BrowserTab {
    const sessionId = ownerSession(command); if (!sessionId) throw new Error('BROWSER_IDENTITY_REQUIRED: Workbench tabs require an exact session owner.');
    const id = Number(command.args.tabId); const tab = this.tabs.get(id);
    if (!tab || tab.sessionId !== sessionId) throw new Error('BROWSER_TAB_NOT_FOUND: this Workbench tab does not belong to the calling session.');
    if (requireAttached && !tab.attached) throw new Error('BROWSER_TAB_NOT_OWNED: attach this exact Workbench tab before interaction.');
    if (command.args.pageId && command.args.pageId !== tab.pageId) throw new Error('BROWSER_PAGE_STALE: navigation invalidated the observation. Snapshot again.');
    return tab;
  }

  private ensureDebugger(tab: BrowserTab): void {
    const client = tab.view.webContents.debugger;
    if (client.isAttached()) {
      if (!tab.debuggerOwned) throw new Error('BROWSER_TAB_OWNED: another debugger owns this Workbench tab.');
      return;
    }
    client.attach('1.3');
    tab.debuggerOwned = true;
  }

  private detachIdleDebugger(tab: BrowserTab): void {
    if (!tab.debuggerOwned || tab.attached || tab.device === 'mobile' || tab.previewCapture || tab.viewportSetup ||
        tab.view.webContents.isDestroyed()) return;
    try { tab.view.webContents.debugger.detach(); } catch { /* The debugging context closed. */ }
    tab.debuggerOwned = false;
  }

  private async send(tab: BrowserTab, method: string, params: object = {}, childSessionId?: string): Promise<any> {
    if (!tab.attached || !tab.view.webContents.debugger.isAttached()) throw new Error('BROWSER_DETACHED');
    return tab.view.webContents.debugger.sendCommand(method, params, childSessionId);
  }

  private async attach(tab: BrowserTab, command: BrowserCommand, allowed: () => Promise<boolean>): Promise<void> {
    await this.authorize(command, allowed);
    while (tab.bootstrap || tab.previewCapture || tab.viewportSetup) {
      await (tab.bootstrap ?? tab.previewCapture ?? tab.viewportSetup);
      await this.authorize(command, allowed);
    }
    this.requireOwnPreview(tab.sessionId, tab.requestedUrl);
    tab.managed = true;
    if (!tab.attached) {
      this.ensureDebugger(tab); tab.attached = true;
      try {
        await this.send(tab, 'Page.enable'); await this.send(tab, 'Runtime.enable');
        await this.send(tab, 'Network.enable', { maxTotalBufferSize: 2_000_000, maxResourceBufferSize: 500_000, maxPostDataSize: 16000 });
        await this.send(tab, 'Log.enable'); await this.send(tab, 'Emulation.setFocusEmulationEnabled', { enabled: true });
      } catch (error) { tab.attached = false; this.detachIdleDebugger(tab); throw error; }
      this.invalidate(tab); this.notify(tab.sessionId);
    }
  }

  private async release(tab: BrowserTab): Promise<void> {
    tab.attached = false; tab.contextId = null; tab.frameId = null; tab.screenshot = null;
    if (tab.debuggerOwned && tab.device === 'mobile') {
      await tab.view.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => undefined);
    }
    this.detachIdleDebugger(tab);
    this.notify(tab.sessionId);
  }

  private async isolatedContext(tab: BrowserTab): Promise<{ id: number; frameId: string }> {
    if (tab.contextId && tab.frameId) return { id: tab.contextId, frameId: tab.frameId };
    const pageId = tab.pageId;
    const tree = await this.send(tab, 'Page.getFrameTree'); const frameId = tree.frameTree?.frame?.id;
    if (!frameId) throw new Error('BROWSER_FRAME_UNAVAILABLE');
    if (tab.pageId !== pageId) throw new Error('BROWSER_PAGE_STALE: observe the page again.');
    const world = await this.send(tab, 'Page.createIsolatedWorld', { frameId, worldName: `onecode-workbench-${pageId}`, grantUniveralAccess: false });
    if (tab.pageId !== pageId) throw new Error('BROWSER_PAGE_STALE: observe the page again.');
    if (!Number.isInteger(world.executionContextId)) throw new Error('BROWSER_FRAME_UNAVAILABLE');
    tab.contextId = world.executionContextId; tab.frameId = frameId; return { id: tab.contextId!, frameId };
  }

  private async page(tab: BrowserTab, operation: string, args: Record<string, unknown>): Promise<any> {
    const pageId = tab.pageId;
    const context = await this.isolatedContext(tab);
    if (tab.pageId !== pageId) throw new Error('BROWSER_PAGE_STALE: observe the page again.');
    if (args.frameId && args.frameId !== context.frameId) throw new Error('BROWSER_FRAME_UNAVAILABLE: this Workbench browser currently exposes the top document only.');
    const expression = `(${workbenchBrowserPage.toString()})(${JSON.stringify(operation)},${JSON.stringify({ ...args, pageId })})`;
    const result = await this.send(tab, 'Runtime.evaluate', { expression, contextId: context.id, returnByValue: true, awaitPromise: true, timeout: 5000 });
    if (result.exceptionDetails) throw new Error(`BROWSER_JAVASCRIPT_ERROR: ${String(result.exceptionDetails.exception?.description || result.exceptionDetails.text).slice(0, 1200)}`);
    return result.result?.value;
  }

  private async snapshot(tab: BrowserTab, args: Record<string, unknown>): Promise<BrowserResult> {
    const context = await this.isolatedContext(tab);
    const value = await this.page(tab, 'snapshot', args);
    return { value: { ...value, tabId: `${this.browserId}:${tab.id}`, pageId: tab.pageId, frameId: context.frameId,
      frames: [{ frameId: context.frameId, url: tab.view.webContents.getURL() }], observedAt: new Date().toISOString(), dialog: tab.dialog } };
  }

  private async screenshot(tab: BrowserTab, args: Record<string, unknown>, command: BrowserCommand): Promise<BrowserResult> {
    this.syncPresentation();
    await tab.viewportSetup;
    const pageId = tab.pageId, viewportVersion = tab.viewportVersion;
    const metrics = await this.send(tab, 'Page.getLayoutMetrics');
    const viewport = metrics.cssVisualViewport;
    const rect = args.fullPage === true ? metrics.cssContentSize : { x: viewport.pageX, y: viewport.pageY, width: viewport.clientWidth, height: viewport.clientHeight };
    if (!(rect.width > 0 && rect.height > 0) || rect.width > 100000 || rect.height > 100000) throw new Error('BROWSER_CAPTURE_DIMENSIONS');
    const scale = Math.min(1, 1600 / Math.max(rect.width, rect.height));
    const width = Math.round(rect.width * scale), height = Math.round(rect.height * scale);
    const result = await this.send(tab, 'Page.captureScreenshot', { format: 'jpeg', quality: 80, fromSurface: true,
      captureBeyondViewport: args.fullPage === true, clip: { ...rect, scale } });
    if (command.expiresAt <= Date.now() || tab.pageId !== pageId) throw new Error('BROWSER_PAGE_STALE: screenshot crossed navigation.');
    if (tab.viewportVersion !== viewportVersion) throw new Error('BROWSER_SCREENSHOT_STALE: the viewport changed. Take another screenshot.');
    if (!result.data || result.data.length > Math.ceil(BROWSER_LIMITS.imageBytes * 4 / 3)) throw new Error('BROWSER_SCREENSHOT_TOO_LARGE');
    const shot: ScreenshotState = { id: randomUUID(), pageId, width, height, scale, viewport, fullPage: args.fullPage === true }; tab.screenshot = shot;
    return { value: { tabId: `${this.browserId}:${tab.id}`, pageId, screenshotId: shot.id, width, height, scale, fullPage: shot.fullPage },
      image: { mimeType: 'image/jpeg', data: result.data } };
  }

  private async point(tab: BrowserTab, args: Record<string, unknown>): Promise<{ x: number; y: number }> {
    if (typeof args.ref === 'string') return this.page(tab, 'point', { ref: args.ref });
    const shot = tab.screenshot;
    if (!shot || shot.pageId !== tab.pageId || shot.id !== args.screenshotId || shot.fullPage ||
        !Number.isFinite(args.x) || !Number.isFinite(args.y)) throw new Error('BROWSER_SCREENSHOT_STALE: coordinate input needs a current viewport screenshotId and x/y.');
    const x = Number(args.x), y = Number(args.y);
    if (x < 0 || y < 0 || x >= shot.width || y >= shot.height) throw new Error('BROWSER_COORDINATES_OUTSIDE_IMAGE');
    return { x: x / shot.scale, y: y / shot.scale };
  }

  private async action(tab: BrowserTab, args: Record<string, unknown>, command: BrowserCommand, allowed: () => Promise<boolean>): Promise<BrowserResult> {
    await this.authorize(command, allowed); const action = String(args.action);
    if (action === 'dialog') {
      if (typeof args.accept !== 'boolean' || !tab.dialog) throw new Error('BROWSER_DIALOG_REQUIRED');
      await this.send(tab, 'Page.handleJavaScriptDialog', { accept: args.accept, promptText: typeof args.text === 'string' ? args.text : '' });
    } else if (action === 'key') {
      const key = keyEvent(String(args.key ?? ''));
      if (args.ref) await this.page(tab, 'focus', { ref: args.ref, keyTarget: true });
      await this.send(tab, 'Input.dispatchKeyEvent', { type: 'keyDown', ...key });
      const { text: _text, ...up } = key;
      try { if (Number(args.holdMs) > 0) await new Promise(resolve => setTimeout(resolve, Math.min(2000, Number(args.holdMs)))); }
      finally { await this.send(tab, 'Input.dispatchKeyEvent', { type: 'keyUp', ...up }).catch(() => undefined); }
    } else if (action === 'fill' || action === 'type') {
      if (typeof args.text !== 'string' || typeof args.ref !== 'string') throw new Error('BROWSER_TEXT_TARGET_REQUIRED');
      await this.page(tab, 'focus', { ref: args.ref, replace: action === 'fill' });
      if (action === 'fill' && !args.text) {
        await this.send(tab, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
        await this.send(tab, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
      } else await this.send(tab, 'Input.insertText', { text: args.text });
    } else if (action === 'select') {
      await this.page(tab, 'select', { ref: args.ref, values: args.values });
    } else {
      const viewportVersion = tab.viewportVersion;
      const requirePointerTarget = () => {
        if (tab.pageId !== args.pageId) throw new Error('BROWSER_PAGE_STALE: observe the page again.');
        if (tab.viewportVersion !== viewportVersion) throw new Error('BROWSER_SCREENSHOT_STALE: the viewport changed. Observe the page again.');
      };
      const dispatch = async (input: MouseInput) => {
        const sequence = ++tab.cursorSequence;
        await this.send(tab, 'Input.dispatchMouseEvent', input);
        if (tab.pageId === args.pageId && tab.viewportVersion === viewportVersion) {
          void this.page(tab, 'cursor', { ...input, sequence }).catch(() => undefined);
        }
      };
      const from = await this.point(tab, args);
      await this.authorize(command, allowed);
      requirePointerTarget();
      if (action === 'scroll') await dispatch({ type: 'mouseWheel', ...from, deltaX: Number(args.deltaX) || 0, deltaY: Number(args.deltaY) || 0 });
      else {
        await dispatch({ type: 'mouseMoved', ...from });
        if (action === 'click') {
          const button = typeof args.button === 'string' ? args.button : 'left'; const count = Math.max(1, Math.min(3, Number(args.clickCount) || 1));
          for (let click = 1; click <= count; click++) {
            requirePointerTarget();
            await dispatch({ type: 'mousePressed', ...from, button, clickCount: click });
            await dispatch({ type: 'mouseReleased', ...from, button, clickCount: click });
          }
        } else if (action === 'drag') {
          const to = await this.point(tab, { ref: args.toRef, x: args.toX, y: args.toY, screenshotId: args.screenshotId });
          await this.authorize(command, allowed);
          requirePointerTarget();
          let last = from;
          await dispatch({ type: 'mousePressed', ...from, button: 'left', clickCount: 1 });
          try {
            for (let step = 1; step <= 10; step++) {
              // Give the compositor time to show each part of the same dispatched gesture.
              await delay(DRAG_STEP_DELAY_MS);
              await this.authorize(command, allowed);
              requirePointerTarget();
              const next = { x: from.x + (to.x - from.x) * step / 10, y: from.y + (to.y - from.y) * step / 10 };
              await dispatch({ type: 'mouseMoved', ...next, button: 'left', buttons: 1 });
              last = next;
            }
          } finally { await dispatch({ type: 'mouseReleased', ...last, button: 'left', clickCount: 1 }).catch(() => undefined); }
        } else if (action !== 'hover') throw new Error('BROWSER_ACTION_UNKNOWN');
      }
    }
    tab.screenshot = null;
    return { value: { tabId: `${this.browserId}:${tab.id}`, pageId: tab.pageId, accepted: true, message: 'Input dispatched; observe the page to verify the effect.' } };
  }

  private diagnostics(tab: BrowserTab, tool: string, args: Record<string, unknown>): BrowserResult {
    const network = tool === 'browser_network';
    if (network && typeof args.requestId === 'string') {
      const row = tab.network.get(args.requestId); if (!row) throw new Error('BROWSER_REQUEST_EXPIRED'); return { value: row };
    }
    const after = Number(args.after) || 0, limit = Math.max(1, Math.min(200, Number(args.limit) || 50));
    const filter = typeof args.filter === 'string' ? args.filter.toLowerCase() : '';
    const rows: Array<BrowserConsoleRow | BrowserNetworkRow> = network
      ? [...tab.network.values()].filter(row => row.seq > after && (!filter || JSON.stringify(row).toLowerCase().includes(filter)))
      : tab.console.filter(row => row.seq > after && (!filter || JSON.stringify(row).toLowerCase().includes(filter)) &&
        (!args.level || args.level === 'all' || row.level === args.level));
    rows.sort((a, b) => a.seq - b.seq);
    const entries = rows.slice(0, limit);
    if (args.clear === true) { if (network) tab.network.clear(); else tab.console = []; }
    return { value: { entries, nextCursor: entries.at(-1)?.seq ?? after, truncated: entries.length < rows.length, capture: 'Since Workbench browser attachment.' } };
  }

  private async evaluate(tab: BrowserTab, args: Record<string, unknown>, command: BrowserCommand, allowed: () => Promise<boolean>): Promise<BrowserResult> {
    await this.authorize(command, allowed);
    if (args.frameId && args.frameId !== tab.frameId) throw new Error('BROWSER_FRAME_UNAVAILABLE: this Workbench browser currently exposes the top document only.');
    const expression = `(async()=>{const value=await (${String(args.expression)});return (${workbenchBrowserBoundedValue.toString()})(value);})()`;
    const result = await this.send(tab, 'Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, timeout: 5000 });
    if (result.exceptionDetails) throw new Error(`BROWSER_JAVASCRIPT_ERROR: ${String(result.exceptionDetails.exception?.description || result.exceptionDetails.text).slice(0, 1200)}`);
    tab.screenshot = null; return { value: { tabId: `${this.browserId}:${tab.id}`, pageId: tab.pageId, ...(result.result?.value ?? {}) } };
  }

  private listTabs(command: BrowserCommand): BrowserResult {
    const sessionId = ownerSession(command); if (!sessionId) return { value: { browserId: this.browserId, tabs: [], total: 0, truncated: false, nextOffset: null } };
    const filter = String(command.args.filter ?? '').toLowerCase(), offset = Number(command.args.offset) || 0, limit = Number(command.args.limit) || 100;
    const owned = [...this.tabs.values()].filter(tab => tab.sessionId === sessionId).filter(tab => !filter || `${tab.view.webContents.getTitle()} ${tab.view.webContents.getURL()}`.toLowerCase().includes(filter));
    const values = owned.slice(offset, offset + limit).map(tab => ({ tabId: `${this.browserId}:${tab.id}`, title: this.publicTab(tab).title, url: this.publicTab(tab).url,
      viewport: tab.viewport, device: tab.device,
      active: this.active.get(sessionId) === tab.id, pinned: false, status: this.loading(tab) ? 'loading' : 'complete', owned: tab.attached, claimed: tab.attached, protected: false,
      ...(tab.loadFailure ? { loadError: tab.loadFailure.code } : {}),
      access: { snapshot: tab.attached ? 'interactive' : 'attach-required', input: tab.attached ? 'available' : 'attach-required' } }));
    const nextOffset = offset + values.length; return { value: { browserId: this.browserId, tabs: values, total: owned.length, truncated: nextOffset < owned.length,
      nextOffset: nextOffset < owned.length ? nextOffset : null, guidance: 'These are app-owned Workbench browser tabs for this exact OneCode session.' } };
  }

  private async execute(command: BrowserCommand, allowed: () => Promise<boolean>): Promise<BrowserResult> {
    try {
      if (command.expiresAt <= Date.now()) throw new Error('BROWSER_EXPIRED: no operation dispatched.');
      const { tool, args } = command;
      if (tool === 'browser_tabs') {
        if (args.action === 'list') return this.listTabs(command);
        const sessionId = ownerSession(command); if (!sessionId) throw new Error('BROWSER_IDENTITY_REQUIRED');
        if (args.action === 'new' || args.action === 'open_file') {
          await this.restorePromise;
          const file = args.action === 'open_file' && typeof args.filePath === 'string' ? await allowedFile(args.filePath) : undefined;
          await this.authorize(command, allowed);
          this.restoreSessionTabs(sessionId);
          if (args.action === 'open_file' && !file) throw new Error('BROWSER_FILE_UNAVAILABLE');
          const url = file?.url ?? safeUrl(String(args.url ?? 'about:blank'));
          this.requireOwnPreview(sessionId, url);
          const viewport = isWorkbenchViewportMode(args.viewport) ? args.viewport : undefined;
          const existing = localWorkbenchUrl(url) ? this.findLocalTab(sessionId, url, viewport) : undefined;
          const tab = existing ?? this.createTab(sessionId, url, true, { managed: true, file, viewport });
          tab.managed = true;
          this.persistMetadata();
          this.reveal(tab, url, true);
          let attachError: string | undefined;
          try { await this.attach(tab, command, allowed); }
          catch (error) { attachError = error instanceof Error ? error.message.slice(0, 1500) : 'Browser attach failed'; }
          const current = this.publicTab(tab);
          return { value: { tabId: `${this.browserId}:${tab.id}`, pageId: tab.pageId, url: current.loading ? url : current.url,
            title: tab.view.webContents.getTitle(), attached: tab.attached, created: !existing, presentationRequested: true,
            viewport: tab.viewport, device: tab.device,
            ...(localWorkbenchUrl(url) && !this.previews.get(workbenchLoopbackPort(url)!)?.some(row => row.sessionId === sessionId && row.url === url && row.isRunning())
              ? { previewOwnership: 'Unverified listener. Confirm this exact URL against your running command’s startup output and a project-specific marker before using its response as evidence.' } : {}),
            ...(!existing ? { navigationRequested: url } : {}), ...(attachError ? { attachError } : {}) } };
        }
        const tab = this.modelTab(command, false);
        if (args.action === 'viewport') {
          if (!isWorkbenchViewportMode(args.viewport)) throw new Error('BROWSER_VIEWPORT_REQUIRED: choose auto, desktop or mobile.');
          await this.authorize(command, allowed);
          await this.setViewport(sessionId, tab.id, args.viewport);
          return { value: { tabId: `${this.browserId}:${tab.id}`, pageId: tab.pageId, viewport: tab.viewport, device: tab.device } };
        }
        if (args.action === 'attach') {
          this.requireOwnPreview(tab.sessionId, tab.requestedUrl);
          this.requireOwnPreview(tab.sessionId, tab.view.webContents.getURL());
          await this.attach(tab, command, allowed);
          tab.managed = true; this.persistMetadata();
          return { value: { tabId: `${this.browserId}:${tab.id}`, pageId: tab.pageId, url: tab.view.webContents.getURL(), title: tab.view.webContents.getTitle(), attached: true } }; }
        if (args.action === 'release') { if (!tab.attached) throw new Error('BROWSER_TAB_NOT_OWNED'); await this.release(tab); return { value: { tabId: `${this.browserId}:${tab.id}`, released: true } }; }
        if (args.action === 'close') { if (!tab.attached) throw new Error('BROWSER_TAB_NOT_OWNED'); await this.authorize(command, allowed); this.destroyTab(tab); return { value: { tabId: `${this.browserId}:${tab.id}`, closed: true } }; }
        throw new Error('BROWSER_TABS_ACTION_UNKNOWN');
      }
      const tab = this.modelTab(command);
      if (tab.viewportSetup) {
        await tab.viewportSetup;
        await this.authorize(command, allowed);
      }
      if (tool !== 'browser_navigate') {
        this.requireOwnPreview(tab.sessionId, tab.requestedUrl);
        this.requireOwnPreview(tab.sessionId, tab.view.webContents.getURL());
      }
      if (tool === 'browser_snapshot') return await this.snapshot(tab, args);
      if (tool === 'browser_screenshot') return await this.screenshot(tab, args, command);
      if (tool === 'browser_action') return await this.action(tab, args, command, allowed);
      if (tool === 'browser_evaluate') {
        const result = await this.evaluate(tab, args, command, allowed);
        const url = localWorkbenchUrl(tab.view.webContents.getURL());
        if (url && await allowed()) this.reveal(tab, url);
        return result;
      }
      if (tool === 'browser_console' || tool === 'browser_network') return this.diagnostics(tab, tool, args);
      if (tool === 'browser_navigate') {
        await this.authorize(command, allowed);
        if (args.action === 'url') {
          const url = safeUrl(String(args.url ?? ''));
          this.requireOwnPreview(tab.sessionId, url);
          tab.loadGeneration++;
          tab.pendingLoad = undefined;
          tab.loadFailure = undefined;
          const prior = tab.requestedUrl;
          tab.requestedUrl = url;
          try {
            const result = await this.send(tab, 'Page.navigate', { url });
            if (result.errorText) throw new Error(`BROWSER_NAVIGATION_FAILED: ${String(result.errorText)}`);
          } catch (error) {
            if (tab.requestedUrl === url) tab.requestedUrl = prior;
            throw error;
          }
          if (localWorkbenchUrl(url) && await allowed()) this.reveal(tab, url);
        }
        else if (args.action === 'reload') {
          this.requireOwnPreview(tab.sessionId, tab.view.webContents.getURL());
          await this.send(tab, 'Page.reload');
        }
        else {
          const history = await this.send(tab, 'Page.getNavigationHistory'); const delta = args.action === 'back' ? -1 : 1; const next = history.entries?.[history.currentIndex + delta];
          if (!next) throw new Error('BROWSER_HISTORY_EMPTY');
          this.requireOwnPreview(tab.sessionId, next.url);
          await this.send(tab, 'Page.navigateToHistoryEntry', { entryId: next.id });
        }
        this.invalidate(tab); return { value: { tabId: `${this.browserId}:${tab.id}`, accepted: true, message: 'Navigation requested. Snapshot again when the destination loads.' } };
      }
      throw new Error('BROWSER_TOOL_UNKNOWN');
    } catch (error) { return { error: error instanceof Error ? error.message.slice(0, 1500) : String(error).slice(0, 1500) }; }
  }

  private debuggerEvent(tab: BrowserTab, method: string, params: Record<string, any>, childSessionId?: string): void {
    if (!this.tabs.has(tab.id)) return;
    if (method === 'Page.frameNavigated' && !params.frame?.parentId && !childSessionId) this.invalidate(tab);
    else if (method === 'Page.navigatedWithinDocument' && !childSessionId) this.invalidate(tab);
    else if (method === 'Page.javascriptDialogOpening') tab.dialog = { type: String(params.type ?? ''), message: String(params.message ?? '').slice(0, 2000), defaultPrompt: String(params.defaultPrompt ?? '').slice(0, 1000) };
    else if (method === 'Page.javascriptDialogClosed') tab.dialog = null;
    else if (['Runtime.consoleAPICalled', 'Runtime.exceptionThrown', 'Log.entryAdded'].includes(method)) {
      const data = params.exceptionDetails || params.entry || params; let level = params.exceptionDetails ? 'error' : String(data.level || data.type || 'info');
      level = ({ warn: 'warning', log: 'info', verbose: 'debug' } as Record<string, string>)[level] ?? level;
      const message = params.args ? params.args.slice(0, 10).map((arg: Record<string, unknown>) => String(arg.value ?? arg.description ?? arg.type).slice(0, 1200)).join(' ')
        : String(data.exception?.description || data.text || '').slice(0, 3000);
      tab.console.push({ seq: ++tab.seq, pageId: tab.pageId, level, message, url: String(data.url ?? '').slice(0, 1000), timestamp: Date.now() });
      if (tab.console.length > 200) tab.console.shift();
    } else if (method === 'Network.requestWillBeSent' && params.requestId) {
      const id = `${childSessionId || 'main'}:${params.requestId}`; tab.network.set(id, { seq: ++tab.seq, requestId: id, pageId: tab.pageId,
        url: String(params.request?.url ?? '').slice(0, 2000), method: String(params.request?.method ?? '').slice(0, 20) }); if (tab.network.size > 200) tab.network.delete(tab.network.keys().next().value!);
    } else if (method === 'Network.responseReceived' && params.requestId) {
      const id = `${childSessionId || 'main'}:${params.requestId}`, row = tab.network.get(id); if (row) Object.assign(row, { seq: ++tab.seq, status: params.response?.status, mimeType: String(params.response?.mimeType ?? '').slice(0, 100) });
    } else if (method === 'Network.loadingFinished' && params.requestId) {
      const row = tab.network.get(`${childSessionId || 'main'}:${params.requestId}`); if (row) Object.assign(row, { seq: ++tab.seq, finished: true });
    } else if (method === 'Network.loadingFailed' && params.requestId) {
      const row = tab.network.get(`${childSessionId || 'main'}:${params.requestId}`); if (row) Object.assign(row, { seq: ++tab.seq, finished: true, failed: String(params.errorText ?? '').slice(0, 1000) });
    }
    this.notify(tab.sessionId);
  }
}
