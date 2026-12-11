import { isProviderImportedArtifact, type ArtifactPresentation } from '../shared/artifact.js';
import { createBufferedArtifactPreview } from './buffered-artifact-preview.js';
import { mutatePreviewLayout } from './preview-layout.js';
import { el, icon, run } from './dom.js';
import { t } from './i18n.js';

const live = new Map<HTMLElement, () => void>();
const fullscreenOrigins = new Map<HTMLElement, Node>();
const identities = new WeakMap<HTMLElement, string>();
const presentations = new WeakMap<HTMLElement, ArtifactPresentation>();
const updatePresentation = new WeakMap<HTMLElement, (value: ArtifactPresentation) => void>();

/** A candidate row is built detached. Move only exact, unchanged presentations
 * between two connected rows so Chromium preserves the iframe browsing context.
 * Never reuse a surface merely because its title or position matches. */
export function retainInlinePresentations(previous: HTMLElement, next: HTMLElement): void {
  if (!previous.isConnected || next.isConnected || !previous.parentElement ||
      typeof previous.parentElement.moveBefore !== 'function') return;
  const candidates = [...next.querySelectorAll<HTMLElement>('.inline-presentation')];
  const existing = [...previous.querySelectorAll<HTMLElement>('.inline-presentation'),
    ...[...fullscreenOrigins].filter(([, origin]) => previous.contains(origin)).map(([row]) => row)];
  const pairs = candidates.flatMap(candidate => {
    const identity = identities.get(candidate);
    const matches = identity ? existing.filter(row => identities.get(row) === identity) : [];
    return matches.length === 1 && candidates.filter(row => identities.get(row) === identity).length === 1
      ? [{ candidate, retained: matches[0]! }] : [];
  });
  if (!pairs.length) return;
  previous.parentElement.insertBefore(next, previous);
  for (const { candidate, retained } of pairs) {
    const parent = candidate.parentElement;
    if (!parent || typeof parent.moveBefore !== 'function') continue;
    const origin = fullscreenOrigins.get(retained);
    if (origin) parent.moveBefore(origin, candidate);
    else parent.moveBefore(retained, candidate);
    const value = presentations.get(candidate);
    if (value) updatePresentation.get(retained)?.(value);
    live.get(candidate)?.(); live.delete(candidate);
    candidate.remove();
  }
  previous.remove();
}
export function retireDetachedPresentations(): void {
  for (const [node, destroy] of live) if (!node.isConnected || fullscreenOrigins.has(node) && !fullscreenOrigins.get(node)!.isConnected) { destroy(); live.delete(node); }
}
export function generationPlaceholder(label = t('Generating')): HTMLElement {
  const stage = el('div', 'generation-placeholder'); stage.title = label; stage.setAttribute('aria-label', label); stage.setAttribute('role', 'status'); stage.setAttribute('aria-busy', 'true');
  const text = el('span', 'sr-only', label); stage.append(text); return stage;
}
export async function loadInlineVideo(frame: HTMLElement, button: HTMLButtonElement, sessionId: string,
                                      messageId: string, assetId: string, current: () => boolean, presentationId?: string): Promise<void> {
  button.disabled = true;
  let retired = false, objectUrl = '', token = '', streaming = false;
  let video: HTMLVideoElement | undefined;
  const valid = () => !retired && current() && frame.isConnected;
  const release = () => { if (token) { void window.api.releaseNativeVideoPlayback(sessionId, token); token = ''; } };
  live.set(frame, () => {
    retired = true;
    if (video) { video.pause(); video.removeAttribute('src'); video.load(); }
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    release();
  });
  try {
    const reply = presentationId ? await window.api.preparePresentedVideoPlayback(sessionId, presentationId)
      : await window.api.prepareNativeVideoPlayback(sessionId, messageId, assetId);
    if (!reply.ok) throw new Error(reply.error);
    const playback = reply.data; token = playback.token;
    if (!valid()) return;
    if (playback.streaming) {
      video = document.createElement('video'); video.controls = true; video.preload = 'metadata';
      video.setAttribute('aria-label', t('Local video'));
      video.addEventListener('error', () => {
        if (!valid()) return;
        release();
        frame.replaceChildren(button, el('p', 'meta', () => t('Could not play the saved video.')));
      }, { once: true });
      streaming = true;
      video.src = `onecode-video://playback/${token}`;
      frame.replaceChildren(video);
      void video.play().catch(() => undefined);
      return;
    }
    const parts: ArrayBuffer[] = []; let offset = 0;
    while (offset < playback.bytes && valid()) {
      const reply = await window.api.readNativeVideoPlaybackChunk(sessionId, token, offset, 1024 * 1024);
      if (!reply.ok) throw new Error(reply.error); const chunk = reply.data;
      if (chunk.totalBytes !== playback.bytes || chunk.offset !== offset || chunk.nextOffset <= offset || chunk.nextOffset > playback.bytes) throw new Error('Invalid video transfer');
      const decoded = atob(chunk.data), data = new Uint8Array(new ArrayBuffer(decoded.length));
      for (let i = 0; i < decoded.length; i++) data[i] = decoded.charCodeAt(i);
      if (data.byteLength !== chunk.nextOffset - offset) throw new Error('Incomplete video transfer');
      parts.push(data.buffer); offset = chunk.nextOffset;
    }
    if (!valid()) return;
    if (offset !== playback.bytes) throw new Error('Incomplete video transfer');
    objectUrl = URL.createObjectURL(new Blob(parts, { type: playback.mimeType }));
    video = document.createElement('video'); video.src = objectUrl; video.controls = true; video.preload = 'metadata'; video.setAttribute('aria-label', t('Generated video')); frame.replaceChildren(video);
    void video.play().catch(() => undefined);
  } catch (error) { if (valid()) frame.replaceChildren(button, el('p', 'meta', (error as Error).message)); }
  finally { if (!streaming) release(); button.disabled = false; }
}
export function inlinePresentation(value: ArtifactPresentation, sessionId: string, current: () => boolean,
                                   open: (artifactId: string, revision?: number) => void, active = true): HTMLElement {
  const row = el('section', 'inline-presentation'); row.dataset.presentationId = value.id;
  // A source revision is not a new interactive surface. Only an exact owner,
  // stable presentation and artifact identity may update the retained host.
  if (value.status === 'ready') {
    identities.set(row, JSON.stringify(value.artifactId
      ? [sessionId, value.id, value.provider, value.kind, value.artifactId, value.nativeSource ?? null]
      : [sessionId, value]));
    presentations.set(row, value);
  }
  if (value.status === 'generating') {
    const stage = generationPlaceholder(active ? t('Generating') : t('Generation interrupted'));
    if (!active) { stage.classList.add('is-interrupted'); stage.setAttribute('aria-busy', 'false'); }
    row.append(stage); return row;
  }
  if (value.status === 'failed') { row.append(el('p', 'meta', () => t('Generation failed'))); return row; }
  const stage = el('div', value.asset || value.kind === 'video' ? 'inline-presentation-image' : 'inline-presentation-preview');
  stage.append(generationPlaceholder(t('Loading preview'))); row.append(stage);
  let retired = false;
  let fullscreen: HTMLDialogElement | null = null;
  const closeFullscreen = () => { if (fullscreen?.open) fullscreen.close(); };
  const valid = () => !retired && current() && row.isConnected;
  live.set(row, () => { retired = true; closeFullscreen(); });
  if (value.kind === 'video') {
    const title = el('strong', '', value.title);
    const play = el('button', 'btn', () => t('Play video')) as HTMLButtonElement; play.type = 'button';
    play.onclick = () => { void loadInlineVideo(stage, play, sessionId, '', '', valid, value.id); };
    stage.replaceChildren(title, play);
  } else if (value.asset) {
    void Promise.resolve().then(() => valid() ? run(window.api.getSessionImage(sessionId, value.asset!.id)) : null).then(data => {
      if (!valid()) return;
      if (!data) { stage.replaceChildren(el('p', 'meta', () => t('Image preview unavailable'))); return; }
      const image = document.createElement('img'); image.src = data; image.alt = value.title; stage.replaceChildren(image);
    });
  } else if (value.artifactId) {
    const artifactId = value.artifactId;
    const toolbar = el('header', 'inline-presentation-toolbar'); toolbar.append(el('strong', '', value.title));
    const actions = el('div', 'inline-presentation-actions');
    const workbench = el('button', 'btn btn-icon') as HTMLButtonElement; workbench.type = 'button'; workbench.title = t('Open in workbench'); workbench.setAttribute('aria-label', workbench.title); workbench.append(icon('i-panel-right'));
    workbench.onclick = () => { if (current()) { closeFullscreen(); open(artifactId, value.revision); } };
    const expand = el('button', 'btn btn-icon') as HTMLButtonElement; expand.type = 'button'; expand.title = t('Expand preview'); expand.setAttribute('aria-label', expand.title); expand.setAttribute('aria-expanded', 'false'); expand.append(icon('i-dock-expand'));
    expand.onclick = () => {
      if (!current()) return;
      if (fullscreen?.open) { closeFullscreen(); return; }
      const origin = document.createComment('inline presentation'); row.before(origin); fullscreenOrigins.set(row, origin);
      const dialog = document.createElement('dialog'); dialog.className = 'artifact-fullscreen'; dialog.setAttribute('aria-label', value.title);
      document.body.append(dialog);
      if (typeof dialog.moveBefore === 'function') dialog.moveBefore(row, null); else dialog.append(row);
      fullscreen = dialog;
      dialog.addEventListener('close', () => {
        if (origin.parentElement && typeof origin.parentElement.moveBefore === 'function') { origin.parentElement.moveBefore(row, origin); origin.remove(); }
        else if (origin.isConnected) origin.replaceWith(row); else row.remove();
        fullscreenOrigins.delete(row); fullscreen = null; dialog.remove();
        expand.title = t('Expand preview'); expand.setAttribute('aria-label', expand.title); expand.setAttribute('aria-expanded', 'false'); expand.replaceChildren(icon('i-dock-expand'));
        if (expand.isConnected) expand.focus();
      }, { once: true });
      expand.title = t('Restore preview'); expand.setAttribute('aria-label', expand.title); expand.setAttribute('aria-expanded', 'true'); expand.replaceChildren(icon('i-dock-restore'));
      dialog.showModal();
    }; actions.append(workbench, expand); toolbar.append(actions);
    const buffer = createBufferedArtifactPreview(stage, change => mutatePreviewLayout(stage, change));
    let request = 0, committed = false, queued: ReturnType<typeof setTimeout> | undefined;
    const load = (delay = 0) => {
      clearTimeout(queued); buffer.cancelPending();
      const token = ++request, revision = value.revision;
      const start = () => {
        if (!valid() || token !== request) return;
        void run(window.api.readArtifact(sessionId, artifactId, revision)).then(snapshot => {
          if (!valid() || token !== request) return;
          if (!snapshot || snapshot.artifact.id !== artifactId || revision !== undefined && snapshot.revision.revision !== revision) {
            if (!committed) mutatePreviewLayout(stage, () => stage.replaceChildren(el('p', 'meta', () => t('Artifact preview unavailable'))));
            return;
          }
          const imported = isProviderImportedArtifact(snapshot.artifact.origin);
          buffer.show({ controls: actions, viewportControls: !imported, files: snapshot.revision.files,
            entrypoint: snapshot.artifact.entrypoint, kind: snapshot.artifact.kind, origin: snapshot.artifact.origin,
            onCommit: () => {
              if (!valid() || token !== request) return;
              committed = true;
              if (imported) { row.classList.add('is-imported'); expand.classList.add('inline-import-expand'); if (expand.parentElement !== row) row.prepend(expand); }
              else if (toolbar.parentElement !== row) row.prepend(toolbar);
            },
            onSize: size => { if (valid()) row.style.setProperty('--artifact-native-width', `${size.width + (imported ? 0 : 2)}px`); },
            createDocument: document => run(window.api.createArtifactPreviewDocument(sessionId, artifactId, snapshot.revision.revision, document)),
            releaseDocument: id => { void window.api.releaseArtifactPreviewDocument(sessionId, id); } });
        });
      };
      if (delay) queued = setTimeout(start, delay); else queueMicrotask(start);
    };
    updatePresentation.set(row, next => {
      if (JSON.stringify(value) === JSON.stringify(next) || (next.revision ?? 0) < (value.revision ?? 0)) return;
      const changedRevision = value.revision !== next.revision;
      value = next; presentations.set(row, next);
      toolbar.querySelector('strong')!.textContent = next.title;
      if (changedRevision) load(120);
    });
    live.set(row, () => { retired = true; ++request; clearTimeout(queued); closeFullscreen(); buffer.destroy(); });
    load();
  } else stage.replaceChildren(el('p', 'meta', () => t('Preview unavailable')));
  return row;
}
