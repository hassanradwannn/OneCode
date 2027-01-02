import type { LocalModelText } from '../../shared/session.js';

export const LOCAL_MODEL_CHECKPOINT_MS = 1200;
export const LOCAL_THINKING_CHARS = 64_000;
const FRAME_INTERVAL_MS = 32;
const LIVE_REPLY_CHARS = 256 * 1024;
const listeners = new Set<(snapshot: LocalModelText) => void>();

export function onLocalModelText(listener: (snapshot: LocalModelText) => void): void {
  listeners.add(listener);
}

/** Keep the current draft available to Desktop between durable transcript writes. */
export function localModelStream(sessionId: string, signal: AbortSignal) {
  const pending = new Map<LocalModelText['anchor']['kind'], LocalModelText>();
  const latest = new Map<LocalModelText['anchor']['kind'], LocalModelText>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  function flush(): void {
    clearTimeout(timer);
    timer = undefined;
    if (!signal.aborted) {
      for (const snapshot of pending.values()) for (const listener of listeners) listener(snapshot);
    }
    pending.clear();
  }

  return {
    update(anchor: LocalModelText['anchor'], text: string): void {
      if (signal.aborted || !listeners.size) return;
      const limit = anchor.kind === 'progress' ? LOCAL_THINKING_CHARS : LIVE_REPLY_CHARS;
      const previous = latest.get(anchor.kind);
      if (previous?.anchor === anchor && previous.text.length >= Math.min(text.length, limit)) return;
      const snapshot = { sessionId, anchor, text: text.slice(0, limit) };
      latest.set(anchor.kind, snapshot);
      pending.set(anchor.kind, snapshot);
      timer ??= setTimeout(flush, FRAME_INTERVAL_MS);
    },
    flush
  };
}
