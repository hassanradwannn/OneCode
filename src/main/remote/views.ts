import type { ControlApiEvents, ControlApiSession, ControlApiSessionDetail, ControlApiSessionList } from '../../shared/control-api.js';
import { chatProviderForStoredConversation } from '../../shared/chat-provider.js';
import type { RemoteSession } from '../../shared/remote.js';
import { listInputs } from '../session/input.js';
import { projectEvent, serveRead } from '../control-reads.js';
import { getSession, readLatestUserMessage, readRecentEvents, readRecordedQuestions, readSessionPlan, readSessionUserRequests } from '../session/store.js';
import { RECOVERY_EVENT_KINDS, recoveryEpisode } from '../../shared/recovery.js';
import { redactSecretText } from '../redaction.js';
import { selectedChatReadinessFor } from '../bridge.js';
import { approvalCardView } from '../approval-wait.js';

/** Opening chats project the outbox's frozen provider, never the mutable default. */
export async function remoteRead(route: string, params: URLSearchParams): Promise<unknown> {
  const view = await serveRead(route, params, { remote: true });
  if (!route.startsWith('/v1/sessions') || !view) return view;
  if (route.endsWith('/events')) {
    const page = view as ControlApiEvents;
    if (params.has('from') || params.has('before') || params.has('after') || params.has('kinds') || page.nextBefore == null) return page;
    // A long current turn can fill the whole recent page. Keep its saved user
    // question visible without letting it change either pagination cursor.
    const sessionId = route.split('/')[3];
    if (!sessionId) return page;
    const session = await getSession(sessionId);
    const visibleQuestions = new Set(page.events.filter(row => row.kind === 'user_message').map(row => row.messageId));
    const questionIds = new Set(page.events.flatMap(row => {
      const id = row.turnId && session?.timelineTurns?.[row.turnId]?.questionId;
      return id && !visibleQuestions.has(id) ? [id] : [];
    }));
    const missingQuestions = new Set([...questionIds].slice(0, 12));
    const questions = await readRecordedQuestions(sessionId, missingQuestions);
    const latest = await readLatestUserMessage(sessionId);
    if (latest?.messageId && !visibleQuestions.has(latest.messageId) && !missingQuestions.has(latest.messageId)) questions.push(latest);
    return { ...page, events: [...questions.map(row => projectEvent(row, params.get('rich') === '1', true)), ...page.events] } satisfies ControlApiEvents;
  }
  const inputs = await listInputs();
  const session = (row: ControlApiSession): RemoteSession => ({ ...row, provider: chatProviderForStoredConversation(row.conversationId) ??
    inputs.find(input => input.opening && input.sessionId === row.id)?.chatProvider ?? null });
  if (route === '/v1/sessions') { const list = view as ControlApiSessionList; return { ...list, sessions: list.sessions.map(session) }; }
  const detail = view as ControlApiSessionDetail;
  const id = detail.session.id;
  const [stored, plan, steps, recent] = await Promise.all([getSession(id), readSessionPlan(id), readSessionUserRequests(id).catch(() => []),
    params.get('live') === '1' ? readRecentEvents(id, 120, { kinds: [...RECOVERY_EVENT_KINDS] }).catch(() => []) : []]);
  const selection = stored?.selectedModel;
  const recovery = recoveryEpisode(recent);
  const rawCard = stored?.conversationId ? approvalCardView(stored.conversationId) : null;
  const approvalCard = rawCard ? { ...rawCard, lines: rawCard.lines.map(redactSecretText) } : null;
  return { ...detail, session: session(detail.session),
    userRequests: steps.map(({ command, purpose, constraints, expected, ...step }) => ({ ...step, purpose: redactSecretText(purpose),
      ...(command && command === redactSecretText(command) ? { command } : {}),
      ...(constraints ? { constraints: redactSecretText(constraints) } : {}), ...(expected ? { expected: expected.map(value => redactSecretText(value)) } : {}) })),
    recoveryEpisode: recovery ? { ...recovery, items: recovery.items.map(item => ({ time: item.time, text: redactSecretText(item.text) })) } : null,
    approvalCard,
    providerReadiness: selectedChatReadinessFor(detail.session.id, stored?.conversationId ?? null),
    selection: selection?.conversationId === detail.session.conversationId
      ? { model: selection.model, ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}), ...(selection.modelSurface ? { modelSurface: selection.modelSurface } : {}) } : null,
    plan: plan ? { updatedAt: plan.updatedAt, ...(plan.explanation ? { explanation: redactSecretText(plan.explanation) } : {}),
      plan: plan.plan.map(step => ({ step: redactSecretText(step.step), status: step.status,
        ...(step.details ? { details: redactSecretText(step.details) } : {}) })) } : null };
}
