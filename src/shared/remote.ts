import type { ChatProvider } from './chat-provider.js';
import type { ChatModelCatalog } from './chat-models.js';
import type { Config } from './types.js';
import type { ControlApiSession, ControlApiSessionDetail, ControlApiSessionList } from './control-api.js';

/** An explicit projection, never the host config or an Electron IPC envelope. */
export const REMOTE_UI_KEYS = ['chatProvider', 'defaultChatModel', 'defaultChatReasoning', 'defaultChatModelAffinity', 'followUp', 'enterSends', 'followOutput', 'theme',
  'turnNotifications', 'backgroundChats', 'backgroundPlacement', 'tabsToKeepOpen', 'autoContinue', 'autoSelectSkills', 'rotateTurnMinutes'] as const;
export type RemotePreferences = Pick<Config['ui'], typeof REMOTE_UI_KEYS[number]>;
export interface RemoteDevice { id: string; name: string; lastSeenAt: number }
export type RemoteTransport = 'tailscale' | 'onecode' | 'srv-us';
export interface RemoteStatus { enabled: boolean; ready: boolean; url: string | null; error: string | null; devices: RemoteDevice[]; transport?: RemoteTransport; canRefreshLink?: boolean; setup?: import('./tailscale-setup.js').TailscaleSetupAction }
export interface RemoteBootstrap {
  host: string;
  version: string;
  providers: Array<{ id: ChatProvider; label: string; models: ChatModelCatalog }>;
  preferences: RemotePreferences;
  preferencesRevision: string;
  projects: Array<Pick<import('./projects.js').LocalProject, 'id' | 'name' | 'color'>>;
}
export type RemoteSession = ControlApiSession & { provider: ChatProvider | null };
export type RemoteSessionDetail = Omit<ControlApiSessionDetail, 'session'> & {
  session: RemoteSession;
  providerReadiness?: import('./chat-readiness.js').SelectedChatReadiness | null;
  plan?: import('./agent-plan.js').AgentPlan | null;
  userRequests?: import('./user-requests.js').UserRequest[];
  recoveryEpisode?: import('./recovery.js').RecoveryEpisode | null;
  approvalCard?: import('./approval-wait.js').ApprovalCardView | null;
  selection?: { model: string; reasoningEffort?: import('./session.js').ReasoningEffort; modelSurface?: import('./chat-models.js').NativeModelSurface } | null;
};
export type RemoteSessionList = Omit<ControlApiSessionList, 'sessions'> & { sessions: RemoteSession[] };
