import { currentLanguage, ui, t } from './i18n.js';
import type { Config } from '../shared/types.js';
import type { SessionSummary } from '../shared/session.js';
import type { ReasoningEffort } from '../shared/session.js';
import { isProModel } from '../shared/chat-models.js';
import { modelContextWindow } from './chat-models.js';
import { isBrowserChatProvider, type ChatProvider } from '../shared/chat-provider.js';
import { providerContextPolicy } from '../shared/provider-context.js';

/**
 * A short token count in the interface language. Some locales
 * (German, for one) do not abbreviate thousands in compact notation, which turned the chip
 * into "6992 / 533.333"; those fall back to a translated thousands unit.
 */
export function compactTokens(value: number, language: string): string {
  const compact = new Intl.NumberFormat(language, { notation: 'compact', maximumFractionDigits: 0 }).format(value);
  if (value < 10_000 || value >= 1_000_000 || /[^\d\s.,\u00a0\u202f']/.test(compact)) return compact;
  return t('{0}K', [new Intl.NumberFormat(language, { maximumFractionDigits: 0 }).format(Math.round(value / 1000))]);
}

/** Recorder estimates, never a claim about the provider's exact context window. */
export function paintContextMeter(session: SessionSummary | null, config: Config,
  composer: { model: string; reasoningEffort: ReasoningEffort | null } | null = null,
  provider: ChatProvider = config.ui?.chatProvider ?? 'gemini',apiContext:{tokens:number;limit:number}|null=null): void {
  const button = document.getElementById('contextMeterButton');
  const panel = document.getElementById('contextMeterInfo');
  const arc = document.getElementById('contextMeterArc');
  if (!button || !panel || !arc) return;
  const api = !isBrowserChatProvider(provider);
  const used = Math.max(0, api ? apiContext?.tokens ?? 0 : session?.contextTokens ?? 0);
  // The picker owns the next send choice; the recording may still describe the
  // preceding turn (or not exist yet in a new chat).
  const observed = session?.selectedModel;
  const selection = composer ?? (observed?.conversationId === session?.conversationId ? observed : null);
  const pro = !api && isProModel(selection?.model, selection?.reasoningEffort ?? undefined);
  const observedLimit = api ? modelContextWindow(provider, selection?.model) ?? apiContext?.limit : undefined;
  const { limit, threshold, auto } = providerContextPolicy(config, provider, observedLimit);
  const showLimit = limit > 0;
  const percent = limit > 0 ? Math.round(used / limit * 100) : 0;
  const boundedPercent = Math.min(100, percent);
  arc.setAttribute('stroke-dasharray', `${!showLimit ? 0 : boundedPercent * 0.377} 37.7`);
  const tokens = () => new Intl.NumberFormat(currentLanguage()).format(used);
  const root = document.getElementById('contextMeter')!;
  const values = root.dataset.display === 'values';
  const compact = document.getElementById('contextMeterCompact');
  const short = (value: number) => compactTokens(value, currentLanguage());
  const counts = () => !showLimit ? short(used) : `${short(used)} / ${short(limit)}`;
  if (compact) {
    ui(compact, 'textContent', () => values || !showLimit ? counts() : `${percent}%`);
  }
  const exact = (value: number) => new Intl.NumberFormat(currentLanguage()).format(value);
  const autoText = () => pro ? t('Auto-compaction off for Pro') : !auto ? t('Auto-compaction off')
    : threshold ? t('Auto-compaction at {0} tokens', [exact(threshold)]) : t('Automatic compaction enabled');
  const description = () => [t('Session context · estimated'), showLimit
    ? t('{0} / {1} estimated tokens · {2}%', [tokens(), exact(limit), percent])
    : t('{0} tokens used', [tokens()]), autoText()].join('\n');
  ui(document.getElementById('contextTokens')!, 'textContent', () => short(used));
  const limitRow = document.getElementById('contextLimit');
  if (limitRow) {
    ui(limitRow, 'textContent', () => showLimit ? short(limit) : '—');
    const label = limitRow.previousElementSibling;
    if (label) ui(label, 'textContent', () => api ? t('Effective model context (estimate)') : t('OneCode reference'));
  }
  ui(document.getElementById('contextPercent')!, 'textContent', () => showLimit ? String(percent) + '%' : '—');
  ui(document.getElementById('contextThreshold')!, 'textContent', autoText);
  const progress = panel.querySelector<HTMLElement>('.context-progress')!;
  progress.hidden = !showLimit;
  progress.style.setProperty('--context-used', `${boundedPercent}%`);
  progress.setAttribute('aria-valuenow', String(boundedPercent));
  const display = document.getElementById('contextDisplay') as HTMLButtonElement;
  ui(display.querySelector('span')!, 'textContent', () => values ? t('Show percentage') : t('Show token values'));
  display.onclick = () => {
    root.dataset.display = values ? 'percent' : 'values';
    paintContextMeter(session, config, composer, provider,apiContext);
  };
  ui(button, 'aria-label', () => description().replaceAll('\n', '. '));
}

export function initContextMeter(): void {
  const root = document.getElementById('contextMeter');
  const button = document.getElementById('contextMeterButton');
  if (!root || !button) return;
  const close = () => { root.classList.remove('pinned'); button.setAttribute('aria-expanded', 'false'); };
  button.setAttribute('aria-haspopup', 'dialog');
  button.addEventListener('click', () => { const open = root.classList.toggle('pinned'); button.setAttribute('aria-expanded', String(open)); });
  document.addEventListener('click', event => { if (event.target instanceof Node && !root.contains(event.target)) close(); });
  root.addEventListener('keydown', event => { if (event.key === 'Escape') { close(); button.focus(); event.stopPropagation(); } });
  for (const id of ['compactSession', 'cancelCompaction']) {
    document.getElementById(id)?.addEventListener('click', () => { close(); button.focus(); });
  }
}
