import { workbenchContextText, type WorkbenchBrowserState } from '../shared/workbench-browser.js';
import { el, icon, toast } from './dom.js';
import { t, ui } from './i18n.js';
import { WORK_PANEL_RESIZE_EVENT } from './work-panel-resize.js';

export function createWorkbenchBrowserPanel(options: { onEscape?: () => void; onOpen?: () => void; onTabsChanged?: () => void; addContext?: (text: string) => void }) {
  const pane = el('section', 'workbench-browser-panel'); pane.hidden = true;
  const toolbar = el('div', 'workbench-browser-toolbar');
  const back = el('button', 'btn btn-icon') as HTMLButtonElement; back.type = 'button'; back.append(icon('i-back')); ui(back, 'title', () => t('Back'));
  const forward = el('button', 'btn btn-icon') as HTMLButtonElement; forward.type = 'button'; forward.append(icon('i-arrow-right')); ui(forward, 'title', () => t('Forward'));
  const reload = el('button', 'btn btn-icon') as HTMLButtonElement; reload.type = 'button'; reload.append(icon('i-retry')); ui(reload, 'title', () => t('Reload'));
  const address = document.createElement('input'); address.className = 'workbench-browser-address'; address.type = 'text'; address.spellcheck = false;
  address.autocomplete = 'off'; ui(address, 'aria-label', () => t('Search or enter address')); ui(address, 'placeholder', () => t('Search or enter address'));
  const agent = el('span', 'workbench-browser-agent'); agent.hidden = true; agent.append(icon('i-bolt'), el('span', '', () => t('Agent control')));
  const file = el('button', 'btn btn-icon') as HTMLButtonElement; file.type = 'button'; file.append(icon('i-folder'));
  ui(file, 'title', () => t('Open file')); ui(file, 'aria-label', () => t('Open file'));
  const context = el('button', 'btn btn-icon') as HTMLButtonElement;
  context.type = 'button'; context.append(icon('i-link')); ui(context, 'title', () => t('Comment on page'));
  ui(context, 'aria-label', () => t('Comment on page')); context.hidden = !options.addContext;
  const actions = el('div', 'workbench-browser-actions');
  actions.append(agent, file, context);
  toolbar.append(back, forward, reload, address, actions);
  const viewport = el('div', 'workbench-browser-viewport');
  viewport.setAttribute('role', 'region'); viewport.setAttribute('aria-label', t('Browser page'));
  const empty = el('div', 'workbench-browser-empty', () => t('Open a tab to browse a page here.')); viewport.append(empty);
  const conflict = el('div', 'workbench-browser-empty', () => t('Another chat owns this preview port. Open a different URL.'));
  conflict.hidden = true; conflict.setAttribute('role', 'status'); viewport.append(conflict);
  pane.append(toolbar, viewport);

  let sessionId: string | null = null, state: WorkbenchBrowserState | null = null, shown = false, generation = 0, request = 0, frame = 0;
  const current = () => state?.tabs.find(tab => tab.id === state?.activeId) ?? null;
  const dock = () => pane.closest('.work-dock-right');
  const resizing = () => dock()?.parentElement?.classList.contains('is-resizing-work-panel') === true;

  function hideNative(id: string): void { void window.api.workbenchBrowserHide(id).catch(() => undefined); }
  function overlayOpen(rect: DOMRect): boolean {
    if (document.querySelector('dialog[open]')) return true;
    const overlays = document.querySelectorAll('details[open] > :is(.work-dock-menu, .answer-export-menu), .composer-menu[open] > :not(summary), .file-branch-menu, [role="menu"]');
    return [...overlays].some(menu => {
      const bounds = menu.getBoundingClientRect();
      return bounds.width > 0 && bounds.height > 0 && bounds.left < rect.right && bounds.right > rect.left &&
        bounds.top < rect.bottom && bounds.bottom > rect.top;
    });
  }
  function schedulePresentation(): void {
    if (frame) cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => { frame = 0; present(); });
  }
  function present(): void {
    const id = sessionId, tab = current();
    if (!id) return;
    if (!tab || tab.previewConflict || !shown || pane.hidden || !viewport.isConnected || document.visibilityState === 'hidden') {
      hideNative(id); return;
    }
    // The native child does not follow renderer layout animations.
    if (resizing()) return;
    if (dock()?.classList.contains('is-moving')) {
      hideNative(id); schedulePresentation(); return;
    }
    const rect = viewport.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1 || overlayOpen(rect)) { hideNative(id); return; }
    void window.api.workbenchBrowserPresent(id, tab.id, {
      x: Math.max(0, rect.left), y: Math.max(0, rect.top), width: rect.width, height: rect.height
    }, true).catch(() => undefined);
  }

  function paint(next: WorkbenchBrowserState | null): void {
    const previous = current();
    state = next;
    const active = current();
    back.disabled = !active?.canGoBack; forward.disabled = !active?.canGoForward; reload.disabled = !active;
    ui(reload, 'title', () => t(active?.loading ? 'Stop loading' : 'Reload'));
    agent.hidden = !active?.modelControlled; agent.title = active?.modelControlled ? t('The coding agent can interact with this exact tab.') : '';
    empty.hidden = !!active; conflict.hidden = !active?.previewConflict;
    address.disabled = !active;
    context.disabled = !active || active.loading || !/^(?:https?|file):/.test(active.url) || active.previewConflict === true;
    if (previous?.id !== active?.id || document.activeElement !== address) address.value = active?.url ?? '';
    options.onTabsChanged?.();
    if (!active || active.previewConflict) { if (sessionId) hideNative(sessionId); }
    else schedulePresentation();
  }

  type BrowserReply = ReturnType<typeof window.api.workbenchBrowserState>;
  async function apply(operation: (id: string) => BrowserReply): Promise<WorkbenchBrowserState | null> {
    const id = sessionId, owner = generation, token = ++request;
    if (!id) return null;
    const reply = await operation(id).catch((error: unknown) => ({ ok: false as const, error: String(error) }));
    if (owner !== generation || id !== sessionId) return null;
    if (!reply.ok) { toast(t(reply.error)); return null; }
    if (reply.data.sessionId !== id) return null;
    if (token === request) paint(reply.data);
    return reply.data;
  }
  const refresh = (ensure = false) => apply(id => ensure ? window.api.workbenchBrowserEnsure(id) : window.api.workbenchBrowserState(id));
  const selectTab = (tabId: number) => apply(id => window.api.workbenchBrowserSelect(id, tabId));
  const closeTab = (tabId: number) => apply(id => window.api.workbenchBrowserClose(id, tabId));
  const newTab = () => apply(id => window.api.workbenchBrowserNew(id));

  async function show(): Promise<void> {
    if (!sessionId) return;
    shown = true; pane.hidden = false;
    await refresh(true);
  }
  function hide(): void { shown = false; pane.hidden = true; if (sessionId) hideNative(sessionId); }
  function mountAt(parent: HTMLElement): void { if (pane.parentElement !== parent) parent.append(pane); schedulePresentation(); }
  function sync(next: string | null): void {
    if (next === sessionId) return;
    if (sessionId) hideNative(sessionId);
    sessionId = next; generation++; paint(null);
    if (!next) { hide(); return; }
    if (shown) void refresh(true);
  }

  const history = (action: 'back' | 'forward' | 'reload' | 'stop') => {
    const tab = current(); if (tab) void apply(id => window.api.workbenchBrowserHistory(id, tab.id, action));
  };
  back.addEventListener('click', () => history('back')); forward.addEventListener('click', () => history('forward'));
  reload.addEventListener('click', () => history(current()?.loading ? 'stop' : 'reload'));
  address.addEventListener('keydown', event => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    const tab = current(), url = address.value.trim();
    if (tab && url) void apply(id => window.api.workbenchBrowserNavigate(id, tab.id, url));
  });
  file.addEventListener('click', () => { if (sessionId) hideNative(sessionId); void apply(id => window.api.workbenchBrowserOpenFile(id)); });
  context.addEventListener('click', async () => {
    const id = sessionId, tab = current(), owner = generation;
    if (!id || !tab || context.disabled) return;
    const reply = await window.api.workbenchBrowserContext(id, tab.id).catch(() => null);
    if (owner !== generation || id !== sessionId || tab.id !== current()?.id) return;
    if (!reply?.ok) { toast(t(reply?.error ?? 'Could not read the page.')); return; }
    options.addContext?.(`${workbenchContextText(reply.data)}\n\n${t('Page feedback:')}\n`);
  });
  pane.addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); options.onEscape?.(); } });

  const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(schedulePresentation) : null; resize?.observe(viewport);
  window.addEventListener('resize', schedulePresentation); document.addEventListener('visibilitychange', schedulePresentation);
  const overlayObserver = new MutationObserver(records => {
    if (records.some(record => !pane.contains(record.target) && (record.type === 'attributes' ||
      [...record.addedNodes, ...record.removedNodes].some(node => node.nodeType === 1 && (node as Element).matches('dialog, .file-branch-menu, [role="menu"]')))))
      schedulePresentation();
  });
  overlayObserver.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['open', 'hidden'] });
  document.addEventListener('toggle', schedulePresentation, true);
  document.addEventListener(WORK_PANEL_RESIZE_EVENT, event => {
    if (event.target !== dock()?.parentElement || !shown || !sessionId) return;
    // Pointer input belongs to the shell during a drag, even when it crosses the native page.
    if (resizing()) hideNative(sessionId);
    else schedulePresentation();
  });
  window.api.onWorkbenchBrowserChanged?.(change => {
    if (change.sessionId !== sessionId) return;
    if (change.reveal) options.onOpen?.();
    else if (shown || state) void refresh();
  });

  paint(null);
  return { pane, mountAt, show, hide, sync, newTab, selectTab, closeTab, browserState: () => state, visible: () => shown && !pane.hidden };
}
