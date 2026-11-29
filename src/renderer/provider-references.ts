import { marked, Marked, type TokenizerAndRendererExtension } from 'marked';
import { safeExternalLink } from '../shared/external-link.js';
import type { MessageReference, StoredText } from '../shared/session.js';
import { MAX_MESSAGE_MARKUP } from './message-format.js';

const PROVIDER_CITATION = /^\uE200(?:cite|filecite)\uE202[^\uE200\uE201]*\uE201/;
const PROVIDER_URL = /^\uE200url\uE202([^\uE200-\uE202]*)\uE202([^\uE200-\uE202]*)\uE201/;
/** A named entity Gemini links itself: `entity` with a JSON list whose second item is its name. */
const PROVIDER_ENTITY = /^entity\[\s*"(?:[^"\\]|\\.)*"\s*,\s*"((?:[^"\\]|\\.)*)"[^]*\]/;
/** Any other inline widget Gemini draws itself (`image_group`, seen 2026-10-08): nothing this app can show. */
const PROVIDER_WIDGET = /^\uE200[a-z][a-z0-9_]{0,40}\uE202[^\uE200\uE201]*\uE201/;
const PROSE_BLOCK_TAGS = new Set(['P', 'DIV', 'LI', 'UL', 'OL', 'BLOCKQUOTE', 'PRE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'TABLE', 'TR', 'TD', 'TH']);

/** Normalized rendered prose immediately before each owned marker, in one DOM walk. */
function prosePrefixes(root: ParentNode, marker: (element: Element) => string | null): Map<string, string> {
  const prefixes = new Map<string, string>();
  let text = '';
  let spacing = false;
  const feed = (value: string): void => {
    for (const chunk of value.match(/\s+|[^\s]+/g) ?? []) {
      if (/^\s+$/.test(chunk)) { spacing = true; continue; }
      if (spacing && text) text += ' ';
      text += chunk;
      spacing = false;
    }
  };
  const visit = (parent: ParentNode): void => {
    for (const node of parent.childNodes) {
      if (node.nodeType === 3) { feed(node.textContent ?? ''); continue; }
      if (node.nodeType !== 1) continue;
      const element = node as Element;
      const key = marker(element);
      if (key !== null) { prefixes.set(key, text); continue; }
      const tag = element.tagName.toUpperCase();
      if (tag === 'BR') { feed('\n'); continue; }
      if (PROSE_BLOCK_TAGS.has(tag)) feed('\n');
      visit(element);
      if (PROSE_BLOCK_TAGS.has(tag)) feed('\n');
    }
  };
  visit(root);
  return prefixes;
}

/** Native citation labels and URLs may arrive before the DOM paints the rest of a canonical
 * revision. Use only exact source ranges with matching preceding prose, never substitute
 * the whole captured HTML or guess a destination from an opaque provider reference id. */
function citationLabels(source: string, capture: StoredText | undefined, label: (text: string) => string): Map<string, string> {
  const links = new Map<string, string>();
  if (!capture?.text || capture.truncated || capture.text.length > MAX_MESSAGE_MARKUP) return links;
  const template = document.createElement('template');
  template.innerHTML = capture.text;
  // Provider reference ranges count Unicode code points; JS slice counts UTF-16
  // units. Emoji before a citation otherwise move every subsequent range.
  const offsets = new Uint32Array(source.length + 1);
  let points = 0, units = 0;
  for (const char of source) { offsets[points++] = units; units += char.length; }
  offsets[points] = units;
  const normalized = (text: string) => text.replace(/\s+/g, ' ').trim();
  const capturedPrefixes = prosePrefixes(template.content, element =>
    element.hasAttribute('data-content-reference-start') ? `capture:${element.getAttribute('data-content-reference-start')}:${element.getAttribute('data-content-reference-end')}` : null);

  // Parsing every source prefix once per citation made heavily sourced answers approach
  // quadratic work. Parse canonical Markdown once and collect exact probe prefixes in one walk.
  const probeAttribute = `data-cos-probe-${Math.random().toString(36).slice(2)}`;
  const probeMarkers: string[] = [];
  const probeParser = new Marked({ gfm: true, extensions: [{
    name: 'providerCitationProbe', level: 'inline',
    start: value => value.indexOf('\uE200'),
    tokenizer(value) {
      const match = value.match(PROVIDER_CITATION);
      if (!match) return undefined;
      const probe = probeMarkers.length;
      probeMarkers.push(match[0]);
      return { type: 'providerCitationProbe', raw: match[0], probe };
    },
    renderer(token) { return `<span ${probeAttribute}="${Number((token as unknown as { probe: number }).probe)}"></span>`; }
  }] });
  const canonical = document.createElement('template');
  canonical.innerHTML = probeParser.parse(source, { async: false, gfm: true });
  const probePrefixes = prosePrefixes(canonical.content, element => {
    const value = element.getAttribute(probeAttribute);
    return value !== null && /^\d+$/.test(value) ? `probe:${value}` : null;
  });
  const canonicalPrefixes = new Map<string, string>();
  const markerCounts = new Map<string, number>();
  for (const [probe, marker] of probeMarkers.entries()) {
    markerCounts.set(marker, (markerCounts.get(marker) ?? 0) + 1);
    const prefix = probePrefixes.get(`probe:${probe}`);
    if (prefix !== undefined && !canonicalPrefixes.has(marker)) canonicalPrefixes.set(marker, prefix);
  }
  for (const reference of template.content.querySelectorAll('[data-content-reference-start][data-content-reference-end]')) {
    const from = Number(reference.getAttribute('data-content-reference-start'));
    const to = Number(reference.getAttribute('data-content-reference-end'));
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to <= from || to > points) continue;
    const start = offsets[from]!, end = offsets[to]!;
    const marker = source.slice(start, end);
    if (marker.match(PROVIDER_CITATION)?.[0] !== marker) continue;
    const capturedPrefix = capturedPrefixes.get(`capture:${reference.getAttribute('data-content-reference-start')}:${reference.getAttribute('data-content-reference-end')}`);
    let canonicalPrefix = canonicalPrefixes.get(marker);
    if ((markerCounts.get(marker) ?? 0) > 1) {
      // Repeated markers are rare but legal. Prove this exact source range against its own prefix.
      const exact = document.createElement('template');
      exact.innerHTML = marked.parse(source.slice(0, start).replace(/\uE200(?:cite|filecite)\uE202[^\uE200\uE201]*\uE201/g, ''), { async: false, gfm: true });
      const endProbe = document.createElement('span');
      endProbe.dataset.cosPrefixEnd = '';
      exact.content.append(endProbe);
      canonicalPrefix = prosePrefixes(exact.content, element => element.hasAttribute('data-cos-prefix-end') ? 'end' : null).get('end');
    }
    if (capturedPrefix === undefined || capturedPrefix !== canonicalPrefix) continue;
    if (marker.startsWith('\uE200filecite\uE202')) {
      const names = [...reference.querySelectorAll('[data-file-citation-primary-file-id] button')]
        .map(node => normalized(node.textContent ?? '')).filter(name => name.length > 0 && name.length <= 500);
      if (names.length) {
        const label = document.createElement('span');
        label.textContent = ` (${[...new Set(names)].join(', ')})`;
        links.set(marker, label.outerHTML);
      }
      continue;
    }
    const anchors: string[] = [], seen = new Set<string>();
    for (const candidate of reference.querySelectorAll('a[href]')) {
      const href = candidate.getAttribute('href')?.trim();
      if (!href || !/^https?:/i.test(href) || !safeExternalLink(href) || seen.has(href)) continue;
      seen.add(href);
      const anchor = document.createElement('a'); anchor.href = href;
      anchor.textContent = new URL(href).hostname;
      anchor.title = candidate.textContent?.trim().slice(0, 500) || label('Source');
      anchors.push(anchor.outerHTML);
    }
    if (anchors.length) links.set(marker, ` (${anchors.join(', ')})`);
  }
  return links;
}

/**
 * Gemini's inline citation directive, `:chatgpt-content-reference{index="0"}` at the end of a
 * sentence, which its page draws as a source pill ("arXiv +2") and plain Markdown shows raw. The
 * directive names an index into the reply's references. When the reply was recorded with them,
 * the pill and every source behind it come from that exact index. Otherwise a pill is taken from
 * the page's own rendering only when the prose before it matches the prose before the directive,
 * as `citationLabels` proves native citation ranges. An unproven directive is dropped: never raw,
 * and never a guessed destination.
 */
const INLINE_REFERENCE = /^:{1,2}chatgpt-content-reference\{[^}\n]*\}/;
/** The sources behind one pill, and how many more its page counted than the recording holds. */
export interface CitationPill { sources: MessageReference['sources']; unrecorded: number }

function citationPills(source: string, capture?: StoredText): Map<number, CitationPill> {
  const pills = new Map<number, CitationPill>();
  if (!capture?.text || capture.truncated || capture.text.length > MAX_MESSAGE_MARKUP) return pills;
  const template = document.createElement('template');
  template.innerHTML = capture.text;
  const captured = [...template.content.querySelectorAll('a[data-testid="chatgpt-citation"]')];
  if (!captured.length) return pills;
  // Other native citations are pills on the page too; their words are not prose.
  const pillOf = (element: Element): number => captured.indexOf(element);
  const capturedPrefixes = prosePrefixes(template.content, element => {
    const at = pillOf(element);
    return at >= 0 ? `pill:${at}` : element.hasAttribute('data-content-reference-start') ? 'native' : null;
  });
  const probeAttribute = `data-cos-probe-${Math.random().toString(36).slice(2)}`;
  let probes = 0;
  const probeParser = new Marked({ gfm: true, extensions: [{
    name: 'inlineReferenceProbe', level: 'inline',
    start: value => { const at = value.search(/:{1,2}chatgpt-content-reference\{|\uE200/); return at < 0 ? undefined : at; },
    tokenizer(value) {
      const reference = value.match(INLINE_REFERENCE);
      if (reference) return { type: 'inlineReferenceProbe', raw: reference[0], probe: probes++ };
      const native = value.match(PROVIDER_URL) ?? value.match(PROVIDER_CITATION);
      return native ? { type: 'inlineReferenceProbe', raw: native[0], probe: -1 } : undefined;
    },
    renderer(token) {
      const probe = Number((token as unknown as { probe: number }).probe);
      return probe >= 0 ? `<span ${probeAttribute}="${probe}"></span>` : '';
    }
  }] });
  const canonical = document.createElement('template');
  canonical.innerHTML = probeParser.parse(source, { async: false, gfm: true });
  const canonicalPrefixes = prosePrefixes(canonical.content, element => {
    const value = element.getAttribute(probeAttribute);
    return value !== null && /^\d+$/.test(value) ? `probe:${value}` : null;
  });
  const used = new Set<number>();
  for (let probe = 0; probe < probes; probe++) {
    const prefix = canonicalPrefixes.get(`probe:${probe}`);
    if (prefix === undefined) continue;
    // In page order, the first unused pill whose preceding prose is this directive's.
    const at = captured.findIndex((_, index) => !used.has(index) && capturedPrefixes.get(`pill:${index}`) === prefix);
    if (at < 0) continue;
    used.add(at);
    const anchor = captured[at]!;
    const href = anchor.getAttribute('href')?.trim();
    if (!href || !/^https?:/i.test(href) || !safeExternalLink(href)) continue;
    const moreNode = [...anchor.querySelectorAll('[aria-hidden="true"]')].find(node => /^\+\d{1,3}$/.test(node.textContent?.trim() ?? ''));
    const more = moreNode ? Number(moreNode.textContent!.trim().slice(1)) : 0;
    const label = (anchor.textContent ?? '').replace(moreNode?.textContent ?? '', '').replace(/\s+/g, ' ').trim().slice(0, 80);
    // The page's label reads "Source: Title, URL, N additional sources".
    const described = anchor.getAttribute('aria-label') ?? '';
    const title = label && described.startsWith(`${label}: `) ? described.slice(label.length + 2).split(`, ${href}`)[0]!.trim() : '';
    pills.set(probe, { sources: [{ title: title.slice(0, 300) || href, url: href, ...(label ? { source: label } : {}) }], unrecorded: more });
  }
  return pills;
}

const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);

const PILL_PLACEHOLDER = /^\uE000(\d{1,4})\uE001$/;

/** Parse native reference syntax without altering literal examples inside Markdown code. */
export function providerReferenceMarkup(text: string, capture: StoredText | undefined, references: readonly MessageReference[] | undefined, label: (text: string) => string) {
  const citations = text.includes('\uE200') ? citationLabels(text, capture, label) : new Map<string, string>();
  const pills = text.includes('chatgpt-content-reference{') ? citationPills(text, capture) : new Map<number, CitationPill>();
  const byIndex = new Map((references ?? []).map(reference => [reference.index, reference]));
  let directives = 0;
  // An inline tokenizer leaves literal citation examples inside code spans/fences intact.
  const extensions: TokenizerAndRendererExtension[] = [{
    name: 'inlineReference', level: 'inline',
    start: value => { const at = value.search(/:{1,2}chatgpt-content-reference\{/); return at < 0 ? undefined : at; },
    tokenizer(value) { const match = value.match(INLINE_REFERENCE); return match ? { type: 'inlineReference', raw: match[0], probe: directives++ } : undefined; },
    renderer(token) {
      // A proven pill travels the sanitiser as a plain link; the pill itself is drawn afterwards.
      const probe = Number((token as unknown as { probe: number }).probe);
      const index = token.raw.match(/\bindex="(\d{1,4})"/)?.[1];
      const recorded = index === undefined ? undefined : byIndex.get(Number(index));
      const sources = recorded?.sources.filter(source => /^https?:/i.test(source.url) && safeExternalLink(source.url));
      if (sources?.length) pills.set(probe, { sources, unrecorded: 0 });
      const pill = pills.get(probe);
      return pill ? `<a href="${escapeHtml(pill.sources[0]!.url)}">\uE000${probe}\uE001</a>` : '';
    }
  }, {
    name: 'providerReference', level: 'inline',
    start: value => value.indexOf('\uE200'),
    tokenizer(value) { const match = value.match(PROVIDER_URL) ?? value.match(PROVIDER_CITATION) ?? value.match(PROVIDER_WIDGET); return match ? { type: 'providerReference', raw: match[0] } : undefined; },
    renderer(token) {
      // A named thing Gemini links in its own page (`entity["people","Euclides"]`): its name, in the sentence.
      if (PROVIDER_ENTITY.test(token.raw)) {
        let name: unknown;
        try { name = (JSON.parse(token.raw.slice('entity'.length, -1)) as unknown[])[1]; } catch { name = undefined; }
        return typeof name === 'string' && name.trim() ? `<strong>${escapeHtml(name)}</strong>` : '';
      }
      if (!PROVIDER_URL.test(token.raw) && !PROVIDER_CITATION.test(token.raw)) return '';
      const url = token.raw.match(PROVIDER_URL);
      if (url) {
        // Unlike opaque citation IDs, a native url token already carries its exact
        // authored label and destination. Captured React anchors may have no href.
        const link = document.createElement('a'); link.textContent = url[1] || url[2] || label('Link');
        if (safeExternalLink(url[2] ?? '')) link.setAttribute('href', url[2]!);
        return link.outerHTML;
      }
      if (citations.has(token.raw)) return citations.get(token.raw)!;
      if (token.raw.startsWith('\uE200filecite\uE202')) return '';
      const missing = document.createElement('span');
      missing.title = label('The recording does not include this source URL');
      missing.textContent = label('[source link unavailable]');
      return missing.outerHTML;
    }
  }];
  return { extensions, mount(box: HTMLElement, renderPill: (pill: CitationPill) => HTMLElement) {
    if (!pills.size) return;
    for (const anchor of box.querySelectorAll('a[href]')) {
      const probe = anchor.textContent?.match(PILL_PLACEHOLDER)?.[1];
      const pill = probe === undefined ? undefined : pills.get(Number(probe));
      if (pill) anchor.replaceWith(renderPill(pill));
    }
  } };
}
