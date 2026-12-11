/** The API runner's live turn owner, shared with presentation without browser observations. */
import type { OpenRouterFreeRequests } from '../openrouter/client.js';
export interface ApiActivity {
  phase: 'catalog' | 'preparing' | 'requesting' | 'responding' | 'preparing-tool' | 'recovering' | 'compacting';
  inputId?: string;
  since?: number;
  requestBytes?: number;
  tool?: string;
  attempt?: number;
  retryAt?: number;
  reason?: string;
  manual?: boolean;
  compactionPending?: boolean;
  /** OpenRouter free-model budget as of the last dispatched request; counts only. */
  freeRequests?: OpenRouterFreeRequests;
}
export interface ActiveApiTurn {
  sessionId: string;
  turnId: string | null;
  controller: AbortController;
  activity: ApiActivity;
  deliveryPending?: boolean;
  /** A manual request owns its wait and summary independently of the task. */
  manualCompaction?: AbortController;
  compactionOnly?: boolean;
  /** Inference-only cancellation; never abort a running tool or the task owner. */
  interruptInference?: (entry: import('../session/input.js').InputEntry) => void;
}
export const apiTurns = new Map<string, ActiveApiTurn>();
export function apiTurnStatus(sessionId: string, turnId: string | null): 'running' | 'stopping' | null {
  if (!turnId) return null;
  const active = [...apiTurns.values()].find(item => item.sessionId === sessionId && item.turnId === turnId);
  return active ? active.controller.signal.aborted ? 'stopping' : 'running' : null;
}
export function apiActivity(sessionId: string, turnId: string | null): ApiActivity | null {
  const active = [...apiTurns.values()].find(item => item.sessionId === sessionId &&
    (item.compactionOnly || (turnId ? item.turnId === turnId : item.deliveryPending === true)));
  return active && !active.controller.signal.aborted ? { ...active.activity,
    ...(active.compactionOnly || active.manualCompaction ? {manual:true} : {}),
    ...(active.manualCompaction && active.activity.phase !== 'compacting' ? {compactionPending:true} : {}) } : null;
}
