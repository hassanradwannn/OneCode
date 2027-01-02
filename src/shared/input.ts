import type { ReasoningEffort } from './session.js';
import type { NativeModelSurface } from './chat-models.js';

/** Normalized image bytes only. No local filesystem path crosses into the renderer. */
export interface InputImage { name: string; dataUrl: string; }
/** Upload metadata without a local path. Outbox ids require immutable staging;
 * recorded native-message ids are presentation metadata and grant no file access. */
export interface InputAttachment {
  id: string;
  name: string;
  size: number;
  mimeType: string;
  preview?: string;
  dimensions?: { width: number; height: number };
}
export const MAX_INPUT_IMAGES = 10;
export const MAX_MESSAGE_ATTACHMENTS = 500;
export const MAX_MESSAGE_ATTACHMENT_BYTES = 2 * 1024 * 1024 * 1024;
export const GEMINI_NATIVE_ATTACHMENT_BATCH = 10;
export function injectableAttachments(files: Array<InputImage | InputAttachment>): boolean {
  return files.length > 0 && files.length <= MAX_INPUT_IMAGES && files.every(file => 'dataUrl' in file ||
    ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.mimeType));
}
export type InputAutomation = 'off' | 'goal' | 'loop';

type InputIntent = {
  mode: string; requestedMode?: string; sessionId: string | null; opening?: boolean;
  finishOwner?: unknown; purpose?: string; attachmentDelivery?: string; scheduleId?: string;
};
/** A native upload may wait for a browser boundary while retaining immediate intent.
 * Admission and presentation must classify that same durable row identically. */
export function manualInput(row: InputIntent): boolean {
  return (row.requestedMode ?? row.mode) === 'auto' && !row.finishOwner && row.purpose !== 'decision' && row.purpose !== 'rotation' &&
    row.attachmentDelivery !== 'tool';
}
export function queuedFollowup(row: InputIntent): boolean {
  return !row.opening && !row.scheduleId && !manualInput(row) &&
    (row.mode === 'finish' || (row.mode === 'after-turn' && !!row.sessionId && row.purpose !== 'decision'));
}

/** An authored queue row can change delivery only before any provider owns it. */
export function canSendQueuedNow(row: InputIntent & {
  state: string; owner: string | null; offeredAt?: number; sendAuthorizedAt?: number; recovery?: unknown;
  nativeRecovery?: unknown; stages?: string[]; authoredSource?: string; delivery?: string;
}): boolean {
  return row.state === 'queued' && !!row.sessionId && !row.opening && !row.scheduleId &&
    (row.mode === 'after-turn' || row.mode === 'finish' && row.authoredSource === 'text') &&
    (!row.purpose || row.purpose === 'user') && row.authoredSource !== 'none' &&
    !row.finishOwner && !row.recovery && !row.nativeRecovery && !row.stages?.length &&
    row.delivery !== 'tool' && row.attachmentDelivery !== 'tool' &&
    row.owner === null && row.offeredAt === undefined && row.sendAuthorizedAt === undefined;
}

/** Finish tasks continue the chat; their old enqueue-time picker is not a new
 * model choice. Apply this projection to legacy queues too, preserving authored
 * fields for idempotent retries and keeping delivery/history on the same rule. */
export function browserInputModel(input: { mode: string; model: string | null; reasoningEffort: ReasoningEffort | null; modelSurface?: NativeModelSurface }): { model: string | null; reasoningEffort: ReasoningEffort | null; modelSurface?: NativeModelSurface } {
  return input.mode === 'finish'
    ? { model: null, reasoningEffort: null }
    : { model: input.model, reasoningEffort: input.reasoningEffort, ...(input.modelSurface ? { modelSurface: input.modelSurface } : {}) };
}
/** The click's observed turn. ChatGPT Steer may continue as an immediate send in the same chat. */
export interface QueuedInputNowIntent {
  delivery: 'tool' | 'direct' | 'idle';
  turnId: string | null;
}
/** Match the Companion's bounded native Send-receipt window. Tool admission may
 * wait for that exact receipt; a short local timer cannot declare it revoked. */
export const INPUT_RECEIPT_WAIT_MS = 120_000;

type InputNotice = { recovery?: unknown; finishOwner?: { userRequested?: boolean }; purpose?: string; scheduleId?: string;
  state: string; error?: string | null; createdAt: number; failedAt?: number; noticeDismissedAt?: number;
  sendAuthorizedAt?: number; deliveredAt?: number };
export const AUTOMATIC_INPUT_NOTICE_MS = 30 * 60_000;
const SUPERSEDED_CONTINUE_NOTICES = new Set([
  'Automatic Continue cancelled: new activity.',
  'Automatic Continue cancelled: the source received new work.',
  'Automatic Continue cancelled: the complete answer arrived.',
  'Automatic Continue cancelled: another user message arrived.',
  'Automatic Continue cancelled: another turn started.',
  'Automatic Continue cancelled: the recorded turn changed.',
  'Automatic Continue was not needed: the page shows a finished answer.'
]);
export function automaticInput(row: Pick<InputNotice, 'recovery' | 'finishOwner' | 'purpose' | 'scheduleId'>): boolean {
  return !!row.recovery || (!!row.finishOwner && !row.finishOwner.userRequested) || row.purpose === 'rotation' ||
    row.purpose === 'tool-limit-continue' || row.purpose === 'api-compaction-resume' || !!row.scheduleId;
}
/** Hide failed automatic drafts, retaining the original outbox receipt for late
 * ACKs and task proof. Presentation expiry can never refund a Send. */
export function inputNoticeVisible(row: InputNotice, now = Date.now()): boolean {
  if (row.noticeDismissedAt !== undefined) return false;
  // Include saved rows from older versions. The exact unsent outbox receipt
  // stays durable even though routine recovery cancellations are not messages.
  if (row.recovery && row.state === 'cancelled' && row.sendAuthorizedAt === undefined && row.deliveredAt === undefined &&
      row.error && SUPERSEDED_CONTINUE_NOTICES.has(row.error)) return false;
  return !automaticInput(row) || !['failed', 'cancelled'].includes(row.state) || !row.error ||
    now - (row.failedAt ?? row.createdAt) < AUTOMATIC_INPUT_NOTICE_MS;
}
