import { MAX_MESSAGE_MARKUP, MESSAGE_DROP_TAGS, MESSAGE_TAGS } from './message-format.js';
import { safeExternalLink, safeProviderFileLink, safeRecordedReplyImage } from '../shared/external-link.js';
import { sanitizeHtmlTree } from './sanitize-html.js';
import { marked } from 'marked';
import { capturedWritingBlocks } from './writing-block.js';

type Capture = { text: string; truncated: boolean };
export type NativeMessageActions = { key: string; copy(value: string): Promise<boolean>; openOriginal?(): void;
  loadImage?(url: string): Promise<string | null>; artifact?(surface: string): HTMLElement | null; writingSource?: string };
type Criterion = { label: string; max: number; values: number[] };
type Scorecard = { names: string[]; labels: string[]; criteria: Criterion[] };
type ScoreState = { names: string[]; scores: number[][] };

const scoreStates = new Map<string, ScoreState>();
const checklistEdits = new Map<string, Map<string, boolean>>();
const label = (node?: Element | null) => node?.textContent?.trim().slice(0, 240) ?? '';
const number = (value: string | null | undefined) => value && /^\d{1,4}$/.test(value) ? Number(value) : null;
const SLIDER = '[role="slider"], input[type="range"]';
const MAX_NATIVE_COPY_TEXT = 64_000;
const COPY_ACTION = /^copy(?:\s|$)/i;
const COPY_PROMPT = /^copy prompt$/i;
const UNAVAILABLE_COPY_CONTENT = '[hidden], [aria-hidden="true"], [data-markdown-copy="exclude"], script, style, template';
const NATIVE_BODY = 'img, math, mjx-container, [data-onecode-native-surface], [data-client-defined-widget], [role="radiogroup"]';

/** The canonical message's observed public UI, before the transcript sanitizer runs. */
export function nativeMessageMarkup(capture: Capture | null | undefined, messageId: string | undefined): string | null {
  if (!messageId || !capture?.text || capture.truncated || capture.text.length > MAX_MESSAGE_MARKUP ||
      !/data-(?:dil-response|onecode-rich-message)/.test(capture.text)) return null;
  const template = document.createElement('template');
  template.innerHTML = capture.text;
  const portable = [...template.content.querySelectorAll('[data-onecode-rich-message]')];
  const root = portable[0];
  const exactPortable = portable.length === 1 && root?.parentNode === template.content &&
    root.getAttribute('data-onecode-rich-message') === messageId;
  const responses = exactPortable ? [root] : [...template.content.querySelectorAll('[data-dil-response]')];
  if (!responses.length || !exactPortable && responses.some(response =>
    response.closest('[data-dil-source-message-id]')?.getAttribute('data-dil-source-message-id') !== messageId)) return null;
  // ChatGPT can mount the exact response shell before painting any of its answer.
  // Use canonical Markdown until the capture contains public content or an explicit projection.
  if (exactPortable && root.getAttribute('data-onecode-native-inventory') === 'dil' &&
      root.hasAttribute('data-onecode-native-excluded')) return capture.text;
  for (const response of responses) {
    if (response.closest(UNAVAILABLE_COPY_CONTENT)) continue;
    for (const hidden of response.querySelectorAll(UNAVAILABLE_COPY_CONTENT + ', iframe, object, embed, svg')) hidden.remove();
    if (response.textContent?.trim() || response.querySelector(NATIVE_BODY)) return capture.text;
  }
  return null;
}

function readScorecard(card: Element): Scorecard | null {
  const headings = [...(card.firstElementChild?.children ?? [])];
  if (headings.length !== 2 || card.querySelectorAll('input[type="text"]').length !== 2) return null;
  const names: string[] = [], labels: string[] = [];
  for (const heading of headings) {
    const input = heading.querySelector('input[type="text"]');
    const field = [...heading.querySelectorAll('label')].find(node =>
      (node.id && node.id === input?.getAttribute('aria-labelledby')) ||
      (input?.id && node.htmlFor === input.id));
    if (!input || !field || !label(field)) return null;
    names.push((input.getAttribute('value') ?? '').slice(0, 120));
    labels.push(label(field));
  }
  const criteria: Criterion[] = [];
  const allSliders = card.querySelectorAll(SLIDER);
  if (!allSliders.length || allSliders.length > 24) return null;
  for (const row of [...card.children].slice(1)) {
    if (!row.querySelector(SLIDER)) continue;
    const [title, fields] = row.children;
    const name = label(title?.firstElementChild ?? undefined);
    const slots = [...(fields?.children ?? [])];
    if (!name || slots.length !== 2 || row.children.length !== 2) return null;
    const ranges = slots.map(slot => [...slot.querySelectorAll(SLIDER)]);
    if (ranges.some(range => range.length !== 1)) return null;
    const sliders = ranges.map(range => range[0]!);
    const bound = (slider: Element, key: 'min' | 'max' | 'now') =>
      slider.getAttribute(`aria-value${key}`) ?? slider.getAttribute(key === 'now' ? 'value' : key);
    const max = number(bound(sliders[0]!, 'max'));
    const values = sliders.map(slider => number(bound(slider, 'now')));
    if (!max || sliders.some(slider => bound(slider, 'min') !== '0' ||
        number(bound(slider, 'max')) !== max) || values.some(value => value === null || value > max)) return null;
    criteria.push({ label: name, max, values: values as number[] });
  }
  const total = criteria.reduce((sum, row) => sum + row.max, 0);
  const matchesTotals = headings.every((heading, side) => {
    const score = criteria.reduce((sum, row) => sum + row.values[side]!, 0);
    return [...heading.querySelectorAll('output, p, span')].some(node => label(node).replace(/\s+/g, '') === `${score}/${total}`) ||
      (heading.textContent ?? '').replace(/\s+/g, '').endsWith(`${labels[side]!.replace(/\s+/g, '')}${score}/${total}`);
  });
  return criteria.length * 2 === allSliders.length && matchesTotals ? { names, labels, criteria } : null;
}

function panel(): HTMLElement {
  const node = document.createElement('section');
  node.className = 'native-content-card';
  return node;
}

function action(title: string, click: () => void): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = title;
  button.addEventListener('click', click);
  return button;
}

/** The saved answer exposes the labels and checkboxes. ChatGPT owns submission. */
function actionChecklist(card: Element, options: NativeMessageActions): HTMLElement | null {
  const footer = card.lastElementChild;
  const heading = card.firstElementChild;
  const title = label(heading), buttonTitle = label(footer);
  if (!footer?.matches('button[type="button"][data-d-component="button"]') ||
      !heading?.matches('[data-d-component="title"],h2,h3') || !title || !buttonTitle ||
      card.querySelector('form,input,select,textarea,a,[role="link"],img,iframe,object,embed,video,audio,canvas') ||
      footer.closest(UNAVAILABLE_COPY_CONTENT + ',[inert]')) return null;
  const buttons = [...card.querySelectorAll('button')].filter(button => !button.closest(UNAVAILABLE_COPY_CONTENT));
  if (buttons.length < 2 || buttons.length > 65 || buttons.pop() !== footer) return null;
  const rows = new Map<string, { checkbox: Element; caption: HTMLLabelElement }>();
  for (const checkbox of buttons) {
    const id = checkbox.id;
    if (!checkbox.matches('button[type="button"][role="checkbox"][data-d-component="checkbox"]') ||
        checkbox.closest('[data-d-component="card"]') !== card || checkbox.closest('[inert]') ||
        !/^[A-Za-z_:][A-Za-z0-9_.:-]{0,100}$/.test(id) || rows.has(id)) return null;
    const captions = [...(checkbox.parentElement?.children ?? [])].filter((node): node is HTMLLabelElement =>
      node.tagName === 'LABEL' && (node as HTMLLabelElement).htmlFor === id && !node.closest(UNAVAILABLE_COPY_CONTENT));
    if (captions.length !== 1 || !label(captions[0])) return null;
    rows.set(id, { checkbox, caption: captions[0]! });
  }
  const key = JSON.stringify([options.key, title, [...rows.keys()]]);
  const edits = checklistEdits.get(key) ?? new Map();
  const view = panel(), legend = document.createElement('strong');
  view.classList.add('native-action-checklist');
  view.setAttribute('role', 'group'); view.setAttribute('aria-label', title);
  legend.textContent = title;
  view.append(legend);
  const controls: HTMLInputElement[] = [];
  for (const [id, { checkbox, caption }] of rows) {
    const line = document.createElement('label'), input = document.createElement('input'), copy = document.createElement('span');
    input.type = 'checkbox';
    const native = checkbox.getAttribute('data-onecode-checked') ?? checkbox.getAttribute('aria-checked');
    const edited = edits.get(id);
    input.checked = edited ?? (native === 'true');
    input.indeterminate = edited === undefined && native !== 'true' && native !== 'false';
    input.disabled = checkbox.hasAttribute('disabled') || checkbox.getAttribute('aria-disabled') === 'true';
    controls.push(input);
    const group = caption.querySelector('[data-d-component="label"]');
    const fields = [...(group?.children ?? [])].map(label).filter(Boolean);
    if (fields.length === 2) {
      const name = document.createElement('strong'), detail = document.createElement('small');
      name.textContent = fields[0]!; detail.textContent = fields[1]!;
      copy.append(name, detail);
    } else copy.textContent = label(caption);
    line.append(input, copy);
    view.append(line);
    input.addEventListener('change', () => {
      edits.set(id, input.checked);
      checklistEdits.delete(key); checklistEdits.set(key, edits);
      if (checklistEdits.size > 100) checklistEdits.delete(checklistEdits.keys().next().value!);
      updateCount();
    });
  }
  const count = document.createElement('small');
  count.setAttribute('aria-live', 'polite');
  const updateCount = () => {
    count.textContent = `${controls.filter(input => input.checked).length} selected in OneCode`;
    count.hidden = controls.some(input => input.indeterminate);
  };
  const open = action(`${buttonTitle} · Open in ChatGPT`, () => options.openOriginal?.());
  open.disabled = !options.openOriginal;
  const note = document.createElement('small');
  note.textContent = 'Review your selections in ChatGPT before submitting.';
  view.append(count, open, note);
  updateCount();
  return view;
}

function copyButton(title: string, value: () => string, copy: NativeMessageActions['copy']): HTMLButtonElement {
  const button = action(title, () => {
    void copy(value()).then(ok => { button.textContent = ok ? 'Copied' : 'Could not copy'; },
      () => { button.textContent = 'Could not copy'; });
  });
  return button;
}

function hasDirectText(node: Element): boolean {
  return [...node.childNodes].some(child => child.nodeType === Node.TEXT_NODE && child.textContent?.trim());
}

/** A native copy card owns one visible text value and a dedicated Copy action. */
function copyValueCardView(button: Element, title: string, options: NativeMessageActions) {
  if (!COPY_ACTION.test(title) || !label(button) || !button.matches('[data-d-component="button"]') ||
      !button.closest('[data-dil-response]')) return null;
  const row = button.parentElement, card = row?.parentElement;
  if (!row?.matches('[data-d-component="row"]') || row.children.length !== 1 ||
      !card?.matches('[data-d-component="box"]') || card.lastElementChild !== row ||
      (card.children.length !== 2 && card.children.length !== 3)) return null;
  // Never replace a box that also carries content outside its structured fields.
  if (hasDirectText(card) || hasDirectText(row)) return null;
  const heading = card.children.length === 3 ? card.firstElementChild : null;
  const body = row.previousElementSibling;
  const field = 'p[data-d-component="text"]';
  if (heading && (!heading.matches(field) || heading.querySelector(UNAVAILABLE_COPY_CONTENT) || !label(heading))) return null;
  if (!body?.matches(field + ', pre, code') || body.matches(UNAVAILABLE_COPY_CONTENT)) return null;
  // Paths and command arguments can be rendered as one inline code node.
  // Whitespace outside that node is layout. Preserve the actual value verbatim.
  const inline = body.firstElementChild;
  const onlyInlineCode = inline?.matches('code') && [...body.childNodes].every(node =>
    node === inline || node.nodeType === Node.TEXT_NODE && !node.textContent?.trim());
  const code = body.matches('code') ? body : onlyInlineCode ? inline : null;
  const valueNode = code ?? body;
  if (valueNode.matches(UNAVAILABLE_COPY_CONTENT) || ![...valueNode.childNodes].every(node => node.nodeType === Node.TEXT_NODE)) return null;
  const value = valueNode.textContent;
  const payload = button.getAttribute('data-copy-text');
  if (!value?.trim() || value.length > MAX_NATIVE_COPY_TEXT || payload !== null && payload !== value) return null;

  const view = panel(), text = document.createElement('p'), actions = document.createElement('footer');
  view.classList.add('native-copy-value-card');
  if (heading && !heading.matches(UNAVAILABLE_COPY_CONTENT)) {
    const caption = document.createElement('strong');
    caption.textContent = label(heading);
    view.append(caption);
  }
  if (code || body.matches('pre')) {
    const monospace = document.createElement('code');
    monospace.textContent = value;
    text.append(monospace);
  } else {
    text.textContent = value;
  }
  actions.append(copyButton(title, () => value, options.copy));
  view.append(text, actions);
  return { card, view };
}

export function openImagePreview(src: string, title: string, closeLabel = 'Close preview'): void {
  const dialog = document.createElement('dialog');
  dialog.className = 'composer-image-preview-dialog';
  dialog.setAttribute('aria-label', title);
  const close = action('×', () => dialog.close());
  close.className = 'composer-image-preview-close';
  close.setAttribute('aria-label', closeLabel);
  const image = document.createElement('img');
  image.src = src; image.alt = title;
  const caption = document.createElement('div');
  caption.className = 'composer-image-preview-name'; caption.textContent = title;
  dialog.append(close, image, caption);
  dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();
  close.focus();
}

/** Plain text for a self-contained native prompt card without an explicit clipboard value. */
function visiblePromptText(body: Element): string {
  const walk = (node: Node): string => {
    if (node.nodeType === 3) return node.textContent ?? '';
    if (node.nodeType !== 1) return '';
    const element = node as Element;
    if (element.matches('[hidden], [aria-hidden="true"], [data-markdown-copy="exclude"], button, script, style, template, svg')) return '';
    if (element.tagName === 'BR') return '\n';
    const text = [...element.childNodes].map(walk).join('');
    if (element.tagName === 'LI') {
      const list = element.parentElement;
      const prefix = list?.tagName === 'OL' ? `${[...list.children].indexOf(element) + 1}. ` : '- ';
      return prefix + text.trim() + '\n';
    }
    return element.matches('p, div, pre, ul, ol, h1, h2, h3, h4, blockquote') ? text + '\n\n' : text;
  };
  return walk(body).trim().replace(/\n{3,}/g, '\n\n');
}

/** Only a dedicated Copy prompt control can supply text from its own card. */
function copyPromptCardView(button: Element, title: string, options: NativeMessageActions) {
  if (!COPY_PROMPT.test(title) || !button.closest('[data-dil-response]')) return null;
  const row = button.parentElement;
  const actionSlot = row?.matches('[data-d-component="row"]') ? row : button;
  const card = actionSlot.parentElement;
  if (!card?.matches('[data-d-component="box"], [data-d-component="card"]') ||
      (card.children.length !== 2 && card.children.length !== 3) || card.querySelectorAll('button').length !== 1 ||
      hasDirectText(card) || actionSlot !== button && hasDirectText(actionSlot)) return null;

  const header = actionSlot !== button && card.firstElementChild === actionSlot && actionSlot.children.length === 2 &&
    actionSlot.lastElementChild === button && card.children[1]?.matches('p');
  const footer = card.lastElementChild === actionSlot && (actionSlot === button || actionSlot.children.length === 1);
  if (!header && !footer) return null;
  const heading = header ? actionSlot.firstElementChild : card.children.length === 3 ? card.firstElementChild : null;
  if (footer && heading && !heading.matches('p[data-d-component="text"]')) return null;
  const detail = header ? card.children[1] : null;
  // Older and compact captures can omit the provider's scroll attributes.
  const source = header ? card.children[2] ?? null : actionSlot.previousElementSibling;
  if (source && (!source.matches('p, pre, blockquote, ul, ol, [data-d-component="box"]') ||
      source.matches(UNAVAILABLE_COPY_CONTENT))) return null;

  const content = document.createElement('div');
  content.className = 'native-copy-prompt-body';
  if (source) content.append(source.cloneNode(true));
  for (const hidden of content.querySelectorAll(UNAVAILABLE_COPY_CONTENT + ', [data-code-block-controls]')) hidden.remove();
  sanitizeHtmlTree(content, { allowedTags: MESSAGE_TAGS, dropTags: MESSAGE_DROP_TAGS, preserveDirection: true,
    safeHref: value => safeExternalLink(value) || safeProviderFileLink(value) ? value : null });
  const payload = button.getAttribute('data-copy-text');
  const text = payload?.trim() && payload.length <= MAX_NATIVE_COPY_TEXT ? payload : visiblePromptText(content);
  if (!text || text.length > MAX_NATIVE_COPY_TEXT) return null;

  const view = panel();
  view.classList.add('native-copy-prompt');
  const actions = document.createElement(header ? 'header' : 'footer');
  if (heading && !heading.matches(UNAVAILABLE_COPY_CONTENT)) {
    const caption = document.createElement('strong');
    caption.textContent = label(heading);
    (header ? actions : view).append(caption);
  }
  actions.append(copyButton(title, () => text, options.copy));
  if (header) view.append(actions);
  if (detail && !detail.matches(UNAVAILABLE_COPY_CONTENT)) {
    const description = document.createElement('p');
    description.textContent = label(detail);
    view.append(description);
  }
  if (source) {
    content.tabIndex = 0;
    view.append(content);
  }
  if (footer) view.append(actions);
  return { card, view };
}

function scorecardView(card: Scorecard, options: NativeMessageActions, index: number): HTMLElement {
  const { criteria, labels } = card;
  const max = criteria.reduce((sum, row) => sum + row.max, 0);
  const defaults = (): ScoreState => ({ names: [...card.names], scores: criteria.map(row => [...row.values]) });
  const key = JSON.stringify([options.key, index, card]);
  let state = scoreStates.get(key) ?? defaults();
  scoreStates.delete(key);
  scoreStates.set(key, state);
  if (scoreStates.size > 100) scoreStates.delete(scoreStates.keys().next().value!);
  const box = panel();
  box.setAttribute('aria-label', 'Interactive scorecard');
  const header = document.createElement('div');
  header.className = 'native-content-columns';
  const totals: HTMLOutputElement[] = [];
  const names = labels.map((title, side) => {
    const slot = document.createElement('div'), field = document.createElement('label');
    const name = document.createElement('input'), total = document.createElement('output');
    name.type = 'text';
    name.maxLength = 120;
    name.value = state.names[side]!;
    name.addEventListener('input', () => { state.names[side] = name.value; refresh(); });
    total.setAttribute('aria-label', `${title} total`);
    field.append(title, name);
    slot.append(field, total);
    header.append(slot);
    totals.push(total);
    return name;
  });
  box.append(header);
  const score = (side: number) => state.scores.reduce((sum, row) => sum + row[side]!, 0);
  const nameOf = (side: number) => state.names[side]?.trim() || labels[side]!;
  const controls = criteria.map((criterion, row) => {
    const group = document.createElement('fieldset'), legend = document.createElement('legend');
    const grid = document.createElement('div');
    grid.className = 'native-content-columns';
    legend.textContent = criterion.label;
    group.append(legend, grid);
    box.append(group);
    return labels.map((_, side) => {
      const field = document.createElement('label'), summary = document.createElement('span');
      const slider = document.createElement('input');
      slider.type = 'range';
      slider.min = '0';
      slider.max = String(criterion.max);
      slider.addEventListener('input', () => { state.scores[row]![side] = slider.valueAsNumber; refresh(); });
      field.append(summary, slider);
      grid.append(field);
      return { summary, slider };
    });
  });
  function refresh() {
    totals.forEach((total, side) => { total.value = `${score(side)} / ${max}`; });
    controls.forEach((row, i) => row.forEach(({ slider, summary }, side) => {
      const value = state.scores[i]![side]!;
      slider.value = String(value);
      slider.setAttribute('aria-label', `${nameOf(side)} — ${criteria[i]!.label}`);
      summary.textContent = `${nameOf(side)} · ${value} / ${criteria[i]!.max}`;
    }));
  }
  const actions = document.createElement('div');
  actions.className = 'native-content-actions';
  actions.append(copyButton('Copy comparison results', () => [
    `${nameOf(0)} — ${score(0)} / ${max}`, `${nameOf(1)} — ${score(1)} / ${max}`,
    ...criteria.map((row, i) => `${row.label}: ${state.scores[i]![0]} / ${row.max} · ${state.scores[i]![1]} / ${row.max}`)
  ].join('\n'), options.copy), action('Reset scores', () => {
    state = defaults();
    scoreStates.set(key, state);
    names.forEach((name, side) => { name.value = state.names[side]!; });
    refresh();
  }));
  box.append(actions);
  refresh();
  return box;
}

function weightsView(card: Element): HTMLElement | null {
  const [header, chart, legend] = card.children;
  const title = label(header?.firstElementChild ?? undefined);
  const segments = [...(chart?.children ?? [])] as HTMLElement[];
  const rows = [...(legend?.children ?? [])];
  if (card.children.length !== 3 || !title || segments.length < 2 || segments.length > 12 || segments.length !== rows.length) return null;
  const weights = segments.map((segment, i) => {
    const row = rows[i]!;
    const name = label(row.children[1]);
    const value = number(label(row.children[2]));
    const color = segment.style?.backgroundColor;
    return row.children.length === 3 && name && value && segment.style.flexGrow === String(value) &&
      /^rgb\(\d{1,3},\s*\d{1,3},\s*\d{1,3}\)$/.test(color) ? { name, value, color } : null;
  });
  if (!weights.every(weight => weight !== null)) return null;
  const box = panel(), heading = document.createElement('strong'), bar = document.createElement('div'), list = document.createElement('ul');
  heading.textContent = `${title} · ${weights.reduce((sum, row) => sum + row.value, 0)} points total`;
  bar.className = 'native-content-bar';
  bar.setAttribute('aria-hidden', 'true');
  list.className = 'native-content-columns native-content-legend';
  for (const weight of weights) {
    const segment = document.createElement('span'), entry = document.createElement('li'), swatch = document.createElement('span');
    segment.style.flexGrow = String(weight.value);
    segment.style.backgroundColor = swatch.style.backgroundColor = weight.color;
    bar.append(segment);
    entry.append(swatch, `${weight.name} ${weight.value}`);
    list.append(entry);
  }
  box.append(heading, bar, list);
  return box;
}

function replyImage(node: Element | null, caption: string[] = []) {
  if (!node || node.closest('[hidden], [aria-hidden="true"]')) return null;
  const url = node.getAttribute('src') ?? '';
  return safeRecordedReplyImage(url) ? { url, alt: node.getAttribute('alt')?.slice(0, 300) ?? '', caption } : null;
}

function imageGrid(items: NonNullable<ReturnType<typeof replyImage>>[], options: NativeMessageActions) {
  const view = document.createElement('div'), gallery = document.createElement('div');
  gallery.className = items.length === 1 ? 'native-reply-images' : 'native-reply-images has-columns';
  view.append(gallery);
  const fallback = options.openOriginal ? action('Open original in provider', options.openOriginal) : null;
  if (fallback) { fallback.className = 'native-content-original'; fallback.hidden = true; view.append(fallback); }
  const load = items.map(item => {
    const figure = document.createElement('figure'), image = document.createElement('img');
    const status = document.createElement('span');
    status.textContent = 'Loading image…';
    image.alt = item.alt;
    const title = item.caption.join(' · ') || item.alt || 'Image';
    const button = action('', () => openImagePreview(image.src, title));
    button.className = 'native-reply-image-open';
    button.setAttribute('aria-label', `Expand ${title}`);
    button.hidden = true;
    button.append(image);
    figure.append(button, status);
    if (item.caption.length) {
      const caption = document.createElement('figcaption'), heading = document.createElement('strong');
      heading.textContent = item.caption[0]!;
      caption.append(heading);
      for (const description of item.caption.slice(1)) {
        const paragraph = document.createElement('p');
        paragraph.textContent = description;
        caption.append(paragraph);
      }
      figure.append(caption);
    }
    gallery.append(figure);
    const unavailable = () => {
      button.hidden = true;
      status.hidden = false;
      status.textContent = item.alt || 'Image unavailable';
      if (fallback) fallback.hidden = false;
    };
    return () => void options.loadImage!(item.url).then(data => {
      if (!data || !/^data:image\/(?:jpeg|png|webp);base64,[a-z0-9+/=]+$/i.test(data)) return unavailable();
      image.addEventListener('error', unavailable, { once: true });
      image.src = data;
      button.hidden = false;
      status.hidden = true;
    }).catch(unavailable);
  });
  return { view, load: () => load.forEach(start => start()) };
}

/** Extract typed values from inert markup. Mount only app-owned DOM after the caller sanitizes. */
export function stageNativeMessageContent(fragment: DocumentFragment, options: NativeMessageActions, nativeCapture = false): () => void {
  const cards: Array<{ slot: Element; view: HTMLElement; load?: () => void }> = [];
  const writingCards: Array<{ body: HTMLElement; markdown: string }> = [];
  const stage = (source: Element, view: HTMLElement, load?: () => void) => {
    const slot = document.createElement('div');
    source.replaceWith(slot);
    cards.push({ slot, view, load });
  };
  const responses = nativeCapture ? [...fragment.querySelectorAll('[data-dil-response], [data-onecode-rich-message]')] : [];
  const visible = (node: Element) => !node.closest('[hidden], [aria-hidden="true"], script, style, pre, code, svg, template');
  const writingWidgets = [...new Set(responses.flatMap(response => [...response.querySelectorAll('[data-client-defined-widget="writing_block"]')]))].filter(visible);
  const sourceBlocks = capturedWritingBlocks(options.writingSource ?? '');
  // Provider captures can lose their copy attributes. A single completed
  // directive in the same canonical message can supply that entire card.
  const singleWriting = writingWidgets.length === 1 && sourceBlocks.length === 1 ? sourceBlocks[0]!.source : null;
  for (const response of responses) {
    for (const card of response.querySelectorAll('[data-d-component="card"]')) {
      if (!visible(card) || !fragment.contains(card)) continue;
      const view = actionChecklist(card, options);
      if (view) stage(card, view);
    }
    for (const widget of response.querySelectorAll('[data-client-defined-widget="writing_block"]')) {
      if (!visible(widget) || !fragment.contains(widget)) continue;
      const surfaces = [...widget.querySelectorAll('[data-oai-writing-block-surface][data-markdown-copy="rich-block"]')]
        .filter(surface => surface.closest('[data-client-defined-widget="writing_block"]') === widget);
      const surface = surfaces.length === 1 && visible(surfaces[0]!) ? surfaces[0] : null;
      const markdown = surface?.getAttribute('data-markdown-copy-text');
      const contents = surface?.querySelectorAll('[data-markdown-copy-content="true"]');
      const hasNativeBody = Boolean(markdown?.trim() && markdown.length <= MAX_MESSAGE_MARKUP && contents?.length === 1 && visible(contents[0]!));
      const source = hasNativeBody ? markdown! : singleWriting;
      if (!source || source.length > MAX_MESSAGE_MARKUP) continue;
      const body = document.createElement('div');
      // Keep the actual body in the caller's sanitizer and link, math and code passes.
      // Only the scoped native Copy payload crosses into the app-owned control.
      if (hasNativeBody) body.append(...contents![0]!.childNodes);
      else {
        const template = document.createElement('template');
        template.innerHTML = marked.parse(source, { async: false, gfm: true });
        body.append(template.content);
      }
      widget.replaceWith(body);
      writingCards.push({ body, markdown: source });
    }
    for (const node of [...response.querySelectorAll('[data-onecode-native-surface]')]) {
      if (!visible(node) || !fragment.contains(node) || node.parentElement?.closest('[data-onecode-native-surface]')) continue;
      const view = options.artifact?.(node.getAttribute('data-onecode-native-surface') || '');
      if (view) stage(node, view);
    }
    if (options.loadImage) {
      for (const grid of response.querySelectorAll('[data-d-component="grid"]')) {
        if (grid.children.length < 2 || grid.children.length > 8 || !visible(grid) || !fragment.contains(grid)) continue;
        const items = [...grid.children].map(column => {
          if (!column.matches('[data-d-component="grid-item"]')) return null;
          const sources = column.querySelectorAll('[data-d-component="image"] > img');
          if (sources.length !== 1) return null;
          const caption = [...column.children].slice(1).filter(node => node.matches('p, figcaption, [data-d-component="caption"]') && visible(node))
            .map(node => node.textContent?.trim().slice(0, 3000) ?? '').filter(Boolean);
          return replyImage(sources[0]!, caption);
        });
        if (items.every(item => item !== null)) {
          const { view, load } = imageGrid(items, options);
          stage(grid, view, load);
        }
      }
      for (const frame of [...response.querySelectorAll('[data-d-component="image"]')].slice(0, 8)) {
        const item = visible(frame) ? replyImage(frame.querySelector(':scope > img')) : null;
        if (item) {
          const { view, load } = imageGrid([item], options);
          stage(frame, view, load);
        }
      }
    }
    for (const widget of response.querySelectorAll('[data-client-defined-widget="code_block"]')) {
      if (!visible(widget)) continue;
      const sources = widget.querySelectorAll('[data-code-block-source] > code');
      const source = sources.length === 1 ? sources[0] : undefined;
      // Current ChatGPT uses a virtualized CodeMirror view. Its native Copy
      // payload retains all lines; the mounted editor text can be only a viewport.
      const copies = [...widget.querySelectorAll('[data-chatgpt-copy-code]')].filter(node =>
        node.closest('[data-client-defined-widget="code_block"]') === widget && visible(node));
      const copied = copies.length === 1 ? copies[0]!.getAttribute('data-chatgpt-copy-code') : null;
      if (source && copied && source.textContent !== copied) continue;
      const text = source?.textContent || copied;
      if (!text || text.length > MAX_MESSAGE_MARKUP || source?.closest('[hidden], [aria-hidden="true"]')) continue;
      const pre = document.createElement('pre'), code = document.createElement('code');
      const nativeLabel = label(widget.querySelector('[data-markdown-copy="exclude"]')).toLowerCase();
      const editors = widget.querySelectorAll('.cm-content[data-language]');
      const language = source?.getAttribute('class')?.match(/(?:^|\s)language-([a-z0-9_+#.-]{1,24})(?=\s|$)/i)?.[1] ??
        (editors.length === 1 ? editors[0]!.getAttribute('data-language') : null) ??
        (nativeLabel === 'plain text' ? 'text' : nativeLabel);
      if (/^[a-z0-9_+#.-]{1,24}$/i.test(language)) code.className = `language-${language.toLowerCase()}`;
      code.textContent = text;
      pre.append(code);
      widget.replaceWith(pre);
    }
    for (const card of [...response.children]) {
      if (!visible(card)) continue;
      const view = weightsView(card);
      if (view) stage(card, view);
    }
  }
  // A portable pair of labelled fields and ranges can come from any provider. Limit
  // the ancestor search to the card surrounding the name fields.
  for (const input of fragment.querySelectorAll('input[type="text"]')) {
    if (!visible(input) || !fragment.contains(input)) continue;
    for (let parent = input.parentElement, depth = 0; parent && depth < 5; parent = parent.parentElement, depth++) {
      const card = readScorecard(parent);
      if (!card) continue;
      stage(parent, scorecardView(card, options, cards.length));
      break;
    }
  }
  for (const button of fragment.querySelectorAll(nativeCapture ? 'button[data-copy-text], [data-dil-response] button' : 'button[data-copy-text]')) {
    if (!fragment.contains(button) || !visible(button) || button.closest('[data-code-block-controls], [data-markdown-copy="exclude"]')) continue;
    const title = label(button) || 'Copy';
    const copyCard = nativeCapture ? copyPromptCardView(button, title, options) ?? copyValueCardView(button, title, options) : null;
    if (copyCard) {
      stage(copyCard.card, copyCard.view);
      continue;
    }
    const payload = button.getAttribute('data-copy-text');
    const copyText = payload?.trim() && payload.length <= MAX_NATIVE_COPY_TEXT ? payload : null;
    let view: HTMLElement;
    if (copyText) {
      view = copyButton(title, () => copyText, options.copy);
    } else if (button.closest('[data-dil-response]') && label(button) &&
        (button.matches('[data-d-component="button"]') && /^copy\s/i.test(title) || COPY_PROMPT.test(title))) {
      const openLabel = COPY_PROMPT.test(title) ? 'Open original prompt in provider' : 'Open original in provider';
      view = options.openOriginal ? action(openLabel, options.openOriginal) : document.createElement('span');
      if (!options.openOriginal) view.textContent = 'Available in the original provider chat';
      view.title = title;
      view.className = 'native-content-original';
    } else continue;
    stage(button, view);
  }
  return () => {
    for (const { slot, view, load } of cards) { slot.replaceWith(view); load?.(); }
    for (const { body, markdown } of writingCards) {
      const card = panel(), header = document.createElement('header'), title = document.createElement('span');
      card.classList.add('native-writing-card');
      title.textContent = 'Writing';
      header.append(title, copyButton('Copy', () => markdown, options.copy));
      body.replaceWith(card);
      card.append(header, body);
    }
  };
}
