import { t, ui } from './i18n.js';

const STORAGE_KEY = 'chat-on-steroids.work-panel-width';
const MIN_WIDTH = 280;
const MIN_MAIN_WIDTH = 360;
const WIDTH_PROPERTY = '--work-panel-width';
export const WORK_PANEL_RESIZE_EVENT = 'onecode-work-panel-resize';

function hostWidth(host: HTMLElement): number {
  return host.getBoundingClientRect().width || host.clientWidth || host.ownerDocument.defaultView?.innerWidth || 0;
}

/** The right dock shares one preferred width across its tabs. */
export function attachWorkPanelResize(host: HTMLElement, pane: HTMLElement): HTMLElement {
  const view = host.ownerDocument.defaultView;
  let preferred: number | null = null;
  try {
    const saved = Number.parseFloat(host.style.getPropertyValue(WIDTH_PROPERTY) || view?.localStorage.getItem(STORAGE_KEY) || '');
    if (Number.isFinite(saved) && saved >= MIN_WIDTH) preferred = saved;
  } catch { /* Layout storage is optional. */ }

  const handle = host.ownerDocument.createElement('div');
  handle.className = 'work-panel-resize';
  handle.tabIndex = 0;
  handle.setAttribute('role', 'separator');
  handle.setAttribute('aria-orientation', 'vertical');
  if (pane.id) handle.setAttribute('aria-controls', pane.id);
  ui(handle, 'aria-label', () => t('Resize work panel'));
  ui(handle, 'title', () => t('Resize work panel'));
  pane.prepend(handle);

  const maximum = () => Math.max(MIN_WIDTH, Math.floor(hostWidth(host) - MIN_MAIN_WIDTH));
  const clamp = (width: number) => Math.round(Math.max(MIN_WIDTH, Math.min(maximum(), width)));
  const currentWidth = () => clamp(preferred ?? hostWidth(host) * 0.42);
  function paint(): void {
    const width = currentWidth();
    const cssWidth = `${width}px`;
    if (host.style.getPropertyValue(WIDTH_PROPERTY) !== cssWidth) host.style.setProperty(WIDTH_PROPERTY, cssWidth);
    handle.setAttribute('aria-valuemin', String(MIN_WIDTH));
    handle.setAttribute('aria-valuemax', String(maximum()));
    handle.setAttribute('aria-valuenow', String(width));
  }
  function save(): void {
    try {
      if (preferred === null) view?.localStorage.removeItem(STORAGE_KEY);
      else view?.localStorage.setItem(STORAGE_KEY, String(preferred));
    } catch { /* Keep the preferred width for this window. */ }
  }
  function resize(width: number): void {
    preferred = clamp(width);
    paint();
  }

  let drag: { id: number; x: number; width: number } | null = null;
  function markDrag(active: boolean): void {
    host.classList.toggle('is-resizing-work-panel', active);
    const EventType = view?.Event ?? Event;
    host.dispatchEvent(new EventType(WORK_PANEL_RESIZE_EVENT, { bubbles: true }));
  }
  handle.addEventListener('pointerdown', event => {
    if (event.button !== 0 || drag) return;
    drag = { id: event.pointerId, x: event.clientX, width: currentWidth() };
    try { handle.setPointerCapture(event.pointerId); } catch { /* Window listeners also track the drag. */ }
    markDrag(true);
    handle.focus({ preventScroll: true });
    event.preventDefault();
  });
  view?.addEventListener('pointermove', event => {
    if (drag?.id === event.pointerId) resize(drag.width + drag.x - event.clientX);
  }, true);
  const finish = (id: number): void => {
    if (drag?.id !== id) return;
    drag = null;
    markDrag(false);
    if (handle.hasPointerCapture(id)) handle.releasePointerCapture(id);
    save();
  };
  view?.addEventListener('pointerup', pointer => finish(pointer.pointerId), true);
  view?.addEventListener('pointercancel', pointer => finish(pointer.pointerId), true);
  view?.addEventListener('blur', () => { if (drag) finish(drag.id); });

  handle.addEventListener('dblclick', () => {
    preferred = null;
    paint();
    save();
  });
  handle.addEventListener('keydown', event => {
    const width = currentWidth();
    if (event.key === 'ArrowLeft') resize(width + 10);
    else if (event.key === 'ArrowRight') resize(width - 10);
    else if (event.key === 'Home') resize(MIN_WIDTH);
    else if (event.key === 'End') resize(maximum());
    else return;
    event.preventDefault();
    save();
  });
  // A smaller window or a wider sidebar clamps the live layout without replacing its preference.
  if (typeof ResizeObserver === 'function') new ResizeObserver(paint).observe(host);
  else view?.addEventListener('resize', paint);
  paint();
  return handle;
}
