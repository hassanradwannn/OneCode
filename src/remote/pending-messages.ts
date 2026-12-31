import type { ControlApiEvent, ControlApiInput } from '../shared/control-api.js';
import type { InputAttachment } from '../shared/input.js';
export type OptimisticMessage = { id: string; sessionId: string | null; composerKey?: string; text: string; attachments?: InputAttachment[]; state: 'sending' | 'accepted' | 'unconfirmed'; receipt?: ControlApiInput };
const DELIVERY_NOTICE_MS = 5 * 60_000;

/** Notice lifetime does not change the original delivery receipt. */
export function deliveryNoticeExpiresAt(input?: ControlApiInput): number | null {
  return input && (input.state === 'failed' || input.state === 'cancelled') &&
    input.delivery !== 'sent' && input.error ? (input.failedAt ?? input.createdAt) + DELIVERY_NOTICE_MS : null;
}

/** Receipt identity is the only join; identical text and nearby timestamps prove nothing. */
export function pendingMessages(rows: OptimisticMessage[], inputs: ControlApiInput[], events: ControlApiEvent[],
  sessionId: string | null, composerKey?: string, now = Date.now(), dismissed?: ReadonlySet<string>): OptimisticMessage[] {
  const receipts = new Map(inputs.map(input => [input.id, input]));
  const pending = new Map(rows.map(row => [row.id, row]));
  const messages = events.filter(event => event.kind === 'user_message');
  const recordedInputs = new Set(messages.map(event => event.inputId));
  const recordedMessages = new Set(messages.map(event => event.messageId));
  for (const input of inputs) {
    const target = input.deliveredSessionId ?? input.sessionId;
    if (sessionId && target === sessionId && input.authored && !pending.has(input.id) &&
        input.delivery !== 'sent' && !(input.state === 'cancelled' && input.delivery === 'not_sent')) {
      pending.set(input.id, { id: input.id, sessionId: target, text: input.text.text, state: 'accepted', receipt: input });
    }
  }
  return [...pending.values()].flatMap(row => {
    const receipt = receipts.get(row.id) ?? row.receipt;
    const target = receipt?.deliveredSessionId ?? receipt?.sessionId ?? row.sessionId;
    const expiry = deliveryNoticeExpiresAt(receipt);
    if (receipt?.noticeDismissedAt !== undefined || dismissed?.has(row.id) || expiry !== null && expiry <= now) return [];
    if (receipt?.state === 'cancelled' && receipt.delivery === 'not_sent' ||
        target !== sessionId || target === null && composerKey !== undefined && row.composerKey !== composerKey) return [];
    if (receipt?.delivery === 'sent' && receipt.historyPosition !== undefined) return [];
    if (recordedInputs.has(row.id) || receipt?.messageId && recordedMessages.has(receipt.messageId)) return [];
    return [{ ...row, receipt }];
  });
}

export function pendingMessageStatus(row: OptimisticMessage): string {
  const receipt = row.receipt;
  if (!receipt) return row.state === 'unconfirmed' ? 'Checking delivery…' : 'Sending…';
  if (receipt.delivery === 'sent') return 'Sent ✓';
  if (receipt.delivery === 'not_sent') return receipt.error || 'Not sent';
  if (receipt.state === 'browser') {
    if (receipt.provider === 'ollama' || receipt.provider === 'strata') return receipt.error || 'Model loading…';
    if (receipt.provider === 'openrouter') return receipt.error || 'Waiting for OpenRouter…';
    if (receipt.provider === 'gemini' && receipt.providerStartedAt !== undefined) return 'Gemini is thinking…';
    if (receipt.delivery === 'unconfirmed') return receipt.error || 'Awaiting provider confirmation…';
  }
  if (receipt.delivery === 'unconfirmed') return receipt.error || 'Delivery unconfirmed';
  if (receipt.state === 'queued' && ['after-turn', 'finish'].includes(receipt.mode)) return 'Queued after this turn';
  return receipt.error || 'Sending…';
}

export function inputDeliveryInProgress(receipt: ControlApiInput): boolean {
  return receipt.delivery === 'pending' || receipt.state === 'browser' && receipt.delivery === 'unconfirmed';
}

/** Retire only the stored draft that produced this exact accepted send. */
export function retireSubmittedDraft<T>(drafts: Map<string, string>, attachments: Map<string, T>, key: string | null, submitted: string): void {
  if (key === null || drafts.get(key) !== submitted) return;
  drafts.delete(key);
  attachments.delete(key);
}
