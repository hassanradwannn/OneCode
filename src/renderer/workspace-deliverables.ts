import { marked, Parser, TextRenderer } from 'marked';
import { safeExternalLink, safeProviderFileLink } from '../shared/external-link.js';
import type { ToolEditReview } from '../shared/session.js';
import type { RecordedChangeRef, TurnFileChange } from '../shared/turn-changes.js';
import { isWorkspaceArchive, workspaceLinksInMarkdown, type WorkspaceDeliverable, type WorkspaceDocument } from '../shared/workspace-link.js';
import { el, icon } from './dom.js';
import { MESSAGE_DROP_TAGS, MESSAGE_TAGS } from './message-format.js';
import { sanitizeHtmlTree } from './sanitize-html.js';

export type DeliverableLabel = (message: string, args?: Array<string | number>) => string;
type Actions = {
  label: DeliverableLabel;
  copy: (value: string) => Promise<boolean>;
  openExternal: (href: string) => void;
  showHeader?: boolean;
};

function button(label: string, fn: () => void, glyph?: string): HTMLButtonElement {
  const node = el('button', 'deliverable-action') as HTMLButtonElement;
  node.type = 'button';
  if (glyph) { node.append(icon(glyph)); node.setAttribute('aria-label', label); node.title = label; }
  else node.textContent = label;
  node.addEventListener('click', fn);
  return node;
}

/** Restore only destinations present in the recorded Markdown, using the internal file route. */
export function restoreWorkspaceLinks(root: ParentNode, source: string): void {
  restoreRecordedFileLinks(root, workspaceLinksInMarkdown(source));
}

/** ChatGPT can render a sandbox link as a script-owned span with no destination. */
export function restoreProviderFileLinks(root: ParentNode, source: string): void {
  if (!source.includes('sandbox:/')) return;
  const links = new Map<string, string>();
  marked.walkTokens(marked.lexer(source), token => {
    if (token.type === 'link' && safeProviderFileLink(token.href))
      links.set(token.href, token.tokens ? new Parser().parseInline(token.tokens, new TextRenderer()) : token.text);
  });
  restoreRecordedFileLinks(root, links);
}

function restoreRecordedFileLinks(root: ParentNode, links: Map<string, string>): void {
  const labelCounts = new Map<string, number>();
  for (const label of links.values()) labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
  for (const [href, label] of links) {
    const anchors = [...root.querySelectorAll('a')].filter(anchor => !anchor.closest('pre, code'));
    if (anchors.some(anchor => anchor.getAttribute('href') === href)) continue;
    const unique = labelCounts.get(label) === 1;
    const match = unique ? anchors.filter(anchor => !anchor.hasAttribute('href') && anchor.textContent?.trim() === label) : [];
    const anchor = match.length === 1 ? match[0]! : document.createElement('a');
    anchor.setAttribute('href', href);
    if (!anchor.parentNode) {
      // Native renderers may have turned the label into ordinary bold text.
      // Use a single complete label, never a substring or a competing link.
      const matching = unique && !match.length ? [...root.querySelectorAll('strong, b, em, span, p, li')]
        .filter(node => node.textContent?.trim() === label &&
          !node.closest('a, pre, code, button, [hidden], [aria-hidden="true"]') && !node.querySelector('a, button')) : [];
      const leaves = matching.filter(node => !matching.some(other => other !== node && node.contains(other)));
      if (leaves.length === 1) {
        const leaf = leaves[0]!;
        anchor.append(...leaf.childNodes);
        leaf.append(anchor);
      } else {
        anchor.textContent = label;
        const line = document.createElement('p');
        line.append(anchor);
        root.appendChild(line);
      }
    }
  }
}

export function bindFileViewerLink(link: HTMLAnchorElement, open?: () => void): void {
  // A native link menu can follow its destination without dispatching a click.
  // Workspace and provider paths are inputs to an app action, never navigation.
  for (const attribute of ['href', 'target', 'rel', 'download']) link.removeAttribute(attribute);
  link.setAttribute('role', 'link');
  link.tabIndex = open ? 0 : -1;
  if (!open) { link.setAttribute('aria-disabled', 'true'); return; }
  link.addEventListener('click', event => { event.preventDefault(); open(); });
  link.addEventListener('auxclick', event => { if (event.button === 1) { event.preventDefault(); open(); } });
  link.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.repeat) { event.preventDefault(); open(); }
  });
}

export function renderWorkspaceDeliverables(files: readonly WorkspaceDeliverable[], label: DeliverableLabel,
  open: (href: string) => void): HTMLElement {
  const card = el('section', 'turn-file-report');
  const header = el('header', 'turn-file-report-header');
  header.append(icon('i-file-text'), el('strong', '', label('Workspace files')));
  const list = el('ul', 'deliverable-file-list');
  for (const file of files) {
    const row = el('li', 'deliverable-file-row');
    const link = el('a', 'deliverable-file-path', file.name) as HTMLAnchorElement;
    link.title = file.path;
    bindFileViewerLink(link, () => open(file.href));
    row.append(link, button(label(isWorkspaceArchive(file.href) ? 'Download ZIP' : 'Open file'), () => open(file.href),
      isWorkspaceArchive(file.href) ? 'i-export' : 'i-file-text'));
    list.append(row);
  }
  card.append(header, list);
  return card;
}

export function renderWorkspaceDocument(file: WorkspaceDocument, actions: Actions): HTMLElement {
  const { label } = actions;
  const pane = el('section', 'deliverable-pane');
  if (actions.showHeader !== false) {
    const header = el('header', 'deliverable-header');
    const name = el('strong', '', file.name);
    name.title = file.path;
    const copyLabel = label(/\.(md|markdown)$/i.test(file.name) ? 'Copy Markdown' : 'Copy file contents');
    const status = el('span', 'deliverable-status', '');
    status.setAttribute('role', 'status');
    const copy = button(copyLabel, () => {
      void actions.copy(file.text).then(ok => { status.textContent = label(ok ? 'Copied' : 'Could not copy text.'); });
    }, 'i-copy');
    copy.disabled = file.truncated;
    header.append(name, status, copy);
    pane.append(header);
  }
  const content = el('div', 'deliverable-document file-preview-markdown');
  if (/\.(md|markdown)$/i.test(file.name)) {
    const template = document.createElement('template');
    template.innerHTML = marked.parse(file.text, { async: false, gfm: true });
    sanitizeHtmlTree(template.content, { allowedTags: MESSAGE_TAGS, dropTags: MESSAGE_DROP_TAGS,
      safeHref: value => safeExternalLink(value) ? value : null });
    content.append(template.content);
    content.addEventListener('click', event => {
      const anchor = (event.target as Element | null)?.closest?.('a[href]');
      if (!anchor || !content.contains(anchor)) return;
      event.preventDefault();
      const href = anchor.getAttribute('href') ?? '';
      if (safeExternalLink(href)) actions.openExternal(href);
    });
  } else content.append(el('pre', 'deliverable-source', file.text));
  if (file.truncated) content.prepend(el('p', 'meta', label('Preview truncated.')));
  pane.append(content);
  return pane;
}

function delta(path: TurnFileChange): HTMLElement {
  const result = el('span', 'deliverable-delta');
  result.append(el('span', 'metric-added', `${path.approximate ? '~' : ''}+${path.added}`), el('span', 'metric-removed', `−${path.removed}`));
  return result;
}

function fileRows(files: readonly TurnFileChange[], activate: (index: number) => void): HTMLElement {
  const list = el('ul', 'deliverable-file-list');
  for (const [index, file] of files.entries()) {
    const row = el('li', 'deliverable-file-row');
    const available = file.edits.some(edit => edit.reviewable);
    const choice = available ? button(file.path, () => activate(index)) : el('span', 'deliverable-action', file.path);
    choice.classList.add('deliverable-file-path');
    choice.title = file.path;
    row.append(choice, delta(file));
    list.append(row);
  }
  return list;
}

export function renderTurnChangeSummary(files: readonly TurnFileChange[], label: DeliverableLabel, show: (index?: number) => void): HTMLElement {
  const card = el('section', 'turn-file-report');
  const header = el('header', 'turn-file-report-header');
  const title = el('strong', '', label(files.length === 1 ? '1 changed file' : '{0} changed files', [files.length]));
  const total: TurnFileChange = { path: '', added: files.reduce((sum, file) => sum + file.added, 0),
    removed: files.reduce((sum, file) => sum + file.removed, 0), approximate: files.some(file => file.approximate), edits: [] };
  header.append(icon('i-git-diff'), title, delta(total), button(label('View changes'), () => show()));
  card.append(header, fileRows(files, show));
  return card;
}

export function renderTurnReview(files: readonly TurnFileChange[], initial: number | undefined, label: DeliverableLabel,
  load: (change: RecordedChangeRef) => Promise<ToolEditReview | null>, current: () => boolean): HTMLElement {
  const pane = el('section', 'deliverable-pane deliverable-review');
  const content = el('div', 'deliverable-review-content');
  const revisions = el('select', 'deliverable-revisions') as HTMLSelectElement;
  revisions.setAttribute('aria-label', label('Recorded edit'));
  const viewport = el('div', 'unified-diff deliverable-review-diff');
  viewport.tabIndex = 0;
  const name = el('strong', '', '');
  const header = el('header', 'deliverable-header');
  header.append(name, revisions);
  content.append(header, viewport);
  let selected = -1, generation = 0;
  const show = async (choice: number): Promise<void> => {
    const file = files[selected];
    const edit = file?.edits[choice];
    const version = ++generation;
    const alive = () => current() && generation === version;
    if (!file || !edit?.reviewable) {
      viewport.replaceChildren(el('p', 'meta', label('Recorded diff unavailable.')));
      return;
    }
    viewport.replaceChildren(el('p', 'meta', label('Loading edit…')));
    const snapshot = await load(edit).catch(() => null);
    if (!alive()) return;
    if (!snapshot || snapshot.callId !== edit.callId || snapshot.changeIndex !== edit.changeIndex) {
      viewport.replaceChildren(el('p', 'meta', label('Recorded diff unavailable.')));
      return;
    }
    const { renderUnifiedDiff } = await import('./unified-diff.js');
    if (alive()) await renderUnifiedDiff(viewport, snapshot.path, snapshot.baseText, snapshot.currentText, alive);
  };
  const select = (index: number): void => {
    const file = files[index];
    if (!file) return;
    selected = index;
    name.textContent = file.path; name.title = file.path;
    viewport.setAttribute('aria-label', label('Diff for {0}', [file.path]));
    revisions.replaceChildren(...file.edits.map((edit, index) => {
      const option = document.createElement('option'); option.value = String(index);
      option.textContent = label('Edit {0} of {1}', [index + 1, file.edits.length]); option.disabled = !edit.reviewable;
      return option;
    }));
    revisions.hidden = file.edits.length <= 1;
    const choice = file.edits.findLastIndex(edit => edit.reviewable);
    revisions.value = String(choice);
    for (const [at, row] of [...list.children].entries()) row.querySelector('button')?.setAttribute('aria-current', String(at === selected));
    void show(choice);
  };
  revisions.onchange = () => { void show(Number(revisions.value)); };
  const list = fileRows(files, select);
  pane.append(list, content);
  const first = initial ?? files.findIndex(file => file.edits.some(edit => edit.reviewable));
  if (first >= 0) select(first);
  else { content.hidden = true; }
  return pane;
}
