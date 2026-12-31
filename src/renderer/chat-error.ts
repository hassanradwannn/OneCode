import { providerText } from './provider-text.js';
import type { SessionEvent } from '../shared/session.js';
import type { ChatProvider } from '../shared/chat-provider.js';
import { positionOf } from '../shared/chronology.js';
import { chatErrorMessageKey, isConversationDeleted } from '../shared/chat-error.js';
import { currentLanguage, t } from './i18n.js';
import { HISTORY_RATE_LIMIT_TEXT, neutralChatErrorCopy } from '../shared/provider-copy.js';
import { usageLimitResetText, usageLimitTitle } from '../shared/provider-usage-limit.js';

type ChatError = Extract<SessionEvent, { kind: 'chat_error' }>;

/** Project legacy reload duplicates without rewriting their forensic history. */
export function duplicateChatErrors(history: readonly SessionEvent[]): Set<number> {
  const duplicates = new Set<number>();
  let question: number | undefined;
  const notices = new Map<string, number>();
  for (const event of [...history].sort((a, b) => positionOf(a) - positionOf(b))) {
    if (event.kind === 'user_message') { question = positionOf(event); notices.clear(); }
    if (event.kind !== 'chat_error' || event.recoverable !== true || question === undefined) continue;
    const key = chatErrorMessageKey(event.message.text, true);
    if (notices.has(key)) duplicates.add(event.seq);
    else notices.set(key, event.seq);
  }
  return duplicates;
}

/** The retry time as a clock time, with the day when the wait ends on another day than the notice. */
function retryTime(retryAt: number, noticedAt: number): string {
  const at = new Date(retryAt), language = currentLanguage();
  const clock = at.toLocaleTimeString(language, { hour: 'numeric', minute: '2-digit' });
  return at.toDateString() === new Date(noticedAt).toDateString() ? clock
    : `${at.toLocaleDateString(language, { month: 'short', day: 'numeric' })}, ${clock}`;
}

/**
 * Notices already seen resolved. Resolution is final (the turn later completed), but the rows that
 * prove it can lie outside the loaded page: scrolling up dropped them and drew the notice red again,
 * green once they reloaded, red on the next page (2026-10-12).
 */
const resolvedNotices = new Set<string>();
const RESOLVED_NOTICES_LIMIT = 1000;
const noticeKey = (error: ChatError): string => `${error.seq}:${error.time}:${error.turnId ?? ''}:${error.message.text}`;

/** Presentation only: never infer send/reload authority from error prose. */
export function chatErrorPresentation(error: ChatError, history: readonly SessionEvent[] = [], provider?: ChatProvider) {
  const text = error.message.text.trim();
  if (provider === 'ollama' && error.source === 'app' && error.turnId?.startsWith('api-')) {
    return { title: t('Ollama response did not complete'), message: text, resolved: false, reloaded: false,
      next: t('Your message is saved. Check the local Ollama server for details, then send a follow-up to continue.') };
  }
  if (provider === 'strata' && error.source === 'app' && error.turnId?.startsWith('api-')) {
    return { title: t('Strata response did not complete'), message: text, resolved: false, reloaded: false,
      next: t('Your message is saved. Check the local Strata server for details, then send a follow-up to continue.') };
  }
  if (error.source === 'app' && error.turnId?.startsWith('or-')) {
    const truncated = text === 'TRUNCATED_COMPLETION' || text.includes('(TRUNCATED_COMPLETION)');
    return {
      title: truncated ? t('OpenRouter response reached its output limit') : t('OpenRouter API request did not complete'),
      message: truncated
        ? t('The upstream model stopped at its completion-token limit before finishing. High reasoning may consume part of this budget.')
        : text,
      resolved: false, reloaded: false,
      next: /\bCONTEXT_LIMIT\b|COMPACTION_/.test(text)
        ? t('Saved history and running tasks are retained. Use Compact context in this chat, then send Continue. If compaction cannot fit the original request, choose a model with a larger context window.')
        : t('Saved results and background tasks are retained. Transient model requests are retried automatically. If recovery was exhausted or the error needs attention, address the reason above and send Continue to resume from saved results.')
    };
  }
  if (error.usageLimit) {
    const reset = usageLimitResetText(error.usageLimit, currentLanguage());
    return { title: t(usageLimitTitle(error.usageLimit)), message: text, resolved: false, reloaded: false,
      next: reset ? t('Reset reported: {0}. Check the provider and retry manually when access is available.', [reset])
        : t('The provider did not report a reset time. Check the chat and retry manually when access is available.') };
  }
  if (isConversationDeleted(text)) return { title: providerText('Chat deleted in Gemini'),
    message: providerText('Gemini no longer has this chat, so nothing more can be sent to it.'),
    next: t('Start a new chat to continue. This history stays in the app.'), resolved: false, reloaded: false };
  const thinking = text === 'Thinking failed';
  const stalled = text.startsWith('No visible progress for ten minutes.');
  const historyWait = neutralChatErrorCopy(text) === HISTORY_RATE_LIMIT_TEXT;
  const title = historyWait ? t('Chat history reload paused') : thinking ? t('Thinking failed') : stalled ? t('Response stalled')
    : error.recoverable === true ? t('Connection interrupted') : providerText('Gemini reported a problem');
  // Older recordings described our open-turn bookkeeping as native generation.
  const message = thinking ? providerText('Gemini’s page reported a failure. This does not prove the work stopped.')
    : stalled ? t('No visible progress for ten minutes. The app could not confirm that this turn finished.') : neutralChatErrorCopy(error.message.text);
  let next = historyWait
    ? error.retryAt ? t('OneCode will wait until {0} before retrying the history load. This wait does not describe the model’s context capacity.', [retryTime(error.retryAt, error.time)])
      : t('OneCode is waiting before retrying the history load. This wait does not describe the model’s context capacity.')
    : error.blocking === true
    ? error.retryAt
      ? providerText('Gemini asked to wait until at least {0}. After that the app continues by itself. Reloading cannot remove this limit.', [retryTime(error.retryAt, error.time)])
      : providerText('Wait until Gemini allows requests again, then retry. Reloading cannot remove this limit.')
    : thinking
      ? t('You can send a follow-up. Automatic recovery, when allowed, refreshes the page and waits five minutes before a queued continuation; new work postpones it.')
      : error.recoverable === true || stalled
        ? providerText('The app will try to refresh this chat when recovery is eligible. A refresh does not resend your message. If it stays stuck, open Gemini and check the page before retrying.')
        : providerText('Open this chat in Gemini and check the error. If your message is already there, do not send it again; otherwise retry when the page is ready.');

  // Use the existing recorded repair row, bounded by the next question/error.
  // Never borrow another turn's recovery, or treat a reload receipt as completion.
  let repair: Extract<SessionEvent, { kind: 'progress' }> | undefined;
  let continued = 0;
  let completed = 0;
  const duplicates = duplicateChatErrors(history);
  const question = history.filter(event => event.kind === 'user_message' && positionOf(event) < error.seq)
    .reduce((latest, event) => Math.max(latest, positionOf(event)), 0);
  // The error budget belongs to this question, including an earlier, different
  // transport notice. Only a confirmed app receipt can explain a spent reload.
  const earlierReload = question && error.recoverable === true ? history.find(event =>
    event.kind === 'progress' && event.source === 'app' && event.progressId?.startsWith('browser-repair:') &&
    positionOf(event) > question && event.seq < error.seq &&
    /^(?:Reloaded|Reopened) chat to recover an interrupted response\.$/.test(event.message.text)) : undefined;
  for (const event of [...history].sort((a, b) => positionOf(a) - positionOf(b))) {
    if ((event.kind === 'assistant_message' ? event.seq : positionOf(event)) <= error.seq || duplicates.has(event.seq)) continue;
    if (event.kind === 'user_message' || event.kind === 'chat_error' ||
        (!question && event.kind === 'turn_start' && event.turnId !== error.turnId)) break;
    if (error.turnId && event.turnId === error.turnId && event.kind === 'turn_end' && event.outcome === 'completed') {
      completed = Math.max(completed, event.seq);
    }
    if (question && event.kind === 'assistant_message' && positionOf(event) > question && event.final === true &&
        (event.finalContentSeq ?? event.seq) > error.seq) completed = Math.max(completed, event.finalContentSeq ?? event.seq);
    if ((question || (error.turnId && event.turnId === error.turnId)) && event.time > error.time &&
        (event.kind === 'tool_call' || (event.kind === 'turn_start' && event.source === 'app'))) {
      continued = Math.max(continued, positionOf(event));
    }
    if (event.source === 'app' && event.kind === 'progress' && event.progressId?.startsWith('browser-repair:') &&
        (question || !event.turnId || (!!error.turnId && event.turnId === error.turnId))) repair = event;
  }
  // The memory answers only when this page holds no completion of its own; a completion followed
  // by more work on this page outranks it, as it always did.
  if (completed && completed <= continued) resolvedNotices.delete(noticeKey(error));
  if (completed > continued || (!completed && resolvedNotices.has(noticeKey(error)))) {
    if (resolvedNotices.size >= RESOLVED_NOTICES_LIMIT) resolvedNotices.delete(resolvedNotices.values().next().value!);
    resolvedNotices.add(noticeKey(error));
    return { title: t('Response completed'), message, resolved: true, reloaded: false,
      next: t('OneCode observed the completed response after this notice. This does not confirm that every task step succeeded.') };
  }
  const reloaded = error.blocking !== true && !!repair && /^(?:Reloaded|Reopened) chat\b/.test(repair.message.text);
  const errorReloaded = earlierReload || (reloaded && repair?.message.text.endsWith('an interrupted response.'));
  const reloadPolicy = errorReloaded && error.blocking !== true
    ? t('We reload on an error only once per chat and turn. Further errors wait for tool calls to stop and the silence window before another reload.') : '';
  if (repair && error.blocking !== true) next = `${repair.message.text} ${thinking
    ? t('You can send a follow-up. After a confirmed refresh, automatic continuation waits five minutes and checks for new work before sending.')
    : reloadPolicy || providerText('Queued messages still wait until sending is safe. If the chat stays stuck, open Gemini and check the page before retrying.')}`;
  else if (reloadPolicy) next = `${t('This turn already received its automatic error reload.')} ${reloadPolicy}`;
  if (continued) {
    const work = t('Work continued after this notice.');
    next = repair || reloadPolicy ? `${next} ${work}` : t('Work continued after this notice. Automatic continuation waits for work to settle; the failed page alone does not trigger another message.');
  } else if (reloaded && reloadPolicy) next += ` ${t('Queued messages still wait until sending is safe.')}`;
  return { title: reloaded ? t('Chat page refreshed; recovery pending') : title, message, next, resolved: false, reloaded };
}
