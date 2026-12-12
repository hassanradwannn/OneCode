import { z } from 'zod';
import { CHAT_PROVIDERS, chatProviderForStoredConversation } from '../shared/chat-provider.js';
import { readDurable, writeDurableNow } from './durable.js';
import { getConfig } from './config.js';
import { getProject, projectWorkspace } from './projects.js';
import { acpClients } from './acp-clients.js';
import type { CallContext } from './mcp/call-context.js';
import { listInputs, deliveryProof, type InputEntry } from './session/input.js';
import { readSession } from './session/read-model.js';
import { inFlightToolCalls } from './mcp/call-context.js';
import { RequestError } from './control-reads.js';

const id = z.string().uuid().refine(value => value === value.toLowerCase());
const ownerSchema = z.object({
  id, projectId: id, provider: z.enum(CHAT_PROVIDERS), lastInputId: id, previousInputId: id.optional(), clientId: id.optional(),
  createdAt: z.number().int().nonnegative(), updatedAt: z.number().int().nonnegative()
}).strict();
const catalogSchema = z.array(ownerSchema).max(512).refine(rows =>
  new Set(rows.map(row => row.id)).size === rows.length &&
  new Set(rows.map(row => row.lastInputId)).size === rows.length);
export type AcpOwner = z.infer<typeof ownerSchema>;
const NAME = 'acp-sessions';

// This registry does not own a provider conversation or grant filesystem access.
// Its only authority is which IDE session admitted which original outbox input.
// Control API actions serialize reservations before they call the existing outbox.
export async function acpOwners(): Promise<AcpOwner[]> {
  const raw = await readDurable<unknown>(NAME, { strict: true });
  if (raw === null) return [];
  return catalogSchema.parse(raw);
}

export function requireAcpEnabled(): void {
  const config = getConfig();
  if (!config.controlApi.enabled || !config.controlApi.allowActions || config.controlApi.acpEnabled !== true)
    throw new RequestError(403, 'acp_disabled');
  if (!config.sessions.record) throw new RequestError(409, 'session_recording_required');
}

export async function requireAcpProject(projectId: string) {
  const project = await getProject(projectId);
  if (!project) throw new RequestError(403, 'workspace_unavailable');
  try { await projectWorkspace(projectId); }
  catch { throw new RequestError(403, 'workspace_unavailable'); }
  return project;
}

/** Local tools borrow the IDE directory only after the original input owns the current turn. */
export async function acpWorkspaceRootForCall(context: CallContext) {
  const { sessionId, conversationId, geminiBinding } = context.caller;
  const proof = geminiBinding?.inputTurn;
  const turnId = proof?.turnId ?? context.localApiTurnId;
  if (!sessionId || !conversationId || !turnId || (!proof && !context.localApiCurrent)) return undefined;
  const config = getConfig();
  if (!config.controlApi.enabled || !config.controlApi.allowActions || !config.controlApi.acpEnabled || !config.sessions.record)
    return undefined;
  const summary = await readSession(sessionId);
  if (summary?.conversationId !== conversationId || summary.activeTurnId !== turnId || !summary.projectId) return undefined;
  const owner = (await acpOwners()).find(row => row.id === sessionId && row.projectId === summary.projectId &&
    row.provider === chatProviderForStoredConversation(conversationId) && (!proof || row.lastInputId === proof.inputId));
  if (!owner || owner.clientId && !(await acpClients()).some(client => client.id === owner.clientId)) return undefined;
  const row = (await listInputs()).find(row => row.id === owner.lastInputId);
  if (!row || row.sessionId !== sessionId || row.conversationId !== conversationId || row.cancelledByUser ||
      deliveryProof(row) !== 'sent' || !row.historyAnchored || !row.messageId ||
      summary.timelineTurns?.[turnId]?.questionId !== row.messageId ||
      proof && (proof.messageId !== row.messageId || proof.historySeq !== row.historySeq))
    return undefined;
  return (await projectWorkspace(owner.projectId)).ideRoot;
}

export async function acpOwner(id: string, clientId?: string): Promise<AcpOwner> {
  const row = (await acpOwners()).find(row => row.id === id && row.clientId === clientId);
  if (!row) throw new RequestError(404, 'acp_session_not_found');
  await requireAcpProject(row.projectId);
  requireAcpEnabled();
  return row;
}

export async function acpInputOwner(inputId: string, clientId?: string): Promise<AcpOwner> {
  const row = (await acpOwners()).find(row => row.lastInputId === inputId && row.clientId === clientId);
  if (!row) throw new RequestError(404, 'acp_input_not_found');
  await requireAcpProject(row.projectId);
  requireAcpEnabled();
  return row;
}

export function acpCancelledBeforeInsertion(row: InputEntry): boolean {
  return row.state === 'cancelled' && row.cancelledByUser === true &&
    (row.apiCancelledBeforeInsertion === true || deliveryProof(row) === 'not_sent');
}

/** Prove the last admitted turn settled before opening a new prompt or resuming. */
export async function settledAcpSession(owner: AcpOwner) {
  const inputs = await listInputs();
  let row = inputs.find(row => row.id === owner.lastInputId && row.purpose !== 'decision');
  if (row?.sessionId === owner.id && acpCancelledBeforeInsertion(row)) {
    if (owner.previousInputId) row = inputs.find(row => row.id === owner.previousInputId);
    else {
      const summary = await readSession(owner.id);
      if (!row.conversationId || summary?.conversationId !== row.conversationId ||
          summary.projectId !== owner.projectId || summary.activeTurnId || Object.keys(summary.timelineTurns ?? {}).length)
        throw new RequestError(409, 'acp_delivery_unresolved');
      requireAcpEnabled();
      return summary;
    }
  }
  if (!row || deliveryProof(row) !== 'sent' || row.sessionId !== owner.id ||
      (row.deliveredSessionId && row.deliveredSessionId !== owner.id) || !row.messageId || !row.historyAnchored || !row.historySeq)
    throw new RequestError(409, 'acp_delivery_unresolved');
  const summary = await readSession(owner.id);
  if (!summary?.conversationId || summary.conversationId !== row.conversationId || summary.projectId !== owner.projectId ||
      chatProviderForStoredConversation(summary.conversationId) !== owner.provider ||
      summary.origin?.kind === 'worker' || summary.origin?.kind === 'helper')
    throw new RequestError(409, 'acp_session_changed');
  const turns = Object.entries(summary.timelineTurns ?? {}).filter(([, turn]) => turn.questionId === row.messageId);
  if (turns.length !== 1 || turns[0]![1].origin < row.historySeq ||
      turns[0]![1].endOrigin === undefined || summary.activeTurnId || inFlightToolCalls(summary.conversationId) !== 0)
    throw new RequestError(409, 'acp_turn_unsettled');
  if (Object.values(summary.timelineTurns ?? {}).some(turn => turn.origin > turns[0]![1].origin))
    throw new RequestError(409, 'acp_session_changed');
  requireAcpEnabled();
  return summary;
}

/** Reserve before the existing send path. An uncertain reservation is never replayed. */
export async function reserveAcpInput(sessionId: string, inputId: string, projectId: string, provider: AcpOwner['provider'], clientId?: string) {
  requireAcpEnabled();
  await requireAcpProject(projectId);
  const owners = await acpOwners();
  const index = owners.findIndex(row => row.id === sessionId);
  const previous = owners[index];
  if (previous) {
    if (previous.clientId !== clientId || previous.projectId !== projectId || previous.provider !== provider || inputId === sessionId ||
        inputId === previous.lastInputId) throw new RequestError(409, 'acp_session_changed');
    await settledAcpSession(previous);
  } else if (sessionId !== inputId || owners.length >= 512) {
    throw new RequestError(409, 'acp_session_unavailable');
  }
  if (owners.some(row => row.id === inputId || row.lastInputId === inputId))
    throw new RequestError(409, 'acp_input_conflict');
  if ((await listInputs()).some(row => row.id === inputId) || (!previous && await readSession(sessionId)))
    throw new RequestError(409, 'acp_input_conflict');
  requireAcpEnabled();
  const now = Date.now();
  const last = previous && (await listInputs()).find(row => row.id === previous.lastInputId);
  const previousInputId = last && acpCancelledBeforeInsertion(last) ? previous?.previousInputId : previous?.lastInputId;
  const record: AcpOwner = { id: sessionId, projectId, provider, lastInputId: inputId, ...(clientId ? { clientId } : {}),
    ...(previousInputId ? { previousInputId } : {}), createdAt: previous?.createdAt ?? now, updatedAt: now };
  if (index < 0) owners.push(record); else owners[index] = record;
  await writeDurableNow(NAME, catalogSchema.parse(owners));
  return { previous, record };
}

// Only call after a known pre-admission rejection AND absence of the exact
// outbox row. On an uncertain error leave the reservation intact (fail closed).
export async function releaseAcpInput(record: AcpOwner, previous: AcpOwner | undefined): Promise<void> {
  if ((await listInputs()).some(row => row.id === record.lastInputId)) return;
  const owners = await acpOwners();
  const index = owners.findIndex(row => row.id === record.id && row.lastInputId === record.lastInputId);
  if (index < 0) return;
  if (previous) owners[index] = previous; else owners.splice(index, 1);
  await writeDurableNow(NAME, catalogSchema.parse(owners));
}
