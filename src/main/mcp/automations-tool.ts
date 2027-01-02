import { z } from 'zod';
import { currentCaller } from './call-context.js';
import { mcpProvider } from './provider-context.js';
import { guard, ok, fail, type SurfaceRegistrar } from './kernel.js';
import { getConfig } from '../config.js';
import { getSession } from '../session/store.js';
import { CHAT_PROVIDERS, chatProviderForStoredConversation, isBrowserChatProvider } from '../../shared/chat-provider.js';
import { REASONING_EFFORTS } from '../../shared/session.js';
import { chatScheduler } from '../chat-schedules.js';

export function registerAutomationsTool(reg: SurfaceRegistrar): void {
  reg.register('automations', {
    title: 'Scheduled OneCode messages',
    description: 'Manage explicitly requested repeating messages owned by this chat. Use interval_minutes for recurring checks in the same browser chat. Use cron (five numeric fields: minute hour day month weekday, host local time) for a fresh chat per run. Calendar jobs can specify run_provider, model and reasoning_effort from the actual available provider catalog. Use one cadence, stable key, title and message. List, update or cancel exact returned ids. Verify next_run_at. OneCode must remain running, PC awake and provider available. Existing permissions apply independently in each new chat. A sent receipt is not proof a task succeeded. Never replay an uncertain Send.',
    inputSchema: z.object({ action: z.enum(['create', 'list', 'update', 'cancel']),
      id: z.string().uuid().optional(), key: z.string().trim().min(1).max(100).optional(),
      title: z.string().trim().min(1).max(160).optional(), message: z.string().trim().min(1).max(16000).optional(),
      interval_minutes: z.number().int().min(1).max(525600).optional(), cron: z.string().trim().min(1).max(120).optional(),
      run_provider: z.enum(CHAT_PROVIDERS).optional(), model: z.string().min(1).max(200).optional(),
      reasoning_effort: z.enum(REASONING_EFFORTS).nullable().optional(), enabled: z.boolean().optional() }).strict().pipe(z.discriminatedUnion('action', [
      z.object({ action: z.literal('list') }).strict(),
      z.object({ action: z.literal('create'), key: z.string().min(1).max(100), title: z.string().min(1).max(160),
        message: z.string().min(1).max(16000), interval_minutes: z.number().int().min(1).max(525600).optional(),
        cron: z.string().min(1).max(120).optional(), run_provider: z.enum(CHAT_PROVIDERS).optional(),
        model: z.string().min(1).max(200).optional(), reasoning_effort: z.enum(REASONING_EFFORTS).nullable().optional() }).strict(),
      z.object({ action: z.literal('update'), id: z.string().uuid(), title: z.string().min(1).max(160).optional(),
        message: z.string().min(1).max(16000).optional(), interval_minutes: z.number().int().min(1).max(525600).optional(),
        cron: z.string().min(1).max(120).optional(), enabled: z.boolean().optional() }).strict(),
      z.object({ action: z.literal('cancel'), id: z.string().uuid() }).strict()
    ])),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  }, input => guard('automations', () => reg.guarded('read', 'automations', async () => {
    const caller = currentCaller(), provider = mcpProvider();
    const session = caller.sessionId ? await getSession(caller.sessionId) : null;
    if (!session?.conversationId || caller.conversationId !== session.conversationId ||
        chatProviderForStoredConversation(session.conversationId) !== provider || session.origin?.kind === 'worker' || session.origin?.kind === 'helper')
      return fail('SCHEDULE_CHAT_UNIDENTIFIED: Exact current chat identity is required. No schedule was created. Use this chat’s app-supplied connection; never guess an id.');
    const owner = { sessionId: session.id, provider };
    const view = (row: Awaited<ReturnType<typeof chatScheduler.create>>) => ({ ...row, runs: row.runs.map(({ text: _wire, ...receipt }) => receipt),
      next_run_at: new Date(row.nextRunAt).toISOString(), requires: 'PC awake, OneCode running, provider signed in; existing local permissions apply.' });
    if (input.action === 'list') return ok(JSON.stringify((await chatScheduler.list(owner)).map(view)));
    if (input.action === 'cancel') return ok(JSON.stringify(view(await chatScheduler.change(input.id, { enabled: false }, owner))));
    if (reg.ctx.readOnly || getConfig().readOnly) return fail('Read-only mode prevents creating or changing schedules. Existing schedules can still be listed or cancelled.');
    if (input.action === 'create') {
      if ((input.interval_minutes !== undefined) === (input.cron !== undefined))
        return fail('Specify exactly one cadence: interval_minutes or cron.');
      if (!input.cron && !isBrowserChatProvider(provider)) return fail('Use cron for an API fresh-chat job.');
      return ok(JSON.stringify(view(await chatScheduler.create(owner, {
        key: input.key, title: input.title, message: input.message, intervalMinutes: input.interval_minutes,
        cron: input.cron, runProvider: input.run_provider, model: input.model, reasoningEffort: input.reasoning_effort }))));
    }
    return ok(JSON.stringify(view(await chatScheduler.change(input.id, {
      ...(input.title !== undefined ? { title: input.title } : {}), ...(input.message !== undefined ? { message: input.message } : {}),
      ...(input.interval_minutes !== undefined ? { intervalMinutes: input.interval_minutes } : {}),
      ...(input.cron !== undefined ? { cron: input.cron } : {}), ...(input.enabled !== undefined ? { enabled: input.enabled } : {}) }, owner))));
  })));
}
