import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { workbenchAddress, workbenchContextText, type WorkbenchBrowserContext, type WorkbenchBrowserPreview } from '../shared/workbench-browser.js';
import { request } from './api.js';

export function RemoteWorkbench({ sessionId, initialUrl, close, addContext }: {
  sessionId: string; initialUrl?: string; close(): void; addContext(text: string): void;
}) {
  const route = `workbench/${encodeURIComponent(sessionId)}`;
  const [preview, setPreview] = useState<WorkbenchBrowserPreview | null>(null);
  const [address, setAddress] = useState(initialUrl ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const addressEditing = useRef(false);
  const current = useRef<AbortSignal | null>(null);
  const active = preview?.tabs.find(tab => tab.id === preview.activeId);

  useEffect(() => {
    const controller = new AbortController(); current.current = controller.signal;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const result = await request<WorkbenchBrowserPreview>(route, undefined, controller.signal);
        if (!controller.signal.aborted) {
          setPreview(result);
          if (!addressEditing.current) setAddress(result.tabs.find(tab => tab.id === result.activeId)?.url ?? '');
        }
      } catch (cause) { if (!controller.signal.aborted) setError((cause as Error).message); }
      if (!controller.signal.aborted) timer = setTimeout(poll, 1200);
    };
    if (initialUrl) {
      void request(route, { action: 'open', url: initialUrl }, controller.signal)
        .catch(cause => { if (!controller.signal.aborted) setError((cause as Error).message); }).finally(() => {
          if (!controller.signal.aborted) void poll();
        });
    } else void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [route, initialUrl]);

  async function post(body: object, includeContext = false): Promise<void> {
    const signal = current.current;
    if (!signal || signal.aborted || busy) return;
    setBusy(true); setError('');
    try {
      const result = await request<WorkbenchBrowserContext>(route, body, signal);
      if (includeContext && !signal.aborted) { addContext(`${workbenchContextText(result)}\n\nPage feedback:\n`); close(); }
    } catch (cause) { if (!signal.aborted) setError((cause as Error).message); }
    finally { if (!signal.aborted) setBusy(false); }
  }
  const navigate = (event: FormEvent) => { event.preventDefault(); if (address.trim()) void post({ action: 'open', url: workbenchAddress(address) }); };

  return createPortal(<aside className="remote-deliverable remote-workbench" role="dialog" aria-label="Workbench browser"
    onKeyDown={event => { if (event.key === 'Escape') close(); }}>
    <header><strong>Workbench browser</strong><button type="button" onClick={close}>Close browser</button></header>
    <form onSubmit={navigate}>
      <input type="text" aria-label="Search or enter address" spellCheck={false} value={address} placeholder="Search or enter address"
        onChange={event => setAddress(event.target.value)} onFocus={() => { addressEditing.current = true; }} onBlur={() => { addressEditing.current = false; }} />
      <button type="submit" disabled={busy || !address.trim()}>Open</button>
    </form>
    {preview && preview.tabs.length > 1 && <select aria-label="Browser tab" value={preview.activeId ?? ''} disabled={busy}
      onChange={event => { void post({ action: 'select', tabId: Number(event.target.value) }); }}>
      {preview.tabs.map(tab => <option key={tab.id} value={tab.id}>{tab.title}</option>)}
    </select>}
    {active && <button type="button" disabled={busy || active.loading || !!active.previewConflict || !/^(?:https?|file):/.test(active.url)}
      onClick={() => { void post({ action: 'context', tabId: active.id }, true); }}>Comment on page</button>}
    {error && <p role="status">{error}</p>}
    {preview?.image ? <img src={preview.image.src} alt={active?.title ?? 'Workbench page'} /> :
      <p role="status">{active?.loading ? 'Loading page…' : active?.previewConflict ? 'Another chat owns this preview port.' : active ? 'Waiting for a page preview…' : 'Open a page to view it here.'}</p>}
  </aside>, document.body);
}
