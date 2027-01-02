import type { ChatSchedule, CronJobDraft } from '../shared/chat-schedules.js';
import type { WorkspaceTerminalEvent, WorkspaceTerminalInfo } from '../shared/workspace-terminal.js';
import type { RemoteStatus } from '../shared/remote.js';
import type { TailscaleSetupStep } from '../shared/tailscale-setup.js';
import type { ApprovalCardView } from '../shared/approval-wait.js';
import type { DictationEvent } from '../shared/dictation.js';
import type { ChatModelCatalog } from '../shared/chat-models.js';
import type { ChatgptSkillExportFormat, ChatgptSkillExportResult } from '../shared/chatgpt-web-skill.js';
import type { GeminiSkillExportFormat, GeminiSkillExportResult } from '../shared/gemini-web-skill.js';
import type { ClaudeSkillExportFormat, ClaudeSkillExportResult } from '../shared/claude-web-skill.js';
import type { GoalModel } from '../shared/goal-reasoning.js';
import type { TaskProgress } from '../shared/task-progress.js';
import type { BrowserPreferences } from '../shared/browser-preferences.js';
import type { SessionControlsView } from '../main/bridge.js';
import { MAX_MESSAGE_ATTACHMENTS, type InputAttachment } from '../shared/input.js';
import type { OpenRouterUsage, UsageOverview } from '../shared/usage.js';
import type { ProviderUsage } from '../shared/provider-usage.js';
import type { InputArgs, InputEntry } from '../main/session/input.js';
import type { LocalProject, ProjectColor, RelatedFolderChoice } from '../shared/projects.js';
import type { ProjectDirectoryListing, ProjectFileMutationResult, ProjectFilePreview, ProjectFileSaveResult, ProjectFilesChanged } from '../shared/project-files.js';
import type { ProjectGitChanged, ProjectGitDiff, ProjectGitSnapshot } from '../shared/project-git.js';
import type { ArtifactExportResult, ArtifactOpenRequest, ArtifactPatchOperation, ArtifactSnapshot, ArtifactSummary } from '../shared/artifact.js';
import type { NativeMediaItem, NativeMediaSaveResult, NativeVideoPlayback, NativeVideoPlaybackChunk } from '../shared/native-media.js';
import type { WorkbenchBrowserBounds, WorkbenchBrowserContext, WorkbenchBrowserState, WorkbenchViewportMode } from '../shared/workbench-browser.js';
import type { PetLibraryState, PetOverlayControlState, PetRuntimeAsset } from '../shared/pets.js';
import type { SkillSummary, ManagedSkill, GitHubSkillUpdateCheck, SkillLibrary, SkillsDraftScope } from '../shared/skills.js';
import type { LocalModelText, RunningToolActivity, SessionChange, SessionSearchReply, SessionSearchLocation, ToolEditReview } from '../shared/session.js';
import type { WorkspaceDeliverables, WorkspaceDocument } from '../shared/workspace-link.js';
import type { TurnFileChange } from '../shared/turn-changes.js';
import type { TurnTrace } from '../shared/turn-trace.js';
import type { RunningExecProcess } from '../shared/background-exec.js';
import type { PluginSnapshot, PluginInstallRequest, PluginConfigPatch } from '../shared/plugins.js';
/**
 * The entire renderer-facing API.
 *
 * Each function maps to exactly one named IPC channel. No channel name is ever taken
 * from the caller, so the renderer cannot reach a handler that is not listed here, and
 * ipcRenderer itself is never exposed.
 */

import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { AppState, Capabilities, CompanionDiagnostics, Config, Diagnosis, LogEntry } from '../shared/types.js';
import type {
  Handoff,
  ImageStorageClearMode,
  ImageStorageClearResult,
  ImageStorageInfo,
  SessionEvent,
  SessionSummary,
  ClearAgentResult,
  WorkerWorktreeCleanupOffer,
  WorkerWorktreeCleanupResult,
  SwarmState,
  TokenPressure
} from '../shared/session.js';

type Reply<T> = { ok: true; data: T } | { ok: false; error: string };

const call = <T>(channel: string, payload?: unknown): Promise<Reply<T>> =>
  ipcRenderer.invoke(channel, payload) as Promise<Reply<T>>;

export interface SettingsPatch {
  capabilities: Capabilities;
  readOnly: boolean;
  commandAllowlist: Config['commandAllowlist'];
  tunnel: Config['tunnel'];
  ui: Config['ui'];
  sessions: Config['sessions'];
  compaction: Config['compaction'];
  multiAgent: Config['multiAgent'];
  goal: Config['goal'];
  mcp: Config['mcp'];
  /** Optional so callers that save other sections never have to carry it. */
  controlApi?: Config['controlApi'];
  /** Experimental local OpenAI-compatible API; optional for older settings callers. */
  agentApi?: Config['agentApi'];
  /** This computer's connector name suffix; omitted by callers that do not edit it. */
  connectorSuffix?: string;
}

/** One page of the model catalogue, as the model picker asks for it. */
export interface GoalModelPage {
  models: GoalModel[];
  total: number;
  selectedModel?: GoalModel;
}

export interface SessionList {
  sessions: SessionSummary[];
  activeId: string | null;
  /** ChatGPT conversation ids the user has blocked from using local tools. */
  blocked: string[];
  /** ChatGPT conversation ids explicitly trusted for strict allowlisting. */
  trusted?: string[];
  pressure: Array<TokenPressure & { id: string }>;
  /** Total retained sessions, not merely the current IPC page. */
  total: number;
  nextCursor: SessionListCursor | null;
}

export interface SessionListCursor {
  updatedAt: number;
  id: string;
}

export interface SessionDetail {
  summary: SessionSummary | null;
  events: SessionEvent[];
  total: number;
  /** First sequence not represented by this response; pass back as `from` for live deltas. */
  nextFrom: number;
}

const api = {
  /** Windows uses native speech recognition; Linux uses the local packaged PocketSphinx bridge. */
  dictationSupported: ['win32', 'linux', 'darwin'].includes(process.platform),
  /** Start microphone access only on explicit user action; raw audio never crosses OneCode IPC. */
  startDictation: () => call<{ status: 'starting' }>('dictation:start'),
  stopDictation: () => call<void>('dictation:stop'),
  onDictationEvent: (listener: (event: DictationEvent) => void): (() => void) => {
    const wrapped = (_event: unknown, value: DictationEvent): void => listener(value);
    ipcRenderer.on('dictation:event', wrapped);
    return () => ipcRenderer.removeListener('dictation:event', wrapped);
  },
  terminalCreate: (id: string, projectId: string | null, cols: number, rows: number) => call<WorkspaceTerminalInfo>('workspaceTerminal:request', { action: 'create', id, projectId, cols, rows }),
  terminalWrite: (id: string, data: string) => call<void>('workspaceTerminal:request', { action: 'write', id, data }),
  terminalResize: (id: string, cols: number, rows: number) => call<void>('workspaceTerminal:request', { action: 'resize', id, cols, rows }),
  terminalAck: (id: string, count: number) => call<void>('workspaceTerminal:request', { action: 'ack', id, count }),
  terminalClose: (id: string) => call<void>('workspaceTerminal:request', { action: 'close', id }),
  onTerminalEvent: (listener: (event: WorkspaceTerminalEvent) => void): (() => void) => {
    const wrapped = (_event: unknown, value: WorkspaceTerminalEvent): void => listener(value);
    ipcRenderer.on('workspaceTerminal:event', wrapped);
    return () => ipcRenderer.removeListener('workspaceTerminal:event', wrapped);
  },
  openLegalNotices: () => call<void>('plugins:legalNotices'),
  pluginsSnapshot: () => call<PluginSnapshot>('plugins:snapshot'),
  pluginsInstall: (request: PluginInstallRequest) => call<PluginSnapshot>('plugins:install', request),
  pluginsConfigure: (id: string, patch: PluginConfigPatch) => call<PluginSnapshot>('plugins:configure', { id, patch }),
  pluginsRestart: (id: string) => call<PluginSnapshot>('plugins:restart', { id }),
  pluginsAuthenticate: (id: string) => call<PluginSnapshot>('plugins:authenticate', { id }),
  pluginsCancelAuthentication: (id: string) => call<PluginSnapshot>('plugins:cancelAuthentication', { id }),
  pluginsUpdate: (id: string) => call<PluginSnapshot>('plugins:update', { id }),
  pluginsUninstall: (id: string) => call<PluginSnapshot>('plugins:uninstall', { id }),
  pluginsSetEnabled: (id: string, enabled: boolean) => call<PluginSnapshot>('plugins:enabled', { id, enabled }),
  pluginsSetToolEnabled: (id: string, name: string, enabled: boolean) => call<PluginSnapshot>('plugins:tool', { id, name, enabled }),
  pluginsImportBundle: () => call<string | null>('plugins:importBundle'),
  pluginsExportCompanion: (id: string) => call<string | null>('plugins:exportCompanion', { id }),
  onPluginsChanged: (listener: (snapshot: PluginSnapshot) => void): (() => void) => {
    const wrapped = (_event: unknown, snapshot: PluginSnapshot): void => listener(snapshot);
    ipcRenderer.on('plugins:changed', wrapped);
    return () => ipcRenderer.removeListener('plugins:changed', wrapped);
  },
  chooseFiles: () => call<InputAttachment[]>('sessions:files'),
  petsList: () => call<PetLibraryState>('pets:list'),
  petsOverlayState: () => call<PetOverlayControlState>('pets:overlayState'),
  petsSetOverlayVisible: (visible: boolean) => call<PetOverlayControlState>('pets:overlayVisible', { visible }),
  /** The selected language's texts for the stopped-chat desktop notices (#855). */
  setStopNoticeTexts: (texts: Record<string, string>) => call<void>('ui:stopNoticeTexts', texts),
  setMainTexts: (texts: Record<string, string>) => call<void>('ui:mainTexts', texts),
  /** The interface language, kept by the app for the browser extension. */
  setUiLanguage: (language: string) => call<void>('ui:language', language),
  markWhatsNewSeen: () => call<void>('ui:whatsNewSeen'),
  /** The one-time automatic plugin refresh offer: true turns it on; either answer is kept. */
  answerPluginRefreshOffer: (turnOn: boolean) => call<AppState>('pluginRefresh:offer', { turnOn }),
  petsImport: () => call<PetLibraryState | null>('pets:import'),
  petsSetEnabled: (id: string, enabled: boolean) => call<PetLibraryState>('pets:enabled', { id, enabled }),
  petsSetFavorite: (id: string, favorite: boolean) => call<PetLibraryState>('pets:favorite', { id, favorite }),
  petsDelete: (id: string) => call<PetLibraryState>('pets:delete', { id }),
  petsAsset: (id: string, preview = false) => call<PetRuntimeAsset>('pets:asset', { id, preview }),
  onPetOverlayStateChanged: (listener: (state: PetOverlayControlState) => void): (() => void) => {
    const wrapped = (_event: unknown, state: PetOverlayControlState): void => listener(state);
    ipcRenderer.on('pet-overlay:stateChanged', wrapped);
    return () => ipcRenderer.removeListener('pet-overlay:stateChanged', wrapped);
  },
  /** True right before a Keychain read that may wait on the macOS password prompt; false once it settled. */
  onKeychainWaiting: (listener: (waiting: boolean) => void): (() => void) => {
    const wrapped = (_event: unknown, waiting: boolean): void => listener(waiting === true);
    ipcRenderer.on('keychain:waiting', wrapped);
    return () => ipcRenderer.removeListener('keychain:waiting', wrapped);
  },
  keychainNoticeReady: () => call<void>('keychain:noticeReady'),
  onPetOverlayOpenOwner: (listener: (screen: 'chat' | 'pets') => void): (() => void) => {
    const wrapped = (_event: unknown, screen: 'chat' | 'pets'): void => listener(screen);
    ipcRenderer.on('pet-overlay:openOwner', wrapped);
    return () => ipcRenderer.removeListener('pet-overlay:openOwner', wrapped);
  },
  listSkills: () => call<SkillSummary[]>('skills:list'),
  listManagedSkills: () => call<ManagedSkill[]>('skills:managed'),
  listRecommendedSkills: () => call<Array<{ id: string; name: string; description: string; installed: boolean }>>('skills:recommended'),
  installRecommendedSkill: (id: string) => call<ManagedSkill[]>('skills:installRecommended', { id }),
  skillsImport: (kind: 'folder' | 'file') => call<ManagedSkill[] | null>('skills:import', { kind }),
  skillsImportGithub: (url: string) => call<ManagedSkill[]>('skills:githubImport', { url }),
  skillsLinkGithub: (id: string, url: string) => call<ManagedSkill[]>('skills:githubLink', { id, url }),
  skillsCheckGithub: (id: string) => call<GitHubSkillUpdateCheck[]>('skills:githubCheck', { id }),
  skillsUpdateGithub: (id: string) => call<{ status: 'current' | 'updated'; skills: ManagedSkill[]; warning?: string }>('skills:githubUpdate', { id }),
  skillsRemove: (id: string) => call<ManagedSkill[]>('skills:remove', { id }),
  skillLibrary: (scope: SkillsDraftScope) => call<SkillLibrary>('skills:library', scope),
  dropFiles: async (files: File[]): Promise<Reply<InputAttachment[]>> => {
    if (!files.length || files.length > MAX_MESSAGE_ATTACHMENTS) return { ok: false, error: `Attach up to ${MAX_MESSAGE_ATTACHMENTS} files per message` };
    try {
      const staged: Array<InputAttachment | undefined> = new Array(files.length);
      const paths: Array<{ index: number; path: string }> = [];
      const memory: Array<{ index: number; file: File }> = [];
      for (const [index, file] of files.entries()) {
        const path = webUtils.getPathForFile(file);
        if (!path && file.size > 50 * 1024 * 1024) return { ok: false, error: 'Pasted files must be 50 MB or smaller' };
        if (path) paths.push({ index, path });
        else memory.push({ index, file });
      }
      // Native disk drops carry only paths. Pathless clipboard/paste files have to materialize
      // bytes in the sandboxed preload; send those one at a time so their ArrayBuffers and IPC
      // copies do not all coexist in memory while preserving the original file order.
      if (paths.length) {
        const reply = await call<InputAttachment[]>('sessions:dropFiles', { files: paths.map(entry => entry.path) });
        if (!reply.ok) return reply;
        if (reply.data.length !== paths.length) return { ok: false, error: 'Could not stage the attachments' };
        for (const [offset, entry] of paths.entries()) staged[entry.index] = reply.data[offset];
      }
      for (const entry of memory) {
        const bytes = new Uint8Array(await entry.file.arrayBuffer());
        const reply = await call<InputAttachment[]>('sessions:dropFiles', { files: [{ name: entry.file.name, bytes }] });
        if (!reply.ok) return reply;
        if (reply.data.length !== 1) return { ok: false, error: 'Could not stage the attachment' };
        staged[entry.index] = reply.data[0];
      }
      if (staged.some(attachment => !attachment)) return { ok: false, error: 'Could not stage the attachments' };
      return { ok: true, data: staged as InputAttachment[] };
    } catch { return { ok: false, error: 'Could not read the attachment' }; }
  },
  attachText: (text: string) => call<InputAttachment>('sessions:attachText', { text }),
  previewInputAttachment: (id: string) => call<string | null>('sessions:attachmentPreview', { id }),
  getUsage: () => call<UsageOverview>('usage:get'),
  getOpenRouterUsage: () => call<OpenRouterUsage>('usage:openrouter'),
  /** Codex's and Claude Code's usage from their logs here; `fresh` skips the 30-second cache. */
  getProviderUsage: (fresh = false) => call<ProviderUsage>('usage:providers', { fresh }),
  getState: () => call<AppState>('state:get'),
  resetPluginRefresh: () => call<AppState>('plugin-refresh:reset'),
  /** Sets an unreadable credentials file aside (kept as a backup) so keys can be saved again. */
  startFreshCredentials: () => call<{ state: AppState; setAside: boolean }>('credentials:start-fresh'),
  saveSettings: (patch: SettingsPatch, base: SettingsPatch) => call<AppState>('settings:save', { patch, base }),
  copyAgentApiUrl: () => call<boolean>('agentApi:copyUrl'),
  /** The key is copied by main directly from secure storage and never returned to this renderer. */
  copyAgentApiKey: () => call<boolean>('agentApi:copyKey'),
  rotateAgentApiKey: () => call<boolean>('agentApi:rotateKey'),
  acpClients: () => call<Array<{ id: string; name: string }>>('acp:clients'),
  pairAcpClient: (name: string) => call<{ id: string; name: string }>('acp:pairClient', { name }),
  revokeAcpClient: (id: string) => call<boolean>('acp:revokeClient', { id }),
  copyAcpConfig: (provider: string, clientId?: string) => call<boolean>('acp:copyConfig', { provider, clientId }),
  acpConfigFile: (provider: string, action: 'save' | 'open' | 'reveal', clientId?: string) =>
    call<boolean>('acp:configFile', { provider, action, clientId }),
  addRoot: () => call<AppState>('roots:add'),
  /** A folder dropped on the window; only the preload can learn a dropped File's path. */
  addRootPath: (file: File) => call<AppState>('roots:addPath', { path: webUtils.getPathForFile(file) }),
  removeRoot: (name: string) => call<AppState>('roots:remove', { name }),
  renameRoot: (name: string, newName: string) => call<AppState>('roots:rename', { name, newName }),
  setApiKey: (value: string, profileId?: string) => call<AppState>('secret:set', { value, ...(profileId ? { profileId } : {}) }),
  addSetupProfile: (name: string) => call<AppState>('setup:profile', { action: 'add', name }),
  selectSetupProfile: (id: string) => call<AppState>('setup:profile', { action: 'select', id }),
  removeSetupProfile: (id: string) => call<AppState>('setup:profile', { action: 'remove', id }),
  // The goal loop's own credential. Same channel, named slot; the value only ever goes in.
  setGoalKey: (value: string) => call<AppState>('secret:set', { value, key: 'openRouterApiKey' }),
  // The same, for a custom provider endpoint. Optional: keyless local servers need nothing stored.
  setOpenAICompatibleKey: (value: string, baseUrl: string) => call<AppState>('compatible:setKey', { value, baseUrl }),
  setCustomProviderKey: (value: string) => call<AppState>('secret:set', { value, key: 'customProviderApiKey' }),
  listGoalModels: (offset: number, query = '') => call<GoalModelPage>('goal:models', { offset, query }),
  pickBinary: () => call<AppState>('binary:pick'),
  connect: () => call<AppState>('connection:connect'),
  disconnect: () => call<AppState>('connection:disconnect'),
  repairTailscale: () => call<AppState>('connection:repairTailscale'),
  runTailscaleSetup: (step: TailscaleSetupStep) => call<boolean>('connection:tailscaleSetup', step),
  runDiagnostics: () => call<Diagnosis>('diagnostics:run'),
  saveDiagnosticsReport: () => call<{ saved: false } | { saved: true; name: string }>('diagnostics:saveReport'),
  requestDesktopAccessibility: () => call<AppState>('desktop:requestAccessibility'),
  getLog: () => call<LogEntry[]>('log:get'),
  getLogText: () => call<string>('log:text'),
  getLogJson: () => call<string>('log:json'),
  writeClipboard: (text: string) => call<boolean>('clipboard:write', { text }),
  exportChatgptSkill: (format: ChatgptSkillExportFormat) => call<ChatgptSkillExportResult>('chatgptSkill:export', { format }),
  openChatgptSkills: () => call<boolean>('chatgptSkill:open'),
  exportGeminiSkill: (format: GeminiSkillExportFormat) => call<GeminiSkillExportResult>('geminiSkill:export', { format }),
  exportClaudeSkill: (format: ClaudeSkillExportFormat) => call<ClaudeSkillExportResult>('claudeSkill:export', { format }),
  openClaudeSkills: () => call<boolean>('claudeSkill:open'),
  copyGeminiSkillInstructions: () => call<boolean>('geminiSkill:copy'),
  openGeminiSkills: () => call<boolean>('geminiSkill:open'),
  exportMarkdown: (request: { id: string; scope: 'answer' | 'session'; turnId?: string; target: 'clipboard' | 'file' }) =>
    call<{ done: 'copied' } | { done: 'saved'; name: string } | { done: 'cancelled' }>('sessions:exportMarkdown', request),
  // `external`: the system's own browser even for a page the CoS browser would open.
  openLink: (url: string, options: { external?: boolean } = {}) => call<boolean>('link:open', { url, ...(options.external ? { external: true } : {}) }),
  showCosBrowser: () => call<boolean>('cosBrowser:show'),
  openChatGpt: () => call<boolean>('chatgpt:open'),
  signOutChatGpt: () => call<boolean>('chatgpt:signOut'),
  openSetupBrowser: (browser: 'chrome' | 'edge' | 'brave' | 'firefox', page: 'extensions' | 'chatgpt') => call<boolean>('browser:setupOpen', { browser, page }),
  pickBrowserExecutable: (browser: 'chrome' | 'edge' | 'brave' | 'firefox') => call<AppState>('browser:pickExecutable', browser),
  // Applies the update this app has already downloaded and verified: the app quits, the
  // installer runs, and the app comes back as the new version. The displayed version fences
  // stale clicks; only the main process selects verified bytes and the installed target.
  installUpdate: (version: string, mode: 'when-idle' | 'now' = 'when-idle') => call<'waiting' | 'restarting'>('update:install', { version, mode }),
  updateWork: (offset = 0) => call<import('../shared/update-work.js').UpdateWorkSnapshot>('update:work', { offset }),
  stopUpdateProcess: (processId: number, incarnation: number) => call<boolean>('update:stop-process', { processId, incarnation }),
  dismissUpdateProcess: (processId: number, incarnation: number) => call<boolean>('update:dismiss-process', { processId, incarnation }),
  inspectTerminalOutput: (processId: number, incarnation: number) => call<{ text: string; retainedBytes: number; previewBytes: number } | null>('update:inspect-output', { processId, incarnation }),
  exportTerminalOutput: (processId: number, incarnation: number) => call<boolean>('update:export-output', { processId, incarnation }),
  discardTerminalOutput: (processId: number, incarnation: number) => call<boolean>('update:discard-output', { processId, incarnation }),
  cancelUpdateInstall: () => call<boolean>('update:cancel-install'),
  /** Check/stage/apply supported updates and request one connector refresh round. May restart. */
  updateAll: () => call<import('../shared/types.js').UpdateAllResult>('update:all'),
  downloadUpdate: () => call<boolean>('update:download'),
  /** Settings opened: re-check for an update if the last answer is older than ten minutes. */
  refreshUpdate: () => call<boolean>('update:refresh'),
  /** Explicit check bypasses the Settings freshness cache. Never requests installation. */
  checkForUpdates: () => call<boolean>('update:check'),

  // Sessions, compaction and the browser bridge. Everything here is read-only or a
  // named action; there is still no channel that takes a path or a command.
  listSessions: (options?: { cursor?: SessionListCursor; limit?: number; projectId?: string }) =>
    call<SessionList>('sessions:list', options ?? {}),
  listProjects: () => call<LocalProject[]>('projects:list'),
  relatedFolderChoices: (id: string) => call<{ project: LocalProject; choices: RelatedFolderChoice[] }>('projects:relatedFolderChoices', id),
  pickRelatedFolder: (id: string) => call<RelatedFolderChoice | null>('projects:pickRelatedFolder', id),
  setRelatedFolders: (id: string, folders: string[]) => call<LocalProject>('projects:relatedFolders', { id, folders }),
  moveChatToProject: (sessionId: string, projectId: string | null, expectedProjectId: string | null) =>
    call<{ from: string | null; moved: string[] }>('projects:moveChat', { sessionId, projectId, expectedProjectId }),
  addProject: () => call<LocalProject | null>('projects:add'),
  retryChatgptProject: (id: string) => call<LocalProject | null>('projects:chatgpt-retry', { id }),
  removeProject: (id: string) => call<LocalProject>('projects:remove', { id }),
  setProjectColor: (id: string, color: ProjectColor | null) => call<LocalProject>('projects:color', { id, color }),
  listProjectFiles: (projectId: string, directory = '') => call<ProjectDirectoryListing>('projectFiles:list', { projectId, directory }),
  watchProjectFiles: (projectId: string | null, directories: string[]) => call<boolean>('projectFiles:watch', { projectId, directories }),
  onProjectFilesChanged: (listener: (event: ProjectFilesChanged) => void): (() => void) => {
    const wrapped = (_event: unknown, change: ProjectFilesChanged): void => listener(change);
    ipcRenderer.on('projectFiles:changed', wrapped);
    return () => ipcRenderer.removeListener('projectFiles:changed', wrapped);
  },
  previewProjectFile: (projectId: string, path: string) => call<ProjectFilePreview>('projectFiles:preview', { projectId, path }),
  createProjectFileEntry: (projectId: string, directory: string, name: string, kind: 'file' | 'directory') =>
    call<ProjectFileMutationResult>('projectFiles:create', { projectId, directory, name, kind }),
  renameProjectFileEntry: (projectId: string, path: string, name: string) => call<ProjectFileMutationResult>('projectFiles:rename', { projectId, path, name }),
  saveProjectFile: (projectId: string, path: string, text: string, expectedModifiedAt: string, expectedBytes: number, expectedRevision: string) =>
    call<ProjectFileSaveResult>('projectFiles:save', { projectId, path, text, expectedModifiedAt, expectedBytes, expectedRevision }),
  deleteProjectFileEntry: (projectId: string, path: string) => call<boolean>('projectFiles:delete', { projectId, path }),
  revealProjectFileEntry: (projectId: string, path = '') => call<boolean>('projectFiles:reveal', { projectId, path }),
  attachProjectFile: (projectId: string, path: string) => call<InputAttachment>('projectFiles:attach', { projectId, path }),
  importHtmlArtifact: (sessionId: string) => call<ArtifactSummary | null>('artifacts:importHtml', { sessionId }),
  listArtifacts: (sessionId: string) => call<ArtifactSummary[]>('artifacts:list', { sessionId }),
  createArtifactPreviewDocument: (sessionId: string, artifactId: string, revision: number | undefined, document: string) =>
    call<{ id: string; url: string }>('artifacts:previewDocument', { sessionId, artifactId, ...(revision !== undefined ? { revision } : {}), document }),
  releaseArtifactPreviewDocument: (sessionId: string, id: string) => call<boolean>('artifacts:releasePreview', { sessionId, id }),
  readArtifact: (sessionId: string, artifactId: string, revision?: number) =>
    call<ArtifactSnapshot | null>('artifacts:read', { sessionId, artifactId, ...(revision !== undefined ? { revision } : {}) }),
  patchArtifact: (sessionId: string, artifactId: string, expectedRevision: number, patch: {
    operations?: ArtifactPatchOperation[]; title?: string; entrypoint?: string
  }) => call<ArtifactSnapshot>('artifacts:patch', { sessionId, artifactId, expectedRevision, ...patch }),
  exportArtifact: (sessionId: string, artifactId: string, revision?: number) =>
    call<ArtifactExportResult>('artifacts:export', { sessionId, artifactId, ...(revision !== undefined ? { revision } : {}) }),
  listNativeMedia: (sessionId: string) => call<NativeMediaItem[]>('nativeMedia:list', { sessionId }),
  saveNativeMediaToProject: (sessionId: string, messageId: string, assetId: string) =>
    call<NativeMediaSaveResult>('nativeMedia:saveToProject', { sessionId, messageId, assetId }),
  openNativeMediaProvider: (sessionId: string, messageId: string, assetId: string) =>
    call<boolean>('nativeMedia:openProvider', { sessionId, messageId, assetId }),
  prepareNativeVideoPlayback: (sessionId: string, messageId: string, assetId: string) =>
    call<NativeVideoPlayback>('nativeMedia:prepareVideo', { sessionId, messageId, assetId }),
  preparePresentedVideoPlayback: (sessionId: string, presentationId: string) =>
    call<NativeVideoPlayback>('nativeMedia:preparePresentedVideo', { sessionId, presentationId }),
  readNativeVideoPlaybackChunk: (sessionId: string, token: string, offset: number, maxBytes?: number) =>
    call<NativeVideoPlaybackChunk>('nativeMedia:videoChunk', { sessionId, token, offset, ...(maxBytes ? { maxBytes } : {}) }),
  releaseNativeVideoPlayback: (sessionId: string, token: string) => call<boolean>('nativeMedia:releaseVideo', { sessionId, token }),
  onArtifactOpen: (listener: (request: ArtifactOpenRequest) => void): (() => void) => {
    const wrapped = (_event: unknown, request: ArtifactOpenRequest): void => listener(request);
    ipcRenderer.on('artifacts:open', wrapped);
    return () => ipcRenderer.removeListener('artifacts:open', wrapped);
  },
  workbenchBrowserState: (sessionId: string) => call<WorkbenchBrowserState>('workbenchBrowser:state', { sessionId }),
  workbenchBrowserContext: (sessionId: string, tabId: number) => call<WorkbenchBrowserContext>('workbenchBrowser:context', { sessionId, tabId }),
  workbenchBrowserOpenFile: (sessionId: string) => call<WorkbenchBrowserState>('workbenchBrowser:openFile', { sessionId }),
  workbenchBrowserEnsure: (sessionId: string, url?: string) => call<WorkbenchBrowserState>('workbenchBrowser:ensure', { sessionId, ...(url ? { url } : {}) }),
  workbenchBrowserNew: (sessionId: string, url?: string) => call<WorkbenchBrowserState>('workbenchBrowser:new', { sessionId, ...(url ? { url } : {}) }),
  workbenchBrowserSelect: (sessionId: string, tabId: number) => call<WorkbenchBrowserState>('workbenchBrowser:select', { sessionId, tabId }),
  workbenchBrowserViewport: (sessionId: string, tabId: number, viewport: WorkbenchViewportMode) =>
    call<WorkbenchBrowserState>('workbenchBrowser:viewport', { sessionId, tabId, viewport }),
  workbenchBrowserClose: (sessionId: string, tabId: number) => call<WorkbenchBrowserState>('workbenchBrowser:close', { sessionId, tabId }),
  workbenchBrowserNavigate: (sessionId: string, tabId: number, url: string) => call<WorkbenchBrowserState>('workbenchBrowser:navigate', { sessionId, tabId, url }),
  workbenchBrowserHistory: (sessionId: string, tabId: number, action: 'back' | 'forward' | 'reload' | 'stop') =>
    call<WorkbenchBrowserState>('workbenchBrowser:history', { sessionId, tabId, action }),
  workbenchBrowserPresent: (sessionId: string, tabId: number, bounds: WorkbenchBrowserBounds, visible: boolean) =>
    call<WorkbenchBrowserState>('workbenchBrowser:present', { sessionId, tabId, bounds, visible }),
  workbenchBrowserHide: (sessionId?: string) => call<boolean>('workbenchBrowser:hide', { ...(sessionId ? { sessionId } : {}) }),
  onWorkbenchBrowserChanged: (listener: (event: { sessionId: string; reveal?: boolean }) => void): (() => void) => {
    const wrapped = (_event: unknown, change: { sessionId: string; reveal?: boolean }): void => listener(change);
    ipcRenderer.on('workbenchBrowser:changed', wrapped);
    return () => ipcRenderer.removeListener('workbenchBrowser:changed', wrapped);
  },
  getProjectGitSnapshot: (projectId: string, baseRef?: string) => call<ProjectGitSnapshot>('projectGit:snapshot', { projectId, ...(baseRef ? { baseRef } : {}) }),
  getProjectGitDiff: (projectId: string, path: string, baseRef?: string, expectedRevision?: string) => call<ProjectGitDiff>('projectGit:diff', {
    projectId, path, ...(baseRef ? { baseRef } : {}), ...(expectedRevision ? { expectedRevision } : {})
  }),
  getToolEditReview: (sessionId: string, callId: string, changeIndex: number) =>
    call<ToolEditReview | null>('sessions:toolEditReview', { sessionId, callId, changeIndex }),
  getWorkspaceDocument: (sessionId: string, messageId: string, href: string) =>
    call<WorkspaceDocument>('sessions:workspaceDocument', { sessionId, messageId, href }),
  getWorkspaceDeliverables: (sessionId: string, messageId: string) =>
    call<WorkspaceDeliverables>('sessions:workspaceDeliverables', { sessionId, messageId }),
  saveWorkspaceArchive: (sessionId: string, messageId: string, href: string) =>
    call<boolean>('sessions:saveWorkspaceArchive', { sessionId, messageId, href }),
  getTurnChanges: (sessionId: string, turnId: string) =>
    call<TurnFileChange[]>('sessions:turnChanges', { sessionId, turnId }),
  onProjectGitChanged: (listener: (event: ProjectGitChanged) => void): (() => void) => {
    const wrapped = (_event: unknown, change: ProjectGitChanged): void => listener(change);
    ipcRenderer.on('projectGit:changed', wrapped);
    return () => ipcRenderer.removeListener('projectGit:changed', wrapped);
  },
  getSessionImage: (id: string, assetId: string) => call<string | null>('sessions:image', { id, assetId }),
  getReplyImage: (id: string, messageId: string, url: string) => call<string | null>('sessions:replyImage', { id, messageId, url }),
  getImageStorage: () => call<ImageStorageInfo>('sessions:imageStorage'),
  clearImageStorage: (mode: ImageStorageClearMode) => call<ImageStorageClearResult>('sessions:clearImageStorage', { mode }),
    getSession: (id: string, options?: { from?: number; before?: number; after?: number; limit?: number }) =>
    call<SessionDetail>('sessions:events', { id, ...options }),
  stopSessionTurn: (id: string, expectedTurnId: string) => call<SessionControlsView>('sessions:stopTurn', { id, expectedTurnId }),
  releaseSessionFinish: (id: string, expectedTurnId: string) => call<SessionControlsView>('sessions:releaseFinish', { id, expectedTurnId }),
  generateFinishGoal: (id: string, expectedTurnId: string) => call<string>('sessions:generateFinishGoal', { id, expectedTurnId }),
  getChatModels: (provider?: import('../shared/chat-provider.js').ChatProvider) => call<ChatModelCatalog>('chatModels:get', provider),
  rememberOllamaModel: (model: string) => call<boolean>('chatModels:rememberOllama', model),
  rememberStrataModel: (model: string) => call<boolean>('chatModels:rememberStrata', model),
  browserPreferences: (patch: Partial<BrowserPreferences> = {}) => call<BrowserPreferences>('browser:preferences', patch),
  companionDiagnostics: () => call<CompanionDiagnostics | null>('bridge:diagnostics'),
  requestChatModels: (provider?: import('../shared/chat-provider.js').ChatProvider, model?: string) =>
    call<ChatModelCatalog>('chatModels:request', model === undefined ? provider : { provider, model }),
  onToolApprovalNotice: (listener: () => void): (() => void) => {
    const wrapped = (): void => listener();
    ipcRenderer.on('setup:toolApprovalNotice', wrapped);
    return () => ipcRenderer.removeListener('setup:toolApprovalNotice', wrapped);
  },
  onChatModelsChanged: (listener: (catalog: ChatModelCatalog) => void): (() => void) => {
    const wrapped = (_event: unknown, catalog: ChatModelCatalog): void => listener(catalog);
    ipcRenderer.on('chatModels:changed', wrapped);
    return () => ipcRenderer.removeListener('chatModels:changed', wrapped);
  },
  getSessionControls: (id: string) => call<SessionControlsView>('sessions:controls', { id }),
  answerUserRequest: (id: string, requestId: string, answer: import('../shared/user-requests.js').UserRequestAnswer) =>
    call<import('../shared/user-requests.js').UserRequest>('sessions:answerUserRequest', { id, requestId, answer }),
  cancelRecovery: (id: string) => call<boolean>('sessions:cancelRecovery', { id }),
  setSessionAutomation: (id: string, automation: SessionControlsView['automation'], afterTurn?: boolean) => call<SessionControlsView>('sessions:automation', { id, automation, afterTurn }),
  setSessionObjective: (id: string, text: string, mode: 'goal' | 'loop') => call<SessionControlsView>('sessions:objective', { id, text, mode }),
  compactSession: (id: string) => call<SessionControlsView>('sessions:compact', { id }),
  resumeFromHandoff: (id: string, handoffId: string) => call<SessionControlsView>('sessions:resumeFromHandoff', { id, handoffId }),
  cancelSessionCompaction: (id: string) => call<SessionControlsView>('sessions:cancelCompaction', { id }),
  draftTaskPlan: (text: string, backend: 'api' | 'chatgpt', requestId?: string) => call<string[]>('sessions:plan', { text, backend, requestId }),
  sendInput: (input: InputArgs & { steerConversationId?: string }) => call<InputEntry>('sessions:send', input),
  remoteStatus: () => call<RemoteStatus>('remote:status'),
  remoteEnabled: (enabled: boolean) => call<RemoteStatus>('remote:enabled', enabled),
  remoteTransport: (transport: 'onecode' | 'tailscale' | 'srv-us') => call<RemoteStatus>('remote:transport', transport),
  remotePair: () => call<boolean>('remote:pair'),
  relayConfigured: () => call<boolean>('relay:configured'),
  saveRelayEnrollment: (origin: string, key: string) => call<boolean>('relay:enrollment', { origin, key }),
  remoteRefreshLink: () => call<RemoteStatus>('remote:refresh-link'),
  remoteRevoke: (id: string) => call<RemoteStatus>('remote:revoke', id),
  retryInputBrowser: (id: string) => call<InputEntry | null>('sessions:retryBrowser', { id }),
  listSchedules: () => call<ChatSchedule[]>('schedules:list'),
  createCronJob: (draft: CronJobDraft) => call<ChatSchedule>('schedules:createCron', draft),
  cancelSchedule: (id: string) => call<ChatSchedule>('schedules:cancel', { id }),
  resumeSchedule: (id: string) => call<ChatSchedule>('schedules:resume', { id }),
  deleteSchedule: (id: string) => call<boolean>('schedules:delete', { id }),
  listInputs: () => call<InputEntry[]>('sessions:outbox'),
  listPausedHelpers: () => call<Array<{ id: string; sourceSessionId: string }>>('sessions:pausedHelpers'),
  runningTools: (conversationIds: string[]) => call<RunningToolActivity[]>('sessions:runningTools', { conversationIds }),
  turnTraces: (id: string, turnIds: string[]) => call<Record<string, TurnTrace>>('sessions:traces', { id, turnIds }),
  runningProcesses: (sessionId: string) => call<RunningExecProcess[]>('sessions:runningProcesses', { sessionId }),
  stopProcess: (sessionId: string, processId: number, incarnation: number) =>
    call<boolean>('sessions:stopProcess', { sessionId, processId, incarnation }),
  dismissProcess: (sessionId: string, processId: number, incarnation: number) =>
    call<boolean>('sessions:dismissProcess', { sessionId, processId, incarnation }),
  onBackgroundProcessesChanged: (listener: () => void): (() => void) => {
    const wrapped = (): void => listener();
    ipcRenderer.on('sessions:backgroundExecChanged', wrapped);
    return () => ipcRenderer.removeListener('sessions:backgroundExecChanged', wrapped);
  },
  retryHelper: (id: string, sourceSessionId: string) => call<boolean>('sessions:retryHelper', { id, sourceSessionId }),
  editQueuedInput: (id: string, text: string, afterTurn?: boolean) => call<boolean>('sessions:editInput', { id, text, afterTurn }),
  sendQueuedInputNow: (id: string, intent?: import('../shared/input.js').QueuedInputNowIntent) => call<boolean>('sessions:sendQueuedNow', { id, ...(intent ? { intent } : {}) }),
  reorderQueuedInputs: (sessionId: string, ids: string[]) => call<boolean>('sessions:reorderInputs', { sessionId, ids }),
  cancelInput: (id: string) => call<boolean>('sessions:cancelInput', { id }),
  setInputAutomation: (id: string, mode: 'off' | 'goal' | 'loop', loopAfterTurn?: boolean) => call<boolean>('sessions:inputAutomation', { id, mode, loopAfterTurn }),
  setZoom: (factor: number) => call<number>('window:zoom', { factor }),
  getZoom: () => call<number>('window:getZoom'),
  openSessionChat: (id: string) => call<boolean>('sessions:openChat', { id }),
  openSessionFileLink: (id: string, messageId: string, href: string) => call<boolean>('sessions:openFileLink', { id, messageId, href }),
  /** ChatGPT's tool approval card in this chat's page, as the app may show it (2.1.38). */
  approvalCard: (id: string) => call<ApprovalCardView | null>('sessions:approvalCard', { id }),
  /** The person's answer to that exact card; the page presses it only if the card still stands. */
  answerApproval: (id: string, cardId: string, choice: 'allow' | 'always' | 'deny') =>
    call<{ ok: true } | { ok: false; error: string }>('sessions:answerApproval', { id, cardId, choice }),
  followSessionTab: (id: string) => call<import('../shared/chat-readiness.js').SelectedChatReadiness>('sessions:followTab', { id }),
  sessionTabReadiness: (id: string) => call<import('../shared/chat-readiness.js').SelectedChatReadiness | null>('sessions:tabReadiness', { id }),
  // Stops a chat this app cannot stop in the page: every tool call it has already been proved
  // to own is refused until it is released. Returns the whole blocked set, so one press
  // repaints without a second read.
  setSessionBlocked: (id: string, blocked: boolean) => call<string[]>('sessions:block', { id, blocked }),
  setSessionTrusted: (id: string, expectedConversationId: string, trusted: boolean) =>
    call<string[]>('sessions:trust', { id, expectedConversationId, trusted }),
  deleteSession: (id: string) => call<boolean>('sessions:delete', { id }),
  /** Chats matching every word of `query`, by title first, then by what was said in them. */
  searchSessions: (query: string) => call<SessionSearchReply>('sessions:search', { query }),
  locateSearchMatch: (id: string, query: string) => call<SessionSearchLocation | null>('sessions:locate-match', { id, query }),
  findInChat: (id: string, query: string) => call<SessionSearchLocation[]>('sessions:find', { id, query }),
  /** The chat's own name in the app; null clears it and ChatGPT's title shows again. */
  renameSession: (id: string, title: string | null) => call<boolean>('sessions:rename', { id, title }),
  getHandoff: (id: string, handoffId?: string) => call<Handoff | null>('handoff:get', { id, handoffId }),

  unpairExtension: () => call<AppState>('bridge:unpair'),
  downloadExtension: () => call<boolean>('bridge:downloadExtension'),
  // The renderer can ask where the extension is and ask for it to be opened, but the
  // path it gets back is only ever displayed: the open happens in the main process
  // against a folder the renderer never chose.
  extensionPath: () => call<string | null>('bridge:extensionPath'),
  openExtensionFolder: () => call<string>('bridge:openExtensionFolder'),

  getSwarm: () => call<SwarmState>('swarm:get'),
  resetSwarm: () => call<SwarmState>('swarm:reset'),
  // Clearing the prime ends the run; clearing a worker frees that slot. Which of the two
  // happened comes back in the result — the renderer does not decide it.
  clearAgent: (id: string, runId?: string) => call<ClearAgentResult>('swarm:clearAgent', { id, runId }),
  /** Review only. Scans retained broker-owned checkouts on demand, never at app startup. */
  listWorktreeCleanupOffers: () => call<WorkerWorktreeCleanupOffer[]>('swarm:worktreeCleanupList'),
  /** Main process asks the user for explicit approval before discarding checkout files. */
  removeWorktreeCleanupOffer: (runId: string, agentId: string) =>
    call<WorkerWorktreeCleanupResult>('swarm:worktreeCleanupRemove', { runId, agentId }),

  onStateChanged: (listener: (state: AppState) => void): (() => void) => {
    const wrapped = (_event: unknown, state: AppState): void => listener(state);
    ipcRenderer.on('state:changed', wrapped);
    return () => ipcRenderer.removeListener('state:changed', wrapped);
  },
  onLogEntry: (listener: (entry: LogEntry) => void): (() => void) => {
    const wrapped = (_event: unknown, entry: LogEntry): void => listener(entry);
    ipcRenderer.on('log:entry', wrapped);
    return () => ipcRenderer.removeListener('log:entry', wrapped);
  },
  /** `change` names changed transcript owners; without it only catalog/controls changed. */
  onSessionChanged: (listener: (change?: SessionChange) => void): (() => void) => {
    const wrapped = (_event: unknown, change?: SessionChange): void => listener(change);
    ipcRenderer.on('session:changed', wrapped);
    return () => ipcRenderer.removeListener('session:changed', wrapped);
  },
  onLocalModelText: (listener: (snapshot: LocalModelText) => void): (() => void) => {
    const wrapped = (_event: unknown, snapshot: LocalModelText): void => listener(snapshot);
    ipcRenderer.on('session:localModelText', wrapped);
    return () => ipcRenderer.removeListener('session:localModelText', wrapped);
  },
  onWriteSession: (listener: (id: string) => void): (() => void) => {
    const wrapped = (_event: unknown, id: string): void => listener(id);
    ipcRenderer.on('session:write', wrapped);
    return () => ipcRenderer.removeListener('session:write', wrapped);
  },
  onTaskProgress: (listener: (progress: TaskProgress) => void): (() => void) => {
    const wrapped = (_event: unknown, progress: TaskProgress): void => listener(progress);
    ipcRenderer.on('task:progress', wrapped);
    return () => ipcRenderer.removeListener('task:progress', wrapped);
  },
  cancelTaskRequest: (requestId: string) => call<boolean>('tasks:cancel', { requestId }),
  draftGoalOpening: (text: string, mode: 'goal' | 'loop', requestId: string) =>
    call<{ reply: string; model: string }>('sessions:goalOpening', { text, mode, requestId }),
  onSwarmChanged: (listener: (state: SwarmState) => void): (() => void) => {
    const wrapped = (_event: unknown, state: SwarmState): void => listener(state);
    ipcRenderer.on('swarm:changed', wrapped);
    return () => ipcRenderer.removeListener('swarm:changed', wrapped);
  }
};

export type AppApi = typeof api;

contextBridge.exposeInMainWorld('api', api);
