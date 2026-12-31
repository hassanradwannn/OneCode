import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Marked } from 'marked';
import type { ControlApiEvent } from '../shared/control-api.js';
import type { AgentPlan } from '../shared/agent-plan.js';
import { chronological } from '../shared/chronology.js';
import { usageLimitResetText, usageLimitTitle } from '../shared/provider-usage-limit.js';
import { hasChatErrorEvidence } from '../shared/chat-error.js';
import { hasProviderDirective, resolvedCapture, withoutProviderDirectives } from '../shared/content-reference.js';
import { formatMessageContent, MESSAGE_TAGS, MESSAGE_DROP_TAGS, MAX_MESSAGE_MARKUP } from '../renderer/message-format.js';
import { sanitizeHtmlTree } from '../renderer/sanitize-html.js';
import { nativeMessageMarkup, stageNativeMessageContent } from '../renderer/native-message-content.js';
import { providerReferenceMarkup } from '../renderer/provider-references.js';
import { writingBlock, writingPanels, type WritingSlot } from '../renderer/writing-block.js';
import { nativeArtifactBindings, hiddenNativePresentations } from '../renderer/native-artifact-slots.js';
import { chatProviderForStoredConversation, chatProviderConversationUrl, isBrowserChatProvider, isChatProviderConversationId } from '../shared/chat-provider.js';
import { captureRenderedMath, drawMath, mathExtensions, separateDisplayMath, type MathSlots } from '../renderer/math.js';
import { renderAgentPlan } from '../renderer/agent-plan.js';
import { RichPresentation } from './presentation.js';
import { Icon } from './composer-controls.js';
import { authoredUrlSegments, safeExternalLink, safeProviderFileLink } from '../shared/external-link.js';
import { MAX_INPUT_IMAGES } from '../shared/input.js';
import { downloadWorkspaceArchive, request } from './api.js';
import { isWorkspaceArchive, workspaceDeliverableHref, workspaceDeliverableLinks, workspaceLinkPath, workspaceReadDocumentPaths,
  type WorkspaceDeliverables, type WorkspaceDocument } from '../shared/workspace-link.js';
import { summarizeTurnChanges, type RecordedChangeCall, type TurnFileChange } from '../shared/turn-changes.js';
import type { ToolEditReview } from '../shared/session.js';
import { renderTurnChangeSummary, renderTurnReview, renderWorkspaceDeliverables, renderWorkspaceDocument, restoreProviderFileLinks, restoreWorkspaceLinks, type DeliverableLabel } from '../renderer/workspace-deliverables.js';
import '../renderer/workspace-deliverables.css';

const label: DeliverableLabel = (message, args) => message.replace(/\{(\d+)\}/g, (whole, index) => String(args?.[Number(index)] ?? whole));

async function copyText(value: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(value); return true; } catch { return false; }
}
export function AuthoredText({ text }: { text: string }) {
  return <>{authoredUrlSegments(text).map((segment, index) => segment.href
    ? <a key={index} href={segment.href} target="_blank" rel="noopener noreferrer">{segment.text}</a>
    : segment.text)}</>;
}
function UserImage({ sessionId, assetId, index, onOpen }: { sessionId: string; assetId: string; index: number; onOpen: (src: string) => void }) {
  const [src, setSrc] = useState<string | null>(null), [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    setSrc(null); setFailed(false);
    void request<string | null>(`sessions/${sessionId}/images/${encodeURIComponent(assetId)}`)
      .then(value => { if (alive) { if (value) setSrc(value); else setFailed(true); } })
      .catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [sessionId, assetId]);
  if (failed) return <span className="user-image-unavailable" role="status">Image unavailable</span>;
  if (!src) return <span className="user-image-loading" role="status">Image preview is loading</span>;
  return <button type="button" className="user-image-thumb" aria-label={`Preview image ${index + 1}`} onClick={() => onOpen(src)}><img src={src} alt="User attachment" /></button>;
}
function UserImages({ sessionId, event }: { sessionId: string; event: ControlApiEvent }) {
  const [preview, setPreview] = useState<{ src: string; index: number } | null>(null);
  const assets = (event.assets ?? []).slice(0, MAX_INPUT_IMAGES);
  useEffect(() => { setPreview(null); }, [sessionId]);
  useEffect(() => {
    if (!preview) return;
    const close = (keyEvent: KeyboardEvent) => { if (keyEvent.key === 'Escape') setPreview(null); };
    document.addEventListener('keydown', close);
    return () => document.removeEventListener('keydown', close);
  }, [preview]);
  if (!assets.length && !(event.images && event.images > 0)) return null;
  if (!assets.length) return <div className="user-images"><span className="user-image-unavailable" role="status">Image unavailable</span></div>;
  return <div className="user-images">{assets.map((asset, index) => <UserImage key={asset.id} sessionId={sessionId} assetId={asset.id} index={index} onOpen={src => setPreview({ src, index })} />)}{preview && <div className="attachment-preview-backdrop" role="presentation" onClick={() => setPreview(null)}><section className="attachment-preview" role="dialog" aria-modal="true" aria-label={`Preview image ${preview.index + 1}`} onClick={event => event.stopPropagation()}><header><strong>{`Image ${preview.index + 1}`}</strong><button type="button" aria-label="Close image preview" onClick={() => setPreview(null)} autoFocus>×</button></header><img src={preview.src} alt="User attachment" /></section></div>}</div>;
}
export function Markdown({ text, sessionId, messageId, nativeMarkup, referenceMarkup, references, originalUrl, inlineEvents, openRequestId, ended, openWorkspace }: { text: string; sessionId?: string | null;
  messageId?: string; nativeMarkup?: ControlApiEvent['nativeMarkup']; originalUrl?: string;
  referenceMarkup?: ControlApiEvent['referenceMarkup']; references?: ControlApiEvent['references'];
  inlineEvents?: ControlApiEvent[]; openRequestId?: string | null; ended?: boolean;
  openWorkspace?: (messageId: string, href: string) => void }) {
  const host = useRef<HTMLDivElement>(null);
  const retainedMounts = useRef(new Map<string, HTMLElement>());
  const [mounts, setMounts] = useState<Array<{ host: HTMLElement; event: ControlApiEvent }>>([]);
  const inlineKey = JSON.stringify(inlineEvents?.map(row => [row.presentation, row.position]));
  useEffect(() => {
    const box = host.current; if (!box) return;
    const abort = new AbortController();
    const raw = text.slice(0, MAX_MESSAGE_MARKUP);
    const directive = hasProviderDirective(raw);
    const source = directive ? withoutProviderDirectives(raw) : raw;
    const capture = nativeMarkup?.capture ?? referenceMarkup;
    const math: MathSlots = { formulas: [] }, writing: WritingSlot[] = [];
    const providerReferences = providerReferenceMarkup(source, capture, references, label);
    const parser = new Marked({ gfm: true, extensions: [writingBlock(writing), ...mathExtensions(math), ...providerReferences.extensions] });
    const template = document.createElement('template');
    const native = nativeMessageMarkup(nativeMarkup?.capture, nativeMarkup?.messageId);
    const bindings = nativeArtifactBindings(nativeMarkup?.capture, nativeMarkup?.messageId,
      (inlineEvents ?? []).flatMap(row => row.presentation ? [row.presentation] : []));
    const nextMounts: Array<{ host: HTMLElement; event: ControlApiEvent }> = [];
    const rendered = native ?? (directive && resolvedCapture(referenceMarkup) ? referenceMarkup.text : null);
    template.innerHTML = rendered ?? parser.parse(separateDisplayMath(source), { async: false });
    if (rendered !== null) captureRenderedMath(template.content, math);
    const mountNative = stageNativeMessageContent(template.content, {
      key: JSON.stringify([sessionId, messageId]),
      copy: copyText,
      writingSource: source,
      artifact: surface => {
        const presentation = bindings.get(surface);
        const event = presentation && inlineEvents?.find(row => row.presentation?.id === presentation.id);
        if (!event) return null;
        const mount = document.createElement('div'); nextMounts.push({ host: mount, event }); return mount;
      },
      ...(sessionId && messageId ? { loadImage: async (url: string) =>
        (await request<{ image: string | null }>('reply-image', { sessionId, messageId, url }, abort.signal)).image } : {}),
      ...(originalUrl ? { openOriginal: () => { window.open(originalUrl, '_blank', 'noopener,noreferrer'); } } : {})
    }, native !== null);
    const languages = new WeakMap<Element, string>();
    for (const code of template.content.querySelectorAll('pre > code')) {
      const language = code.className.match(/(?:^|\s)language-([a-z0-9_+#.-]{1,24})(?=\s|$)/i)?.[1];
      if (language) languages.set(code, language.toLowerCase());
    }
    sanitizeHtmlTree(template.content, { allowedTags: MESSAGE_TAGS, dropTags: MESSAGE_DROP_TAGS, preserveDirection: true,
      safeHref: value => { const href = value.trim(); return href.startsWith('#') || safeExternalLink(href) || safeProviderFileLink(href) ||
        (openWorkspace && messageId && workspaceLinkPath(href)) ? href : null; } });
    mountNative();
    // Replacing the Markdown tree must not also unmount an unchanged portal.
    // Atomic DOM moves preserve the iframe context where supported. Other
    // browsers still reuse the React portal container (but may reload the frame).
    const previous = [...box.childNodes];
    box.append(template.content);
    const nextRetained = new Map<string, HTMLElement>();
    for (const item of nextMounts) {
      const key = JSON.stringify([sessionId, messageId, item.event.presentation?.id]);
      const prior = retainedMounts.current.get(key);
      const parent = item.host.parentElement;
      if (prior && prior.isConnected && parent) {
        if (typeof parent.moveBefore === 'function') parent.moveBefore(prior, item.host);
        else parent.insertBefore(prior, item.host);
        item.host.remove();
        item.host = prior;
      }
      nextRetained.set(key, item.host);
    }
    retainedMounts.current = nextRetained;
    for (const node of previous) if (node.parentNode === box && ![...nextRetained.values()].includes(node as HTMLElement)) node.remove();
    if (openWorkspace && messageId) restoreWorkspaceLinks(box, source);
    if (native && messageId) restoreProviderFileLinks(box, source);
    setMounts(nextMounts);
    formatMessageContent(box, { languages, copy: copyText }); drawMath(box, math);
    writingPanels(box, writing, { label, copy: copyText });
    providerReferences.mount(box, ({ sources }) => {
      const group = document.createElement('span');
      group.append(' (');
      for (const [index, source] of sources.entries()) {
        if (index > 0) group.append(', ');
        const link = document.createElement('a');
        link.href = source.url;
        link.textContent = source.source || new URL(source.url).hostname;
        link.title = source.title;
        group.append(link);
      }
      group.append(')');
      return group;
    });
    let disposed = false;
    for (const link of box.querySelectorAll<HTMLAnchorElement>('a[href]')) {
      const href = link.getAttribute('href')!;
      if (safeExternalLink(href)) { link.target = '_blank'; link.rel = 'noopener noreferrer'; continue; }
      if (workspaceLinkPath(href)) {
        const open = (event: MouseEvent) => {
          event.preventDefault();
          if (!disposed && messageId && (event.type !== 'auxclick' || event.button === 1)) openWorkspace?.(messageId, href);
        };
        link.addEventListener('click', open);
        link.addEventListener('auxclick', open);
        continue;
      }
      if (!safeProviderFileLink(href)) continue;
      // A private sandbox address cannot be navigated by Safari. Resolve only a
      // recorded assistant link and open its actual provider chat on this device.
      link.removeAttribute('href'); link.setAttribute('role', 'link'); link.tabIndex = 0;
      link.title = 'Open this file in its ChatGPT chat';
      const notice = document.createElement('span'); notice.className = 'provider-file-notice'; notice.setAttribute('role', 'status'); link.after(notice);
      notice.textContent = 'Opens in ChatGPT';
      const open = async () => {
        if (!sessionId || !messageId || disposed || link.getAttribute('aria-busy') === 'true') return;
        const popup = window.open('', '_blank'); if (popup) popup.opener = null;
        link.setAttribute('aria-busy', 'true'); notice.textContent = 'Opening the file’s ChatGPT chat…';
        try {
          const result = await request<{ url: string }>('file-links/resolve', { sessionId, messageId, href }, abort.signal);
          if (disposed) { popup?.close(); return; }
          if (!safeExternalLink(result.url) || new URL(result.url).hostname !== 'chatgpt.com') throw new Error('Provider file destination is unavailable.');
          if (popup) { popup.location.href = result.url; notice.textContent = 'Continue in ChatGPT to download this file.'; }
          else { link.href = result.url; link.target = '_blank'; link.rel = 'noopener noreferrer'; notice.textContent = 'Tap again to open the file’s ChatGPT chat.'; }
        } catch (error) { popup?.close(); if (!disposed) notice.textContent = error instanceof Error ? error.message : 'Could not open this file.'; }
        finally { if (!disposed) link.removeAttribute('aria-busy'); }
      };
      link.addEventListener('click', event => { if (link.hasAttribute('href')) return; event.preventDefault(); void open(); });
      link.addEventListener('keydown', event => { if (event.key === 'Enter' && !link.hasAttribute('href')) { event.preventDefault(); void open(); } });
      if (!sessionId || !messageId) { link.setAttribute('aria-disabled', 'true'); notice.textContent = 'This file’s recorded source is unavailable.'; }
    }
    return () => { disposed = true; abort.abort(); };
  }, [text, sessionId, messageId, nativeMarkup?.messageId, nativeMarkup?.capture.text, openWorkspace,
    nativeMarkup?.capture.truncated, referenceMarkup, references, originalUrl, inlineKey]);
  return <><div ref={host} className="msg rich" dir="auto" />{sessionId && mounts.map(item => createPortal(
    <RichPresentation event={item.event} sessionId={sessionId} openRequestId={openRequestId ?? null} ended={ended} />,
    item.host, item.event.presentation?.id))}</>;
}
export function CurrentPlan({ sessionId, plan }: { sessionId: string | null; plan?: AgentPlan | null }) {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => { if (host.current) renderAgentPlan(host.current, sessionId, plan ?? null); }, [sessionId, plan]);
  return <div className="agent-plan" ref={host} hidden aria-label="Current task plan" />;
}
function AnswerActions({ text }: { text: string }) {
  return <div className="answer-actions"><button type="button" title="Copy answer" aria-label="Copy answer" onClick={event => {
    const button = event.currentTarget; void copyText(text).then(ok => { button.title = ok ? 'Copied' : 'Could not copy text'; });
  }}><Icon name="copy" /></button><button type="button" title="Save answer as Markdown" aria-label="Save answer as Markdown" onClick={() => {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
    const link = document.createElement('a'); link.href = url; link.download = 'onecode-answer.md'; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  }}><Icon name="download" /></button></div>;
}
function ToolGroup({ events }: { events: ControlApiEvent[] }) {
  const failed = events.some(event => event.tool?.outcome === 'error' || event.tool?.outcome === 'rejected');
  return <details className={`tool-group${failed ? ' is-error' : ''}`}><summary><Icon name={failed ? 'warning' : 'check-circle'} />
    <span>{events.length === 1 ? events[0]!.tool?.summary.title ?? 'Ran tool' : events.at(-1)!.tool?.summary.title ?? 'Ran tools'}</span>
    {events.length > 1 && <span className="tool-count">{events.length}</span>}<Icon name="chevron" /></summary>
    <div className="tool-group-body">{events.map(event => <details className="tool" key={event.tool?.callId ?? event.position}>
      <summary><span>{event.tool?.summary.title ?? event.tool?.name}</span><small>{event.tool?.durationMs ? `${(event.tool.durationMs / 1000).toFixed(1)}s` : ''}</small></summary>
      {event.tool?.args.text && <div className="tool-output"><strong>Arguments</strong><pre>{event.tool.args.text}</pre></div>}
      <div className="tool-output"><strong>Result</strong><pre>{event.tool?.result.text ?? event.detail ?? ''}</pre></div>
    </details>)}</div>
  </details>;
}
function MountedDeliverable({ node }: { node: HTMLElement }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.append(node);
    return () => { node.remove(); };
  }, [node]);
  return <div ref={ref} className="deliverable-pane" />;
}
function WorkspaceFiles({ sessionId, messageId, open }: { sessionId: string; messageId: string; open: (messageId: string, href: string) => void }) {
  const [deliverables, setDeliverables] = useState<WorkspaceDeliverables | null>(null);
  useEffect(() => {
    const abort = new AbortController();
    setDeliverables(null);
    void request<WorkspaceDeliverables>('workspace-deliverables', { sessionId, messageId }, abort.signal)
      .then(result => { if (!abort.signal.aborted) setDeliverables(result); }).catch(() => undefined);
    return () => abort.abort();
  }, [sessionId, messageId]);
  const node = useMemo(() => deliverables?.files.length
    ? renderWorkspaceDeliverables(deliverables.files, label, href => open(messageId, href)) : null, [deliverables, messageId, open]);
  return node ? <MountedDeliverable node={node} /> : null;
}
export function Transcript({ events, sessionId, conversationId, openRequestId }: { events: ControlApiEvent[]; sessionId: string;
  conversationId?: string | null; openRequestId: string | null }) {
  const [pane, setPane] = useState<{ node: HTMLElement; sessionId: string; title: string } | null>(null);
  const [fileError, setFileError] = useState('');
  const currentSession = useRef(sessionId); currentSession.current = sessionId;
  const generation = useRef(0);
  useEffect(() => { setPane(null); setFileError(''); return () => { generation.current++; }; }, [sessionId]);
  const close = useCallback(() => { generation.current++; setPane(null); }, []);
  const openWorkspace = useCallback((messageId: string, href: string) => {
    const requestId = ++generation.current;
    setFileError('');
    const current = () => generation.current === requestId && currentSession.current === sessionId;
    if (isWorkspaceArchive(href)) {
      void downloadWorkspaceArchive(sessionId, messageId, href).then(bytes => {
        if (!current()) return;
        const url = URL.createObjectURL(bytes);
        const link = document.createElement('a');
        link.href = url; link.download = workspaceLinkPath(href)?.split('/').at(-1) || 'workspace.zip';
        link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
      }).catch(() => { if (current()) setFileError('Could not download this workspace ZIP.'); });
      return;
    }
    void request<WorkspaceDocument>('workspace-document', { sessionId, messageId, href }).then(file => {
      if (!current()) return;
      setPane({ sessionId, title: file.name, node: renderWorkspaceDocument(file, { label, copy: copyText,
        openExternal: url => { window.open(url, '_blank', 'noopener,noreferrer'); } }) });
    }).catch(() => { if (current()) setFileError('Could not open this workspace file.'); });
  }, [sessionId]);
  const provider = chatProviderForStoredConversation(conversationId);
  const originalUrl = provider && isBrowserChatProvider(provider) && isChatProviderConversationId(conversationId, provider)
    ? chatProviderConversationUrl(provider, conversationId) : undefined;
  const ordered = chronological(events.map(event => ({ ...event, origin: event.position })));
  const completed = new Set<string>(), lastFinal = new Map<string, number>(), changeCalls = new Map<string, RecordedChangeCall[]>();
  const documentReads = new Map<string, Set<string>>();
  for (const row of ordered) {
    if (!row.turnId) continue;
    if (row.kind === 'turn_end') {
      if (row.outcome === 'completed') completed.add(row.turnId); else completed.delete(row.turnId);
    } else if (row.kind === 'assistant_message' && row.final) lastFinal.set(row.turnId, row.position);
    else if (row.kind === 'tool_call' && row.tool) {
      if (row.tool.name === 'read' && row.tool.outcome === 'ok') {
        const files = workspaceReadDocumentPaths(row.tool.args, row.tool.result);
        if (files.length) {
          const found = documentReads.get(row.turnId) ?? new Set<string>();
          for (const file of files) found.add(file);
          documentReads.set(row.turnId, found);
        }
      }
      if (row.tool.changes?.length) {
        const list = changeCalls.get(row.turnId) ?? [];
        if (!changeCalls.has(row.turnId)) changeCalls.set(row.turnId, list);
        list.push(row.tool);
      }
    }
  }
  const presentations = ordered.flatMap(row => row.presentation ? [row.presentation] : []);
  const activePresentationTurns = new Set<string>();
  for (const event of ordered) if (event.turnId) {
    if (event.kind === 'turn_start') activePresentationTurns.add(event.turnId);
    else if (event.kind === 'turn_end') activePresentationTurns.delete(event.turnId);
  }
  const inlineIds = new Set(ordered.flatMap(row => row.kind === 'assistant_message'
    ? [...hiddenNativePresentations(row.nativeMarkup?.capture, row.nativeMarkup?.messageId, presentations, row.final === true,
      Boolean(row.turnId && activePresentationTurns.has(row.turnId)))] : []));
  const rows: Array<ControlApiEvent | ControlApiEvent[]> = [];
  for (const event of ordered) {
    if (event.presentation && inlineIds.has(event.presentation.id)) continue;
    if (event.turnId && activePresentationTurns.has(event.turnId) && event.presentation?.provider === 'chatgpt' &&
        /^dil:\d+$/.test(event.presentation.nativeSource?.surface ?? '')) continue;
    if (event.kind === 'chat_error' && !hasChatErrorEvidence(event)) continue;
    if (!event.presentation && !['user_message', 'assistant_message', 'tool_call', 'chat_error', 'native_image', 'native_video', 'progress', 'page_tool'].includes(event.kind)) continue;
    const previous = rows.at(-1);
    if (event.kind === 'tool_call' && !event.presentation) {
      if (Array.isArray(previous) && previous[0]?.turnId === event.turnId) previous.push(event); else rows.push([event]);
    } else rows.push(event);
  }
  return <>{rows.map(row => {
    if (Array.isArray(row)) return <ToolGroup key={`tools:${row[0]!.position}`} events={row} />;
    const rawText = row.message?.text ?? row.detail ?? '';
    const text = row.kind === 'assistant_message' && hasProviderDirective(rawText) ? withoutProviderDirectives(rawText) : rawText;
    const inline = row.kind === 'assistant_message'
      ? nativeArtifactBindings(row.nativeMarkup?.capture, row.nativeMarkup?.messageId, presentations) : new Map();
    const inlineEvents = row.kind === 'assistant_message' ? ordered.filter(event => event.presentation &&
      [...inline.values()].some(item => item.id === event.presentation?.id)) : undefined;
    const answerTurn = row.turnId && completed.has(row.turnId) && lastFinal.get(row.turnId) === row.position ? row.turnId : null;
    const changes = answerTurn ? summarizeTurnChanges(changeCalls.get(answerTurn) ?? []) : [];
    const readDocuments = answerTurn ? documentReads.get(answerTurn) : undefined;
    if (row.kind === 'assistant_message' && !text.trim() && !row.nativeMarkup && !resolvedCapture(row.referenceMarkup)) return null;
    if (row.localModelThinking) return <div key={row.position} className="muted local-model-thinking" style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{text}</div>;
    if (!row.presentation && ['progress', 'page_tool'].includes(row.kind)) return <div className="activity-row" key={row.position}><Icon name="check-circle" /><span>{text || row.label || 'Working'}</span></div>;
    return <article key={row.position} className={row.kind === 'user_message' ? 'human' : row.kind === 'chat_error' ? 'chat-error' : 'message'}>
      {row.presentation || row.kind === 'native_image' || row.kind === 'native_video'
        ? <RichPresentation event={row} sessionId={sessionId} openRequestId={openRequestId} ended={!!row.turnId && events.some(event => event.kind === 'turn_end' && event.turnId === row.turnId)} />
        : row.kind === 'user_message' ? <><UserImages sessionId={sessionId} event={row} /><div className="msg" dir="auto"><AuthoredText text={text} /></div></> : <>
          {row.kind === 'chat_error' && (provider === 'ollama' || provider === 'strata') && row.source === 'app' && row.turnId?.startsWith('api-') && <strong>{provider === 'strata' ? 'Strata' : 'Ollama'} response did not complete</strong>}
          {row.kind === 'chat_error' && row.usageLimit && <><strong>{usageLimitTitle(row.usageLimit)}</strong><p>{usageLimitResetText(row.usageLimit) ? `Reset reported: ${usageLimitResetText(row.usageLimit)}. Retry manually when access is available.` : 'The provider did not report a reset time. Retry manually when access is available.'}</p></>}
          <Markdown text={rawText} sessionId={sessionId} messageId={row.kind === 'assistant_message' ? row.messageId : undefined}
            nativeMarkup={row.nativeMarkup} referenceMarkup={row.referenceMarkup} references={row.references} originalUrl={originalUrl} openRequestId={openRequestId}
            ended={!!row.turnId && events.some(event => event.kind === 'turn_end' && event.turnId === row.turnId)}
            inlineEvents={inlineEvents} openWorkspace={openWorkspace} />
          {row.kind === 'assistant_message' && row.final && row.messageId &&
            (workspaceDeliverableLinks(rawText).size > 0 || changes.some(change => workspaceDeliverableHref(change.path)) || Boolean(readDocuments?.size)) &&
            <WorkspaceFiles key={JSON.stringify([sessionId, row.messageId])} sessionId={sessionId} messageId={row.messageId} open={openWorkspace} />}
          {changes.length > 0 && <MountedDeliverable node={renderTurnChangeSummary(changes, label, index => {
            const id = ++generation.current; setFileError('');
            const current = () => generation.current === id && currentSession.current === sessionId;
            void request<TurnFileChange[]>('turn-changes', { sessionId, turnId: row.turnId }).then(files => {
              if (!current() || !files.length) return;
              const at = index === undefined ? -1 : files.findIndex(file => file.path === changes[index]?.path);
              setPane({ sessionId, title: 'Turn changes', node: renderTurnReview(files, at < 0 ? undefined : at, label, change =>
                request<ToolEditReview | null>('tool-edit-review', { sessionId, callId: change.callId, changeIndex: change.changeIndex }), current) });
            }).catch(() => { if (current()) setFileError('Could not open the recorded changes.'); });
          })} />}
          {row.kind === 'assistant_message' && row.final && <AnswerActions text={text} />}</>}
    </article>;
  })}{fileError && <p role="status">{fileError}</p>}
    {pane?.sessionId === sessionId && createPortal(<aside className="remote-deliverable" aria-label={pane.title}
      onKeyDown={event => { if (event.key === 'Escape') close(); }}>
      <button type="button" className="deliverable-action" onClick={close}>Close sidebar</button>
      <MountedDeliverable node={pane.node} />
    </aside>, document.body)}
  </>;
}
