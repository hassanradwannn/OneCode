import type { ControlApiSession, ControlApiSessionDetail, ControlApiSessionList } from '../../shared/control-api.js';
import { chatProviderForStoredConversation } from '../../shared/chat-provider.js';
import type { RemoteSession } from '../../shared/remote.js';
import { listInputs } from '../session/input.js';
import { serveRead } from '../control-reads.js';
import { getSession, readRecentEvents, readSessionPlan, readSessionUserRequests } from '../session/store.js';
import { RECOVERY_EVENT_KINDS, recoveryEpisode } from '../../shared/recovery.js';
import { redactSecretText } from '../redaction.js';
import { selectedChatReadinessFor } from '../bridge.js';
import { approvalCardView } from '../approval-wait.js';

/** Opening chats project the outbox's frozen provider, never the mutable default. */
export async function remoteRead(route: string, params: URLSearchParams): Promise<unknown> {
  const view = await serveRead(route, params, { remote: true });
  if (!route.startsWith('/v1/sessions') || route.endsWith('/events') || !view) return view;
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
