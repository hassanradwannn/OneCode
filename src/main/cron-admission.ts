import type { InputArgs } from './session/input.js';
import type { ChatSchedule } from '../shared/chat-schedules.js';
import { chatProviderForStoredConversation } from '../shared/chat-provider.js';
import { getConfig } from './config.js';
import { getSession } from './session/store.js';
import { readDurable } from './durable.js';
import { conversationAccessRefusal } from './session/conversation-access.js';
import { getProject, projectWorkspace } from './projects.js';

export async function verifyCalendarProject(projectId: string): Promise<void> {
  const project = await getProject(projectId);
  if (!project || project.ungrouped) throw new Error('The scheduled project is unavailable.');
  await projectWorkspace(projectId);
}

/** Check only a previously persisted calendar run. No implicit schedule creation,
 * credential minting, trust inheritance or modification of execution permissions. */
export async function verifyCalendarOpening(scheduleId: string, input: InputArgs): Promise<void> {
  const rows = await readDurable<ChatSchedule[]>('chat-schedules', { strict: true });
  const matches = rows?.filter(row => row.id === scheduleId) ?? [];
  const job = matches.length === 1 ? matches[0] : undefined;
  const run = job?.runs.at(-1);
  const provider = job?.runProvider ?? job?.provider;
  if (!job?.enabled || !job.cron || !job.model || run?.state !== 'reserved' ||
      run.inputId !== input.id || run.text !== input.text || run.dueAt !== input.dueAt ||
      input.sessionId !== null || input.mode !== 'auto' || input.provider !== provider ||
      input.model !== job.model || input.reasoningEffort !== (job.reasoningEffort ?? null) ||
      input.modelSurface !== job.modelSurface || (input.projectId ?? null) !== (job.projectId ?? null) ||
      input.authoredSource !== 'none')
    throw new Error('Calendar opening does not match a saved pending run.');
  if (getConfig().readOnly) throw new Error('Calendar job paused by Read-only mode.');
  if (job.sessionId === null) {
    if (!job.projectId) throw new Error('The scheduled project is unavailable.');
    await verifyCalendarProject(job.projectId);
    if (getConfig().readOnly) throw new Error('Calendar job paused by Read-only mode.');
    return;
  }
  const owner = await getSession(job.sessionId);
  if (getConfig().readOnly || !owner?.conversationId ||
      chatProviderForStoredConversation(owner.conversationId) !== job.provider ||
      owner.origin?.kind === 'worker' || owner.origin?.kind === 'helper' ||
      (owner.projectId ?? null) !== (job.projectId ?? null))
    throw new Error('Calendar job owner is unavailable or its project changed.');
  const refusal = await conversationAccessRefusal(owner.conversationId);
  if (refusal) throw new Error(refusal);
  if (getConfig().readOnly) throw new Error('Calendar job paused by Read-only mode.');
}
