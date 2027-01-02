import { chatScheduler } from '../chat-schedules.js';
import { z } from 'zod';
import { CHAT_PROVIDERS, chatProviderForConversation, isBrowserChatProvider } from '../../shared/chat-provider.js';
import { REASONING_EFFORTS } from '../../shared/session.js';
import { getSession, renameSession } from '../session/store.js';
import { sendDesktopInput, cancelDesktopInput, sendQueuedDesktopInputNow } from '../session/start-input.js';
import { applyWrittenFolderApproval } from '../root-approval.js';
import { cancelInput, listInputs } from '../session/input.js';
import { cancelSessionCompaction, compactSession, ensureSelectedChatReady, sessionControlsFor, stopSessionTurn } from '../bridge.js';
import { getChatModels, startChatModelDiscovery } from '../chat-models.js';
import { resolveChatModel } from '../../shared/chat-models.js';
import { projectInput } from '../control-reads.js';
import { saveRemotePreferences } from './preferences.js';
import { attachmentSchema } from '../session/input-attachments.js';
import { MAX_MESSAGE_ATTACHMENTS } from '../../shared/input.js';
import { draftTaskPlan, goalBackendFor } from '../goal.js';
import { runTaskRequest, cancelTaskRequest } from '../task-request.js';
import { getProject, moveChatToProject } from '../projects.js';
import { answerUserRequest } from '../session/store.js';
import { userRequestAnswerSchema } from '../../shared/user-requests.js';
import { requestApprovalAnswer } from '../approval-wait.js';
import { logInfo } from '../logger.js';

const sessionId = z.string().regex(/^[0-9a-z-]{8,64}$/);
const send = z.object({ action: z.literal('send'), id: z.string().uuid(), sessionId: sessionId.nullable(), provider: z.enum(CHAT_PROVIDERS),
  text: z.string().trim().min(1).max(64_000), model: z.string().max(200).nullable(), reasoningEffort: z.enum(REASONING_EFFORTS).nullable(),
  modelSurface: z.enum(['chat', 'work']).optional(),
  expectedConversationId: z.string().min(1).max(256).optional(),
  expectedTurnId: z.string().min(1).max(256).nullable(), afterTurn: z.boolean().optional(), automation: z.enum(['off', 'goal', 'loop']).optional(),
  attachments: z.array(attachmentSchema).max(MAX_MESSAGE_ATTACHMENTS).optional(),
  projectId: z.string().uuid().nullable().optional(),
  plan: z.array(z.string().trim().min(1).max(16000)).min(1).max(12).refine(stages => JSON.stringify(stages).length <= 12000).optional() }).strict();
export const remoteActionSchema = z.discriminatedUnion('action', [send,
  z.object({ action: z.literal('answerUserRequest'), id: z.string().uuid(), sessionId, requestId: z.string().uuid(), answer: userRequestAnswerSchema }).strict(),
  z.object({ action: z.literal('answerApproval'), id: z.string().uuid(), sessionId, cardId: z.string().regex(/^[A-Za-z0-9-]{8,64}$/u), choice: z.enum(['allow', 'always', 'deny']) }).strict(),
  z.object({ action: z.literal('moveChatToProject'), id: z.string().uuid(), sessionId, projectId: z.string().uuid().nullable(),
    expectedProjectId: z.string().uuid().nullable() }).strict(),
  z.object({ action: z.literal('selectChat'), id: z.string().uuid(), sessionId }).strict(),
  z.object({ action: z.literal('cancelSchedule'), id: z.string().uuid(), scheduleId: z.string().uuid() }).strict(),
  z.object({ action: z.literal('draftPlan'), id: z.string().uuid(), text: z.string().trim().min(1).max(16000) }).strict(),
  z.object({ action: z.literal('cancelPlan'), id: z.string().uuid(), requestId: z.string().uuid() }).strict(),
  z.object({ action: z.literal('stop'), id: z.string().uuid(), sessionId, expectedTurnId: z.string().min(1).max(256) }).strict(),
  z.object({ action: z.literal('compact'), id: z.string().uuid(), sessionId, expectedConversationId: z.string().min(1).max(256) }).strict(),
  z.object({ action: z.literal('cancelCompaction'), id: z.string().uuid(), sessionId, expectedConversationId: z.string().min(1).max(256) }).strict(),
  z.object({ action: z.literal('rename'), id: z.string().uuid(), sessionId, title: z.string().trim().min(1).max(120), expectedTitle: z.string().max(120) }).strict(),
  z.object({ action: z.literal('cancel'), id: z.string().uuid(), inputId: z.string().uuid() }).strict(),
  z.object({ action: z.literal('dismissInputNotice'), id: z.string().uuid(), sessionId, inputId: z.string().uuid() }).strict(),
  z.object({ action: z.literal('sendQueuedNow'), id: z.string().uuid(), sessionId, inputId: z.string().uuid(),
    expectedTurnId: z.string().min(1).max(256).nullable() }).strict(),
  z.object({ action: z.literal('refreshModels'), id: z.string().uuid(), provider: z.enum(CHAT_PROVIDERS),
    model: z.string().min(1).max(200).regex(/^[^\u0000-\u001f\u007f]+$/).optional() }).strict(),
  z.object({ action: z.literal('rememberOllamaModel'), id: z.string().uuid(), model: z.string().min(1).max(200) }).strict(),
  z.object({ action: z.literal('rememberStrataModel'), id: z.string().uuid(), model: z.string().min(1).max(200) }).strict(),
  z.object({ action: z.literal('preferences'), id: z.string().uuid(), expectedRevision: z.string().regex(/^[0-9a-f]{64}$/), changes: z.unknown() }).strict()
]);
export async function remoteAction(body: z.infer<typeof remoteActionSchema>): Promise<unknown> {
  if (body.action === 'moveChatToProject') return moveChatToProject(body.sessionId, body.projectId, body.expectedProjectId);
  if (body.action === 'answerUserRequest') {
    const answer = await answerUserRequest(body.sessionId, body.requestId, body.answer);
    if (!answer) throw new Error('This step changed or is unavailable.');
    return { id: answer.id, state: answer.state, answeredAt: answer.answeredAt };
  }
  if (body.action === 'draftPlan') {
    const backend = goalBackendFor('goal') === 'api' ? 'api' : 'chatgpt';
    return runTaskRequest(body.id, JSON.stringify(['plan', body.text, backend]), signal => draftTaskPlan(body.text, backend, undefined, signal), () => undefined);
  }
  if (body.action === 'cancelSchedule') return chatScheduler.change(body.scheduleId, { enabled: false });
  if (body.action === 'cancelPlan') return { cancelled: cancelTaskRequest(body.requestId) };
  if (body.action === 'preferences') return saveRemotePreferences({ expectedRevision: body.expectedRevision, changes: body.changes });
  if (body.action === 'rememberOllamaModel') {
    await (await import('../ollama/catalog.js')).rememberOllamaModel(body.model);
    return { remembered: true };
  }
  if (body.action === 'rememberStrataModel') {
    await (await import('../strata/catalog.js')).rememberStrataModel(body.model);
    return { remembered: true };
  }
  if (body.action === 'refreshModels') return body.model === undefined ? startChatModelDiscovery(true, body.provider)
    : startChatModelDiscovery(true, body.provider, body.model);
  if (body.action === 'cancel') return { cancelled: await cancelDesktopInput(body.inputId) };
  if (body.action === 'dismissInputNotice') {
    if (!await cancelInput(body.inputId, { noticeSessionId: body.sessionId })) throw new Error('This notice is no longer available.');
    return { dismissed: true };
  }
  const session = body.sessionId ? await getSession(body.sessionId) : null;
  if (body.sessionId && !session?.conversationId) throw new Error('This task has no attached provider chat.');
  if (body.action === 'selectChat') return session?.conversationId && !isBrowserChatProvider(chatProviderForConversation(session.conversationId))
    ? { ready: true, sessionId: body.sessionId, conversationId: session.conversationId }
    : ensureSelectedChatReady(body.sessionId);
  if (body.action === 'answerApproval') {
    const answer = requestApprovalAnswer(session!.conversationId!, body.cardId, body.choice);
    if (!answer.ok) throw new Error(
      answer.error === 'card_changed' ? 'The provider showed a different approval card. Refresh and answer the current one.'
        : answer.error === 'allow_unavailable' ? 'That approval choice is not available on this card.'
          : answer.error === 'answer_pending' ? 'An answer is already being sent to the browser.'
            : 'No active approval card is waiting in this chat.'
    );
    logInfo(`approval card: remote user chose ${body.choice} for ${session!.conversationId}`);
    return { ok: true };
  }
  if (body.action === 'rename') { await renameSession(body.sessionId, body.title, 'manual', undefined, body.expectedTitle); return { title: body.title }; }
  if (body.action === 'stop') return stopSessionTurn(body.sessionId, body.expectedTurnId);
  if (body.action === 'compact' || body.action === 'cancelCompaction') {
    if (session?.conversationId !== body.expectedConversationId) throw new Error('This chat changed. Open its latest conversation.');
    return body.action === 'compact' ? compactSession(body.sessionId, body.expectedConversationId)
      : cancelSessionCompaction(body.sessionId, body.expectedConversationId);
  }
  if (body.action === 'sendQueuedNow') {
    const input = (await listInputs()).find(row => row.id === body.inputId);
    if (input?.sessionId !== body.sessionId || input.conversationId !== session?.conversationId)
      throw new Error('This message is no longer queued in this chat.');
    if (!await sendQueuedDesktopInputNow(body.inputId, { delivery: body.expectedTurnId ? 'direct' : 'idle', turnId: body.expectedTurnId }))
      throw new Error('This message can no longer be sent immediately.');
    return { queued: true };
  }
  if (body.modelSurface && (body.provider !== 'chatgpt' || !body.model)) throw new Error('A native Chat/Work model surface requires an explicit ChatGPT model.');
  const existing = (await listInputs()).find(row => row.id === body.id);
  const text = body.plan?.[0] ?? body.text;
  const objective = body.plan || body.automation === 'goal' ? body.text : undefined;
  if (existing) {
    if ((existing.projectId ?? null) !== (body.projectId ?? null) || existing.text !== text || existing.objective !== objective || JSON.stringify(existing.stages ?? []) !== JSON.stringify(body.plan?.slice(1) ?? []) || existing.sessionId !== (body.sessionId ?? body.id) || existing.chatProvider !== body.provider || existing.model !== body.model || existing.reasoningEffort !== body.reasoningEffort || existing.requestedModelSurface !== body.modelSurface || existing.automation !== body.automation || JSON.stringify(existing.attachments ?? []) !== JSON.stringify(body.attachments ?? []))
      throw new Error('Message id belongs to a different input.');
    return { input: projectInput(existing, true) };
  }
  if (session?.conversationId && chatProviderForConversation(session.conversationId) !== body.provider) throw new Error('An existing chat keeps its provider.');
  if (body.projectId) {
    if (session && session.projectId !== body.projectId) throw new Error('An existing chat keeps its project.');
    const project = await getProject(body.projectId);
    if (!project || (!session && project.ungrouped)) throw new Error('This project is unavailable.');
  }
  const controls = session ? await sessionControlsFor(session.id) : null;
  const activeTurnId = controls?.unfinishedTurnId ?? controls?.activeTurnId ?? null;
  if (body.expectedConversationId && session?.conversationId !== body.expectedConversationId)
    throw new Error('The provider chat changed. Review the current chat before sending.');
  const immediateSteer = body.provider === 'chatgpt' && body.expectedTurnId && body.expectedConversationId &&
    !body.afterTurn && !body.plan ? body.expectedConversationId : undefined;
  if (!immediateSteer && activeTurnId !== body.expectedTurnId) throw new Error('Task state changed. Review the current chat before sending.');
  if (body.model) {
    const model = resolveChatModel(getChatModels(body.provider).models, body.model);
    // An explicit observed mode can outlive this mutable catalog's other surface.
    // It grants no availability: the native destination must still prove the pair.
    if ((!model || (body.reasoningEffort && model.effortsObserved !== false && !model.efforts.includes(body.reasoningEffort))) &&
        (!body.modelSurface || model?.nativeSurface === body.modelSurface)) throw new Error('Refresh models and choose an available model and thinking effort.');
  } else if (body.reasoningEffort) throw new Error('Select a model before choosing thinking effort.');
  if (body.automation === 'goal' && body.text.length > 16_000) throw new Error('Keep a new Goal objective below 16,000 characters.');
  // The authenticated user-authored body owns path grants, never generated
  // plan stages or attachment contents. Duplicate IDs returned above do not
  // reapply a grant that the user may since have revoked.
  await applyWrittenFolderApproval(body.text);
  const input = await sendDesktopInput({ id: body.id, sessionId: body.sessionId, provider: body.provider, text,
    ...(body.modelSurface ? { modelSurface: body.modelSurface } : {}),
    ...(body.projectId ? { projectId: body.projectId } : {}),
    ...(body.automation ? { automation: body.automation } : {}),
    ...(body.plan ? { objective, stages: body.plan.slice(1), authoredSource: 'objective' as const }
      : body.automation === 'goal' ? { objective, authoredSource: 'text' as const } : {}),
    ...(body.attachments?.length ? { attachments: body.attachments } : {}),
    ...((immediateSteer || activeTurnId) && !body.afterTurn && !body.plan ? { steerTurnId: body.expectedTurnId! } : {}),
    mode: body.plan && activeTurnId ? 'finish' : body.afterTurn ? 'after-turn' : 'auto', dueAt: Date.now(), model: body.model, reasoningEffort: body.reasoningEffort },
  undefined, immediateSteer);
  return { input: projectInput(input, true) };
}
