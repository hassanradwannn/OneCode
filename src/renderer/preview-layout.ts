/** A preview's asynchronous geometry changes use the owning transcript's scroll
 * policy. No messages, credentials or provider events cross this DOM boundary. */
export const PREVIEW_LAYOUT_EVENT = 'onecode-preview-layout';
export function mutatePreviewLayout(node: HTMLElement, change: () => void): void {
  let applied = false;
  const apply = () => { if (!applied) { applied = true; change(); } };
  const Event = node.ownerDocument.defaultView?.CustomEvent ?? CustomEvent;
  node.dispatchEvent(new Event(PREVIEW_LAYOUT_EVENT, { bubbles: true, detail: { apply } }));
  apply();
}
