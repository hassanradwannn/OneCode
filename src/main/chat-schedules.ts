/** Durable interval messages. The existing outbox is the sole Send/ACK authority. */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { CHAT_PROVIDERS, chatProviderForStoredConversation } from '../shared/chat-provider.js';
import type { ChatSchedule, ChatScheduleRun } from '../shared/chat-schedules.js';
import type { SessionSummary } from '../shared/session.js';
import { durableRevision, readDurable, writeDurableNow } from './durable.js';
import { getConfig } from './config.js';
import { getSession } from './session/store.js';
import { listInputs, type InputArgs, type InputEntry } from './session/input.js';
import { sendDesktopInput, cancelDesktopInput } from './session/start-input.js';
import { conversationAccessRefusal } from './session/conversation-access.js';
import { logWarn } from './logger.js';
import { nextCronRun } from './cron-expression.js';
import { REASONING_EFFORTS } from '../shared/session.js';
import type { ChatModelCatalog } from '../shared/chat-models.js';
import { getChatModels } from './chat-models.js';
import { verifyCalendarProject } from './cron-admission.js';

const STATE = 'chat-schedules';
const runSchema = z.object({ inputId: z.string().uuid(), dueAt: z.number().int().nonnegative(), text: z.string().min(1).max(18000),
  state: z.enum(['reserved', 'queued', 'sent', 'failed', 'cancelled']), detail: z.string().max(1000).optional() }).strict();
const scheduleSchema = z.object({ id: z.string().uuid(), key: z.string().min(1).max(100), sessionId: z.string().min(8).max(64).nullable(),
  provider: z.enum(CHAT_PROVIDERS), title: z.string().min(1).max(160), message: z.string().min(1).max(16000),
  intervalMinutes: z.number().int().min(1).max(525600).optional(), cron: z.string().trim().min(1).max(120).optional(),
  runProvider: z.enum(CHAT_PROVIDERS).optional(), model: z.string().min(1).max(200).nullable().optional(), reasoningEffort: z.enum(REASONING_EFFORTS).nullable().optional(),
  modelSurface: z.enum(['chat', 'work']).optional(), projectId: z.string().uuid().nullable().optional(),
  enabled: z.boolean(), createdAt: z.number().int().nonnegative(),
  nextRunAt: z.number().int().nonnegative(), lastError: z.string().max(1000).optional(), runs: z.array(runSchema).max(20) }).strict()
  .refine(row => (row.intervalMinutes !== undefined) !== (row.cron !== undefined) && (!row.runProvider || !!row.cron) &&
    (row.sessionId !== null || !!(row.cron && row.projectId)), 'Choose a source and exactly one cadence');
const stateSchema = z.array(scheduleSchema).max(200);
type Owner = { sessionId: string; provider: ChatSchedule['provider'] };
type ScheduleOwner = Pick<ChatSchedule, 'sessionId' | 'provider' | 'projectId'>;
type Create = Pick<ChatSchedule, 'key' | 'title' | 'message' | 'intervalMinutes' | 'cron' | 'runProvider' | 'model' | 'reasoningEffort' | 'modelSurface'>;
type RunChoice = Pick<ChatSchedule, 'provider' | 'runProvider' | 'model' | 'reasoningEffort' | 'modelSurface'>;
const ownerScope = (owner: ScheduleOwner) => owner.sessionId === null ? 'project:' + owner.projectId : 'chat:' + owner.sessionId;
const pendingRun = (run: ChatScheduleRun | undefined): run is ChatScheduleRun =>
  run?.state === 'reserved' || run?.state === 'queued';
const terminalInput = (input: InputEntry) => input.state === 'sent' || input.state === 'failed' || input.state === 'cancelled';
export function validateCronChoice(choice: RunChoice, catalog: ChatModelCatalog): void {
  const provider = choice.runProvider ?? choice.provider;
  if (catalog.provider && catalog.provider !== provider) throw new Error('Model catalog belongs to another provider.');
  if (!choice.model) throw new Error('Choose an explicit model for this calendar job.');
  const model = catalog.state === 'ready' ? catalog.models.find(option => option.id === choice.model) : undefined;
  if (!model) throw new Error('Refresh the selected provider and choose an available model.');
  if (choice.reasoningEffort && !model.efforts.includes(choice.reasoningEffort))
    throw new Error('The selected model does not advertise this effort.');
  if (choice.modelSurface && choice.modelSurface !== model.nativeSurface)
    throw new Error('The selected model surface is unavailable.');
}
function nextRun(row: Pick<ChatSchedule, 'cron' | 'intervalMinutes'>, now: number, previous = now): number {
  if (row.cron) return nextCronRun(row.cron, now);
  if (!row.intervalMinutes) throw new Error('Specify an interval or calendar expression.');
  const period = row.intervalMinutes * 60000;
  return previous + (Math.floor(Math.max(0, now - previous) / period) + 1) * period;
}
export interface ChatScheduleDeps {
  now(): number;
  revision?(): number;
  load(): Promise<unknown>;
  save(rows: ChatSchedule[]): Promise<void>;
  session(id: string): Promise<SessionSummary | null>;
  inputs(): Promise<InputEntry[]>;
  send(args: InputArgs, scheduleId: string): Promise<InputEntry>;
  cancel(inputId: string): Promise<boolean>;
  refusal(session: SessionSummary | null): Promise<string | null>;
  project?(id: string): Promise<void>;
  catalog?(provider: ChatSchedule['provider']): ChatModelCatalog;
}

export class ChatScheduler {
  private rows: ChatSchedule[] | null = null;
  private loadedRevision = -1;
  private stopped = false;
  private tail: Promise<unknown> = Promise.resolve();
  private timer: NodeJS.Timeout | null = null;
  constructor(private readonly deps: ChatScheduleDeps) {}
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.tail.then(work); this.tail = next.catch(() => undefined); return next;
  }
  private async load(): Promise<ChatSchedule[]> {
    if (this.deps.revision && this.loadedRevision !== this.deps.revision()) this.rows = null;
    if (!this.rows) {
      const saved = await this.deps.load();
      const parsed = saved == null ? [] : stateSchema.parse(saved);
      if (new Set(parsed.map(row => row.id)).size !== parsed.length ||
          new Set(parsed.map(row => `${ownerScope(row)}\0${row.key}`)).size !== parsed.length)
        throw new Error('Invalid duplicate schedule ownership');
      this.rows = parsed; this.loadedRevision = this.deps.revision?.() ?? -1;
    }
    return this.rows;
  }
  private async commit(rows: ChatSchedule[]): Promise<void> {
    stateSchema.parse(rows); await this.deps.save(rows); this.rows = rows; this.loadedRevision = this.deps.revision?.() ?? -1;
  }
  private async owner(owner: ScheduleOwner): Promise<SessionSummary | null> {
    if (owner.sessionId === null) {
      if (!owner.projectId || !this.deps.project) throw new Error('The scheduled project is unavailable.');
      await this.deps.project(owner.projectId);
      return null;
    }
    const session = await this.deps.session(owner.sessionId);
    if (!session?.conversationId || chatProviderForStoredConversation(session.conversationId) !== owner.provider ||
        session.origin?.kind === 'worker' || session.origin?.kind === 'helper') throw new Error('Schedule chat is unavailable');
    return session;
  }
  list(owner?: Owner): Promise<ChatSchedule[]> {
    return this.serial(async () => structuredClone((await this.load()).filter(row => !owner ||
      row.sessionId === owner.sessionId && row.provider === owner.provider)));
  }
  create(owner: ScheduleOwner, input: Create): Promise<ChatSchedule> {
    return this.serial(async () => {
      const source = await this.owner(owner);
      const provider = input.runProvider ?? owner.provider;
      const selection = source && provider === owner.provider && source.selectedModel?.conversationId === source.conversationId ? source.selectedModel : undefined;
      const choice = { provider: owner.provider, runProvider: provider, model: input.model ?? selection?.model ?? null,
        reasoningEffort: input.reasoningEffort !== undefined ? input.reasoningEffort : input.model ? null : selection?.reasoningEffort ?? null,
        modelSurface: input.modelSurface ?? (!input.model ? selection?.modelSurface : undefined) };
      if (input.cron) {
        if (!this.deps.catalog) throw new Error('Calendar model catalog is unavailable.');
        validateCronChoice(choice, this.deps.catalog(provider));
      } else if (input.runProvider || input.model || input.reasoningEffort || input.modelSurface)
        throw new Error('Existing-chat checks retain their chat provider and model.');
      const rows = await this.load();
      const existing = rows.find(row => ownerScope(row) === ownerScope(owner) && row.key === input.key);
      if (existing) {
        if (existing.provider !== owner.provider || existing.message !== input.message || existing.intervalMinutes !== input.intervalMinutes || existing.cron !== input.cron ||
            (input.cron && (existing.runProvider !== choice.runProvider || existing.model !== choice.model ||
              existing.reasoningEffort !== choice.reasoningEffort || existing.modelSurface !== choice.modelSurface)))
          throw new Error('This schedule key already exists with different settings; update its returned id');
        return structuredClone(existing);
      }
      if (rows.length >= 200 || rows.filter(row => ownerScope(row) === ownerScope(owner) && row.enabled).length >= 20)
        throw new Error('Schedule limit reached; cancel or update an existing schedule');
      const now = this.deps.now();
      const row = scheduleSchema.parse({ ...owner, ...input, ...(input.cron ? {
        ...choice, projectId: source ? source.projectId ?? null : owner.projectId } : {}),
        id: randomUUID(), enabled: true, createdAt: now, nextRunAt: nextRun(input, now), runs: [] });
      await this.commit([...rows, row]); return structuredClone(row);
    });
  }
  change(id: string, patch: Partial<Pick<ChatSchedule, 'message' | 'title' | 'intervalMinutes' | 'cron' | 'enabled'>>, owner?: Owner): Promise<ChatSchedule> {
    return this.serial(async () => {
      const rows = await this.load(); let row = rows.find(candidate => candidate.id === id && (!owner ||
        candidate.sessionId === owner.sessionId && candidate.provider === owner.provider));
      if (!row) throw new Error('Schedule not found in this chat');
      if (patch.enabled === true && !row.enabled) {
        const source = await this.owner(row);
        const refusal = await this.deps.refusal(source);
        if (refusal) throw new Error(refusal);
        if (source && row.cron && (source.projectId ?? null) !== row.projectId)
          throw new Error('The source chat moved to a different project. Create a job in the intended project.');
        row = await this.withdraw(row);
      }
      if (patch.cron !== undefined && !row.cron || patch.intervalMinutes !== undefined && row.cron)
        throw new Error('Create a separate job to change the delivery type.');
      const updated = { ...row, ...patch };
      const next = scheduleSchema.parse({ ...updated, lastError: undefined,
        ...((patch.intervalMinutes !== undefined || patch.cron !== undefined || patch.enabled === true) ? { nextRunAt: nextRun(updated, this.deps.now()) } : {}) });
      // Withdraw future authority first. Cancellation then uses the original outbox owner.
      await this.commit(rows.map(candidate => candidate.id === id ? next : candidate));
      if (patch.enabled === false) {
        const run = next.runs.at(-1);
        if (pendingRun(run)) await this.deps.cancel(run.inputId);
      }
      return structuredClone(next);
    });
  }
  private async withdraw(row: ChatSchedule): Promise<ChatSchedule> {
    const run = row.runs.at(-1);
    if (!pendingRun(run)) return row;
    await this.deps.cancel(run.inputId);
    const input = (await this.deps.inputs()).find(item => item.id === run.inputId);
    if (input && !terminalInput(input))
      throw new Error('The last message is still being delivered. Try again after its status settles.');
    const state = input?.state === 'sent' ? 'sent' : input?.state === 'failed' ? 'failed' : 'cancelled';
    return { ...row, runs: [...row.runs.slice(0, -1), { ...run, state }] };
  }
  delete(id: string): Promise<boolean> {
    return this.serial(async () => {
      const rows = await this.load();
      const row = rows.find(item => item.id === id);
      if (!row) return true;
      // Persist the stop before touching the outbox. If delivery is already in
      // progress, retain the paused job until it can be safely deleted.
      if (row.enabled) await this.commit(rows.map(item => item === row ? { ...item, enabled: false } : item));
      await this.withdraw(row);
      await this.commit(rows.filter(item => item !== row));
      return true;
    });
  }
  tick(): Promise<void> {
    return this.serial(async () => {
      if (this.stopped) return;
      const rows = await this.load();
      for (const saved of [...rows]) {
        let row = (await this.load()).find(candidate => candidate.id === saved.id)!;
        const inputs = await this.deps.inputs();
        let run = row.runs.at(-1);
        if (run && ['reserved', 'queued'].includes(run.state)) {
          const input = inputs.find(input => input.id === run!.inputId);
          if (!row.enabled && (!input || !['sent', 'failed', 'cancelled'].includes(input.state))) {
            // A crash may separate durable cancellation from outbox withdrawal.
            // Retry only that cancellation, never its original Send.
            try {
              await this.deps.cancel(run.inputId);
              if (!input) await this.commit((await this.load()).map(candidate => candidate.id === row.id
                ? { ...row, lastError: undefined, runs: [...row.runs.slice(0, -1), { ...run!, state: 'cancelled' as const }] } : candidate));
            } catch (error) { await this.setError(row, `Pending scheduled message withdrawal failed: ${(error as Error).message}`); }
            continue;
          }
          if (input) {
            const state = input.state === 'sent' ? 'sent' : input.state === 'failed' ? 'failed' : input.state === 'cancelled' ? 'cancelled' : 'queued';
            const detail = input.error?.slice(0, 1000);
            if (run.state !== state || run.detail !== detail) {
              run = { ...run, state, ...(detail ? { detail } : { detail: undefined }) };
              row = { ...row, lastError: undefined, runs: [...row.runs.slice(0, -1), run] };
              await this.commit((await this.load()).map(candidate => candidate.id === row.id ? row : candidate));
            }
            // One unresolved original input. Never replay an ambiguous native Send or build a backlog.
            if (state === 'queued') continue;
          } else if (run.state === 'queued') {
            row = { ...row, lastError: 'The scheduled message is missing from the outbox. It was not replayed.',
              runs: [...row.runs.slice(0, -1), { ...run, state: 'failed', detail: 'Outbox receipt unavailable; no automatic replay.' }] };
            await this.commit((await this.load()).map(candidate => candidate.id === row.id ? row : candidate));
            continue;
          }
        }
        if (!row.enabled || this.stopped) continue;
        if (row.cron && run?.state === 'sent') {
          const priorInput = inputs.find(input => input.id === run!.inputId);
          const priorSession = priorInput?.sessionId ? await this.deps.session(priorInput.sessionId) : null;
          if (priorSession?.activeTurnId) continue;
        }
        const reserved = row.runs.at(-1)?.state === 'reserved' ? row.runs.at(-1)! : null;
        if (!reserved && row.nextRunAt > this.deps.now()) continue;
        let session: SessionSummary | null;
        try { session = await this.owner(row); }
        catch {
          await this.setError(row, row.sessionId === null ? 'The scheduled project is unavailable.' : 'The scheduled chat is unavailable.');
          continue;
        }
        const refusal = await this.deps.refusal(session);
        if (refusal) { await this.setError(row, refusal); continue; }
        if (session && row.cron && (session.projectId ?? null) !== row.projectId) {
          await this.setError(row, 'Source project changed. Recreate the job in the intended project.'); continue;
        }
        if (row.cron) {
          try {
            if (!this.deps.catalog) throw new Error('Model catalog unavailable.');
            validateCronChoice(row, this.deps.catalog(row.runProvider ?? row.provider));
          } catch (error) { await this.setError(row, (error as Error).message); continue; }
        }
        // Persist one exact input id before admission. Crash recovery retries admission of
        // that same id; the durable outbox decides whether it was already accepted/sent.
        const currentRun: ChatScheduleRun = reserved ?? { inputId: randomUUID(), dueAt: row.nextRunAt, state: 'reserved',
          text: row.cron ? row.message : `[OneCode scheduled check: ${row.title}]\n${row.message}\n\nThis is the user's saved recurring check. Inspect actual current results with OneCode tools. Report failures; do not assume completion. The schedule continues until cancelled.` };
        if (!reserved) {
          const nextRunAt = nextRun(row, this.deps.now(), row.nextRunAt);
          row = { ...row, nextRunAt, lastError: undefined, runs: [...row.runs, currentRun].slice(-20) };
          await this.commit((await this.load()).map(candidate => candidate.id === row.id ? row : candidate));
        }
        try {
          // Recheck the same session around policy I/O; no settings-selected provider or active tab supplies identity.
          const latest = await this.owner(row);
          if (latest?.conversationId !== session?.conversationId) continue;
          if (this.stopped) return;
          await this.deps.send({ id: currentRun.inputId, sessionId: row.cron ? null : row.sessionId, provider: row.runProvider ?? row.provider,
            text: currentRun.text,
            mode: row.cron ? 'auto' : 'after-turn', dueAt: currentRun.dueAt, model: row.model ?? null,
            reasoningEffort: row.reasoningEffort ?? null, ...(row.modelSurface ? { modelSurface: row.modelSurface } : {}),
            ...(row.cron ? { projectId: row.projectId ?? null } : {}), authoredSource: 'none' }, row.id);
          const next = { ...row, lastError: undefined, runs: [...row.runs.slice(0, -1), { ...currentRun, state: 'queued' as const }] };
          await this.commit((await this.load()).map(candidate => candidate.id === row.id ? next : candidate));
        } catch (error) {
          // Admission failure may follow a durable write: retain the reserved id, never invent a replacement.
          await this.setError(row, `Scheduled message admission failed: ${(error as Error).message}`);
        }
      }
    });
  }
  private async setError(row: ChatSchedule, error: string): Promise<void> {
    const message = error.slice(0, 1000);
    if (row.lastError === message) return;
    await this.commit((await this.load()).map(candidate => candidate.id === row.id ? { ...row, lastError: message } : candidate));
  }
  start(): void {
    if (this.timer) return;
    this.stopped = false;
    const run = () => { void this.tick().catch(error => logWarn(`scheduled checks: ${(error as Error).message}`)); };
    this.timer = setInterval(run, 5000); this.timer.unref(); run();
  }
  async stop(): Promise<void> { this.stopped = true; if (this.timer) clearInterval(this.timer); this.timer = null; await this.tail; }
}

export const chatScheduler = new ChatScheduler({ now: () => Date.now(), revision: () => durableRevision(STATE),
  load: () => readDurable(STATE, { strict: true }), save: rows => writeDurableNow(STATE, rows),
  session: getSession, inputs: listInputs, send: sendDesktopInput, cancel: cancelDesktopInput, catalog: getChatModels,
  project: verifyCalendarProject,
  refusal: async session => getConfig().readOnly ? 'Scheduled messages are waiting while Read-only mode is enabled.'
    : session ? conversationAccessRefusal(session.conversationId) : null });
