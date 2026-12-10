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
  sessionId: string;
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
  sourceSessionId: string;
  title: string;
  message: string;
  cron: string;
  runProvider: ChatProvider;
  model: string;
  reasoningEffort: ReasoningEffort | null;
  modelSurface?: NativeModelSurface;
}

export const CHAT_SCHEDULE_INSTRUCTIONS = 'Use OneCode Core automations only for an explicitly requested scheduled task. Use interval_minutes for repeating checks in this browser chat, or cron for a new chat on each occurrence (five numeric calendar fields, host local time). Specify the requested run_provider, model and reasoning_effort for cron; use the actual catalog, never invent a model. Verify the returned schedule and next_run_at. Keep OneCode running, PC awake and provider available. Normal permissions apply in each chat. A sent message is not proof of task completion. List, update or cancel exact owned jobs; do not duplicate a provider-native schedule.';
