import { z } from 'zod';
import { CHAT_PROVIDERS } from '../shared/chat-provider.js';
import { serveWorkerAction } from './control-workers.js';
import type { ControlApiCancelResult, ControlApiSendResult, ControlApiStopResult } from '../shared/control-api.js';
import { stopSessionTurn } from './bridge.js';
import type { SessionControlsView } from './bridge.js';
import { getConfig } from './config.js';
import { projectInput, projectLive, RequestError } from './control-reads.js';
import { logInfo } from './logger.js';
import { deliveryProof, listInputs, sessionInputPolicy } from './session/input.js';
import type { InputArgs, InputEntry } from './session/input.js';
import { getProject } from './projects.js';
import { readSession } from './session/read-model.js';
import { cancelDesktopInput, sendDesktopInput } from './session/start-input.js';
import { getChatModels } from './chat-models.js';
import { nativeReasoningControl } from '../shared/chat-models.js';
import { REASONING_EFFORTS } from '../shared/session.js';
import { normalizeInputImage } from './session/input-images.js';
import { requestApprovalAnswer } from './approval-wait.js';
import { cancelAcpApiInput } from './api/runner.js';
import { acpInputOwner, acpOwner, requireAcpEnabled, reserveAcpInput, releaseAcpInput } from './acp-sessions.js';

/**
 * The action routes of the local control API: send a message to an existing chat or start a new
 * chat with it, cancel one that has not been handed over, stop the answer a chat is writing, or
 * delegate to the existing worker broker.
 *
 * There is no new send path. A message goes through `sendDesktopInput`, the same entry the
 * composer uses, and is cancelled through `cancelDesktopInput`. Stop goes through
 * `stopSessionTurn`, the same entry as the app's Stop button. The outbox stays the only owner
 * of what was admitted, what was delivered and what is unknown. The caller's UUID is the outbox
 * id, so repeating it returns the row that already exists instead of sending again. What a row
 * proves about delivery comes from `deliveryProof`, never from time, text or a turn range, and a
 * row that may have reached Gemini is reported as unconfirmed and is never resent.
 *
 * The listener decides whether actions are allowed at all and reads the request body; this
 * module only sees an authorized, size-checked, parsed request.
 */

/** Actions need both switches. The listener runs only with the first, but a save can race a request. */
export function actionsAllowed(): boolean {
  const { enabled, allowActions } = getConfig().controlApi;
  return enabled && allowActions;
}

/** A message may be shorter than the app's own ceiling; the byte envelope is checked at claim time. */
const MAX_TEXT = 64_000;

/** Ids are generated lowercase; another casing would name a second row for the same message. */
const lowerUuid = z.string().uuid().refine((value) => value === value.toLowerCase(), 'id must be lowercase');

const sendBody = z
  .object({
    id: lowerUuid,
    // Without a session the message starts a new chat (#1349), whose id is the message id.
    sessionId: z.string().regex(/^[0-9a-z-]{8,64}$/).optional(),
    provider: z.enum(CHAT_PROVIDERS).optional(),
    // The project a new chat starts in. An existing chat keeps the one it has.
    projectId: lowerUuid.optional(),
    text: z.string().max(MAX_TEXT).refine((value) => value.trim().length > 0, 'text is empty'),
    // Consent to a send that would stop the answer Gemini is writing right now.
    interrupt: z.boolean().optional()
  })
  .strict()
  .refine((body) => body.sessionId === undefined || body.provider === undefined, { path: ['provider'], message: 'a provider belongs to a new chat' })
  .refine((body) => body.sessionId === undefined || body.projectId === undefined, { path: ['projectId'], message: 'a project belongs to a new chat' });

const cancelBody = z.object({}).strict();

// Stop names the exact answer it ends (`live.activeTurnId`), so a late request never stops a newer one.
const stopBody = z.object({ turnId: z.string().min(1).max(256) }).strict();
const permissionBody = stopBody.extend({ cardId: z.string().regex(/^[A-Za-z0-9-]{8,64}$/u),
  choice: z.enum(['allow', 'always', 'deny']) }).strict();
const acpImage = z.object({ mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
  data: z.string().min(4).max(320_000).regex(/^[A-Za-z0-9+/]+={0,2}$/u) }).strict();
const acpSendBody = z.object({ id: lowerUuid, acpSessionId: lowerUuid, projectId: lowerUuid,
  provider: z.enum(CHAT_PROVIDERS), text: z.string().max(MAX_TEXT).refine(value => value.trim().length > 0),
  model: z.string().max(200).nullable().optional(), reasoningEffort: z.enum(REASONING_EFFORTS).nullable().optional(),
  images: z.array(acpImage).max(4).optional()
}).strict().refine(body => (body.images ?? []).reduce((sum, image) => sum + image.data.length, 0) <= 320_000);

const CANCEL_ROUTE = /^\/v1\/inputs\/([0-9a-f-]{36})\/cancel$/;
const STOP_ROUTE = /^\/v1\/sessions\/([0-9a-z-]{8,64})\/stop$/;

/** Every path an action can arrive on, whatever the id, so one gate can refuse them all alike. */
export function isActionPath(route: string): boolean {
  return route === '/v1/acp/inputs' || /^\/v1\/acp\/(?:inputs\/[^/]+\/cancel|sessions\/[^/]+\/(?:stop|permission))$/.test(route) ||
    route === '/v1/inputs' || /^\/v1\/inputs\/[^/]+\/cancel$/.test(route) || /^\/v1\/workers\/[^/]+\/(spawn|message|ack)$/.test(route) ||
    /^\/v1\/sessions\/[^/]+\/stop$/.test(route);
}

export interface ActionReply {
  status: number;
  body: unknown;
}

const find = async (id: string): Promise<InputEntry | undefined> => (await listInputs()).find((row) => row.id === id);

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? issue.path.join('.') : 'body';
    throw new RequestError(400, 'invalid_body', issue?.code === 'unrecognized_keys' ? 'unknown field' : where + ' is not valid');
  }
  return parsed.data;
}

/** The outbox throws plain errors; these literals are the ones a caller can act on. */
function refusal(error: unknown): RequestError | null {
  const message = error instanceof Error ? error.message : '';
  if (message === 'The app is shutting down') return new RequestError(503, 'shutting_down');
  if (message === 'Input cancelled') return new RequestError(409, 'cancelled');
  if (message.startsWith('One message is already awaiting delivery')) return new RequestError(409, 'busy', 'another message for this chat is still awaiting delivery');
  if (message === 'Message id already belongs to different input') return new RequestError(409, 'id_conflict');
  if (message === 'Unblock this conversation before sending') return new RequestError(409, 'chat_blocked');
  if (message === 'This recording has no Gemini conversation' || message === 'This recording has no provider conversation') return new RequestError(409, 'no_chat');
  if (message === 'The message queue is full') return new RequestError(503, 'queue_full');
  if (error instanceof z.ZodError) return new RequestError(400, 'invalid_body');
  return null;
}

/** A worker or helper chat belongs to the run that opened it; a person or the prime talks to it. */
async function controllable(sessionId: string | null): Promise<void> {
  if (!sessionId) return;
  const origin = (await readSession(sessionId))?.origin?.kind;
  if (origin === 'worker' || origin === 'helper') throw new RequestError(409, 'session_not_controllable');
}

async function send(rawBody: unknown, acp?: Pick<InputArgs, 'model' | 'modelSurface' | 'reasoningEffort' | 'images'>): Promise<ActionReply> {
  const body = parse(sendBody, rawBody);
  const text = body.text.trim();

  // A repeated id names the row that already exists. It is answered here because the outbox
  // compares the whole request, `dueAt` included, and a retry a moment later would not match.
  const existing = await find(body.id);
  if (existing) {
    // A new chat's first message is filed under its own id.
    if (existing.purpose === 'decision' || existing.sessionId !== (body.sessionId ?? body.id) || existing.text !== text ||
        body.provider !== undefined && body.provider !== (existing.chatProvider ?? existing.provider)) {
      throw new RequestError(409, 'id_conflict', 'this id belongs to a different message');
    }
    const replay: ControlApiSendResult = { input: projectInput(existing), replayed: true };
    return { status: 200, body: replay };
  }

  if (body.sessionId === undefined) {
    if (body.projectId !== undefined && !(await getProject(body.projectId))) throw new RequestError(404, 'project_not_found');
  } else {
    const session = await readSession(body.sessionId);
    if (!session) throw new RequestError(404, 'session_not_found');
    await controllable(body.sessionId);
    if (!session.conversationId) throw new RequestError(409, 'no_chat', 'this session has no provider chat to send to');

    // A send into an answer being written ends that part of the turn: Gemini continues with the
    // message. That is a decision for the caller, not a default.
    const interrupting = !!(await sessionInputPolicy(body.sessionId)).directTurn;
    if (interrupting && body.interrupt !== true) {
      throw new RequestError(409, 'would_interrupt', 'the chat is answering; pass interrupt:true to send into that answer');
    }
  }

  const input: InputArgs = {
    id: body.id,
    // The outbox opens a chat for a message without a session, exactly as the composer's New chat does.
    sessionId: body.sessionId ?? null,
    ...(body.provider !== undefined ? { provider: body.provider } : {}),
    ...(body.projectId !== undefined ? { projectId: body.projectId } : {}),
    text,
    mode: 'auto',
    dueAt: Date.now(),
    model: acp?.model ?? null,
    reasoningEffort: acp?.reasoningEffort ?? null,
    ...(acp?.modelSurface ? { modelSurface: acp.modelSurface } : {}),
    ...(acp?.images?.length ? { images: acp.images } : {}),
    authoredSource: 'text'
  };
  // The switch can flip while the lookups above run; this is the last point before the outbox.
  if (!actionsAllowed()) throw new RequestError(403, 'actions_disabled');
  if (acp) requireAcpEnabled();
  let row: InputEntry;
  try {
    row = await sendDesktopInput(input);
  } catch (error) {
    throw refusal(error) ?? error;
  }
  // The outbox decides for itself, when it admits the row, whether this send stops an answer. If
  // a turn began after the check above, the caller did not agree to that: withdraw the row.
  if (row.directTurn && body.interrupt !== true) {
    await cancelDesktopInput(row.id);
    throw new RequestError(409, 'would_interrupt', 'the chat began answering while the message was being admitted; it was withdrawn');
  }
  logInfo('control API: message ' + row.id + (body.sessionId === undefined ? ' admitted as a new chat' : ' admitted for session ' + body.sessionId));
  // Admitted, not delivered: the row is durable, and delivery is read from GET /v1/inputs.
  const reply: ControlApiSendResult = { input: projectInput(row), replayed: false };
  return { status: 202, body: reply };
}

async function acpSend(rawBody: unknown, clientId?: string): Promise<ActionReply> {
  const body = parse(acpSendBody, rawBody);
  requireAcpEnabled();
  const catalog = getChatModels(body.provider);
  const selected = body.model && catalog.state === 'ready' ? catalog.models.find(model => model.id === body.model) : undefined;
  if (body.model && !selected) throw new RequestError(400, 'acp_model_unavailable');
  if (body.reasoningEffort && (!selected || !nativeReasoningControl(selected, body.provider) ||
      !selected.efforts.includes(body.reasoningEffort))) throw new RequestError(400, 'acp_effort_unavailable');
  const images = [];
  for (const [index, image] of (body.images ?? []).entries()) {
    const bytes = Buffer.from(image.data, 'base64');
    if (bytes.toString('base64') !== image.data) throw new RequestError(400, 'acp_image_invalid');
    const name = 'IDE image ' + (index + 1) + '.' + image.mimeType.slice(6);
    try { images.push(await normalizeInputImage(bytes, name)); }
    catch { throw new RequestError(400, 'acp_image_invalid'); }
  }
  const { previous, record } = await reserveAcpInput(body.acpSessionId, body.id, body.projectId, body.provider, clientId);
  try {
    return await send({ id: body.id, text: body.text, ...(previous ? { sessionId: previous.id } :
      { provider: body.provider, projectId: body.projectId }) }, {
      model: body.model ?? null, reasoningEffort: body.reasoningEffort ?? null, modelSurface: selected?.nativeSurface, images
    });
  } catch (error) {
    // Unknown delivery stays reserved. No automatic replay is authorized.
    if (error instanceof RequestError && [400, 401, 403, 404, 405, 413, 415].includes(error.status))
      await releaseAcpInput(record, previous);
    throw error;
  }
}

const notCancellable = (row: InputEntry, detail?: string): ActionReply => ({
  status: 409,
  body: { error: 'not_cancellable', ...(detail ? { detail } : {}), input: projectInput(row) }
});

async function cancel(id: string, rawBody: unknown, acp = false, clientId?: string): Promise<ActionReply> {
  parse(cancelBody, rawBody);
  const row = await find(id);
  if (!row || row.purpose === 'decision') throw new RequestError(404, 'input_not_found');
  await controllable(row.sessionId);
  if (acp) {
    const owner = await acpInputOwner(id, clientId);
    if (row.sessionId !== owner.id || (row.deliveredSessionId && row.deliveredSessionId !== owner.id))
      throw new RequestError(409, 'acp_session_changed');
    requireAcpEnabled();
    if (row.state === 'browser' && deliveryProof(row) === 'unconfirmed' &&
        (owner.provider === 'ollama' || owner.provider === 'strata' || owner.provider === 'openrouter') && cancelAcpApiInput(id, owner.id))
      return { status: 202, body: { input: projectInput(row), cancelled: false, stopping: true } };
  }

  // The app's own rules decide what is still cancellable, and this route is narrower than they
  // are: a message whose Send was authorized may already be in Gemini, and withdrawing it here
  // would free its chat for a second copy. Nothing is reported as cancelled unless the row is
  // provably not sent afterwards.
  if (row.state === 'sent' || row.state === 'tool') return notCancellable(row, 'already handed to the provider');
  if (row.state === 'cancelled' || row.state === 'failed') {
    const already: ControlApiCancelResult = { input: projectInput(row), cancelled: false };
    return { status: 200, body: already };
  }
  if (deliveryProof(row) !== 'pending') return notCancellable(row, 'Send was authorized; it may already be in the provider');
  // A new chat's first message owns a reserved local chat that cancelling deletes, and a pair of
  // rows is cancelled together. Both are decisions for the person at the app.
  if (row.opening && !acp) return notCancellable(row, 'a new chat is opening; cancel it in the app');
  if (row.companionInputId || (await listInputs()).some((other) => other.companionInputId === row.id)) {
    return notCancellable(row, 'it is paired with another message; cancel it in the app');
  }

  await cancelDesktopInput(id);
  const after = await find(id);
  if (!after) throw new RequestError(409, 'not_cancellable', 'the message left the outbox while it was being cancelled');
  if (after.state !== 'cancelled') return notCancellable(after);
  const proof = deliveryProof(after);
  logInfo('control API: message ' + id + ' cancelled, ' + proof);
  if (proof !== 'not_sent') {
    // Send was authorized between the check and the cancel. The row is withdrawn locally, but
    // the message may be in Gemini, so it is not reported as cancelled.
    return { status: 409, body: { error: 'delivery_unconfirmed', input: projectInput(after) } };
  }
  const done: ControlApiCancelResult = { input: projectInput(after), cancelled: true };
  return { status: 200, body: done };
}

async function stop(sessionId: string, rawBody: unknown, acp = false): Promise<ActionReply> {
  const body = parse(stopBody, rawBody);
  const session = await readSession(sessionId);
  if (!session) throw new RequestError(404, 'session_not_found');
  await controllable(sessionId);
  if (!session.conversationId) throw new RequestError(409, 'no_chat', 'this session has no provider chat to stop');
  if (!actionsAllowed()) throw new RequestError(403, 'actions_disabled');
  if (acp) requireAcpEnabled();
  let controls: SessionControlsView;
  try {
    controls = await stopSessionTurn(sessionId, body.turnId);
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (message === 'active_turn_changed') throw new RequestError(409, 'turn_not_running', 'the answer this turnId names is not running');
    if (message === 'conversation_superseded' || message === 'conversation_changed') throw new RequestError(409, 'no_chat', 'this session moved to another chat');
    throw error;
  }
  logInfo('control API: stop requested for session ' + sessionId + ', turn ' + body.turnId);
  // Requested, not done: the browser presses Stop, and the recorded `turn_end` is the proof.
  const reply: ControlApiStopResult = { live: projectLive(controls) };
  return { status: 202, body: reply };
}

/** Undefined when the method and path are not an action. */
export async function serveAction(method: string, route: string, body: unknown, clientId?: string): Promise<ActionReply | undefined> {
  if (method !== 'POST') return undefined;
  if (route === '/v1/acp/inputs') return acpSend(body, clientId);
  const acpCancel = /^\/v1\/acp\/inputs\/([0-9a-f-]{36})\/cancel$/.exec(route);
  if (acpCancel) {
    await acpInputOwner(acpCancel[1]!, clientId);
    return cancel(acpCancel[1]!, body, true, clientId);
  }
  const acpTurnAction = /^\/v1\/acp\/sessions\/([0-9a-f-]{36})\/(stop|permission)$/.exec(route);
  if (acpTurnAction) {
    const owner = await acpOwner(acpTurnAction[1]!, clientId);
    const input = (await listInputs()).find(row => row.id === owner.lastInputId);
    const permission = acpTurnAction[2] === 'permission' ? parse(permissionBody, body) : null;
    const request = permission ?? parse(stopBody, body);
    const session = await readSession(owner.id);
    const turn = session?.timelineTurns?.[request.turnId];
    if (!input || deliveryProof(input) !== 'sent' || input.sessionId !== owner.id ||
        input.conversationId !== session?.conversationId || !input.historyAnchored || !input.historySeq ||
        session?.projectId !== owner.projectId || session.activeTurnId !== request.turnId ||
        !turn || turn.questionId !== input.messageId || turn.origin < input.historySeq ||
        Object.values(session.timelineTurns ?? {}).filter(t => t.questionId === input.messageId).length !== 1)
      throw new RequestError(409, 'acp_turn_not_owned');
    requireAcpEnabled();
    if (permission) {
      if (owner.provider !== 'gemini' || !input.conversationId) throw new RequestError(403, 'acp_permission_unavailable');
      const answer = requestApprovalAnswer(input.conversationId, permission.cardId, permission.choice);
      if (!answer.ok) throw new RequestError(409, 'acp_permission_card_changed');
      return { status: 202, body: { accepted: true } };
    }
    return stop(owner.id, body, true);
  }
  const worker = await serveWorkerAction(method, route, body, () => {
    if (!actionsAllowed()) throw new RequestError(403, 'actions_disabled');
  });
  if (worker) return worker;
  if (route === '/v1/inputs') return send(body);
  const match = CANCEL_ROUTE.exec(route);
  if (match) return cancel(match[1]!, body);
  const stopMatch = STOP_ROUTE.exec(route);
  if (stopMatch) return stop(stopMatch[1]!, body);
  return undefined;
}
