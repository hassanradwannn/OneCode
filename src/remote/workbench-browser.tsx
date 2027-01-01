import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { workbenchContextText, type WorkbenchBrowserContext, type WorkbenchBrowserPreview,
  type WorkbenchBrowserState, type WorkbenchBrowserTab } from '../shared/workbench-browser.js';
import { request } from './api.js';
import { Icon } from './composer-controls.js';

type BrowserAction =
  | { action: 'open'; url: string }
  | { action: 'new' }
  | { action: 'select' | 'close' | 'context'; tabId: number }
  | { action: 'history'; tabId: number; command: 'back' | 'forward' | 'reload' | 'stop' };

const tabTitle = (tab: WorkbenchBrowserTab) => tab.title || (tab.url === 'about:blank' ? '' : tab.url) || 'New tab';

export function RemoteWorkbench({ sessionId, initialUrl, close, addContext }: {
  sessionId: string; initialUrl?: string; close(): void; addContext(text: string): void;
}) {
  const route = `workbench/${encodeURIComponent(sessionId)}`;
  const [preview, setPreview] = useState<WorkbenchBrowserPreview | null>(null);
  const [address, setAddress] = useState(initialUrl ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const addressInput = useRef<HTMLInputElement>(null);
  const tabStrip = useRef<HTMLDivElement>(null);
  const addressEditing = useRef(false);
  const selectedTab = useRef<number | null>(null);
  const current = useRef<AbortSignal | null>(null);
  const pending = useRef<AbortSignal | null>(null);
  const revision = useRef(0);
  const active = preview?.tabs.find(tab => tab.id === preview.activeId);
  useEffect(() => {
    tabStrip.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [active?.id]);

  const applyPreview = useCallback((value: WorkbenchBrowserPreview) => {
    const tab = value.tabs.find(tab => tab.id === value.activeId);
    if (!addressEditing.current || selectedTab.current !== value.activeId)
      setAddress(tab?.url === 'about:blank' ? '' : tab?.url ?? '');
    selectedTab.current = value.activeId;
    setPreview(value);
  }, []);

  useEffect(() => {
    const controller = new AbortController(); current.current = controller.signal;
    setBusy(!!initialUrl);
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      if (pending.current === controller.signal) {
        timer = setTimeout(poll, 1200);
        return;
      }
      const snapshot = revision.current;
      try {
        const result = await request<WorkbenchBrowserPreview>(route, undefined, controller.signal);
        if (!controller.signal.aborted && snapshot === revision.current && pending.current !== controller.signal) applyPreview(result);
      } catch (cause) { if (!controller.signal.aborted) setError((cause as Error).message); }
      if (!controller.signal.aborted) timer = setTimeout(poll, 1200);
    };
    if (initialUrl) {
      void request(route, { action: 'open', url: initialUrl }, controller.signal)
        .catch(cause => { if (!controller.signal.aborted) setError((cause as Error).message); }).finally(() => {
          if (!controller.signal.aborted) { setBusy(false); void poll(); }
        });
    } else void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [route, initialUrl, applyPreview]);

  async function post(body: BrowserAction): Promise<void> {
    const signal = current.current;
    if (!signal || signal.aborted || busy || pending.current === signal) return;
    pending.current = signal; revision.current++;
    setBusy(true); setError('');
    try {
      const result = await request<WorkbenchBrowserState | WorkbenchBrowserContext>(route, body, signal);
      if (signal.aborted) return;
      if ('tabs' in result) {
        applyPreview({ ...result, image: null });
        if (body.action === 'new') addressInput.current?.focus();
      } else if (body.action === 'context') {
        addContext(`${workbenchContextText(result)}\n\nPage feedback:\n`); close();
      }
    } catch (cause) { if (!signal.aborted) setError((cause as Error).message); }
    finally {
      if (pending.current === signal) pending.current = null;
      if (!signal.aborted) setBusy(false);
    }
  }
  const navigate = (event: FormEvent) => {
    event.preventDefault();
    const url = address.trim();
    if (!url || busy) return;
    addressEditing.current = false;
    addressInput.current?.blur();
    void post({ action: 'open', url });
  };
  const history = (command: 'back' | 'forward' | 'reload' | 'stop') => {
    if (active) void post({ action: 'history', command, tabId: active.id });
  };
  const tabKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role=tab]')];
    if (busy || !buttons.length || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const index = buttons.indexOf(event.target as HTMLButtonElement);
    if (index < 0) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
      : (buttons.length + index + (event.key === 'ArrowRight' ? 1 : -1)) % buttons.length;
    buttons[next]?.focus();
    buttons[next]?.click();
  };
  const image = preview?.image?.tabId === active?.id ? preview?.image : null;

  return createPortal(<aside className="remote-deliverable remote-workbench" role="dialog" aria-label="Workbench browser"
    onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); close(); } }}>
    <header className="remote-browser-header">
      <div ref={tabStrip} className="remote-browser-tabs" role="tablist" aria-label="Browser tabs" onKeyDown={tabKeys}>
        {preview?.tabs.map(tab => <div className="remote-browser-tab" key={tab.id} data-active={tab.id === active?.id}>
          <button type="button" role="tab" aria-selected={tab.id === active?.id} tabIndex={tab.id === active?.id ? 0 : -1}
            title={tabTitle(tab)} disabled={busy} onClick={() => { if (tab.id !== active?.id) void post({ action: 'select', tabId: tab.id }); }}>
            {tabTitle(tab)}
          </button>
          <button type="button" className="remote-overlay-icon" aria-label={`Close ${tabTitle(tab)}`} title="Close tab" disabled={busy}
            onClick={() => { void post({ action: 'close', tabId: tab.id }); }}><Icon name="close" /></button>
        </div>)}
      </div>
      {active && <button type="button" className="remote-overlay-icon" aria-label="Comment on page" title="Comment on page"
        disabled={busy || active.loading || active.contextReady === false || !!active.previewConflict || !!active.loadError || !/^(?:https?|file):/.test(active.url)}
        onClick={() => { void post({ action: 'context', tabId: active.id }); }}><Icon name="link" /></button>}
      <button type="button" className="remote-overlay-icon" aria-label="New browser tab" title="New browser tab" disabled={busy}
        onClick={() => { void post({ action: 'new' }); }}><Icon name="plus" /></button>
      <button type="button" className="remote-overlay-icon" aria-label="Close browser" title="Close browser" onClick={close}><Icon name="close" /></button>
    </header>
    <form className="remote-browser-toolbar" onSubmit={navigate}>
      <button type="button" className="remote-overlay-icon" aria-label="Back" title="Back" disabled={busy || !active?.canGoBack}
        onClick={() => history('back')}><Icon name="back" /></button>
      <button type="button" className="remote-overlay-icon" aria-label="Forward" title="Forward" disabled={busy || !active?.canGoForward}
        onClick={() => history('forward')}><Icon name="forward" /></button>
      <button type="button" className="remote-overlay-icon" aria-label={active?.loading ? 'Stop loading' : active?.loadError ? 'Retry loading page' : 'Reload'}
        title={active?.loading ? 'Stop loading' : active?.loadError ? 'Retry loading page' : 'Reload'} disabled={busy || !active}
        onClick={() => history(active?.loading ? 'stop' : 'reload')}><Icon name={active?.loading ? 'stop' : 'refresh'} /></button>
      <input ref={addressInput} type="text" aria-label="Search or enter address" spellCheck={false} autoCapitalize="off"
        enterKeyHint="go" autoComplete="off" value={address} placeholder="Search or enter address"
        onChange={event => setAddress(event.target.value)} onFocus={() => { addressEditing.current = true; }}
        onBlur={() => { addressEditing.current = false; }} />
      <button className="remote-browser-go" type="submit" disabled={busy || !address.trim()}>Go</button>
    </form>
    <div className="remote-browser-page">
      {error && <p role="status">{error}</p>}
      {active?.previewConflict ? <p role="status">Another chat owns this preview port.</p> : active?.loadError ?
        <p role="status">Could not load the page ({active.loadError}).</p> : image ?
          <img src={image.src} alt={active?.title || 'Workbench page'} /> :
          <p role="status">{active?.loading ? 'Loading page…' :
            active && active.url !== 'about:blank' ? 'Waiting for a page preview…' : 'Enter an address to open a page.'}</p>}
    </div>
  </aside>, document.body);
}
