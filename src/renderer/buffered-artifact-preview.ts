import { createArtifactPreview, type ArtifactPreviewHandle, type ArtifactPreviewOptions } from './artifact-preview.js';
import type { ArtifactViewport } from './artifact-viewport.js';

type BufferedOptions = Omit<ArtifactPreviewOptions, 'parent' | 'onLayout' | 'onReady' | 'onFailure'> & {
  onCommit?: () => void;
  onFailure?: () => void;
};
interface Layer {
  node: HTMLElement;
  controls: HTMLElement;
  handle?: ArtifactPreviewHandle;
  timer?: ReturnType<typeof setTimeout>;
  size?: { width: number; height: number };
  loaded: boolean;
  options: BufferedOptions;
}

/** One visible preview and at most one candidate. Never replace the visible
 * frame with a loading placeholder. This is presentation-only; source revisions
 * and the preview document's opaque sandbox remain owned by the existing API. */
export function createBufferedArtifactPreview(parent: HTMLElement, mutate: (change: () => void) => void = change => change()) {
  let active: Layer | undefined, pending: Layer | undefined, retired = false;
  const properties = ['--artifact-ratio', '--artifact-native-height'];
  const clearLayout = () => {
    delete parent.dataset.previewLayout; delete parent.dataset.previewViewport;
    for (const property of properties) parent.style.removeProperty(property);
  };
  const syncLayout = (layer: Layer) => {
    for (const key of ['previewLayout', 'previewViewport'] as const) {
      const value = layer.node.dataset[key];
      if (value) parent.dataset[key] = value; else delete parent.dataset[key];
    }
    for (const property of properties) {
      const value = layer.node.style.getPropertyValue(property);
      if (value) parent.style.setProperty(property, value);
      // A replacement native preview initially inherits the last valid height
      // until it has reported its own size, rather than flashing the default.
      else if (property !== '--artifact-native-height' || layer.node.dataset.previewLayout !== 'native')
        parent.style.removeProperty(property);
    }
  };
  const dispose = (layer: Layer | undefined) => {
    if (!layer) return;
    clearTimeout(layer.timer); layer.handle?.destroy(); layer.node.remove(); layer.controls.remove();
  };
  const cancelPending = () => { const old = pending; pending = undefined; dispose(old); };
  const destroy = () => {
    if (retired) return; retired = true; cancelPending(); dispose(active); active = undefined; clearLayout();
  };
  const commit = (layer: Layer) => {
    if (retired || pending !== layer || !layer.loaded || !layer.handle) return;
    clearTimeout(layer.timer);
    mutate(() => {
      const previous = active; pending = undefined; active = layer;
      for (const node of [...parent.childNodes]) if (node !== layer.node && node !== previous?.node) node.remove();
      dispose(previous);
      syncLayout(layer);
      layer.node.style.visibility = ''; layer.node.style.pointerEvents = ''; layer.node.removeAttribute('inert');
      if (layer.options.controls) layer.options.controls.append(layer.controls);
      layer.options.onCommit?.();
      if (layer.size) layer.options.onSize?.(layer.size);
    });
  };
  const fail = (layer: Layer) => {
    if (retired || pending !== layer) return;
    cancelPending();
    if (!active) {
      const message = document.createElement('p');
      message.setAttribute('role', 'status'); message.textContent = 'Preview unavailable. Reopen the artifact to try again.';
      mutate(() => parent.replaceChildren(message));
    }
    layer.options.onFailure?.();
  };
  const show = (options: BufferedOptions) => {
    if (retired) return;
    cancelPending();
    const node = document.createElement('div');
    node.className = 'artifact-preview-buffer';
    Object.assign(node.style, { position: 'absolute', inset: '0', width: '100%', height: '100%', overflow: 'hidden', visibility: 'hidden', pointerEvents: 'none' });
    node.setAttribute('inert', '');
    const controls = document.createElement('span');
    const layer: Layer = { node, controls, loaded: false, options };
    pending = layer;
    parent.append(node);
    layer.timer = setTimeout(() => fail(layer), 12000);
    const updateLayout = () => {
      if (retired) return;
      if (active === layer && !pending) mutate(() => syncLayout(layer));
      else if (pending === layer && layer.loaded && layer.node.style.getPropertyValue('--artifact-native-height')) commit(layer);
    };
    try {
      layer.handle = createArtifactPreview({
        ...options, parent: node, controls: options.controls ? controls : undefined,
        onLayout: updateLayout,
        onSize: size => {
          layer.size = size;
          if (active === layer && !pending) mutate(() => options.onSize?.(size));
          else if (pending === layer && layer.loaded) commit(layer);
        },
        onReady: () => {
          if (retired || pending !== layer) return;
          layer.loaded = true; clearTimeout(layer.timer);
          // Let native measurements from the freshly loaded iframe arrive first;
          // bounded fallback keeps a silent but loaded preview usable.
          layer.timer = setTimeout(() => commit(layer), 80);
          if (layer.node.dataset.previewLayout !== 'native' || layer.node.style.getPropertyValue('--artifact-native-height')) commit(layer);
        },
        onFailure: () => fail(layer)
      });
      const viewport = active?.node.dataset.previewViewport as ArtifactViewport | undefined;
      if (viewport) layer.handle.setViewport(viewport);
    } catch { fail(layer); }
  };
  return { show, cancelPending, destroy };
}
