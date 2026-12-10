import type { ChatProvider } from './chat-provider.js';
import type { ReasoningEffort } from './session.js';
import type { NativeModelSurface } from './chat-models.js';

export interface ChatScheduleRun {
  inputId: string;
  dueAt: number;
  text: string;
  state: 'reserved' | 'queued' | 'sent' | 'failed' | 'cancelled';
  detail?: string;
}
export interface ChatSchedule {
  id: string;
  key: string;
  /** A project-owned calendar job has no source chat. */
  sessionId: string | null;
  provider: ChatProvider;
  /** Creation chat owns the job; a fresh run may target another provider. */
  runProvider?: ChatProvider;
  title: string;
  message: string;
  intervalMinutes?: number;
  cron?: string;
  model?: string | null;
  reasoningEffort?: ReasoningEffort | null;
  modelSurface?: NativeModelSurface;
  projectId?: string | null;
  enabled: boolean;
  createdAt: number;
  nextRunAt: number;
  lastError?: string;
  runs: ChatScheduleRun[];
}
export interface CronJobDraft {
  key: string;
  sourceSessionId?: string;
  sourceProjectId?: string;
  title: string;
  message: string;
  cron: string;
  runProvider: ChatProvider;
  model: string;
  reasoningEffort: ReasoningEffort | null;
  modelSurface?: NativeModelSurface;
}

export type ScheduleFrequency = 'hourly' | 'daily' | 'weekdays' | 'weekly' | 'monthly';
const daysOfWeek = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export function calendarCron(frequency: ScheduleFrequency, time: string, weekday: number, monthDay: number, hourlyMinute = 0): string {
  if (frequency === 'hourly') {
    if (!Number.isInteger(hourlyMinute) || hourlyMinute < 0 || hourlyMinute > 59) throw new Error('Choose a minute from 0 to 59.');
    return `${hourlyMinute} * * * *`;
  }
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
  if (!match) throw new Error('Choose a time for this job.');
  if (frequency === 'weekly' && !daysOfWeek[weekday]) throw new Error('Choose a day of the week.');
  if (frequency === 'monthly' && (!Number.isInteger(monthDay) || monthDay < 1 || monthDay > 31))
    throw new Error('Choose a day of the month.');
  const day = frequency === 'monthly' ? monthDay : '*';
  const week = frequency === 'weekly' ? weekday : frequency === 'weekdays' ? '1-5' : '*';
  return `${Number(match[2])} ${Number(match[1])} ${day} * ${week}`;
}

export function scheduleCadence(schedule: Pick<ChatSchedule, 'cron' | 'intervalMinutes'>, locale?: string): string {
  if (!schedule.cron) return `Every ${schedule.intervalMinutes} min`;
  const hourly = /^(\d|[1-5]\d) \* \* \* \*$/.exec(schedule.cron);
  if (hourly) return `Hourly at :${hourly[1]!.padStart(2, '0')}`;
  const match = /^(\d{1,2}) (\d{1,2}) (\*|\d{1,2}) \* (\*|1-5|[0-7])$/.exec(schedule.cron);
  if (!match) return `Custom schedule · ${schedule.cron}`;
  const [, minute, hour, monthDay, weekday] = match;
  const clock = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' })
    .format(new Date(Date.UTC(2000, 0, 1, Number(hour), Number(minute))));
  if (monthDay !== '*' && weekday === '*') return `Monthly on day ${monthDay} at ${clock}`;
  if (monthDay !== '*') return `Custom schedule · ${schedule.cron}`;
  if (weekday === '*') return `Daily at ${clock}`;
  if (weekday === '1-5') return `Weekdays at ${clock}`;
  return `Every ${daysOfWeek[Number(weekday) % 7]} at ${clock}`;
}

export const CHAT_SCHEDULE_INSTRUCTIONS = 'Use OneCode Core automations only for an explicitly requested scheduled task. Use interval_minutes for repeating checks in this browser chat, or cron for a new chat on each occurrence (five numeric calendar fields, host local time). Specify the requested run_provider, model and reasoning_effort for cron; use the actual catalog, never invent a model. Verify the returned schedule and next_run_at. Keep OneCode running, PC awake and provider available. Normal permissions apply in each chat. A sent message is not proof of task completion. List, update or cancel exact owned jobs; do not duplicate a provider-native schedule.';
