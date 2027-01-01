import { el, icon, setIcon } from './dom.js';
import { t, ui } from './i18n.js';
import { attachWorkPanelResize } from './work-panel-resize.js';
import { moveWorkDock } from './panel-motion.js';
import { enableTabReorder, reorderKey } from './tab-reorder.js';
import type { WorkbenchLayoutState, WorkbenchSurfaceRef } from '../shared/workbench.js';
import type { WorkbenchBrowserState, WorkbenchBrowserTab } from '../shared/workbench-browser.js';

export type DockView = 'review' | 'files' | 'agents' | 'terminal';
type AdoptableView = Exclude<DockView, 'terminal'>;
type DockTab = string;
type View = { ref: WorkbenchSurfaceRef; label: string; glyph: string; available: () => boolean;
  show: (mount: HTMLElement) => void; hide: () => void; unavailableTitle?: () => string };
type TerminalView = { show: (mount: HTMLElement, createIfEmpty: boolean) => void;
  hide: () => void; canCreate: () => boolean; newTab: () => string | null;
  tabs: () => { id: string; title: string; exited: boolean }[];
  selectTab: (id: string) => void; closeTab: (id: string) => void };
type BottomTerminalView = Pick<TerminalView, 'show' | 'hide'>;
type BrowserTabs = {
  browserState: () => WorkbenchBrowserState | null;
  selectTab: (id: number) => Promise<WorkbenchBrowserState | null>;
  closeTab: (id: number) => Promise<WorkbenchBrowserState | null>;
};

const LAYOUT_KEY = 'chat-on-steroids.workbench-layout';
const BUILTIN_SHORTCUTS: Record<DockView, number> = { review: 1, terminal: 2, files: 3, agents: 4 };

function readLayoutState(view: Window | null): WorkbenchLayoutState | null {
  try {
    const value = JSON.parse(view?.localStorage.getItem(LAYOUT_KEY) ?? 'null') as Partial<WorkbenchLayoutState> | null;
    if (!value || !Array.isArray(value.opened) || !value.opened.every(id => typeof id === 'string')) return null;
    return {
      opened: [...new Set(value.opened)].slice(0, 64),
      active: typeof value.active === 'string' ? value.active : null,
      rightOpen: value.rightOpen === true,
      expanded: value.expanded === true
    };
  } catch { return null; }
}

/** The right dock owns tool selection; the bottom dock owns its own terminal view. */
export function createWorkspaceDocks(host: HTMLElement) {
  const app = document.querySelector<HTMLElement>('.app')!;
  const view = host.ownerDocument.defaultView;
  const views = new Map<string, View>();
  const launchers = new Map<string, { menu: HTMLButtonElement; quick: HTMLButtonElement }>();
  let rightTerminal: TerminalView | null = null, bottomTerminal: BottomTerminalView | null = null;
  let browserTabs: BrowserTabs | null = null;
  let rightOpen = false, bottomOpen = false, expanded = false;
  let opened: DockTab[] = [], active: DockTab | null = null, tabSignature = '';
  let visibleSelection: string | null = null;
  const restoredLayout = readLayoutState(view);
  let restoreApplied = false, layoutChangedSinceRestore = false;
  const terminalId = (key: DockTab): string | null => key.startsWith('terminal:') ? key.slice('terminal:'.length) : null;
  const terminalKey = (id: string): DockTab => `terminal:${id}`;
  const browserTabKey = (id: number) => `browser:${id}`;
  const iconButton = (glyph: string, label: string): HTMLButtonElement => {
    const button = el('button', 'btn btn-icon') as HTMLButtonElement;
    button.type = 'button'; button.append(icon(glyph));
    ui(button, 'title', () => t(label)); ui(button, 'aria-label', () => t(label));
    return button;
  };

  const bottomToggle = iconButton('i-panel-bottom', 'Toggle bottom panel (Ctrl+`)'); bottomToggle.id = 'terminalToggle';
  const rightToggle = iconButton('i-panel-right', 'Toggle right panel'); rightToggle.id = 'rightDockToggle';
  const expandToggle = el('button', 'btn btn-icon') as HTMLButtonElement;
  expandToggle.id = 'rightDockExpand'; expandToggle.type = 'button';
  const expandGlyph = icon('i-dock-expand'); expandToggle.append(expandGlyph);
  ui(expandToggle, 'title', () => t(expanded ? 'Restore right panel' : 'Expand right panel'));
  ui(expandToggle, 'aria-label', () => t(expanded ? 'Restore right panel' : 'Expand right panel'));
  expandToggle.hidden = true;
  const controls = el('div', 'header-dock-controls'); controls.append(expandToggle, bottomToggle, rightToggle);
  // The layout toggles live at the right end of the title bar. Where the system's own caption buttons
  // share that end (Windows), the bar's right padding reserves their width (env(titlebar-area-*)); a
  // divider then keeps the two groups apart. Electron's windowControlsOverlay reports no geometry, so
  // the padding the CSS resolved is the source.
  const topbar = document.querySelector<HTMLElement>('.app-topbar')!;
  topbar.append(controls);
  const markCaption = (): void => {
    controls.classList.toggle('is-beside-caption', parseFloat(window.getComputedStyle(topbar).paddingRight) > 24);
  };
  window.addEventListener('resize', markCaption);
  markCaption();

  const right = el('aside', 'work-dock work-dock-right'); right.id = 'workDockRight'; right.hidden = true;
  ui(right, 'aria-label', () => t('Right panel'));
  rightToggle.setAttribute('aria-controls', right.id);
  const bar = el('div', 'work-dock-bar');
  const tabs = el('div', 'work-dock-tabs'); tabs.setAttribute('role', 'tablist');
  const add = document.createElement('details'); add.className = 'work-dock-add';
  const plus = el('summary'); plus.append(icon('i-plus'));
  ui(plus, 'title', () => t('New tab')); ui(plus, 'aria-label', () => t('New tab'));
  const menu = el('div', 'work-dock-menu'); add.append(plus, menu);
  const launch = el('div', 'work-dock-launch');
  const empty = el('div', 'work-dock-empty'); empty.append(launch);
  const body = el('div', 'work-dock-body'); body.append(empty);
  bar.append(tabs, add); right.append(bar, body);
  attachWorkPanelResize(host, right); host.append(right);

  const bottom = el('section', 'work-dock work-dock-bottom'); bottom.id = 'workDockBottom'; bottom.hidden = true;
  ui(bottom, 'aria-label', () => t('Bottom panel'));
  bottomToggle.setAttribute('aria-controls', bottom.id);
  const resize = el('div', 'terminal-resize');
  resize.tabIndex = 0; resize.setAttribute('role', 'separator');
  resize.setAttribute('aria-orientation', 'horizontal');
  ui(resize, 'aria-label', () => t('Terminal height'));
  const heightKey = 'chat-on-steroids.bottom-panel-height';
  const setHeight = (height: number, save = false): void => {
    const next = Math.round(Math.max(130, Math.min(window.innerHeight * .65, height)));
    app.style.setProperty('--terminal-height', `${next}px`);
    resize.setAttribute('aria-valuenow', String(next));
    if (save) try { localStorage.setItem(heightKey, String(next)); } catch { /* optional */ }
  };
  let saved = 250;
  try { saved = Number(localStorage.getItem(heightKey)) || 250; } catch { /* optional */ }
  setHeight(saved);
  let drag: { id: number; y: number; height: number } | null = null;
  resize.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    drag = { id: event.pointerId, y: event.clientY, height: bottom.offsetHeight };
    // Like the right dock's divider: keep the cursor and edge highlight for the whole drag.
    app.classList.add('is-resizing-bottom-dock');
    resize.setPointerCapture(event.pointerId); event.preventDefault();
  });
  resize.addEventListener('pointermove', event => {
    if (drag?.id === event.pointerId) setHeight(drag.height + drag.y - event.clientY);
  });
  resize.addEventListener('pointerup', event => {
    if (drag?.id !== event.pointerId) return;
    drag = null; app.classList.remove('is-resizing-bottom-dock'); setHeight(bottom.offsetHeight, true);
    if (resize.hasPointerCapture(event.pointerId)) resize.releasePointerCapture(event.pointerId);
  });
  resize.addEventListener('lostpointercapture', () => { drag = null; app.classList.remove('is-resizing-bottom-dock'); });
  resize.addEventListener('keydown', event => {
    if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault(); setHeight(bottom.offsetHeight + (event.key === 'ArrowUp' ? 24 : -24), true);
  });
  window.addEventListener('resize', () => setHeight(bottom.offsetHeight || saved));
  const bottomBody = el('div', 'work-dock-body'); bottom.append(resize, bottomBody); app.append(bottom);

  const surfaceRef = (key: DockTab): WorkbenchSurfaceRef | null => {
    const id = terminalId(key);
    if (id) {
      const terminal = rightTerminal?.tabs().find(tab => tab.id === id);
      return terminal ? { id: key, kind: 'terminal', title: terminal.title, icon: 'i-terminal', closable: true } : null;
    }
    return views.get(key)?.ref ?? null;
  };
  const available = (key: DockTab): boolean => {
    const id = terminalId(key);
    return id ? rightTerminal?.tabs().some(tab => tab.id === id) ?? false : views.get(key)?.available() ?? false;
  };
  const hideView = (key: DockTab): void => {
    if (terminalId(key)) rightTerminal?.hide(); else views.get(key)?.hide();
  };
  const showView = (key: DockTab): void => {
    const id = terminalId(key);
    if (id) { rightTerminal?.selectTab(id); rightTerminal?.show(body, false); }
    else views.get(key)?.show(body);
  };
  const persistLayout = (): void => {
    const value: WorkbenchLayoutState = { opened, active, rightOpen, expanded };
    try { view?.localStorage.setItem(LAYOUT_KEY, JSON.stringify(value)); } catch { /* Layout persistence is optional. */ }
  };
  const refreshControls = (): void => {
    for (const button of [...menu.querySelectorAll<HTMLButtonElement>('[data-surface-id]'), ...launch.querySelectorAll<HTMLButtonElement>('[data-surface-id]')]) {
      const key = button.dataset.surfaceId!;
      const view = views.get(key);
      const enabled = key === 'terminal' ? rightTerminal?.canCreate() ?? false : view?.available() ?? false;
      // A greyed-out entry says why, instead of leaving the user to guess.
      button.toggleAttribute('disabled', !enabled);
      // Bound, so the reason follows a language change; an enabled entry has no title.
      ui(button, 'title', () => enabled ? '' : view?.unavailableTitle?.() ?? '');
      if (enabled) button.removeAttribute('title');
    }
  };
  const paint = (): void => {
    if (active && !available(active)) { hideView(active); active = null; }
    rightToggle.setAttribute('aria-expanded', String(rightOpen)); rightToggle.classList.toggle('is-active', rightOpen);
    expandToggle.hidden = !rightOpen;
    expandToggle.setAttribute('aria-pressed', String(expanded));
    expandToggle.title = t(expanded ? 'Restore right panel' : 'Expand right panel');
    expandToggle.setAttribute('aria-label', expandToggle.title);
    setIcon(expandGlyph, expanded ? 'i-dock-restore' : 'i-dock-expand');
    bottomToggle.setAttribute('aria-expanded', String(bottomOpen)); bottomToggle.classList.toggle('is-active', bottomOpen);
    empty.hidden = active !== null;
    bar.hidden = opened.length === 0;
    if (bar.hidden) add.open = false;
    const terminalTabs = rightTerminal?.tabs() ?? [];
    const browser = browserTabs?.browserState();
    const entries = opened.flatMap<{ key: DockTab; tabKey: string; page?: WorkbenchBrowserTab }>(key =>
      key === 'browser' && browser?.tabs.length
        ? browser.tabs.map(page => ({ key, tabKey: browserTabKey(page.id), page }))
        : [{ key, tabKey: key }]);
    const selectedKey = active === 'browser' && browser?.activeId != null ? browserTabKey(browser.activeId) : active;
    // Selection alone updates the pills in place; rebuilding them on every click reset hover and
    // focus and repainted the whole strip. Only a change of tabs, order or titles rebuilds.
    const signature = JSON.stringify([entries.map(({ tabKey, page }) => [tabKey, page?.title, page?.url]), terminalTabs]);
    if (signature === tabSignature) {
      for (const tab of tabs.children as HTMLCollectionOf<HTMLElement>) {
        const selected = tab.dataset.tabKey === selectedKey, pick = tab.querySelector<HTMLButtonElement>('[role=tab]')!;
        tab.classList.toggle('is-selected', selected);
        pick.setAttribute('aria-selected', String(selected)); pick.tabIndex = selected ? 0 : -1;
      }
    } else {
      const focused = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('.work-dock-tab');
      const focusedKey = focused && tabs.contains(focused) ? focused.dataset.tabKey : null;
      const focusedClose = focusedKey && (document.activeElement as HTMLElement).classList.contains('btn-icon');
      tabSignature = signature; tabs.replaceChildren();
      for (const { key, tabKey, page } of entries) {
        const id = terminalId(key), terminal = id ? terminalTabs.find(entry => entry.id === id) : null;
        const view = id ? null : views.get(key);
        if (!terminal && !view) continue;
        const selected = tabKey === selectedKey;
        const tab = el('div', `work-dock-tab${selected ? ' is-selected' : ''}`);
        tab.dataset.key = key; tab.dataset.tabKey = tabKey;
        if (id) tab.dataset.terminalId = id;
        if (page) tab.dataset.browserTabId = String(page.id);
        const pick = el('button', 'btn') as HTMLButtonElement;
        // The label is its own element so a long title truncates instead of running under the close.
        const title = () => page ? page.title || page.url || t('New tab') : terminal
          ? `${terminal.title}${terminal.exited ? ` · ${t('exited')}` : ''}` : t(view!.label);
        pick.append(icon(id ? 'i-terminal' : view!.glyph), el('span', 'tab-label', title));
        pick.type = 'button'; pick.setAttribute('role', 'tab');
        if (page || terminal) ui(pick, 'title', title);
        pick.setAttribute('aria-selected', String(selected)); pick.tabIndex = selected ? 0 : -1;
        pick.addEventListener('click', () => {
          if (!page || active !== key || !rightOpen) activateKey(key);
          if (page) void browserTabs?.selectTab(page.id);
        });
        const remove = iconButton('i-x', id ? 'Close terminal' : 'Close tab');
        remove.hidden = surfaceRef(key)?.closable === false;
        const focusTab = () => (tabs.querySelector<HTMLButtonElement>('[aria-selected="true"]')
          ?? (bar.hidden ? launch.querySelector<HTMLButtonElement>('button:not(:disabled)') ?? rightToggle : plus)).focus();
        const removeSurface = () => {
          if (id) { rightTerminal?.closeTab(id); if (active === key) rightTerminal?.hide(); }
          else view?.hide();
          opened = opened.filter(entry => entry !== key);
          if (active === key) {
            active = null;
            const previous = [...opened].reverse().find(available);
            if (previous) activateKey(previous);
          }
          paint(); persistLayout();
          focusTab();
        };
        remove.addEventListener('click', () => {
          if (!page) { removeSurface(); return; }
          void browserTabs?.closeTab(page.id).then(next => {
            if (!next) return;
            if (!next.tabs.length) removeSurface();
            else if (active === key && rightOpen) focusTab();
          });
        });
        tab.append(pick, remove); tabs.append(tab);
      }
      if (focusedKey) {
        const replacement = [...tabs.children].find(node => (node as HTMLElement).dataset.tabKey === focusedKey);
        (replacement?.querySelector<HTMLButtonElement>(focusedClose ? '.btn:last-child' : '[role=tab]'))?.focus();
      }
    }
    if (selectedKey !== visibleSelection) {
      visibleSelection = selectedKey;
      tabs.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    }
    refreshControls();
  };
  // Every change of the dock's track goes through one move, so open, close, expand and
  // restore share the drawer motion and interruptions continue from the current frame.
  const layout = (change: () => void, settled?: () => void): void =>
    moveWorkDock(host, right, () => { change(); right.hidden = !rightOpen; }, settled);
  const setRightOpen = (value: boolean): void => {
    if (rightOpen === value) { paint(); return; }
    // The outgoing tool stays mounted while the drawer leaves, then retires as before.
    const leaving = value ? null : active;
    layout(() => {
      rightOpen = value; host.classList.toggle('has-work-dock', value);
      if (!value) { expanded = false; host.classList.remove('is-work-dock-expanded'); add.open = false; }
    }, () => { if (leaving && !rightOpen && active === leaving) hideView(leaving); });
    paint();
    if (value && active) showView(active);
    persistLayout();
  };
  const setBottomOpen = (value: boolean, createIfEmpty = true): void => {
    if (bottomOpen === value) return;
    // The bottom dock rises as a drawer; its terminal is hidden once the drawer has left.
    moveWorkDock(app, bottom, () => {
      bottomOpen = value; app.classList.toggle('has-bottom-dock', value); bottom.hidden = !value;
    }, () => { if (!value && !bottomOpen) bottomTerminal?.hide(); }, 'y');
    paint();
    if (value) bottomTerminal?.show(bottomBody, createIfEmpty);
  };
  const activateKey = (key: DockTab): void => {
    if (!available(key)) return;
    if (restoreApplied) layoutChangedSinceRestore = true;
    if (active && active !== key) hideView(active);
    if (!opened.includes(key)) opened.push(key);
    active = key;
    if (!rightOpen) layout(() => { rightOpen = true; host.classList.add('has-work-dock'); });
    paint();
    showView(key);
    persistLayout();
  };
  const newRightTerminal = (): void => {
    if (!rightTerminal?.canCreate()) return;
    const id = rightTerminal.newTab(); if (!id) return;
    activateKey(terminalKey(id));
  };
  const activate = (kind: DockView): void => {
    if (kind === 'terminal') {
      const previous = [...opened].reverse().find(key => terminalId(key) !== null);
      if (previous) activateKey(previous); else newRightTerminal();
    } else activateKey(kind);
  };
  const adoptSurface = (id: string): void => {
    if (active && active !== id) hideView(active);
    if (!opened.includes(id)) opened.push(id);
    active = id;
    if (!rightOpen) layout(() => { rightOpen = true; host.classList.add('has-work-dock'); });
    paint(); persistLayout();
  };
  const adopt = (kind: AdoptableView): void => adoptSurface(kind);
  const removeAction = (id: string): void => {
    const current = launchers.get(id);
    if (!current) return;
    current.menu.remove(); current.quick.remove(); launchers.delete(id);
  };
  const addAction = (id: string, label: string, glyph: string, shortcut?: number, menuAction?: { label: string; run: () => void }): void => {
    removeAction(id);
    const item = el('button', 'btn work-dock-menu-item', () => t(menuAction?.label ?? label)) as HTMLButtonElement;
    item.type = 'button'; item.dataset.surfaceId = id; item.dataset.view = id; item.prepend(icon(glyph));
    item.addEventListener('click', () => {
      add.open = false;
      if (menuAction) menuAction.run();
      else if (id === 'terminal') newRightTerminal(); else activateKey(id);
    }); menu.append(item);
    const quick = el('button', 'btn work-dock-quick') as HTMLButtonElement;
    quick.type = 'button'; quick.dataset.surfaceId = id; quick.dataset.view = id;
    quick.append(icon(glyph), el('span', '', () => t(label)));
    if (shortcut) quick.append(el('kbd', '', `Ctrl+Shift+${shortcut}`));
    quick.addEventListener('click', () => id === 'terminal' ? activate('terminal') : activateKey(id)); launch.append(quick);
    launchers.set(id, { menu: item, quick });
    refreshControls();
  };
  const registerSurface = (ref: WorkbenchSurfaceRef, show: (mount: HTMLElement) => void, hide: () => void,
    available: () => boolean, unavailableTitle?: () => string,
    options: { launcher?: boolean; shortcut?: number; menuAction?: { label: string; run: () => void } } = {}): void => {
    if (!ref.id || ref.id.startsWith('terminal:')) throw new Error('Workbench surface id is reserved or empty');
    const existing = views.get(ref.id);
    views.set(ref.id, { ref, label: ref.title, glyph: ref.icon, show, hide, available, unavailableTitle });
    if (options.launcher) addAction(ref.id, ref.title, ref.icon, options.shortcut, options.menuAction);
    else if (existing) removeAction(ref.id);
    if (!existing && restoreApplied && !layoutChangedSinceRestore && restoredLayout?.opened.includes(ref.id) && available()) {
      const desired = restoredLayout.opened.indexOf(ref.id);
      const before = opened.findIndex(id => restoredLayout.opened.indexOf(id) > desired);
      if (!opened.includes(ref.id)) opened.splice(before < 0 ? opened.length : before, 0, ref.id);
      if (restoredLayout.active === ref.id) {
        active = ref.id;
        if (restoredLayout.rightOpen) {
          rightOpen = true; right.hidden = false; host.classList.add('has-work-dock');
          expanded = restoredLayout.expanded; host.classList.toggle('is-work-dock-expanded', expanded);
        }
      }
    }
    paint();
    if (!existing && active === ref.id && rightOpen) showView(ref.id);
  };
  const unregisterSurface = (id: string): boolean => {
    const current = views.get(id);
    if (!current) return false;
    const wasActive = active === id;
    if (wasActive) current.hide();
    views.delete(id); removeAction(id); opened = opened.filter(entry => entry !== id);
    if (wasActive) active = [...opened].reverse().find(available) ?? null;
    paint();
    if (wasActive && rightOpen && active) showView(active);
    persistLayout();
    return true;
  };
  const register = (kind: AdoptableView, label: string, glyph: string,
    show: (mount: HTMLElement) => void, hide: () => void, available: () => boolean): void => {
    registerSurface({ id: kind, kind, title: label, icon: glyph, closable: true }, show, hide, available,
      () => kind === 'agents' ? t('Open a chat to see its sub-agents') : t('Open a project to use Files and Review'),
      { launcher: true, shortcut: BUILTIN_SHORTCUTS[kind] });
  };
  const registerTerminal = (right: TerminalView, bottom: BottomTerminalView): void => {
    rightTerminal = right; bottomTerminal = bottom;
    addAction('terminal', 'Terminal', 'i-terminal', BUILTIN_SHORTCUTS.terminal); paint();
  };
  const registerBrowserTabs = (panel: BrowserTabs): void => { browserTabs = panel; paint(); };
  const restore = (): void => {
    restoreApplied = true;
    if (!restoredLayout) return;
    opened = restoredLayout.opened.filter(available);
    active = restoredLayout.active && opened.includes(restoredLayout.active) && available(restoredLayout.active)
      ? restoredLayout.active : [...opened].reverse().find(available) ?? null;
    rightOpen = restoredLayout.rightOpen && active !== null;
    expanded = restoredLayout.expanded && rightOpen;
    right.hidden = !rightOpen;
    host.classList.toggle('has-work-dock', rightOpen);
    host.classList.toggle('is-work-dock-expanded', expanded);
    paint();
    if (rightOpen && active) showView(active);
  };

  rightToggle.addEventListener('click', () => setRightOpen(!rightOpen));
  bottomToggle.addEventListener('click', () => setBottomOpen(!bottomOpen));
  expandToggle.addEventListener('click', () => {
    if (!rightOpen) return;
    layout(() => { expanded = !expanded; host.classList.toggle('is-work-dock-expanded', expanded); });
    paint(); persistLayout();
  });
  add.addEventListener('keydown', event => {
    if (event.key === 'Escape') { add.open = false; plus.focus(); return; }
    if (!add.open || !['ArrowDown', 'ArrowUp'].includes(event.key)) return;
    const items = [...menu.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
    if (!items.length) return;
    event.preventDefault();
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    items[(index + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]!.focus();
  });
  document.addEventListener('click', event => { if (add.open && !add.contains(event.target as Node)) add.open = false; });
  const moveTab = (key: DockTab, index: number): void => {
    if (restoreApplied) layoutChangedSinceRestore = true;
    const from = opened.indexOf(key); if (from < 0) return;
    opened.splice(from, 1); opened.splice(Math.max(0, Math.min(opened.length, index)), 0, key); paint(); persistLayout();
  };
  enableTabReorder(tabs, { item: '.work-dock-tab', key: node => node.dataset.tabKey, move: (tabKey, index) => {
    const items = [...tabs.children] as HTMLElement[];
    const key = items.find(node => node.dataset.tabKey === tabKey)?.dataset.key;
    const target = items[index]?.dataset.key;
    if (key && target && key !== target) moveTab(key, opened.indexOf(target));
  } });
  tabs.addEventListener('keydown', event => {
    const step = reorderKey(event);
    if (step && active && opened.length > 1) {
      event.preventDefault(); event.stopPropagation();
      moveTab(active, opened.indexOf(active) + step);
      tabs.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus();
      return;
    }
    const buttons = [...tabs.querySelectorAll<HTMLButtonElement>('[role=tab]')];
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key) || !buttons.length) return;
    event.preventDefault();
    const focused = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const index = focused >= 0 ? focused : Math.max(0, buttons.findIndex(button => button.getAttribute('aria-selected') === 'true'));
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
      : (index + (event.key === 'ArrowRight' ? 1 : buttons.length - 1)) % buttons.length;
    buttons[next]!.focus(); buttons[next]!.click();
  });
  document.addEventListener('keydown', event => {
    if (!event.ctrlKey || event.altKey || event.metaKey) return;
    if (!event.shiftKey && event.key === '`') { event.preventDefault(); setBottomOpen(!bottomOpen); return; }
    // With Shift held, `key` is the shifted character (!, ", § … by layout), never the digit;
    // `code` names the physical key.
    const digit = /^Digit([1-4])$/.exec(event.code)?.[1];
    if (!event.shiftKey || !digit) return;
    event.preventDefault(); activate((['review', 'terminal', 'files', 'agents'] as DockView[])[Number(digit) - 1]!);
  });
  paint();
  return { body, bottomBody, rightToggle, bottomToggle, register, registerSurface, unregisterSurface, registerTerminal, registerBrowserTabs, activate,
    activateSurface: activateKey, adopt, adoptSurface, restore, surfaceRef,
    setOpen: setRightOpen, setBottomOpen, toggleBottomTerminal: () => setBottomOpen(!bottomOpen), sync: paint };
}
