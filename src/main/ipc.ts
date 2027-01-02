import { chatScheduler } from './chat-schedules.js';
import { registerWorkspaceTerminalIpc } from './workspace-terminal-ipc.js';
import { CHAT_PROVIDERS, chatProviderConversationUrl, DEFAULT_CHAT_PROVIDER, chatProviderCapabilities, chatProviderForConversation, chatProviderForStoredConversation, chatProviderHomeUrl, isBrowserChatProvider, isChatProviderConversationId, type ChatProvider } from '../shared/chat-provider.js';
import type { ChatModelAffinity } from '../shared/chat-models.js';
import { forgetSurfaceTokens } from './mcp/persistent-paths.js';
import { firefoxAddonUrl } from '../shared/firefox-addon.js';
import { approvalCardView, requestApprovalAnswer } from './approval-wait.js';
import { registerDictationIpc } from './dictation.js';
import { CONNECTOR_SUFFIX_MAX, CONNECTOR_SUFFIX_PATTERN, connectorSuffixForPlatform } from '../shared/connector-names.js';
import { setStopNoticeTranslations } from './stuck-notice.js';
import { mainText, setMainTextTranslations } from './main-texts.js';
import { applyLoginStartup, supportsLoginStartup } from './window-lifecycle.js';
import { startControlApi, stopControlApi } from './control-api.js';
import { saveAcpConfiguration } from './acp-export.js';
import { acpClients, pairAcpClient, revokeAcpClient } from './acp-clients.js';
import { requireAcpEnabled } from './acp-sessions.js';
import { agentApiBaseUrl, agentApiKeyForClipboard, restartAgentApi, rotateAgentApiKey, startAgentApi, stopAgentApi } from './agent-api.js';
import { remoteStatus, setRemoteEnabled, revokeRemoteDevice, refreshRemoteLink, setRemoteTransport, issueRemotePairingLink, configureRemoteWorkbench } from './remote/server.js';
import { relayConfigured, saveRelayEnrollment } from './tunnel/relay-enrollment.js';
import { TAILSCALE_SETUP_ACTIONS, tailscaleSetupAction, type TailscaleSetupStep } from '../shared/tailscale-setup.js';
import { retryTailscaleSetup } from './tunnel/tailscale-setup.js';
import { onRemotePreferencesChange } from './remote/preferences.js';
import { desktopPreviews } from './artifacts/preview-documents.js';
import { appearanceSchema } from './appearance-schema.js';
import { mergeAppearance } from '../shared/appearance.js';
import { prepareSessionPrompt, prepareSkillFollowup } from './session/prompt.js';
import { importSkillFile, importSkillPackage, listManagedSkills, listSkills, removeSkill } from './skills.js';
import { checkGitHubSkillUpdates, importGitHubSkill, linkGitHubSkill, updateGitHubSkill } from './skill-github.js';
import { SKILL_ID_PATTERN } from '../shared/skills.js';
import { listSkillLibrary } from './skill-library.js';
import { installRecommendedSkill, listRecommendedSkills } from './recommended-skills.js';
import { copyBundledGeminiSkill, exportBundledGeminiSkill } from './gemini-web-skill.js';
import { exportBundledChatgptSkill } from './chatgpt-web-skill.js';
import { exportBundledClaudeSkill } from './claude-web-skill.js';
import { CLAUDE_SKILLS_URL } from '../shared/claude-web-skill.js';
import { CHATGPT_SKILLS_URL } from '../shared/chatgpt-web-skill.js';
import { GEMINI_SKILLS_URL } from '../shared/gemini-web-skill.js';
import { noteChatOrigin } from './session/recorder.js';
import { refreshAppProxy } from './app-proxy.js';
import { committedResumeAncestorsFromSummary, DEFAULT_RECORDING_STORAGE_GIB, REASONING_EFFORTS, RECORDING_STORAGE_LIMITS_GIB, type RecordingStorageLimitGiB, type SessionChange } from '../shared/session.js';
import { safeExternalLink } from '../shared/external-link.js';
import { browserControl } from './browser-control.js';
import { wakeBrowserWork } from './browser-wake.js';
import { refreshKeepAwake } from './keep-awake.js';
import { getChatModels, startChatModelDiscovery, configureChatModelDiscovery, setChatModelProvider } from './chat-models.js';
import { releaseSessionFinish, requestSessionFinishGoal } from './session/finish.js';
import { GOAL_MARKER_INSTRUCTION } from '../shared/goal-templates.js';
import { validateInputImages } from './session/input-images.js';
import { MAX_MESSAGE_ATTACHMENTS } from '../shared/input.js';
import { previewInputAttachment, stageInputAttachment, stageInputAttachments, type AttachmentSource } from './session/input-attachments.js';
import { approveFolder, applyWrittenFolderApproval } from './root-approval.js';
import { recordedProviderFileLink } from './provider-file-links.js';
import { listWorkspaceDeliverables, readWorkspaceArchive, readWorkspaceDocument } from './workspace-links.js';
import { readTurnChanges } from './session/turn-changes.js';
import { recordedReplyImage } from './provider-reply-images.js';
import { recordDeliveredInput, recordedInputImage } from './session/input-history.js';
import { UI_BASE_ZOOM, titleBarOverlayForTheme, windowBackgroundForTheme } from './window-layout.js';
import { usageOverview } from './session/usage.js';
import { readProviderUsage } from './provider-usage.js';
import { invalidateOpenRouterFreeRequests, readOpenRouterUsage } from './api/providers.js';
import { inputArgs, listInputs, editQueuedInput, reorderQueuedInputs, setInputAutomation, configureInputDelivery, pausedBrowserHelpers, cancelFinishInputs } from './session/input.js';
import { draftOpeningMessage, onGoalChange, nativeGoalFailure } from './goal.js';
import { cancelTaskRequest, runTaskRequest } from './task-request.js';
import { randomUUID } from 'node:crypto';
import { retryGoalBrowserHelper } from './goal.js';
import { requestBrowserPreferences } from './browser-preferences.js';
import { sendDesktopInput, sendQueuedDesktopInputNow, cancelDesktopInput, retryQueuedInputBrowser } from './session/start-input.js';
import { openManagedConversation, wakeBrowserUrl } from './browser-startup.js';
import { registerPluginIpc } from './plugins-ipc.js';
import { deletePet, importPet, loadPetAsset, petLibraryState, setPetEnabled, setPetFavorite } from './pet-library.js';
import { petOverlayControlState, refreshPetOverlayActivities, refreshPetOverlayAppearance, setPetOverlayVisible } from './pet-overlay.js';
import { confirmedPluginSchemas, pluginRefreshPublications, pluginRefreshStatuses, onPluginRefreshChange, pluginRefreshUnreadable, resetPluginRefreshLedger, requestPluginRefreshes } from './plugin-refresh.js';
/**
 * IPC surface.
 *
 * A fixed list of named handlers, each validating its own input with zod. There is no
 * generic "call this method" or "read this file" channel, so a compromised renderer
 * gains only the operations listed below — it can never reach the filesystem or spawn
 * a process directly. Secrets travel one way: the renderer can set or clear the API
 * key but can never read it back.
 */

import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeTheme, shell } from 'electron';
import path from 'node:path';
import { statePublisher } from './state-publisher.js';
import { z } from 'zod';
import {
  CAPABILITIES,
  browserExtensionRequired,
  CHAT_BROWSERS,
  GOAL_MODES,
  GOAL_PROVIDERS,
  GOAL_REASONING_LEVELS,
  type AppState,
  type Config
} from '../shared/types.js';
import { MAX_GOAL_SYSTEM_PROMPT_CHARS } from '../shared/goal.js';
import { DEFAULT_HANDOFF_LENGTH, HANDOFF_LENGTHS, MAX_HANDOFF_PROMPT_CHARS } from '../shared/handoff.js';
import { applySettings, connect, disconnect, getStatus, onStatusChange, rememberRunningSurfaceTokens, repairTailscaleConnection } from './connection.js';
import { effectiveCapabilities, getConfig, updateConfig, MAX_MCP_INSTRUCTIONS_CHARS, browserBridgePortSchema, openAICompatibleSchema, providerCompactionSchema, settingsRecovered } from './config.js';
import { UI_LANGUAGES } from '../shared/ui-language.js';
import { MAX_RELATED_FOLDERS, PROJECT_COLORS } from '../shared/projects.js';
import { bridgePortSelection } from './bridge-ports.js';
import { clearAllGoalSwitches, draftTaskPlan, listGoalModels, MODEL_PAGE_SIZE, retireGoalDrafts, goalBackendFor, goalSwitchFor, setGoalSwitchNow, setGoalReplyActiveNow, setGoalObjectiveNow } from './goal.js';
import { forgetExposedSurface } from './mcp/server.js';
import { runningToolActivity } from './mcp/call-context.js';
import { dismissWslCustodyProcess, onBackgroundExecChange, runningExecProcesses, stopExecProcess } from './codex/ownership.js';
import { keychainNoticeReady } from './keychain-notice.js';
import { runDiagnostics } from './diagnostics.js';
import { readRecentLog, renderDiagnosticsReport, saveDiagnosticsReport, systemFacts, memoryFacts } from './diagnostics-report.js';
import { listSessions, readTurnTraces } from './session/store.js';
import { formatLogAsJson, formatLogForClipboard, getLog, logInfo, logWarn, onLog } from './logger.js';
import { managedWorktreeCleanupOffers, acknowledgeManagedWorktreeCleanupOffer } from './agents.js';
import { listOfferedWorkerWorktrees, disposeOfferedWorkerWorktree, WorkerWorktreeError } from './worktrees/index.js';
import type { WorkerWorktreeCleanupOffer } from '../shared/session.js';
import { unifiedExecManager } from './codex/manager.js';
import { inFlightToolCalls } from './mcp/call-context.js';
import { RESERVED_ROOT_NAMES, SandboxError, nativePathIdentity, resolvePath, validateNewRoot } from './sandbox.js';
import { addProject, expireArmedProjectCreates, getProject, getSessionProject, listProjects, moveChatToProject, onProjectLinkChange, projectWorkspace, relatedFolderChoices, removeProject, resolveRelatedFolder, retryProjectCreate, setProjectColor, setRelatedFolders } from './projects.js';
import { answerUserRequest } from './session/store.js';
import { userRequestAnswerSchema } from '../shared/user-requests.js';
import { createProjectEntry, listProjectDirectory, previewProjectFile, projectFileTarget, renameProjectEntry, revalidateProjectFileTarget, saveProjectTextFile } from './project-files.js';
import { ProjectFileWatchSet } from './project-file-watcher.js';
import { ProjectGitWatchSet, readProjectGitDiff, readProjectGitSnapshot } from './project-git.js';
import { artifactSummary, listArtifacts, patchArtifact, readArtifact } from './artifacts/service.js';
import { onArtifactOpen } from './artifacts/events.js';
import { exportArtifactToProject } from './artifacts/export.js';
import { importWebBuild } from './artifacts/import-web-build.js';
import { nativeMediaConversation, listNativeMedia, prepareNativeVideoPlayback, preparePresentedVideoPlayback, readNativeVideoPlaybackChunk, releaseNativeVideoPlayback, saveNativeMediaToProject } from './native-media.js';
import { WorkbenchBrowserController } from './workbench-browser.js';
import { WORKBENCH_VIEWPORT_MODES } from '../shared/workbench-browser.js';
import { hasSecret, isEncryptionAvailable, secureStorageStatus, setAsideUnreadableSecrets, setSecret, storedSecretsUnreadable } from './secrets.js';
import { setupApiKeySlot } from '../shared/setup-profile.js';
import { addSetupProfile, removeSetupProfile, switchSetupProfile } from './setup-profiles.js';
import { bundledVersion, locateBinary } from './tunnel/locate.js';
import { TUNNEL_ID_PATTERN } from './tunnel/index.js';
import {
  bridgeStatus,
  publishBridgePortChange,
  companionDiagnostics,
  sessionInputActivity,
  recoveryHeldByCalls, recoveryInputAllowed,
  sessionControlsFor, cancelAssistantRecovery, stopSessionTurn, setSessionAutomation, setSessionObjective, compactSession, resumeFromSavedSummary, cancelSessionCompaction,
  cancelWorkerCommands,
  chatUrl,
  pendingCommands,
  onBridgeChange,
  startBridge,
  stopBridge,
  sweepStaleSwarm,
  unpair,
  ensureSelectedChatReady,
  selectedChatReadinessFor,
  selectedChatReadinessDiagnostics
} from './bridge.js';
import { extensionDir } from './extension-path.js';
import { APP_VERSION } from './version.js';
import {
  deleteSession,
  clearImageStorage,
  onRecordingStorageFullChange,
  recordingStorageFull,
  clearSessionName,
  renameSession,
  getSession,
  getImageStorage,
  setRecordingStorageLimit,
  readHandoff,
  readToolEditReview,
  withSessionMutationFence
} from './session/store.js';
import { forgetSession, notifyChanged, onSessionChange } from './session/recorder.js';
import { onLocalModelText } from './api/local-model-stream.js';
import { findInSession, locateSearchMatch, searchSessions } from './session/search.js';
import { readSessionEvents, readSessionList, sessionListCursorSchema } from './session/read-model.js';
import { exportSessionMarkdown } from './session/markdown-export.js';
import { blockedChatIds, setChatsBlocked } from './session/blocked-chats.js';
import { setChatsTrusted, trustedChatIds } from './session/trusted-chats.js';
import {
  clearAgent,
  onSwarmChange,
  pauseSwarmForDisable,
  persistAgentAuthorityNow,
  workerPrimeOwner,
  resetSwarm,
  swarmState
} from './agents.js';
import { forgetWorkspaceRoot, renameWorkspaceRoot } from './workspace.js';
import { hostPlatformInfo } from './platform.js';
import {
  MAX_COMMAND_ALLOWLIST_RULES,
  MAX_COMMAND_ALLOWLIST_RULE_CHARS,
  validateCommandAllowlistRule
} from '../shared/command-allowlist.js';
import { cosBrowserSignedIn, onCosBrowserSignInChange } from './cos-browser/sign-in.js';
import { loadCosBrowser, syncCosBrowser } from './cos-browser/selection.js';
import { onConnectorProofChange } from './connector-proof.js';
import { opensInCosBrowser } from '../shared/cos-browser-sites.js';
import { openInPreferredBrowser } from './browser.js';
import { cancelUpdateInstall, checkForUpdates, checkForUpdatesIfStale, configureUpdateInstall, manualDownloadUrl, onUpdateChange, requestUpdateInstall, updateStatus } from './update.js';
import { updateAll } from './update-all.js';
import {
  getMacOSDesktopAccess,
  onMacOSDesktopAccessChange,
  refreshMacOSDesktopAccess
} from './computer/index.js';

/** Fixed native Settings destinations; authored chat links use the shared web/mail policy. */
const ALLOWED_LINKS = new Set([
  'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
  'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'
]);

const capabilityPatch = z.object(
  Object.fromEntries(CAPABILITIES.map((c) => [c, z.boolean()])) as Record<
    (typeof CAPABILITIES)[number],
    z.ZodBoolean
  >
);

const chatModelAffinity = z.object({ provider: z.enum(CHAT_PROVIDERS), model: z.string().trim().min(1).max(80), surface: z.enum(['chat', 'work']) }).strict().optional();
const settingsPatch = z.object({
  // This computer's connector name suffix; see shared/connector-names.ts. Spaces are collapsed.
  connectorSuffix: z.string().max(64).transform(value => value.trim().replace(/\s+/g, ' '))
    .refine(value => value.length <= CONNECTOR_SUFFIX_MAX && CONNECTOR_SUFFIX_PATTERN.test(value),
      'Use up to 32 letters, digits, spaces, dots, dashes or underscores').optional(),
  capabilities: capabilityPatch,
  readOnly: z.boolean(),
  commandAllowlist: z.object({
    enabled: z.boolean(),
    mode: z.enum(['allow', 'deny']).optional().default('allow'),
    rules: z.array(z.string().max(MAX_COMMAND_ALLOWLIST_RULE_CHARS).superRefine((rule, ctx) => {
      const message = validateCommandAllowlistRule(rule);
      if (message) ctx.addIssue({ code: 'custom', message });
    })).max(MAX_COMMAND_ALLOWLIST_RULES)
  }),
  tunnel: z.object({
    profileId: z.string().max(64).optional(),
    profileEpoch: z.number().int().nonnegative().optional(),
    pluginsTunnelId: z.string().max(128).refine(v => v === '' || TUNNEL_ID_PATTERN.test(v), 'Expected tunnel_ followed by 32 hex characters').optional(),
    kind: z.enum(['openai', 'cloudflared', 'tailscale', 'manual', 'onecode', 'srv-us']),
    tunnelId: z
      .string()
      .max(128)
      .refine((v) => v === '' || TUNNEL_ID_PATTERN.test(v), 'Expected tunnel_ followed by 32 hex characters'),
    // The Desktop connector's own tunnel. Empty is normal and means "not published":
    // Desktop is optional, and most users will never create a second Secure Tunnel.
    desktopTunnelId: z
      .string()
      .max(128)
      .refine((v) => v === '' || TUNNEL_ID_PATTERN.test(v), 'Expected tunnel_ followed by 32 hex characters'),
    binaryPath: z.string().max(4096)
  }),
  ui: z.object({
    appearance: appearanceSchema.optional(),
    autoContinue: z.boolean().optional(),
    defaultChatModel: z.string().trim().min(1).max(200).optional(),
    defaultChatModelAffinity: chatModelAffinity,
    defaultChatReasoning: z.enum(REASONING_EFFORTS).optional(),
    chatProvider: z.enum(CHAT_PROVIDERS).optional(),
    ollama: z.object({ enabled: z.boolean(), port: z.number().int().min(1).max(65535), contextTokens: z.number().int().min(4096).max(262144) }).strict().optional(),
    openAICompatible: openAICompatibleSchema.optional(),
    strata: z.object({ enabled: z.boolean(), port: z.number().int().min(1).max(65535), contextTokens: z.number().int().min(4096).max(1048576) }).strict().optional(),
    chatBrowser: z.enum(CHAT_BROWSERS).optional(),
    browserExecutables: z.object({ chrome: z.string().max(4096).optional(), edge: z.string().max(4096).optional(), brave: z.string().max(4096).optional(), firefox: z.string().max(4096).optional() }).strict().optional(),
    cosBrowserMinimize: z.enum(['taskbar', 'tray']).optional(),
    developerMode: z.boolean().optional(),
    playfulStatus: z.boolean().optional(),
    playfulContinue: z.boolean().optional(),
    followOutput: z.boolean().optional(),
    mentionCore: z.boolean().optional(),
    language: z.enum(UI_LANGUAGES).optional(),
    browserPreferences: z.object({ overwrite: z.boolean(), durations: z.boolean() }).strict().optional(),
    cosBrowserTrayHint: z.boolean().optional(),
    finishTool: z.boolean().optional(),
    planBackend: z.enum(['chatgpt', 'api']).optional(),
    finishAction: z.enum(['notify', 'goal']).optional(),
    finishLeadMinutes: z.number().int().min(3).max(5).optional(),
    backgroundChats: z.boolean().optional(),
    backgroundPlacement: z.enum(['window', 'group']).optional(),
    followUp: z.enum(['steer', 'queue']).optional(),
    enterSends: z.boolean().optional(),
    browserBridgePort: browserBridgePortSchema.optional(),
    browserOnly: z.boolean().optional(),
    autoRefreshPlugins: z.boolean().optional(),
    autoRefreshPluginsAsked: z.boolean().optional(),
    autoSelectSkills: z.boolean().optional(),
    tabsToKeepOpen: z.number().int().min(1).max(50).optional(),
    minimizeToTray: z.boolean(),
    autoConnect: z.boolean(),
    startAtLogin: z.boolean().optional(),
    turnNotifications: z.boolean().optional(),
    rotateTurnMinutes: z.number().int().min(0).max(120).optional(),
    localAppUsage: z.boolean().optional(),
    keepAwake: z.boolean().optional(),
    keepScreenAwake: z.boolean().optional(),
    privacyScreenshots: z.boolean(),
    theme: z.enum(['light', 'dark'])
  }),
  sessions: z.object({
    record: z.boolean(),
    retainDays: z.number().int().min(0).max(3650),
    advisoryTokens: z.number().int().min(10_000).max(4_000_000),
    limitTokens: z.number().int().min(10_000).max(4_000_000),
    storageLimitGiB: z.number().refine(size => (RECORDING_STORAGE_LIMITS_GIB as readonly number[]).includes(size))
      .transform(size => size as RecordingStorageLimitGiB).optional()
  }),
  compaction: z.object({
    byProvider: providerCompactionSchema.optional(),
    auto: z.boolean(),
    // Floored well above what a fresh chat holds, so a threshold cannot be set somewhere
    // every conversation is already past the moment it opens.
    autoTokens: z.number().int().min(10_000).max(4_000_000),
    handoffPrompt: z.string().trim().min(1).max(MAX_HANDOFF_PROMPT_CHARS),
    handoffLength: z.enum(HANDOFF_LENGTHS).optional()
  }),
  multiAgent: z.object({
    enabled: z.boolean(),
    defaultModel: z.string().max(80).optional(),
    defaultModelAffinity: chatModelAffinity,
    defaultReasoning: z.enum(['', ...REASONING_EFFORTS]).optional(),
    maxWorkers: z.number().int().min(0).max(8),
    globalMaxWorkers: z.number().int().min(0).max(64).optional(),
    allowUnattributedCalls: z.boolean(),
    strictChatAllowlist: z.boolean().optional(),
    strictChatAllowlistByProvider: z.object({ gemini: z.boolean().optional(), chatgpt: z.boolean().optional(), claude: z.boolean().optional() }).optional(),
    recoverAgentTabs: z.boolean(),
    waitForSubAgents: z.boolean().optional(),
    autoWorktrees: z.boolean().optional(),
    endSleepingWorkerProcesses: z.boolean().optional(),
    archiveWorkerChats: z.boolean().optional()
  }),
  mcp: z.object({ instructions: z.string().trim().max(MAX_MCP_INSTRUCTIONS_CHARS), persistentUrls: z.boolean().optional(), useGeminiWebSkill: z.boolean().optional(), useChatgptWebSkill: z.boolean().optional(), useClaudeWebSkill: z.boolean().optional() }).strict().optional(),
  controlApi: z.object({ enabled: z.boolean(), allowActions: z.boolean().optional(), acpEnabled: z.boolean().optional() }).strict().optional(),
  agentApi: z.object({ enabled: z.boolean(), port: z.number().int().min(1024).max(65535) }).strict().optional(),
  goal: z.object({
    impulseMinutes: z.number().int().min(0).max(60).optional(),
    includeToolCalls: z.boolean().optional(),
      backend: z.enum(['api', 'chatgpt', 'templates']).optional(),
      loopBackend: z.enum(['api', 'chatgpt']).optional(),
      helperModel: z.string().trim().min(1).max(80).optional(),
      helperModelAffinity: chatModelAffinity,
      helperReasoning: z.union([z.enum(REASONING_EFFORTS), z.literal('')]).optional(),
    enabled: z.boolean(),
    // Which of the two standing modes the switch runs. One field, so the renderer has no way
    // to describe a state where Goal and Loop are both on.
    mode: z.enum(GOAL_MODES),
    // Which LLM endpoint Goal/Loop drafts run on, plus the custom endpoint's base URL.
    // The URL is stored verbatim and validated at draft time (see resolveGoalBaseUrl):
    // a shape check here would either duplicate that logic or silently rewrite the address.
    provider: z.object({
      kind: z.enum(GOAL_PROVIDERS),
      baseUrl: z.string().max(2048)
    }),
    // An OpenRouter model id while the provider is openrouter, validated only as a shape:
    // the catalogue changes weekly, and an allow-list here would mean this app deciding
    // which models exist.
    // The leading `~` is OpenRouter's own marker for an alias that always resolves to the
    // newest model in a family — `~deepseek/deepseek-v4-flash-latest` and eleven others. The
    // picker lists them because the listing does, so refusing them here meant the one kind
    // of entry most worth choosing was the one kind that could not be saved.
    // A custom endpoint names its own models (`llama3.1`, a deployment id), so while custom
    // it is any non-empty id instead.
    model: z.string().min(1).max(160),
    reasoning: z.enum(GOAL_REASONING_LEVELS),
    prompt: z.string().trim().min(1).max(MAX_GOAL_SYSTEM_PROMPT_CHARS),
    objectivePrompt: z.string().trim().min(1).max(MAX_GOAL_SYSTEM_PROMPT_CHARS),
    loopPrompt: z.string().trim().min(1).max(MAX_GOAL_SYSTEM_PROMPT_CHARS)
  }).superRefine((goal, ctx) => {
    if (goal.provider.kind !== 'custom' && !/^~?[a-z0-9._-]+\/[a-z0-9._-]+(:[a-z0-9._-]+)?$/i.test(goal.model)) {
      ctx.addIssue({
        code: 'custom',
        path: ['model'],
        message: 'Expected an OpenRouter model id like vendor/model'
      });
    }
  })
});

const settingsSave = z.object({ base: settingsPatch, patch: settingsPatch }).strict();
type SettingsSnapshot = z.infer<typeof settingsPatch>;
function sameChatModelAffinity(a: ChatModelAffinity | undefined, b: ChatModelAffinity | undefined): boolean {
  return a?.provider === b?.provider && a?.model === b?.model && a?.surface === b?.surface;
}

/**
 * Three-way merge for the renderer's settings form.
 *
 * The Chrome extension is a second writer for Goal/Auto Compact. The renderer previously sent
 * a blind full snapshot for every checkbox/theme edit, so a snapshot captured just before an
 * extension write could land just after it and silently undo that newer value. A field which is
 * unchanged between `base` and `wanted` was not edited by this renderer save and therefore keeps
 * the current main-process value. A field that differs was deliberately edited here and wins.
 */
function mergeSettings(current: Config, base: SettingsSnapshot, wanted: SettingsSnapshot): Omit<SettingsSnapshot, 'controlApi' | 'agentApi'> & { controlApi: Config['controlApi']; agentApi: Config['agentApi'] } {
  const tunnelEdited = (['tunnelId', 'desktopTunnelId', 'pluginsTunnelId'] as const)
    .some(key => (base.tunnel[key] ?? '') !== (wanted.tunnel[key] ?? ''));
  if (tunnelEdited && ((base.tunnel.profileId ?? 'default') !== (current.tunnel.profileId ?? 'default') ||
      (base.tunnel.profileEpoch ?? 0) !== (current.tunnel.profileEpoch ?? 0))) {
    throw new Error('Setup profile changed. Edit the tunnel ID in the selected profile again.');
  }
  const pick = <T>(live: T, before: T, next: T): T => (Object.is(before, next) ? live : next);
  const chatProvider = pick(current.ui.chatProvider ?? DEFAULT_CHAT_PROVIDER, base.ui.chatProvider ?? DEFAULT_CHAT_PROVIDER, wanted.ui.chatProvider ?? DEFAULT_CHAT_PROVIDER);
  const ordinaryModel = pick(current.ui.defaultChatModel, base.ui.defaultChatModel, wanted.ui.defaultChatModel);
  const workerModel = pick(current.multiAgent.defaultModel, base.multiAgent.defaultModel, wanted.multiAgent.defaultModel);
  const helperModel = pick(current.goal.helperModel, base.goal.helperModel, wanted.goal.helperModel);
  const pickAffinity = (live: ChatModelAffinity | undefined, before: ChatModelAffinity | undefined, next: ChatModelAffinity | undefined,
    model: string | undefined): ChatModelAffinity | undefined => {
    const affinity = sameChatModelAffinity(before, next) ? live : next;
    return affinity?.provider === chatProvider && affinity.model === model ? affinity : undefined;
  };
  const pickRules = (live: string[], before: string[], next: string[]): string[] =>
    before.length === next.length && before.every((rule, index) => rule === next[index]) ? live : next;
  const capabilities = Object.fromEntries(
    CAPABILITIES.map((capability) => [
      capability,
      pick(current.capabilities[capability], base.capabilities[capability], wanted.capabilities[capability])
    ])
  ) as Config['capabilities'];
  // The two switches merge independently, and actions never outlive the API. A form that omits
  // `allowActions` leaves it as it is.
  let controlApi = current.controlApi;
  if (wanted.controlApi) {
    const enabled = pick(current.controlApi.enabled, base.controlApi?.enabled ?? false, wanted.controlApi.enabled);
    const allowActions = wanted.controlApi.allowActions === undefined
      ? current.controlApi.allowActions
      : pick(current.controlApi.allowActions, base.controlApi?.allowActions ?? false, wanted.controlApi.allowActions);
    const acpEnabled = wanted.controlApi.acpEnabled === undefined ? current.controlApi.acpEnabled
      : pick(current.controlApi.acpEnabled === true, base.controlApi?.acpEnabled === true, wanted.controlApi.acpEnabled);
    controlApi = { enabled, allowActions: enabled && allowActions === true,
      acpEnabled: enabled && allowActions === true && acpEnabled === true };
  }
  let agentApi = current.agentApi;
  if (wanted.agentApi) {
    agentApi = {
      enabled: pick(current.agentApi.enabled, base.agentApi?.enabled ?? false, wanted.agentApi.enabled),
      port: pick(current.agentApi.port, base.agentApi?.port ?? 32123, wanted.agentApi.port)
    };
  }
  return {
    ...(wanted.connectorSuffix === undefined ? {} : {
      connectorSuffix: pick(current.connectorSuffix ?? '', base.connectorSuffix ?? '', wanted.connectorSuffix)
    }),
    mcp: wanted.mcp ? { instructions: pick(current.mcp.instructions, base.mcp?.instructions ?? '', wanted.mcp.instructions),
      ...(wanted.mcp.useGeminiWebSkill === undefined && current.mcp.useGeminiWebSkill === undefined ? {} : {
        useGeminiWebSkill: pick(current.mcp.useGeminiWebSkill === true, base.mcp?.useGeminiWebSkill === true,
          wanted.mcp.useGeminiWebSkill ?? current.mcp.useGeminiWebSkill === true)
      }),
      ...(wanted.mcp.useChatgptWebSkill === undefined && current.mcp.useChatgptWebSkill === undefined ? {} : {
        useChatgptWebSkill: pick(current.mcp.useChatgptWebSkill === true, base.mcp?.useChatgptWebSkill === true,
          wanted.mcp.useChatgptWebSkill ?? current.mcp.useChatgptWebSkill === true)
      }),
      ...(wanted.mcp.useClaudeWebSkill === undefined && current.mcp.useClaudeWebSkill === undefined ? {} : {
        useClaudeWebSkill: pick(current.mcp.useClaudeWebSkill === true, base.mcp?.useClaudeWebSkill === true,
          wanted.mcp.useClaudeWebSkill ?? current.mcp.useClaudeWebSkill === true)
      }),
      persistentUrls: pick(current.mcp.persistentUrls === true, base.mcp?.persistentUrls === true, wanted.mcp.persistentUrls ?? current.mcp.persistentUrls === true) } : current.mcp,
    controlApi,
    agentApi,
    capabilities,
    readOnly: pick(current.readOnly, base.readOnly, wanted.readOnly),
    commandAllowlist: {
      enabled: pick(current.commandAllowlist.enabled, base.commandAllowlist.enabled, wanted.commandAllowlist.enabled),
      mode: pick(current.commandAllowlist.mode, base.commandAllowlist.mode, wanted.commandAllowlist.mode),
      rules: pickRules(current.commandAllowlist.rules, base.commandAllowlist.rules, wanted.commandAllowlist.rules)
    },
    tunnel: {
      ...current.tunnel,
        pluginsTunnelId: wanted.tunnel.pluginsTunnelId === undefined ? current.tunnel.pluginsTunnelId ?? ''
          : pick(current.tunnel.pluginsTunnelId ?? '', base.tunnel.pluginsTunnelId ?? '', wanted.tunnel.pluginsTunnelId),
      kind: pick(current.tunnel.kind, base.tunnel.kind, wanted.tunnel.kind),
      tunnelId: pick(current.tunnel.tunnelId, base.tunnel.tunnelId, wanted.tunnel.tunnelId),
      desktopTunnelId: pick(
        current.tunnel.desktopTunnelId,
        base.tunnel.desktopTunnelId,
        wanted.tunnel.desktopTunnelId
      ),
      binaryPath: pick(current.tunnel.binaryPath, base.tunnel.binaryPath, wanted.tunnel.binaryPath)
    },
    ui: {
      appearance: mergeAppearance(current.ui.appearance, base.ui.appearance, wanted.ui.appearance),
      autoContinue: pick(current.ui.autoContinue, base.ui.autoContinue, wanted.ui.autoContinue),
      defaultChatModel: ordinaryModel,
      defaultChatModelAffinity: pickAffinity(current.ui.defaultChatModelAffinity, base.ui.defaultChatModelAffinity, wanted.ui.defaultChatModelAffinity, ordinaryModel),
      defaultChatReasoning: pick(current.ui.defaultChatReasoning, base.ui.defaultChatReasoning, wanted.ui.defaultChatReasoning),
      chatProvider,
      ollama: JSON.stringify(base.ui.ollama) === JSON.stringify(wanted.ui.ollama) ? current.ui.ollama : wanted.ui.ollama,
      openAICompatible: JSON.stringify(base.ui.openAICompatible) === JSON.stringify(wanted.ui.openAICompatible)
        ? current.ui.openAICompatible : wanted.ui.openAICompatible,
      strata: JSON.stringify(base.ui.strata) === JSON.stringify(wanted.ui.strata) ? current.ui.strata : wanted.ui.strata,
      chatBrowser: pick(current.ui.chatBrowser, base.ui.chatBrowser, wanted.ui.chatBrowser),
      // Only the local file picker owns these paths; a stale settings snapshot cannot erase them.
      browserExecutables: current.ui.browserExecutables,
      cosBrowserMinimize: pick(current.ui.cosBrowserMinimize, base.ui.cosBrowserMinimize, wanted.ui.cosBrowserMinimize),
      developerMode: pick(current.ui.developerMode, base.ui.developerMode, wanted.ui.developerMode),
      playfulStatus: pick(current.ui.playfulStatus, base.ui.playfulStatus, wanted.ui.playfulStatus),
      playfulContinue: pick(current.ui.playfulContinue, base.ui.playfulContinue, wanted.ui.playfulContinue),
      followOutput: pick(current.ui.followOutput, base.ui.followOutput, wanted.ui.followOutput),
      mentionCore: pick(current.ui.mentionCore, base.ui.mentionCore, wanted.ui.mentionCore),
      // Not part of the settings form: reported by the window and the extension, carried through.
      language: current.ui.language,
      browserPreferences: current.ui.browserPreferences,
      cosBrowserTrayHint: current.ui.cosBrowserTrayHint,
      finishTool: pick(current.ui.finishTool, base.ui.finishTool, wanted.ui.finishTool),
      planBackend: pick(current.ui.planBackend, base.ui.planBackend, wanted.ui.planBackend),
      finishAction: pick(current.ui.finishAction, base.ui.finishAction, wanted.ui.finishAction),
      finishLeadMinutes: pick(current.ui.finishLeadMinutes, base.ui.finishLeadMinutes, wanted.ui.finishLeadMinutes),
      backgroundChats: pick(current.ui.backgroundChats, base.ui.backgroundChats, wanted.ui.backgroundChats),
      backgroundPlacement: pick(current.ui.backgroundPlacement, base.ui.backgroundPlacement, wanted.ui.backgroundPlacement),
      followUp: pick(current.ui.followUp, base.ui.followUp, wanted.ui.followUp),
      enterSends: pick(current.ui.enterSends, base.ui.enterSends, wanted.ui.enterSends),
      browserBridgePort: wanted.ui.browserBridgePort === undefined ? current.ui.browserBridgePort
        : pick(current.ui.browserBridgePort ?? 'auto', base.ui.browserBridgePort ?? 'auto', wanted.ui.browserBridgePort),
      browserOnly: pick(current.ui.browserOnly, base.ui.browserOnly, wanted.ui.browserOnly),
      autoRefreshPlugins: pick(current.ui.autoRefreshPlugins, base.ui.autoRefreshPlugins, wanted.ui.autoRefreshPlugins),
      // Only the offer's own call answers it; a settings save never takes it back.
      autoRefreshPluginsAsked: current.ui.autoRefreshPluginsAsked === true || wanted.ui.autoRefreshPluginsAsked === true,
      autoSelectSkills: pick(current.ui.autoSelectSkills, base.ui.autoSelectSkills, wanted.ui.autoSelectSkills),
      tabsToKeepOpen: pick(current.ui.tabsToKeepOpen, base.ui.tabsToKeepOpen, wanted.ui.tabsToKeepOpen),
      minimizeToTray: pick(current.ui.minimizeToTray, base.ui.minimizeToTray, wanted.ui.minimizeToTray),
      autoConnect: pick(current.ui.autoConnect, base.ui.autoConnect, wanted.ui.autoConnect),
      startAtLogin: pick(current.ui.startAtLogin, base.ui.startAtLogin, wanted.ui.startAtLogin),
      turnNotifications: pick(current.ui.turnNotifications, base.ui.turnNotifications, wanted.ui.turnNotifications),
      rotateTurnMinutes: pick(current.ui.rotateTurnMinutes, base.ui.rotateTurnMinutes, wanted.ui.rotateTurnMinutes),
      localAppUsage: pick(current.ui.localAppUsage, base.ui.localAppUsage, wanted.ui.localAppUsage),
      keepAwake: pick(current.ui.keepAwake, base.ui.keepAwake, wanted.ui.keepAwake),
      keepScreenAwake: pick(current.ui.keepScreenAwake, base.ui.keepScreenAwake, wanted.ui.keepScreenAwake),
      privacyScreenshots: pick(
        current.ui.privacyScreenshots,
        base.ui.privacyScreenshots,
        wanted.ui.privacyScreenshots
      ),
      theme: pick(current.ui.theme, base.ui.theme, wanted.ui.theme)
    },
    sessions: {
      record: pick(current.sessions.record, base.sessions.record, wanted.sessions.record),
      retainDays: pick(current.sessions.retainDays, base.sessions.retainDays, wanted.sessions.retainDays),
      advisoryTokens: pick(
        current.sessions.advisoryTokens,
        base.sessions.advisoryTokens,
        wanted.sessions.advisoryTokens
      ),
      limitTokens: pick(current.sessions.limitTokens, base.sessions.limitTokens, wanted.sessions.limitTokens),
      storageLimitGiB: pick(current.sessions.storageLimitGiB, base.sessions.storageLimitGiB, wanted.sessions.storageLimitGiB)
    },
    compaction: {
      byProvider: Object.fromEntries(CHAT_PROVIDERS.flatMap(provider => {
        const currentPolicy = current.compaction.byProvider?.[provider];
        const basePolicy = base.compaction.byProvider?.[provider];
        const wantedPolicy = wanted.compaction.byProvider?.[provider];
        const policy = {
          contextTokens: pick(currentPolicy?.contextTokens, basePolicy?.contextTokens, wantedPolicy?.contextTokens),
          auto: pick(currentPolicy?.auto, basePolicy?.auto, wantedPolicy?.auto),
          autoTokens: pick(currentPolicy?.autoTokens, basePolicy?.autoTokens, wantedPolicy?.autoTokens)
        };
        return Object.values(policy).some(value => value !== undefined) ? [[provider, policy]] : [];
      })),
      auto: pick(current.compaction.auto, base.compaction.auto, wanted.compaction.auto),
      autoTokens: pick(current.compaction.autoTokens, base.compaction.autoTokens, wanted.compaction.autoTokens),
      handoffPrompt: pick(
        current.compaction.handoffPrompt,
        base.compaction.handoffPrompt,
        wanted.compaction.handoffPrompt
      ),
      handoffLength: pick(
        current.compaction.handoffLength ?? DEFAULT_HANDOFF_LENGTH,
        base.compaction.handoffLength ?? DEFAULT_HANDOFF_LENGTH,
        wanted.compaction.handoffLength ?? DEFAULT_HANDOFF_LENGTH
      )
    },
    multiAgent: {
      defaultModel: workerModel,
      defaultModelAffinity: pickAffinity(current.multiAgent.defaultModelAffinity, base.multiAgent.defaultModelAffinity, wanted.multiAgent.defaultModelAffinity, workerModel),
      defaultReasoning: pick(current.multiAgent.defaultReasoning, base.multiAgent.defaultReasoning, wanted.multiAgent.defaultReasoning),
      enabled: pick(current.multiAgent.enabled, base.multiAgent.enabled, wanted.multiAgent.enabled),
      maxWorkers: pick(current.multiAgent.maxWorkers, base.multiAgent.maxWorkers, wanted.multiAgent.maxWorkers),
      globalMaxWorkers: pick(
        current.multiAgent.globalMaxWorkers ?? 0,
        base.multiAgent.globalMaxWorkers ?? 0,
        wanted.multiAgent.globalMaxWorkers ?? 0
      ),
      allowUnattributedCalls: pick(
        current.multiAgent.allowUnattributedCalls,
        base.multiAgent.allowUnattributedCalls,
        wanted.multiAgent.allowUnattributedCalls
      ),
      strictChatAllowlist: pick(
        current.multiAgent.strictChatAllowlist ?? false,
        base.multiAgent.strictChatAllowlist ?? false,
        wanted.multiAgent.strictChatAllowlist ?? false
      ),
      strictChatAllowlistByProvider: {
        gemini: pick(
          current.multiAgent.strictChatAllowlistByProvider?.gemini ?? current.multiAgent.strictChatAllowlist ?? false,
          base.multiAgent.strictChatAllowlistByProvider?.gemini ?? base.multiAgent.strictChatAllowlist ?? false,
          wanted.multiAgent.strictChatAllowlistByProvider?.gemini ?? wanted.multiAgent.strictChatAllowlist ?? false
        ),
        chatgpt: pick(
          current.multiAgent.strictChatAllowlistByProvider?.chatgpt ?? current.multiAgent.strictChatAllowlist ?? false,
          base.multiAgent.strictChatAllowlistByProvider?.chatgpt ?? base.multiAgent.strictChatAllowlist ?? false,
          wanted.multiAgent.strictChatAllowlistByProvider?.chatgpt ?? wanted.multiAgent.strictChatAllowlist ?? false
        ),
        claude: pick(
          current.multiAgent.strictChatAllowlistByProvider?.claude ?? current.multiAgent.strictChatAllowlist ?? false,
          base.multiAgent.strictChatAllowlistByProvider?.claude ?? base.multiAgent.strictChatAllowlist ?? false,
          wanted.multiAgent.strictChatAllowlistByProvider?.claude ?? wanted.multiAgent.strictChatAllowlist ?? false
        )
      },
      recoverAgentTabs: pick(
        current.multiAgent.recoverAgentTabs,
        base.multiAgent.recoverAgentTabs,
        wanted.multiAgent.recoverAgentTabs
      ),
      waitForSubAgents: pick(
        current.multiAgent.waitForSubAgents,
        base.multiAgent.waitForSubAgents,
        wanted.multiAgent.waitForSubAgents
      ),
      autoWorktrees: pick(
        current.multiAgent.autoWorktrees ?? false,
        base.multiAgent.autoWorktrees ?? false,
        wanted.multiAgent.autoWorktrees ?? false
      ),
      endSleepingWorkerProcesses: pick(
        current.multiAgent.endSleepingWorkerProcesses ?? false,
        base.multiAgent.endSleepingWorkerProcesses ?? false,
        wanted.multiAgent.endSleepingWorkerProcesses ?? false
      ),
      archiveWorkerChats: pick(
        current.multiAgent.archiveWorkerChats ?? false,
        base.multiAgent.archiveWorkerChats ?? false,
        wanted.multiAgent.archiveWorkerChats ?? false
      )
    },
    goal: {
      impulseMinutes: pick(current.goal.impulseMinutes, base.goal.impulseMinutes, wanted.goal.impulseMinutes),
      includeToolCalls: pick(current.goal.includeToolCalls, base.goal.includeToolCalls, wanted.goal.includeToolCalls),
      backend: pick(current.goal.backend, base.goal.backend, wanted.goal.backend),
      loopBackend: pick(current.goal.loopBackend, base.goal.loopBackend, wanted.goal.loopBackend),
      helperModel,
      helperModelAffinity: pickAffinity(current.goal.helperModelAffinity, base.goal.helperModelAffinity, wanted.goal.helperModelAffinity, helperModel),
      helperReasoning: pick(current.goal.helperReasoning, base.goal.helperReasoning, wanted.goal.helperReasoning),
      enabled: pick(current.goal.enabled, base.goal.enabled, wanted.goal.enabled),
      mode: pick(current.goal.mode, base.goal.mode, wanted.goal.mode),
      provider: {
        kind: pick(current.goal.provider.kind, base.goal.provider.kind, wanted.goal.provider.kind),
        baseUrl: pick(current.goal.provider.baseUrl, base.goal.provider.baseUrl, wanted.goal.provider.baseUrl)
      },
      model: pick(current.goal.model, base.goal.model, wanted.goal.model),
      reasoning: pick(current.goal.reasoning, base.goal.reasoning, wanted.goal.reasoning),
      prompt: pick(current.goal.prompt, base.goal.prompt, wanted.goal.prompt),
      objectivePrompt: pick(
        current.goal.objectivePrompt,
        base.goal.objectivePrompt,
        wanted.goal.objectivePrompt
      ),
      loopPrompt: pick(current.goal.loopPrompt, base.goal.loopPrompt, wanted.goal.loopPrompt)
    }
  };
}

const sessionIdArg = z.object({ id: z.string().min(8).max(64).regex(/^[0-9a-z-]+$/i) });
/** A reserved local chat exists before its exact native opening finishes. */
async function pendingOpeningTabReadiness(sessionId: string): Promise<import('../shared/chat-readiness.js').SelectedChatReadiness | null> {
  const opening = (await listInputs()).find(row => row.opening && row.sessionId === sessionId &&
    row.purpose !== 'decision' && (row.state === 'queued' || row.state === 'browser'));
  return opening ? { phase: 'loading', reason: opening.state === 'browser'
    ? 'Preparing this chat in the browser. Task delivery is not confirmed yet.'
    : opening.error ?? 'This chat is queued to open in the browser.' } : null;
}
/** A chat's own name in the app (#1107): one line, no control characters; null or blank clears it. */
const sessionNameArg = sessionIdArg.extend({ title: z.string().max(2000).nullable() });
export function cleanSessionName(title: string | null): string | null {
  const clean = (title ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120).trim();
  return clean || null;
}
const agentIdArg = z.string().min(1).max(64).regex(/^[0-9a-z-]+$/i);

const renameRoot = z.object({
  name: z.string().min(1).max(32),
  newName: z
    .string()
    .min(1)
    .max(32)
    .regex(/^[a-z0-9][a-z0-9._-]*$/, 'Lowercase letters, digits, dot, dash and underscore only')
});

function resolvedBinary(config: Config): string | null {
  if (config.tunnel.kind === 'tailscale') return locateBinary('tailscale', config.tunnel.binaryPath);
  if (config.tunnel.kind === 'cloudflared') return locateBinary('cloudflared', config.tunnel.binaryPath);
  if (config.tunnel.kind === 'openai') return locateBinary('tunnel-client', config.tunnel.binaryPath);
  return null;
}

async function buildState(): Promise<AppState> {
  const config = getConfig();
  const provider = config.ui.chatProvider ?? DEFAULT_CHAT_PROVIDER;
  const compatible = config.ui.openAICompatible;
  const [refreshes, refreshUnreadable, secureStorage, apiKey, goalKey, customKey, bridge, compatibleKey] = await Promise.all([
    pluginRefreshStatuses(), pluginRefreshUnreadable(), secureStorageStatus(),
    hasSecret(setupApiKeySlot(config.tunnel.profileId)), hasSecret('openRouterApiKey'), hasSecret('customProviderApiKey'), bridgeStatus(),
    compatible ? import('./openai-compatible/catalog.js').then(({ compatibleKeySlot }) => hasSecret(compatibleKeySlot(compatible.baseUrl))) : false
  ]);
  // A real settings change invalidates this projection. Unrelated connection
  // activity does not: otherwise a busy bridge can prevent every state delivery.
  if (getConfig() !== config) return buildState();
  return {
    config,
    status: getStatus(),
    connectorSchemas: Object.fromEntries(
      pluginRefreshPublications().map(({ surface, schemaId }) => [surface, schemaId])
    ),
    connectorRefresh: Object.fromEntries(Object.entries(refreshes).map(([surface, status]) =>
      [surface, chatProviderCapabilities(provider).nativePluginRefresh ? status : { ...status, state: 'manual' as const }])),
    confirmedConnectorSchemas: chatProviderCapabilities(provider).nativePluginRefresh ? confirmedPluginSchemas() : {},
    pluginRefreshUnreadable: refreshUnreadable,
    recordingStorageFull: recordingStorageFull(),
    platform: hostPlatformInfo(),
    loginStartupAvailable: supportsLoginStartup(process.platform, app.isPackaged),
    secureStorage,
    hasApiKey: apiKey,
    hasGoalKey: goalKey,
    hasCustomProviderKey: customKey,
    hasOpenAICompatibleKey: compatibleKey,
    // After the reads above: only a read can find the file unreadable.
    credentialsUnreadable: storedSecretsUnreadable(),
    resolvedBinary: resolvedBinary(config),
    bundledTunnelVersion: bundledVersion(),
    bridge,
    cosBrowserSignedIn: cosBrowserSignedIn(getConfig().ui.chatProvider ?? DEFAULT_CHAT_PROVIDER),
    update: updateStatus(),
    desktopAccess: getMacOSDesktopAccess(),
    settingsRecovered: settingsRecovered()
  };
}

/** Wraps a handler so a thrown error becomes a message the UI can show. */
function handle<T>(channel: string, fn: (payload: unknown) => Promise<T>, desktop?: () => BrowserWindow | null): void {
  ipcMain.handle(channel, async (event, payload: unknown) => {
    try {
      if (desktop) {
        const window = desktop();
        if (!window || window.isDestroyed() || !event || !window.webContents.mainFrame ||
            event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
          throw new Error('This action requires the trusted OneCode desktop window.');
      }
      return { ok: true as const, data: await fn(payload) };
    } catch (err) {
      if (err instanceof Error && err.message === 'Session not found') {
        // Diagnose the failing owner without recording prompts, session ids or IPC payloads.
        logWarn(`desktop request ${channel} failed: session_missing`);
      }
      const message =
        err instanceof SandboxError || err instanceof z.ZodError
          ? err instanceof z.ZodError
            ? (err.issues[0]?.message ?? 'Invalid input')
            : err.message
          : err instanceof Error
            ? err.message
            : String(err);
      return { ok: false as const, error: message };
    }
  });
}

/** Shows the recorded conversation in OneCode's managed browser. */
export async function openSessionChat(id: string): Promise<void> {
  const summary = await getSession(id);
  const conversationId = summary?.conversationId;
  if (!isChatProviderConversationId(conversationId)) {
    throw new Error('This session has no valid provider conversation');
  }
  if (!isBrowserChatProvider(chatProviderForConversation(conversationId)))
    throw new Error('API chats live in OneCode; there is no provider browser page.');
  await openManagedConversation(conversationId, chatUrl(conversationId));
}

export function registerIpc(getWindow: () => BrowserWindow | null, quitToInstall: () => void): void {
  handle('remote:status', async () => remoteStatus(), getWindow);
  handle('remote:enabled', async payload => setRemoteEnabled(z.boolean().parse(payload)), getWindow);
  handle('remote:transport', async payload => setRemoteTransport(z.enum(['onecode', 'tailscale', 'srv-us']).parse(payload)), getWindow);
  handle('remote:pair', async () => { clipboard.writeText(issueRemotePairingLink()); return true; }, getWindow);
  handle('relay:configured', async () => relayConfigured(), getWindow);
  handle('relay:enrollment', async payload => {
    const { origin, key } = z.object({ origin: z.string().max(240), key: z.string().max(128) }).strict().parse(payload);
    await saveRelayEnrollment(origin, key); return true;
  }, getWindow);
  handle('remote:refresh-link', async () => refreshRemoteLink(), getWindow);
  handle('remote:revoke', async payload => { await revokeRemoteDevice(z.string().uuid().parse(payload)); return remoteStatus(); }, getWindow);
  configureUpdateInstall(quitToInstall, async version => {
    const { requestPluginRefreshes } = await import('./plugin-refresh.js');
    await requestPluginRefreshes(version, ['core']);
  }, () => unifiedExecManager.prepareUpdateShutdown());
  registerWorkspaceTerminalIpc(getWindow);
  registerDictationIpc(getWindow);
  const workbenchBrowser = new WorkbenchBrowserController(getWindow);
  configureRemoteWorkbench(workbenchBrowser);
  workbenchBrowser.onChange((sessionId, reveal) => {
    const target = getWindow();
    if (!target || target.isDestroyed() || target.webContents.isDestroyed()) return;
    target.webContents.send('workbenchBrowser:changed', { sessionId, ...(reveal ? { reveal: true } : {}) });
  });
  // A session row remains visible until its delete IPC resolves. Fence Trust while deletion is
  // in flight so a second click cannot recreate permission after the row's durable revoke.
  const deletingSessionIds = new Set<string>();
  let watchedWindow: BrowserWindow | null = null;
  const projectFileWatches = new ProjectFileWatchSet(event => {
    const target = getWindow();
    if (!target || target !== watchedWindow || target.isDestroyed() || target.webContents.isDestroyed()) return;
    target.webContents.send('projectFiles:changed', event);
  });
  const projectGitWatches = new ProjectGitWatchSet(event => {
    const target = getWindow();
    if (!target || target !== watchedWindow || target.isDestroyed() || target.webContents.isDestroyed()) return;
    target.webContents.send('projectGit:changed', event);
  });
  onArtifactOpen(request => {
    const target = getWindow();
    if (!target || target.isDestroyed() || target.webContents.isDestroyed()) return;
    target.webContents.send('artifacts:open', request);
  });
  let projectWatchRequest = 0;
  const closeProjectWatches = (): void => {
    projectWatchRequest++;
    projectFileWatches.close();
    projectGitWatches.close();
  };
  handle('setup:profile', async payload => {
    const request = z.discriminatedUnion('action', [
      z.object({ action: z.literal('add'), name: z.string().trim().min(1).max(80) }),
      z.object({ action: z.literal('select'), id: z.string().min(1).max(64) }),
      z.object({ action: z.literal('remove'), id: z.string().min(1).max(64) })
    ]).parse(payload);
    await updateConfig(config => request.action === 'add'
      ? addSetupProfile(config, request.name)
      : request.action === 'remove' ? removeSetupProfile(config, request.id) : switchSetupProfile(config, request.id),
    async () => {
      // The committed profile owns the connection even if credential cleanup fails.
      try { if (request.action === 'remove') await setSecret(setupApiKeySlot(request.id), ''); }
      finally { await applySettings(); }
    });
    return buildState();
  });
  handle('usage:get', () => usageOverview());
  handle('usage:openrouter', readOpenRouterUsage, getWindow);
  handle('usage:providers', (payload) => readProviderUsage({ fresh: z.object({ fresh: z.boolean() }).parse(payload).fresh }));
  handle('plugin-refresh:reset', async () => {
    await resetPluginRefreshLedger();
    return buildState();
  });
  // The renderer asks the person first. Nothing is set aside when the file can be read after all.
  handle('credentials:start-fresh', async () => {
    const setAside = (await setAsideUnreadableSecrets()) !== null;
    if (setAside) invalidateOpenRouterFreeRequests();
    return { state: await buildState(), setAside };
  });
  handle('state:get', async () => {
    const state = await buildState();
    // Native package smoke uses this as the end-to-end renderer readiness barrier. Unlike
    // `did-finish-load`, it can only happen after the renderer's first IPC request has completed
    // secure-storage availability/decryption probes and the rest of the initial state snapshot.
    logInfo('renderer state ready');
    return state;
  });

  handle('settings:save', async (payload) => {
    const request = settingsSave.parse(payload);
    const before = getConfig();
    const next = await updateConfig(async config => {
      if (request.patch.ui.browserBridgePort !== undefined &&
          request.patch.ui.browserBridgePort !== (request.base.ui.browserBridgePort ?? 'auto') &&
          bridgePortSelection().overridden) {
        throw new Error('Browser bridge port is controlled by CLF_BRIDGE_PORTS.');
      }
      const proposed = { ...config, ...mergeSettings(config, request.base, request.patch) };
      if (proposed.ui.chatProvider === 'ollama' && !proposed.ui.ollama?.enabled) {
        proposed.ui = { ...proposed.ui, chatProvider: 'gemini', defaultChatModel: undefined, defaultChatReasoning: undefined, defaultChatModelAffinity: undefined };
      }
      if (proposed.ui.chatProvider === 'strata' && !proposed.ui.strata?.enabled ||
          proposed.ui.chatProvider === 'openai-compatible' && !proposed.ui.openAICompatible) {
        proposed.ui = { ...proposed.ui, chatProvider: 'gemini', defaultChatModel: undefined, defaultChatReasoning: undefined, defaultChatModelAffinity: undefined };
      }
      if (!config.agentApi.enabled && proposed.agentApi.enabled && !(await isEncryptionAvailable())) {
        throw new Error('Secure operating-system credential storage is required before enabling the OneCode API.');
      }
      // If an earlier Off retirement failed, On must retry it before admission.
      if (!config.ui.finishTool && proposed.ui.finishTool) await cancelFinishInputs(false);
      else if (!config.goal.impulseMinutes && (proposed.goal.impulseMinutes ?? 0) > 0) await cancelFinishInputs(true);
      return proposed;
    }, async (published, previous) => {
      if (previous.ui.finishTool && !published.ui.finishTool) await cancelFinishInputs(false);
      else if ((previous.goal.impulseMinutes ?? 0) > 0 && !published.goal.impulseMinutes) await cancelFinishInputs(true);
    }, publishBridgePortChange);
    // Renderer palette changes are immediate, so keep OS/Electron-owned chrome in lock-step too.
    // Without this, selecting Dark on macOS left the title bar, menus and file picker in the
    // system theme until restart (and startup still defaulted to system before index.ts applies it).
    // A changed Goal provider address may be one the system reaches directly.
    void refreshAppProxy();
    setRecordingStorageLimit(next.sessions.storageLimitGiB ?? DEFAULT_RECORDING_STORAGE_GIB);
    if ((before.ui.keepAwake !== false) !== (next.ui.keepAwake !== false) || (before.ui.keepScreenAwake === true) !== (next.ui.keepScreenAwake === true)) refreshKeepAwake();
    nativeTheme.themeSource = next.ui.theme;
    if (process.platform === 'win32') getWindow()?.setTitleBarOverlay(titleBarOverlayForTheme(next.ui.theme, next.ui.appearance));
    // BrowserWindow's native backing color is fixed at construction unless updated explicitly.
    // Keep it in lock-step too: the default macOS application menu exposes Reload, and after a
    // live theme switch an old opposite background otherwise flashes behind the renderer while it
    // paints again. This is also the color Electron shows during any later renderer reload/failure.
    getWindow()?.setBackgroundColor(windowBackgroundForTheme(next.ui.theme, next.ui.appearance));
    refreshPetOverlayAppearance();
    if (
      before.goal.enabled !== next.goal.enabled ||
      // The mode is authority too: a draft started as a gate must not be typed after the user
      // asked for a loop, and a loop draft must not be typed after they asked for a gate.
      before.goal.mode !== next.goal.mode ||
      before.goal.model !== next.goal.model ||
      before.goal.backend !== next.goal.backend ||
      before.goal.loopBackend !== next.goal.loopBackend ||
      before.goal.helperModel !== next.goal.helperModel || before.goal.helperReasoning !== next.goal.helperReasoning ||
      !sameChatModelAffinity(before.goal.helperModelAffinity, next.goal.helperModelAffinity) ||
      before.goal.provider.kind !== next.goal.provider.kind ||
      before.goal.provider.baseUrl !== next.goal.provider.baseUrl ||
      before.goal.reasoning !== next.goal.reasoning ||
      before.goal.prompt !== next.goal.prompt ||
      before.goal.objectivePrompt !== next.goal.objectivePrompt ||
      before.goal.loopPrompt !== next.goal.loopPrompt
    ) {
      retireGoalDrafts(before.goal.enabled && !next.goal.enabled);
    }
    // The app-wide switch going off is the master stop, and has to actually stop things. Chats
    // carry their own Goal/Loop answer now, so without this the one control that looks like it
    // governs everything would govern only the chats that never disagreed with it — and a loop
    // somebody wanted stopped would go on running with nowhere obvious to switch it off.
    // Turning it *on* deliberately does not reach into a chat that has said no.
    if (before.goal.enabled && !next.goal.enabled) clearAllGoalSwitches();
    // Explicit settings changes replace discovery's monotonic snapshot. Otherwise
    // disabled permissions/finish/session tools remain published and no schema change
    // reaches automatic plugin refresh. Cosmetic saves must not invalidate discovery.
    if (before.multiAgent.enabled !== next.multiAgent.enabled || before.sessions.record !== next.sessions.record ||
        before.ui.finishTool !== next.ui.finishTool ||
        JSON.stringify(effectiveCapabilities(before)) !== JSON.stringify(effectiveCapabilities(next))) forgetExposedSurface();
    // Order matters, and it used to be wrong. Pausing the run and withdrawing worker browser
    // commands has to happen while the bridge can still cancel those transports; stopping the
    // bridge first left queued worker/revival commands behind for a later restart to deliver.
    let authorityPersistError: Error | null = null;
    if (!next.multiAgent.enabled) {
      // Off pauses execution; it is not the destructive Clear swarm action. Preserve every
      // prime-owned worker history so re-enable/restart can still show and revive exact chats.
      pauseSwarmForDisable();
      cancelWorkerCommands('multi-agent mode was turned off');
      try {
        if (!(await persistAgentAuthorityNow())) {
          throw new Error('Multi-agent teardown has no immediate durable persistence sink.');
        }
      } catch (error) {
        authorityPersistError = error instanceof Error ? error : new Error(String(error));
      }
    }
    // Recording, workers and direct browser tools share the same extension transport.
    // Startup and settings saves use one eligibility rule.
    if (browserExtensionRequired(next)) await startBridge();
    else await stopBridge();
    if (before.ui.chatBrowser !== next.ui.chatBrowser) await syncCosBrowser();
    if (JSON.stringify(before.ui.ollama) !== JSON.stringify(next.ui.ollama)) {
      const { invalidateOllamaModels, startOllamaModelDiscovery } = await import('./ollama/catalog.js');
      invalidateOllamaModels();
      if (next.ui.ollama?.enabled) void startOllamaModelDiscovery(true);
    }
    if (JSON.stringify(before.ui.strata) !== JSON.stringify(next.ui.strata)) {
      const { invalidateStrataModels, startStrataModelDiscovery } = await import('./strata/catalog.js');
      invalidateStrataModels();
      if (next.ui.strata?.enabled) void startStrataModelDiscovery(true);
    }
    if (JSON.stringify(before.ui.openAICompatible) !== JSON.stringify(next.ui.openAICompatible)) {
      const { invalidateCompatibleModels, startCompatibleModelDiscovery } = await import('./openai-compatible/catalog.js');
      invalidateCompatibleModels();
      if (next.ui.openAICompatible) void startCompatibleModelDiscovery(true);
    }
    if ((before.ui.chatProvider ?? DEFAULT_CHAT_PROVIDER) !== (next.ui.chatProvider ?? DEFAULT_CHAT_PROVIDER)) {
      await setChatModelProvider(next.ui.chatProvider ?? DEFAULT_CHAT_PROVIDER);
      logInfo(`chat provider: new chats now use ${next.ui.chatProvider ?? DEFAULT_CHAT_PROVIDER}; existing chats keep their provider`);
      wakeBrowserWork();
    }
    if (before.capabilities.screen !== next.capabilities.screen || before.capabilities.control !== next.capabilities.control || before.readOnly !== next.readOnly) wakeBrowserWork('browser-control');
    // Permissions and the second tunnel id both decide whether the optional Desktop
    // connector should be published. Without this, enabling desktop access or pasting its
    // tunnel id left the connector unpublished until the user happened to reconnect, with
    // the card still saying "not published" and nothing explaining why.
    await applySettings();
    if (connectorSuffixForPlatform(before.connectorSuffix, process.platform) !== connectorSuffixForPlatform(next.connectorSuffix, process.platform)) {
      await requestPluginRefreshes(APP_VERSION, ['core']);
    }
    if (before.ui.autoRefreshPlugins !== next.ui.autoRefreshPlugins) wakeBrowserWork();
    logInfo('settings updated');
    // The config and runtime side effects above still complete so the app does not stay half-on,
    // but the UI must not be told the pause was safely accepted when its retained authority
    // snapshot failed to cross disk. Startup with the feature off restores and canonicalizes
    // that same history instead of deleting it.
    // Login registration is an independent OS preference. Cosmetic saves do not rewrite
    // it, and its failure cannot interrupt permission publication or Goal/worker teardown.
    let loginStartupError: unknown;
    if ((before.ui.startAtLogin === true) !== (next.ui.startAtLogin === true)) {
      try { applyLoginStartup(app, next.ui.startAtLogin === true); }
      catch (error) { loginStartupError = error; }
    }
    // The local control API is independent in the same way: only an actual change starts or
    // stops it, and a listener that cannot bind never undoes the rest of the save.
    let controlApiError: unknown;
    if (before.controlApi.enabled !== next.controlApi.enabled) {
      try { await (next.controlApi.enabled ? startControlApi() : stopControlApi()); }
      catch (error) { controlApiError = error; }
    }
    let agentApiError: unknown;
    if (before.agentApi.enabled !== next.agentApi.enabled) {
      try { await (next.agentApi.enabled ? startAgentApi() : stopAgentApi()); }
      catch (error) { agentApiError = error; }
    } else if (next.agentApi.enabled && before.agentApi.port !== next.agentApi.port) {
      try { await restartAgentApi(); }
      catch (error) { agentApiError = error; }
    }
    // Stable connector URLs (#924): turning it on keeps the URLs running now, so nothing has to be
    // re-entered in Gemini; turning it off forgets them, and the next start rotates again.
    if ((before.mcp.persistentUrls === true) !== (next.mcp.persistentUrls === true)) {
      if (next.mcp.persistentUrls === true) {
        if (!(await rememberRunningSurfaceTokens())) logWarn('connector URLs: secure storage is unavailable, so they still change at the next start');
        else logInfo('connector URLs: kept across restarts from now on');
      } else {
        await forgetSurfaceTokens();
        logInfo('connector URLs: forgotten; the next start gives each connector a new one');
      }
    }
    // The listener reads this switch on every request, so a flip needs no restart; it is logged.
    if (before.controlApi.allowActions !== next.controlApi.allowActions) {
      logInfo('control API: actions ' + (next.controlApi.allowActions ? 'allowed' : 'refused'));
    }
    if (authorityPersistError) throw authorityPersistError;
    if (loginStartupError) throw loginStartupError;
    if (controlApiError) throw controlApiError;
    if (agentApiError) throw agentApiError;
    return buildState();
  });

  /** Approves one folder by path. The picker dialog and the drop zone both end here. */
  const approveRoot = async (folderPath: string): Promise<AppState> => {
    await approveFolder(folderPath);
    const state = await buildState();
    push('state:changed', state);
    return state;
  };

  handle('roots:add', async () => {
    const window = getWindow();
    if (!window) throw new Error('No window');
    const result = await dialog.showOpenDialog(window, {
      title: 'Approve a folder for the agent',
      properties: ['openDirectory']
    });
    if (result.canceled || !result.filePaths[0]) return buildState();
    return approveRoot(result.filePaths[0]);
  });

  handle('projects:list', () => listProjects());
  handle('projects:relatedFolderChoices', payload => relatedFolderChoices(z.string().uuid().parse(payload)));
  handle('projects:pickRelatedFolder', async payload => {
    const id = z.string().uuid().parse(payload);
    const window = getWindow();
    if (!window) throw new Error('No window');
    const result = await dialog.showOpenDialog(window, {
      title: 'Choose and approve a related folder',
      buttonLabel: 'Approve and add',
      properties: ['openDirectory']
    });
    if (result.canceled || !result.filePaths[0]) return null;
    const folder = await validateNewRoot(result.filePaths[0], []);
    const project = await getProject(id);
    if (!project || project.ungrouped) throw new Error('Project not found');
    if (nativePathIdentity(project.path) === nativePathIdentity(folder)) throw new Error('This is already the project folder.');
    const approved = await resolveRelatedFolder(folder);
    if (approved) return approved;
    await approveRoot(folder);
    const added = await resolveRelatedFolder(folder);
    if (!added) throw new Error('The approved folder is no longer available.');
    return added;
  });
  handle('projects:relatedFolders', async payload => {
    const { id, folders } = z.object({ id: z.string().uuid(), folders: z.array(z.string().min(1).max(32768)).max(MAX_RELATED_FOLDERS) }).strict().parse(payload);
    return setRelatedFolders(id, folders);
  });
  handle('projects:moveChat', async payload => {
    const { sessionId, projectId, expectedProjectId } = z.object({ sessionId: z.string().min(8).max(80),
      projectId: z.string().uuid().nullable(), expectedProjectId: z.string().uuid().nullable() }).strict().parse(payload);
    const result = await moveChatToProject(sessionId, projectId, expectedProjectId);
    push('session:changed');
    return result;
  });
  handle('ui:language', async payload => {
    // The renderer owns the choice; the main process keeps it for the browser extension.
    const language = z.enum(UI_LANGUAGES).parse(payload);
    if (getConfig().ui.language !== language) await updateConfig(config => ({ ...config, ui: { ...config.ui, language } }));
  });
  // The one-time offer to turn automatic plugin refresh on (installs from before it existed have
  // it saved as off). Either answer is kept, so the offer never comes back.
  handle('pluginRefresh:offer', async (payload) => {
    const { turnOn } = z.object({ turnOn: z.boolean() }).strict().parse(payload);
    if (turnOn && !chatProviderCapabilities(getConfig().ui.chatProvider ?? DEFAULT_CHAT_PROVIDER).nativePluginRefresh)
      throw new Error('This provider requires updating its connector tools in the provider settings.');
    await updateConfig(config => ({ ...config, ui: { ...config.ui, autoRefreshPluginsAsked: true, ...(turnOn ? { autoRefreshPlugins: true } : {}) } }));
    if (turnOn) wakeBrowserWork();
    return buildState();
  });
  handle('ui:whatsNewSeen', async () => {
    // Only this version can be recorded; the renderer cannot write another one (#1172).
    if (getConfig().ui.lastSeenVersion !== APP_VERSION) await updateConfig(config => ({ ...config, ui: { ...config.ui, lastSeenVersion: APP_VERSION } }));
  });
  handle('ui:stopNoticeTexts', async payload => {
    // The renderer's catalogs translate the stopped-chat notices (#855); bounded and allowlisted.
    setStopNoticeTranslations(z.record(z.string().max(200), z.string().max(400)).refine(value => Object.keys(value).length <= 16).parse(payload));
  });
  handle('ui:mainTexts', async payload => {
    // The tray menu and Session finish notice in the interface language; bounded and allowlisted.
    setMainTextTranslations(z.record(z.string().max(200), z.string().max(200)).refine(value => Object.keys(value).length <= 32).parse(payload));
  });
  handle('pets:list', async () => petLibraryState());
  handle('pets:overlayState', async () => petOverlayControlState());
  handle('pets:overlayVisible', async payload => {
    const { visible } = z.object({ visible: z.boolean() }).strict().parse(payload);
    return setPetOverlayVisible(visible);
  });
  handle('pets:import', async () => {
    const options: Electron.OpenDialogOptions = { title: 'Import OneCode Pet folder', properties: ['openDirectory'] };
    const owner = getWindow();
    const selected = owner && !owner.isDestroyed()
      ? await dialog.showOpenDialog(owner, options)
      : await dialog.showOpenDialog(options);
    if (selected.canceled || !selected.filePaths[0]) return null;
    return importPet(selected.filePaths[0]);
  });
  handle('pets:enabled', async payload => {
    const { id, enabled } = z.object({ id: z.string().min(1).max(100), enabled: z.boolean() }).strict().parse(payload);
    const state = setPetEnabled(id, enabled);
    // Enabling shows the overlay, without restoring other pets dismissed for this run.
    if (enabled) await setPetOverlayVisible(true, false);
    return state;
  });
  handle('pets:favorite', async payload => {
    const { id, favorite } = z.object({ id: z.string().min(1).max(100), favorite: z.boolean() }).strict().parse(payload);
    return setPetFavorite(id, favorite);
  });
  handle('pets:delete', async payload => {
    const { id } = z.object({ id: z.string().min(1).max(100) }).strict().parse(payload);
    return deletePet(id);
  });
  handle('pets:asset', async payload => {
    const { id, preview } = z.object({ id: z.string().min(1).max(100), preview: z.boolean() }).strict().parse(payload);
    return loadPetAsset(id, preview);
  });
  handle('skills:list', () => listSkills());
  handle('skills:managed', () => listManagedSkills());
  handle('skills:recommended', () => listRecommendedSkills());
  handle('skills:installRecommended', async payload => {
    const { id } = z.object({ id: z.string().regex(SKILL_ID_PATTERN) }).strict().parse(payload);
    return installRecommendedSkill(id);
  });
  handle('skills:import', async payload => {
    const { kind } = z.object({ kind: z.enum(['folder', 'file']) }).strict().parse(payload);
    const options: Electron.OpenDialogOptions = kind === 'folder'
      ? { title: 'Import Skill folder', properties: ['openDirectory'] }
      : { title: 'Import SKILL.md', properties: ['openFile'], filters: [{ name: 'Markdown skills', extensions: ['md'] }] };
    const owner = getWindow();
    const selected = owner && !owner.isDestroyed()
      ? await dialog.showOpenDialog(owner, options)
      : await dialog.showOpenDialog(options);
    if (selected.canceled || !selected.filePaths[0]) return null;
    if (kind === 'folder') await importSkillPackage(selected.filePaths[0]);
    else await importSkillFile(selected.filePaths[0]);
    return listManagedSkills();
  });
  handle('skills:githubImport', async payload => {
    const { url } = z.object({ url: z.string().trim().min(1).max(2048) }).strict().parse(payload);
    return importGitHubSkill(url);
  });
  handle('skills:githubLink', async payload => {
    const { id, url } = z.object({ id: z.string().regex(SKILL_ID_PATTERN), url: z.string().trim().min(1).max(2048) }).strict().parse(payload);
    return linkGitHubSkill(id, url);
  });
  handle('skills:githubCheck', async payload => {
    const { id } = z.object({ id: z.string().regex(SKILL_ID_PATTERN) }).strict().parse(payload);
    return checkGitHubSkillUpdates(id);
  });
  handle('skills:githubUpdate', async payload => {
    const { id } = z.object({ id: z.string().regex(SKILL_ID_PATTERN) }).strict().parse(payload);
    return updateGitHubSkill(id, directory => shell.trashItem(directory));
  });
  handle('skills:remove', async payload => {
    const { id } = z.object({ id: z.string().regex(SKILL_ID_PATTERN) }).strict().parse(payload);
    await removeSkill(id, directory => shell.trashItem(directory));
    return listManagedSkills();
  });
  handle('skills:library', async payload => {
    const scope = z.object({ sessionId: z.string().min(1).max(80).nullable().optional(), projectId: z.string().uuid().nullable().optional() }).strict().parse(payload ?? {});
    const folder = () => scope.sessionId ? getSessionProject(scope.sessionId)
      : scope.projectId ? projectWorkspace(scope.projectId) : Promise.resolve(null);
    const before = await folder();
    const library = await listSkillLibrary({ projectPath: before?.real ?? null, refreshCodexPlugins: true });
    if ((await folder())?.real !== before?.real) throw new Error('The project changed while Skills were loading');
    return library;
  });
  handle('projects:remove', async (payload) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(payload);
    const project = await removeProject(id);
    push('session:changed');
    return project;
  });
  handle('projects:add', async () => {
    const window = getWindow();
    if (!window) throw new Error('No window');
    const result = await dialog.showOpenDialog(window, { title: 'Choose a project folder for the agent', properties: ['openDirectory'] });
    if (result.canceled || !result.filePaths[0]) return null;
    const folder = result.filePaths[0];
    try { await resolvePath(getConfig().roots, folder); }
    catch (error) {
      if (!(error instanceof SandboxError)) throw error;
      const state = await approveRoot(folder);
      push('state:changed', state);
    }
    const project = await addProject(folder);
    push('session:changed');
    // Its native Gemini Project is created by the browser; tell it there is work.
    if (project.chatgpt?.state === 'requested') wakeBrowserWork();
    return project;
  });
  handle('projects:chatgpt-retry', async payload => {
    if (!chatProviderCapabilities(getConfig().ui.chatProvider ?? DEFAULT_CHAT_PROVIDER).nativeProjects) throw new Error('Native projects are unavailable for this provider. Local project folders remain available.');
    const { id } = z.object({ id: z.string().uuid() }).strict().parse(payload);
    const project = await retryProjectCreate(id);
    if (project) wakeBrowserWork();
    push('session:changed');
    return project;
  });
  handle('projects:color', async payload => {
    const { id, color } = z.object({ id: z.string().uuid(), color: z.enum(PROJECT_COLORS).nullable() }).strict().parse(payload);
    const project = await setProjectColor(id, color);
    push('session:changed');
    return project;
  });

  // A folder dropped onto the Folders card. The renderer never sees a system path itself:
  // the preload turns the dropped File into one, and the same validation the dialog goes
  // through decides whether it is a folder this app may approve at all.
  handle('roots:addPath', async (payload) => {
    const { path: folderPath } = z.object({ path: z.string().min(1).max(4096) }).parse(payload);
    return approveRoot(folderPath);
  });

  handle('roots:remove', async (payload) => {
    const { name } = z.object({ name: z.string().min(1).max(32) }).parse(payload);
    await updateConfig((config) => {
      if (!config.roots.some((root) => root.name === name)) throw new Error(`/${name} is not an approved folder`);
      return {
        ...config,
        roots: config.roots.filter((r) => r.name !== name)
      };
    });
    forgetWorkspaceRoot(name);
    projectFileWatches.close();
    logInfo(`removed folder /${name}`);
    return buildState();
  });

  handle('roots:rename', async (payload) => {
    const { name, newName } = renameRoot.parse(payload);
    if (RESERVED_ROOT_NAMES.has(newName)) {
      throw new SandboxError(`/${newName} is reserved by OneCode and cannot be used as a folder name`);
    }
    await updateConfig((config) => {
      if (!config.roots.some((root) => root.name === name)) throw new Error(`/${name} is not an approved folder`);
      if (config.roots.some((r) => r.name !== name && r.name === newName)) {
        throw new Error(`/${newName} is already used`);
      }
      return {
        ...config,
        roots: config.roots.map((r) => (r.name === name ? { ...r, name: newName } : r))
      };
    });
    renameWorkspaceRoot(name, newName);
    return buildState();
  });

  const projectFileId = z.string().uuid();
  const projectRelativePath = z.string().max(4096);
  handle('projectFiles:list', async payload => {
    const { projectId, directory } = z.object({ projectId: projectFileId, directory: projectRelativePath.default('') }).strict().parse(payload);
    return listProjectDirectory(projectId, directory);
  });
  handle('projectFiles:watch', async payload => {
    const { projectId, directories } = z.object({ projectId: projectFileId.nullable(), directories: z.array(projectRelativePath).max(128) }).strict().parse(payload);
    const target = getWindow();
    if (!target || target.isDestroyed()) { closeProjectWatches(); return false; }
    if (target !== watchedWindow) {
      closeProjectWatches();
      watchedWindow = target;
      target.webContents.once('destroyed', () => {
        if (watchedWindow === target) { watchedWindow = null; closeProjectWatches(); }
      });
      target.webContents.on('did-start-loading', () => {
        if (watchedWindow === target) closeProjectWatches();
      });
    }
    const request = ++projectWatchRequest;
    await projectFileWatches.sync(projectId, projectId ? directories : []);
    if (request !== projectWatchRequest || watchedWindow !== target) return false;
    await projectGitWatches.sync(projectId);
    return request === projectWatchRequest && watchedWindow === target;
  });
  handle('projectGit:snapshot', async payload => {
    const { projectId, baseRef } = z.object({ projectId: projectFileId,
      baseRef: z.string().min(1).max(256).optional() }).strict().parse(payload);
    return readProjectGitSnapshot(projectId, baseRef);
  });
  handle('projectGit:diff', async payload => {
    const { projectId, path, baseRef, expectedRevision } = z.object({ projectId: projectFileId, path: projectRelativePath.min(1),
      baseRef: z.string().min(1).max(256).optional(), expectedRevision: z.string().length(64).regex(/^[0-9a-f]+$/).optional() }).strict().parse(payload);
    return readProjectGitDiff(projectId, path, baseRef, expectedRevision);
  });
  handle('sessions:toolEditReview', async payload => {
    const { sessionId, callId, changeIndex } = z.object({
      sessionId: z.string().min(8).max(64).regex(/^[0-9a-z-]+$/i),
      callId: z.string().uuid(),
      changeIndex: z.number().int().min(0).max(63)
    }).strict().parse(payload);
    return readToolEditReview(sessionId, callId, changeIndex);
  });
  handle('sessions:workspaceDocument', async payload => {
    const { sessionId, messageId, href } = z.object({
      sessionId: z.string().regex(/^[0-9a-z-]{8,64}$/i), messageId: z.string().min(1).max(512), href: z.string().max(2100)
    }).strict().parse(payload);
    return readWorkspaceDocument(sessionId, messageId, href);
  });
  handle('sessions:workspaceDeliverables', async payload => {
    const { sessionId, messageId } = z.object({ sessionId: z.string().regex(/^[0-9a-z-]{8,64}$/i),
      messageId: z.string().min(1).max(512) }).strict().parse(payload);
    return listWorkspaceDeliverables(sessionId, messageId);
  });
  handle('sessions:saveWorkspaceArchive', async payload => {
    const { sessionId, messageId, href } = z.object({ sessionId: z.string().regex(/^[0-9a-z-]{8,64}$/i),
      messageId: z.string().min(1).max(512), href: z.string().max(2100) }).strict().parse(payload);
    const window = getWindow();
    if (!window || window.isDestroyed()) return false;
    const file = await readWorkspaceArchive(sessionId, messageId, href);
    const save = await dialog.showSaveDialog(window, { title: 'Save workspace ZIP', defaultPath: file.name });
    if (save.canceled || !save.filePath) return false;
    const current = await readWorkspaceArchive(sessionId, messageId, href);
    if (!current.buffer.equals(file.buffer)) throw new Error('The linked ZIP changed before saving.');
    const { writeFile } = await import('node:fs/promises');
    await writeFile(save.filePath, current.buffer, { mode: 0o600 });
    return true;
  });
  handle('sessions:turnChanges', async payload => {
    const { sessionId, turnId } = z.object({
      sessionId: z.string().regex(/^[0-9a-z-]{8,64}$/i), turnId: z.string().min(1).max(512)
    }).strict().parse(payload);
    return readTurnChanges(sessionId, turnId);
  });
  handle('projectFiles:preview', async payload => {
    const { projectId, path } = z.object({ projectId: projectFileId, path: projectRelativePath.min(1) }).strict().parse(payload);
    return previewProjectFile(projectId, path);
  });
  handle('projectFiles:create', async payload => {
    const { projectId, directory, name, kind } = z.object({ projectId: projectFileId, directory: projectRelativePath.default(''),
      name: z.string().min(1).max(255), kind: z.enum(['file', 'directory']) }).strict().parse(payload);
    return createProjectEntry(projectId, directory, name, kind);
  });
  handle('projectFiles:rename', async payload => {
    const { projectId, path, name } = z.object({ projectId: projectFileId, path: projectRelativePath.min(1), name: z.string().min(1).max(255) }).strict().parse(payload);
    return renameProjectEntry(projectId, path, name);
  });
  handle('projectFiles:save', async payload => {
    const { projectId, path, text, expectedModifiedAt, expectedBytes, expectedRevision } = z.object({ projectId: projectFileId, path: projectRelativePath.min(1),
      text: z.string().max(256 * 1024), expectedModifiedAt: z.string().min(1).max(64), expectedBytes: z.number().int().min(0).max(256 * 1024),
      expectedRevision: z.string().regex(/^[a-f0-9]{64}$/) }).strict().parse(payload);
    return saveProjectTextFile(projectId, path, text, expectedModifiedAt, expectedBytes, expectedRevision);
  });
  handle('projectFiles:delete', async payload => {
    const { projectId, path } = z.object({ projectId: projectFileId, path: projectRelativePath.min(1) }).strict().parse(payload);
    const target = await projectFileTarget(projectId, path, { allowRoot: false });
    if (target.kind !== 'file' && target.kind !== 'directory') throw new Error('Only regular files and folders can be deleted');
    await revalidateProjectFileTarget(target);
    await shell.trashItem(target.real);
    return true;
  });
  handle('projectFiles:reveal', async payload => {
    const { projectId, path } = z.object({ projectId: projectFileId, path: projectRelativePath.default('') }).strict().parse(payload);
    const target = await projectFileTarget(projectId, path);
    shell.showItemInFolder(target.real);
    return true;
  });
  handle('projectFiles:attach', async payload => {
    const { projectId, path } = z.object({ projectId: projectFileId, path: projectRelativePath.min(1) }).strict().parse(payload);
    const target = await projectFileTarget(projectId, path, { allowRoot: false, fileOnly: true });
    const retained = new Set((await listInputs()).filter(row => !['sent', 'failed', 'cancelled'].includes(row.state)).flatMap(row => row.attachments?.map(file => file.id) ?? []));
    const checked = await projectFileTarget(projectId, path, { allowRoot: false, fileOnly: true });
    if (checked.real !== target.real) throw new Error('The project file changed location');
    return stageInputAttachment(checked.real, retained);
  });
  const artifactSessionId = z.string().min(8).max(64).regex(/^[0-9a-z-]+$/i);
  const artifactId = z.string().uuid();
  const artifactPath = z.string().min(1).max(1024);
  handle('artifacts:previewDocument', async payload => {
    const request = z.object({ sessionId: artifactSessionId, artifactId, revision: z.number().int().min(1).optional(), document: z.string().min(1).max(4 * 1024 * 1024) }).strict().parse(payload);
    if (!await readArtifact(request.sessionId, request.artifactId, request.revision)) throw new Error('Artifact revision is unavailable');
    const id = desktopPreviews.create(request.document, request.sessionId);
    return { id, url: `onecode-artifact://preview/${id}` };
  });
  handle('artifacts:releasePreview', async payload => {
    const request = z.object({ sessionId: artifactSessionId, id: z.string().uuid() }).strict().parse(payload);
    desktopPreviews.release(request.id, request.sessionId); return true;
  });
  const artifactPatchOperation = z.discriminatedUnion('op', [
    z.object({ op: z.literal('upsert'), path: artifactPath, text: z.string().max(2 * 1024 * 1024),
      mimeType: z.string().min(1).max(128).optional(), language: z.string().min(1).max(64).optional() }).strict(),
    z.object({ op: z.literal('delete'), path: artifactPath }).strict()
  ]);
  handle('artifacts:importHtml', async payload => {
    const { sessionId } = z.object({ sessionId: artifactSessionId }).strict().parse(payload);
    const session = await getSession(sessionId);
    const conversationId = session?.conversationId;
    const provider = conversationId ? chatProviderForStoredConversation(conversationId) : null;
    if (!session || !conversationId || !provider) throw new Error('Open an existing chat to import an HTML artifact.');
    const caps = effectiveCapabilities(getConfig());
    if (!caps.read || !caps.create) throw new Error('Importing an HTML artifact requires Read and Create permissions.');
    const window = getWindow();
    if (!window) throw new Error('No window');
    const choice = await dialog.showOpenDialog(window, { title: 'Import HTML artifact', properties: ['openFile'],
      filters: [{ name: 'HTML files', extensions: ['html', 'htm'] }] });
    const file = choice.filePaths[0];
    if (choice.canceled || !file) return null;
    if (window.isDestroyed() || getWindow() !== window) throw new Error('The desktop window changed during import.');
    const snapshot = await importWebBuild({
      path: file, roots: getConfig().roots, sessionId, projectId: session.projectId,
      origin: { provider, conversationId },
      current: async () => (await getSession(sessionId))?.conversationId === conversationId
    });
    return snapshot ? artifactSummary(snapshot.artifact) : null;
  }, getWindow);
  handle('artifacts:list', async payload => {
    const { sessionId } = z.object({ sessionId: artifactSessionId }).strict().parse(payload);
    return listArtifacts(sessionId);
  });
  handle('artifacts:read', async payload => {
    const { sessionId, artifactId: id, revision } = z.object({ sessionId: artifactSessionId, artifactId,
      revision: z.number().int().min(1).optional() }).strict().parse(payload);
    return readArtifact(sessionId, id, revision);
  });
  handle('artifacts:patch', async payload => {
    const request = z.object({ sessionId: artifactSessionId, artifactId, expectedRevision: z.number().int().min(1),
      operations: z.array(artifactPatchOperation).max(128).optional(), title: z.string().min(1).max(200).optional(),
      entrypoint: artifactPath.optional() }).strict().parse(payload);
    return patchArtifact({ ...request, source: 'user' });
  });
  handle('artifacts:export', async payload => {
    const request = z.object({ sessionId: artifactSessionId, artifactId, revision: z.number().int().min(1).optional() }).strict().parse(payload);
    return exportArtifactToProject(request.sessionId, request.artifactId, request.revision);
  });
  handle('nativeMedia:list', async payload => {
    const { sessionId } = z.object({ sessionId: artifactSessionId }).strict().parse(payload);
    return listNativeMedia(sessionId);
  });
  // Transport bounds are provider-neutral. The media owner validates the exact recorded
  // provider/message/asset tuple before revealing, exporting or preparing playback.
  const nativeMediaReference = z.object({ sessionId: artifactSessionId,
    messageId: z.string().min(1).max(512), assetId: z.string().min(1).max(512) }).strict();
  handle('nativeMedia:saveToProject', async payload => {
    const { sessionId, messageId, assetId } = nativeMediaReference.parse(payload);
    return saveNativeMediaToProject(sessionId, messageId, assetId);
  });
  handle('nativeMedia:openProvider', async payload => {
    const { sessionId, messageId, assetId } = nativeMediaReference.parse(payload);
    const conversationId = await nativeMediaConversation(sessionId, messageId, assetId);
    await openManagedConversation(conversationId, chatProviderConversationUrl(chatProviderForConversation(conversationId), conversationId));
    return true;
  });
  handle('nativeMedia:prepareVideo', async payload => {
    const { sessionId, messageId, assetId } = nativeMediaReference.parse(payload);
    return prepareNativeVideoPlayback(sessionId, messageId, assetId);
  });
  handle('nativeMedia:preparePresentedVideo', async payload => {
    const { sessionId, presentationId } = z.object({ sessionId: artifactSessionId, presentationId: z.string().uuid() }).strict().parse(payload);
    return preparePresentedVideoPlayback(sessionId, presentationId);
  });
  handle('nativeMedia:videoChunk', async payload => {
    const { sessionId, token, offset, maxBytes } = z.object({ sessionId: artifactSessionId, token: z.string().uuid(),
      offset: z.number().int().min(0), maxBytes: z.number().int().min(1).max(1024 * 1024).optional() }).strict().parse(payload);
    return readNativeVideoPlaybackChunk(sessionId, token, offset, maxBytes);
  });
  handle('nativeMedia:releaseVideo', async payload => {
    const { sessionId, token } = z.object({ sessionId: artifactSessionId, token: z.string().uuid() }).strict().parse(payload);
    return releaseNativeVideoPlayback(sessionId, token);
  });
  const browserTabId = z.number().int().positive();
  const browserBounds = z.object({ x: z.number().finite().min(0).max(20000), y: z.number().finite().min(0).max(20000),
    width: z.number().finite().min(0).max(20000), height: z.number().finite().min(0).max(20000) }).strict();
  const browserSession = async (sessionId: string): Promise<void> => { if (!await getSession(sessionId)) throw new Error('Session was not found'); };
  let workbenchPresentationEpoch = 0;
  handle('workbenchBrowser:state', async payload => {
    const { sessionId } = z.object({ sessionId: artifactSessionId }).strict().parse(payload); await browserSession(sessionId); return workbenchBrowser.state(sessionId);
  });
  handle('workbenchBrowser:context', async payload => {
    const { sessionId, tabId } = z.object({ sessionId: artifactSessionId, tabId: z.number().int().positive() }).strict().parse(payload);
    await browserSession(sessionId); return workbenchBrowser.context(sessionId, tabId);
  });
  handle('workbenchBrowser:openFile', async payload => {
    const { sessionId } = z.object({ sessionId: artifactSessionId }).strict().parse(payload);
    await browserSession(sessionId);
    const window = getWindow();
    if (!window || window.isDestroyed()) throw new Error('Open the OneCode window first.');
    const choice = await dialog.showOpenDialog(window, { title: 'Open file in Workbench', properties: ['openFile'] });
    const file = choice.filePaths[0];
    return choice.canceled || !file ? workbenchBrowser.state(sessionId) : workbenchBrowser.openFile(sessionId, file);
  });
  handle('workbenchBrowser:ensure', async payload => {
    const { sessionId, url } = z.object({ sessionId: artifactSessionId, url: z.string().max(8192).optional() }).strict().parse(payload);
    await browserSession(sessionId); return workbenchBrowser.ensure(sessionId, url);
  });
  handle('workbenchBrowser:new', async payload => {
    const { sessionId, url } = z.object({ sessionId: artifactSessionId, url: z.string().max(8192).optional() }).strict().parse(payload);
    await browserSession(sessionId); return workbenchBrowser.newTab(sessionId, url);
  });
  handle('workbenchBrowser:select', async payload => {
    const { sessionId, tabId } = z.object({ sessionId: artifactSessionId, tabId: browserTabId }).strict().parse(payload);
    await browserSession(sessionId); return workbenchBrowser.select(sessionId, tabId);
  });
  handle('workbenchBrowser:viewport', async payload => {
    const { sessionId, tabId, viewport } = z.object({ sessionId: artifactSessionId, tabId: browserTabId,
      viewport: z.enum(WORKBENCH_VIEWPORT_MODES) }).strict().parse(payload);
    await browserSession(sessionId); return workbenchBrowser.setViewport(sessionId, tabId, viewport);
  });
  handle('workbenchBrowser:close', async payload => {
    const { sessionId, tabId } = z.object({ sessionId: artifactSessionId, tabId: browserTabId }).strict().parse(payload);
    await browserSession(sessionId); return workbenchBrowser.close(sessionId, tabId);
  });
  handle('workbenchBrowser:navigate', async payload => {
    const { sessionId, tabId, url } = z.object({ sessionId: artifactSessionId, tabId: browserTabId, url: z.string().min(1).max(8192) }).strict().parse(payload);
    await browserSession(sessionId); return workbenchBrowser.navigate(sessionId, tabId, url);
  });
  handle('workbenchBrowser:history', async payload => {
    const { sessionId, tabId, action } = z.object({ sessionId: artifactSessionId, tabId: browserTabId,
      action: z.enum(['back', 'forward', 'reload', 'stop']) }).strict().parse(payload);
    await browserSession(sessionId); return workbenchBrowser.history(sessionId, tabId, action);
  });
  handle('workbenchBrowser:present', async payload => {
    const { sessionId, tabId, bounds, visible } = z.object({ sessionId: artifactSessionId, tabId: browserTabId, bounds: browserBounds, visible: z.boolean() }).strict().parse(payload);
    const epoch = ++workbenchPresentationEpoch;
    await browserSession(sessionId);
    if (workbenchPresentationEpoch !== epoch) return workbenchBrowser.state(sessionId);
    return workbenchBrowser.present(sessionId, tabId, bounds, visible);
  });
  handle('workbenchBrowser:hide', async payload => {
    const { sessionId } = z.object({ sessionId: artifactSessionId.optional() }).strict().parse(payload);
    workbenchPresentationEpoch++;
    workbenchBrowser.hide(sessionId); return true;
  });

  /**
   * Stores one of the defined provider keys by name.
   *
   * The name is an enum rather than a string, so the renderer can choose *which* credential
   * it is writing but cannot name a slot nobody defined — and the value still only ever
   * travels inwards. Nothing reads a key back out over IPC; the state carries a boolean.
   */
  handle('secret:set', async (payload) => {
    const { value, key, profileId } = z
      .object({
        value: z.string().max(500),
        profileId: z.string().min(1).max(64).optional(),
        key: z.enum(['openaiApiKey', 'openRouterApiKey', 'customProviderApiKey']).default('openaiApiKey')
      })
      .parse(payload);
    if (!(await isEncryptionAvailable())) {
      throw new Error('Secure OS credential storage is unavailable, so the key cannot be stored safely.');
    }
    const owner = profileId ?? 'default';
    const config = getConfig();
    if (key === 'openaiApiKey' && owner !== (config.tunnel.profileId ?? 'default') &&
        !config.setupProfiles?.some(profile => profile.id === owner)) throw new Error('Setup profile not found');
    await setSecret(key === 'openaiApiKey' ? setupApiKeySlot(owner) : key, value);
    if (key === 'openRouterApiKey') {
      invalidateOpenRouterFreeRequests();
      const { invalidateOpenRouterModels, startOpenRouterModelDiscovery } = await import('./openrouter/catalog.js');
      invalidateOpenRouterModels();
      if (value.trim() && config.ui.chatProvider === 'openrouter')
        void startOpenRouterModelDiscovery(true);
    }
    const activeGoalKey = getConfig().goal.provider.kind === 'custom' ? 'customProviderApiKey' : 'openRouterApiKey';
    if (key === activeGoalKey) retireGoalDrafts();
    const what = key === 'openRouterApiKey' ? 'openrouter key' : key === 'customProviderApiKey' ? 'custom provider key' : 'api key';
    logInfo(value.trim() === '' ? `${what} cleared` : `${what} stored`);
    return buildState();
  });

  handle('compatible:setKey', async (payload) => {
    const { value, baseUrl } = z.object({ value: z.string().max(512), baseUrl: z.string().max(2048) }).parse(payload);
    if (getConfig().ui.openAICompatible?.baseUrl !== baseUrl) throw new Error('Save this API base URL first.');
    if (!(await isEncryptionAvailable())) throw new Error('Secure OS credential storage is unavailable.');
    const { compatibleKeySlot, invalidateCompatibleModels, startCompatibleModelDiscovery } = await import('./openai-compatible/catalog.js');
    await setSecret(compatibleKeySlot(baseUrl), value);
    invalidateCompatibleModels();
    void startCompatibleModelDiscovery(true);
    return buildState();
  });

  /**
   * The OpenRouter catalogue, newest first, one page at a time.
   *
   * Fetched here rather than in the renderer for the same reason every other network call
   * is: the key that authorises it never crosses this boundary. The page size is the
   * module's own, so the renderer cannot ask for the whole catalogue in one call.
   */
  handle('goal:models', async (payload) => {
    const { offset, query } = z.object({
      offset: z.number().int().min(0).max(2000).default(0),
      query: z.string().max(160).default('')
    }).parse(payload ?? {});
    return listGoalModels(offset, MODEL_PAGE_SIZE, query);
  });

  handle('binary:pick', async () => {
    const window = getWindow();
    if (!window) throw new Error('No window');
    const result = await dialog.showOpenDialog(window, {
      title: 'Select the tunnel executable',
      properties: ['openFile'],
      ...(process.platform === 'win32' ? { filters: [{ name: 'Programs', extensions: ['exe'] }] } : {})
    });
    if (result.canceled || !result.filePaths[0]) return buildState();
    await updateConfig((config) => ({
      ...config,
      tunnel: { ...config.tunnel, binaryPath: result.filePaths[0]! }
    }));
    // This is a Core transport setting just like changing the method/tunnel id in the form.
    // Apply it immediately when connected rather than saving a path the running child never
    // uses until some unrelated future reconnect.
    await applySettings();
    return buildState();
  });

  handle('connection:connect', async () => {
    await connect();
    return buildState();
  });

  handle('connection:disconnect', async () => {
    await disconnect();
    return buildState();
  });

  handle('connection:repairTailscale', async () => {
    await repairTailscaleConnection();
    return buildState();
  });

  handle('connection:tailscaleSetup', async payload => {
    const step = z.string().parse(payload);
    if (!Object.hasOwn(TAILSCALE_SETUP_ACTIONS, step)) throw new Error('Invalid Tailscale setup step.');
    const ok = await retryTailscaleSetup(tailscaleSetupAction(step as TailscaleSetupStep));
    if (!ok) {
      if (step === 'operator') throw new Error('Tailscale authorization was not completed. Approve the system authorization prompt, or use the recovery command and retry Connect.');
      throw new Error('Tailscale setup could not be opened.');
    }
    return true;
  });

  handle('diagnostics:run', async () => runDiagnostics());
  // "Save diagnostics report": one plain-text file for a bug report, personal details removed
  // (see diagnostics-report.ts). Revealed after saving so the user reads what they would share.
  handle('diagnostics:saveReport', async () => {
    const selfTest = await Promise.race([
      runDiagnostics().catch(() => null),
      new Promise<null>(resolve => setTimeout(() => resolve(null), 10_000).unref())
    ]);
    const workers = swarmState().agents;
    const text = renderDiagnosticsReport({
      app: systemFacts(app), home: app.getPath('home'),
      bridge: { ...await bridgeStatus(), selectedChats: selectedChatReadinessDiagnostics() }, extension: await companionDiagnostics().catch(() => null),
      selfTest: selfTest && { summary: selfTest.summary, checks: selfTest.checks.map(({ name, status, detail }) => ({ name, status, detail })) },
      commands: pendingCommands().map(({ id, what, lastError }) => ({ command: id, what, lastError })),
      workers: workers.map(({ id, role, state, model, reasoningEffort, createdAt, activatedAt, finishedAt, pending, delivered, conversationId, revivable }) =>
        ({ worker: id, role, state, model, reasoningEffort, createdAt, activatedAt, finishedAt, pending, delivered, conversationId, revivable })),
      sessions: await listSessions().catch(() => []),
      projects: await listProjects().catch(() => []),
      workerTexts: workers.flatMap(worker => [worker.task ?? '', worker.label ?? '', worker.result ?? '']),
      log: await readRecentLog(),
      memory: memoryFacts(getWindow()),
      now: Date.now()
    });
    return saveDiagnosticsReport(text, getWindow());
  });
  handle('desktop:requestAccessibility', async () => {
    await refreshMacOSDesktopAccess({ promptAccessibility: true });
    return buildState();
  });

  handle('log:get', async () => getLog());
  handle('log:text', async () => formatLogForClipboard());
  handle('log:json', async () => formatLogAsJson());
  handle('clipboard:write', async (payload) => {
    const { text } = z.object({ text: z.string().max(1_000_000) }).parse(payload);
    await clipboard.writeText(text);
    return true;
  });
  handle('agentApi:copyUrl', async () => {
    await clipboard.writeText(agentApiBaseUrl());
    return true;
  }, getWindow);
  handle('agentApi:copyKey', async () => {
    await clipboard.writeText(await agentApiKeyForClipboard());
    return true;
  }, getWindow);
  handle('agentApi:rotateKey', async () => {
    await rotateAgentApiKey();
    return true;
  }, getWindow);
  handle('acp:clients', () => acpClients(), getWindow);
  handle('acp:pairClient', async payload => {
    const { name } = z.object({ name: z.string().trim().min(1).max(80) }).strict().parse(payload);
    requireAcpEnabled();
    return pairAcpClient(app.getPath('userData'), name);
  }, getWindow);
  handle('acp:revokeClient', async payload => {
    const { id } = z.object({ id: z.string().uuid() }).strict().parse(payload);
    await revokeAcpClient(app.getPath('userData'), id);
    return true;
  }, getWindow);
  handle('acp:copyConfig', async payload => {
    const { provider, clientId } = z.object({ provider: z.enum(CHAT_PROVIDERS),
      clientId: z.string().uuid().optional() }).strict().parse(payload);
    const { json } = await saveAcpConfiguration(app.getPath('userData'), provider, clientId);
    await clipboard.writeText(json);
    return true;
  }, getWindow);
  handle('acp:configFile', async payload => {
    const { provider, action, clientId } = z.object({
      provider: z.enum(CHAT_PROVIDERS),
      clientId: z.string().uuid().optional(),
      action: z.enum(['save', 'open', 'reveal'])
    }).strict().parse(payload);
    const { file } = await saveAcpConfiguration(app.getPath('userData'), provider, clientId);
    if (action === 'open') {
      const error = await shell.openPath(file);
      if (error) throw new Error(error);
    } else if (action === 'reveal') shell.showItemInFolder(file);
    return true;
  }, getWindow);
  handle('chatgptSkill:export', async payload => {
    const { format } = z.object({ format: z.enum(['markdown', 'zip']) }).strict().parse(payload);
    return exportBundledChatgptSkill(format, getWindow());
  });
  handle('claudeSkill:export', async payload => {
    const { format } = z.object({ format: z.enum(['markdown', 'zip']) }).strict().parse(payload);
    return exportBundledClaudeSkill(format, getWindow());
  });
  handle('claudeSkill:open', async payload => {
    z.object({}).strict().parse(payload ?? {});
    await openInPreferredBrowser(CLAUDE_SKILLS_URL, { reveal: true }); return true;
  });
  handle('chatgptSkill:open', async payload => {
    z.object({}).strict().parse(payload ?? {});
    if (getConfig().ui.chatBrowser === 'cos') throw new Error('Choose a full browser in Setup before opening ChatGPT Skills help.');
    await openInPreferredBrowser(CHATGPT_SKILLS_URL, { reveal: true });
    return true;
  });
  handle('geminiSkill:export', async payload => {
    const { format } = z.object({ format: z.enum(['markdown', 'zip']) }).strict().parse(payload);
    return exportBundledGeminiSkill(format, getWindow());
  });
  handle('geminiSkill:copy', async payload => {
    z.object({}).strict().parse(payload ?? {});
    return copyBundledGeminiSkill();
  });
  handle('geminiSkill:open', async payload => {
    z.object({}).strict().parse(payload ?? {});
    if (getConfig().ui.chatBrowser === 'cos') throw new Error('Choose a full browser in Setup before opening Gemini Skills.');
    await openInPreferredBrowser(GEMINI_SKILLS_URL, { reveal: true });
    return true;
  });

  // Copy or save a completed turn's answer, or the session transcript, as Markdown. Main reads
  // the full text of answers that were cut in the log, so neither comes out truncated.
  handle('sessions:exportMarkdown', async (payload) => {
    const request = z.object({
      id: z.string().min(8).max(64).regex(/^[0-9a-z-]+$/i),
      scope: z.enum(['answer', 'session']),
      turnId: z.string().min(1).max(200).optional(),
      target: z.enum(['clipboard', 'file'])
    }).parse(payload);
    return exportSessionMarkdown(request, getWindow());
  });

  // The Install button. The renderer decides nothing about what is installed - it cannot
  // name a file or a path - its displayed version only rejects a stale click. A staged, checked
  // artifact makes that mean anything. The quit is what applies it, at the end of the same
  // shutdown sequence every other quit runs; refusing here is how a press with nothing staged
  // avoids closing the app for no reason.
  handle('update:all', async () => updateAll(quitToInstall, url => shell.openExternal(url), async version => {
    const window = getWindow();
    if (!window || window.isDestroyed()) return false;
    const { response } = await dialog.showMessageBox(window, {
      type: 'question', title: 'OneCode',
      message: mainText('Restart to install the update?'),
      detail: `${version}\n${mainText('OneCode restarts after active work finishes. Pause Goal or Loop, close terminals and finish or cancel queued messages first.')}`,
      buttons: [mainText('Keep working'), mainText('Install when done')],
      defaultId: 0, cancelId: 0, noLink: true
    });
    return response === 1 && getWindow() === window && !window.isDestroyed();
  }));
  handle('update:install', async payload => {
    const { version, mode } = z.object({ version: z.string().regex(/^\d+\.\d+\.\d+$/), mode: z.enum(['when-idle', 'now']).default('when-idle') }).strict().parse(payload);
    return requestUpdateInstall(version, mode);
  }, getWindow);
  handle('update:work', async payload => {
    const { offset } = z.object({ offset: z.number().int().min(0).max(100_000).default(0) }).strict().parse(payload ?? {});
    const { updateWorkDetails } = await import('./update-install.js');
    return updateWorkDetails(offset);
  }, getWindow);
  handle('update:stop-process', async payload => {
    const { processId, incarnation } = z.object({ processId: z.number().int().min(1000).max(Number.MAX_SAFE_INTEGER),
      incarnation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }).strict().parse(payload);
    const { unifiedExecManager } = await import('./codex/manager.js');
    return unifiedExecManager.terminateProcess(processId, incarnation);
  }, getWindow);
  handle('update:dismiss-process', async payload => {
    const { processId, incarnation } = z.object({ processId: z.number().int().min(1000).max(Number.MAX_SAFE_INTEGER),
      incarnation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }).strict().parse(payload);
    const { dismissWslCustodyProcessFromTrustedDesktop } = await import('./codex/ownership.js');
    return dismissWslCustodyProcessFromTrustedDesktop(processId, incarnation);
  }, getWindow);
  handle('update:cancel-install', async () => cancelUpdateInstall(), getWindow);
  const retainedTerminal = z.object({ processId: z.number().int().min(1000).max(Number.MAX_SAFE_INTEGER), incarnation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }).strict();
  handle('update:inspect-output', async payload => {
    const { processId, incarnation } = retainedTerminal.parse(payload);
    const { readQuarantinedExecResult } = await import('./codex/ownership.js');
    const result = readQuarantinedExecResult(processId, incarnation);
    if (!result) return null;
    const bytes = result.displayOutput ?? result.rawOutput, preview = bytes.subarray(0, 64 * 1024);
    return { text: preview.toString('utf8'), retainedBytes: bytes.length, previewBytes: preview.length };
  }, getWindow);
  handle('update:export-output', async payload => {
    const { processId, incarnation } = retainedTerminal.parse(payload);
    const window = getWindow(); if (!window || window.isDestroyed()) return false;
    const owner = await import('./codex/ownership.js');
    const result = owner.exportQuarantinedExecResult(processId, incarnation); if (!result) return false;
    const chosen = await dialog.showSaveDialog(window, { title: 'Export terminal output',
      defaultPath: path.join(app.getPath('downloads'), result.suggestedFilename), filters: [{ name: 'JSON', extensions: ['json'] }] });
    if (chosen.canceled || !chosen.filePath || getWindow() !== window || window.isDestroyed()) return false;
    const current = owner.exportQuarantinedExecResult(processId, incarnation); if (!current) return false;
    const { writeFile } = await import('node:fs/promises');
    await writeFile(chosen.filePath, current.content, { mode: 0o600 }); return true;
  }, getWindow);
  handle('update:discard-output', async payload => {
    const { processId, incarnation } = retainedTerminal.parse(payload);
    const window = getWindow(); if (!window || window.isDestroyed()) return false;
    const { discardQuarantinedExecResult } = await import('./codex/ownership.js');
    const choice = await dialog.showMessageBox(window, { type: 'warning', title: 'OneCode', message: 'Discard retained command output?',
      detail: `Session ${processId}. This removes the retained output without running the command again.`,
      buttons: ['Keep output', 'Discard output'], defaultId: 0, cancelId: 0, noLink: true });
    if (choice.response !== 1 || getWindow() !== window || window.isDestroyed()) return false;
    return discardQuarantinedExecResult(processId, incarnation);
  }, getWindow);

  // "Get update" for an installation that cannot update itself: the exact published file for
  // this machine and the announced version, opened in the user's browser. The renderer names
  // nothing; the URL is built here from the checked release and this process's platform.
  // Opening Settings: ask GitHub again if the last answer is older than ten minutes. The status
  // reaches the window through the ordinary state push; this returns before the check does.
  handle('update:refresh', async () => {
    void checkForUpdatesIfStale();
    return true;
  });
  handle('update:check', async () => {
    await checkForUpdates();
    return true;
  });

  handle('update:download', async () => {
    await shell.openExternal(manualDownloadUrl(updateStatus().latest));
    return true;
  });

  handle('link:open', async (payload) => {
    const { url, external } = z.object({ url: z.string().max(8192), external: z.boolean().optional() }).parse(payload);
    if (!ALLOWED_LINKS.has(url) && !safeExternalLink(url)) throw new Error('That link is not allowed');
    const config = getConfig(), browser = config.ui.chatBrowser ?? 'chrome';
    if (/^https?:/i.test(url)) {
      // A concrete browser preference owns ordinary web links too. Previously Chrome/Brave/
      // Edge/Firefox selections still fell through to the OS default, so Linux opened Firefox
      // even when OneCode was configured for Brave. external only means "escape COS" when
      // COS itself is selected; it must not discard an explicit native-browser choice.
      if (browser !== 'cos' || (!external && opensInCosBrowser(url, config.ui.chatProvider ?? DEFAULT_CHAT_PROVIDER)))
        await openInPreferredBrowser(url, { reveal: true });
      else await shell.openExternal(url);
    } else await shell.openExternal(url);
    return true;
  });

  // Setup's "Open Gemini" for Chrome, Edge or Brave: the chosen browser, where the extension is.
  handle('chatgpt:open', async () => {
    await openInPreferredBrowser(chatProviderHomeUrl(getConfig().ui.chatProvider ?? DEFAULT_CHAT_PROVIDER), { reveal: true });
    return true;
  });

  // Setup's button once Gemini is surely signed in: Gemini's own sign-out, where it runs. The
  // status follows from that browser's own answer, as it does for any sign-out.
  handle('chatgpt:signOut', async () => {
    const provider = getConfig().ui.chatProvider ?? DEFAULT_CHAT_PROVIDER;
    if (provider === 'chatgpt') {
      await openInPreferredBrowser('https://chatgpt.com/auth/logout', { reveal: true });
      return true;
    }
    throw new Error('Use the provider’s account menu in your browser to sign out. OneCode keeps no provider sign-in credentials.');
  });

  // Installation does not change the saved execution browser or load the CoS host.
  handle('browser:setupOpen', async (payload) => {
    const { browser, page } = z.object({ browser: z.enum(['chrome', 'edge', 'brave', 'firefox']), page: z.enum(['extensions', 'chatgpt']) }).strict().parse(payload);
    if (page === 'chatgpt') {
      await openInPreferredBrowser(chatProviderHomeUrl(getConfig().ui.chatProvider ?? DEFAULT_CHAT_PROVIDER), { browser, reveal: true });
      return true;
    }
    // Open this project's Firefox support status; never install an upstream fork's binary.
    if (browser === 'firefox') {
      await openInPreferredBrowser(firefoxAddonUrl(APP_VERSION), { browser, reveal: true });
      return true;
    }
    // A browser opens its own internal pages only from its address bar: given on the command line,
    // chrome://extensions and edge://extensions both open a new tab instead (measured 2026-10-12).
    // So the address goes on the clipboard and the browser comes up with a new tab to paste it into.
    await clipboard.writeText(`${browser}://extensions`);
    await openInPreferredBrowser('about:blank', { browser, reveal: true });
    return true;
  });

  handle('browser:pickExecutable', async payload => {
    const browser = z.enum(['chrome', 'edge', 'brave', 'firefox']).parse(payload);
    if (!['win32', 'linux', 'darwin'].includes(process.platform)) throw new Error('Executable selection is not available on this platform.');
    const window = getWindow(); if (!window) throw new Error('No window');
    const result = await dialog.showOpenDialog(window, { title: `Locate ${browser}`, properties: ['openFile'],
      ...(process.platform === 'win32' ? { filters: [{ name: 'Browser executable', extensions: ['exe'] }] }
        : process.platform === 'darwin' ? { filters: [{ name: 'Browser application', extensions: ['app'] }] } : {}) });
    if (result.canceled || !result.filePaths[0]) return buildState();
    const executable = process.platform === 'win32'
      ? (await import('./browser-windows.js')).windowsBrowserExecutable(result.filePaths[0], browser)
      : process.platform === 'darwin' ? await (await import('./browser-macos.js')).macBrowserExecutable(result.filePaths[0], browser)
        : (await import('./linux/browser-executable.js')).linuxBrowserExecutable(result.filePaths[0], browser);
    if (!executable || !await (await import('node:fs/promises')).stat(executable).then(row => row.isFile(), () => false)) throw new Error('Choose the executable for the selected browser.');
    await updateConfig(config => ({ ...config, ui: { ...config.ui, browserExecutables: { ...config.ui.browserExecutables, [browser]: executable } } }));
    return buildState();
  });

  // Setup's first step: the CoS browser on screen, on Gemini's login when signed out.
  handle('cosBrowser:show', async () => {
    if (getConfig().ui.chatBrowser !== 'cos') throw new Error('The OneCode browser is not the selected provider browser');
    await (await loadCosBrowser()).showSignIn();
    return true;
  });

  // ------------------------------------------------------------- sessions

  handle('sessions:list', async (payload) => {
    const { cursor, limit, projectId } = z
      .object({
        cursor: sessionListCursorSchema.optional(),
        // Keep one renderer payload small even when the store can index much more history.
        limit: z.number().int().min(1).max(60).optional(),
        // One project's own pages: expanding a project must not page the whole history (#1190).
        projectId: z.string().regex(/^[a-f0-9-]{36}$/i).optional()
      })
      .parse(payload ?? {});
    return readSessionList({ cursor, limit: limit ?? 60, ...(projectId ? { projectId } : {}) });
  });

  handle('sessions:image', async (payload) => {
    const { id, assetId } = z.object({ id: z.string().min(8).max(64).regex(/^[0-9a-z-]+$/i), assetId: z.string().max(100).regex(/^[a-f0-9]{8,64}\.(?:bin|png|jpg)$/) }).parse(payload);
    return recordedInputImage(id, assetId);
  });
  handle('sessions:imageStorage', async () => getImageStorage());
  handle('sessions:clearImageStorage', async (payload) => {
    const { mode } = z.object({ mode: z.enum(['oldest-gib', 'all']) }).parse(payload);
    const result = await clearImageStorage(mode);
    // Retired images can belong to any transcript; this is the explicit global invalidation.
    push('session:changed', { allTranscripts: true } satisfies SessionChange);
    return result;
  });
  handle('sessions:events', async (payload) => {
    const { id, ...options } = z
      .object({
        id: z.string().min(8).max(64).regex(/^[0-9a-z-]+$/i),
        from: z.number().int().min(0).max(10_000_000).optional(),
        before: z.number().int().min(1).max(10_000_000).optional(),
        after: z.number().int().min(0).max(10_000_000).optional(),
        limit: z.number().int().min(1).max(1000).optional()
      })
      .parse(payload);
    const page = await readSessionEvents(id, options);
    if (!page) throw new Error('Session not found');
    return page;
  });

  const stageFiles = async (sources: AttachmentSource[]) => {
    const retained = new Set((await listInputs()).filter(row => !['sent', 'failed', 'cancelled'].includes(row.state)).flatMap(row => row.attachments?.map(file => file.id) ?? []));
    return stageInputAttachments(sources, retained);
  };
  handle('sessions:files', async () => {
    const chosen = await dialog.showOpenDialog({ title: 'Attach files', properties: ['openFile', 'multiSelections'] });
    if (chosen.canceled) return [];
    if (chosen.filePaths.length > MAX_MESSAGE_ATTACHMENTS) throw new Error(`Attach up to ${MAX_MESSAGE_ATTACHMENTS} files per message`);
    return stageFiles(chosen.filePaths);
  });
  handle('sessions:dropFiles', async payload => {
    const { files } = z.object({ files: z.array(z.union([
      z.string().min(1).max(32768),
      z.object({ name: z.string().min(1).max(255), bytes: z.instanceof(Uint8Array).refine(bytes => bytes.byteLength > 0 && bytes.byteLength <= 50 * 1024 * 1024) }).strict()
    ])).min(1).max(MAX_MESSAGE_ATTACHMENTS) }).strict().parse(payload);
    return stageFiles(files);
  });
  handle('sessions:attachText', async payload => {
    const { text } = z.object({ text: z.string().min(1).max(4 * 1024 * 1024) }).parse(payload);
    return (await stageFiles([{ text }]))[0]!;
  });
  handle('sessions:attachmentPreview', async payload => {
    const { id } = z.object({ id: z.string().uuid() }).strict().parse(payload);
    return previewInputAttachment(id);
  });
  handle('sessions:stopTurn', async payload => {
    const { id, expectedTurnId } = sessionIdArg.extend({ expectedTurnId: z.string().min(1).max(256) }).parse(payload);
    return stopSessionTurn(id, expectedTurnId);
  });
  handle('sessions:releaseFinish', async (payload) => {
    const { id, expectedTurnId } = sessionIdArg.extend({ expectedTurnId: z.string().min(1).max(256) }).parse(payload);
    await sessionControlsFor(id);
    await releaseSessionFinish(id, expectedTurnId);
    return sessionControlsFor(id);
  });
  handle('sessions:generateFinishGoal', async payload => {
    const { id, expectedTurnId } = sessionIdArg.extend({ expectedTurnId: z.string().min(1).max(256) }).parse(payload);
    return requestSessionFinishGoal(id, expectedTurnId);
  });
  handle('chatModels:get', async payload => getChatModels(z.enum(CHAT_PROVIDERS).optional().parse(payload)));
  handle('chatModels:rememberOllama', async payload => {
    const model = z.string().min(1).max(200).parse(payload);
    await (await import('./ollama/catalog.js')).rememberOllamaModel(model);
    return true;
  });
  handle('chatModels:rememberStrata', async payload => {
    const model = z.string().min(1).max(200).parse(payload);
    await (await import('./strata/catalog.js')).rememberStrataModel(model);
    return true;
  });
  handle('browser:preferences', async (payload) => requestBrowserPreferences(payload));
  handle('chatModels:request', async payload => {
    const parsed = z.union([z.enum(CHAT_PROVIDERS), z.object({ provider: z.enum(CHAT_PROVIDERS).optional(),
      model: z.string().min(1).max(200).regex(/^[^\u0000-\u001f\u007f]+$/) }).strict()]).optional().parse(payload);
    return parsed && typeof parsed === 'object' ? startChatModelDiscovery(true, parsed.provider, parsed.model)
      : startChatModelDiscovery(true, parsed);
  });
  handle('sessions:controls', async (payload) => sessionControlsFor(sessionIdArg.parse(payload).id));
  handle('sessions:answerUserRequest', async payload => {
    const { id, requestId, answer } = z.object({ id: z.string().min(8).max(80), requestId: z.string().uuid(), answer: userRequestAnswerSchema }).strict().parse(payload);
    const result = await answerUserRequest(id, requestId, answer);
    if (!result) throw new Error('This step changed or is unavailable.');
    push('session:changed');
    return result;
  });
  // #1032: the user keeps this answer from being reloaded; false once the browser claimed it.
  handle('sessions:cancelRecovery', async (payload) => cancelAssistantRecovery(sessionIdArg.parse(payload).id));
  handle('sessions:automation', async (payload) => {
    const { id, automation, afterTurn } = sessionIdArg.extend({ automation: z.enum(['off', 'goal', 'loop']), afterTurn: z.boolean().optional() }).parse(payload);
    return setSessionAutomation(id, automation, afterTurn);
  });
  handle('sessions:objective', async (payload) => {
    const { id, text, mode } = sessionIdArg.extend({ text: z.string().max(16000), mode: z.enum(['goal', 'loop']) }).parse(payload);
    return setSessionObjective(id, text, mode);
  });
  handle('sessions:compact', async (payload) => compactSession(sessionIdArg.parse(payload).id));
  handle('sessions:resumeFromHandoff', async (payload) => {
    const input = sessionIdArg.extend({ handoffId: z.string().min(8).max(64).regex(/^[0-9a-z-]+$/i) }).strict().parse(payload);
    return resumeFromSavedSummary(input.id, input.handoffId);
  });
  handle('sessions:cancelCompaction', async (payload) => cancelSessionCompaction(sessionIdArg.parse(payload).id));
  handle('sessions:plan', async (payload) => {
    const { text, backend, requestId } = z.object({ text: z.string().trim().min(1).max(16000), backend: z.enum(['api', 'chatgpt']), requestId: z.string().uuid().optional() }).parse(payload);
    const publish = (progress: import('../shared/task-progress.js').TaskProgressUpdate) => {
      const target = getWindow();
      if (requestId && target && !target.isDestroyed()) target.webContents.send('task:progress', { requestId, ...progress });
    };
    return runTaskRequest(requestId ?? randomUUID(), JSON.stringify(['plan', text, backend]), signal => draftTaskPlan(text, backend, publish, signal), publish);
  });
  handle('sessions:send', async (payload) => {
    const { steerConversationId, ...input } = inputArgs.extend({
      steerConversationId: z.string().refine(value => isChatProviderConversationId(value, 'chatgpt')).optional()
    }).parse(payload);
    try { logInfo('main window send received'); } catch { /* Diagnostics cannot reject or replay a Send. */ }
    await validateInputImages(input.images ?? []);
    const authored = input.authoredSource ?? 'text';
    const approvalText = authored === 'objective' ? input.objective ?? '' : authored === 'text' && !input.stages?.length ? input.text : '';
    // Only the original trusted user submission grants paths. A repeated input
    // ID, generated stage, recovery or model/tool payload cannot renew access.
    if (approvalText &&
        !(await listInputs()).some(row => row.id === input.id) && await applyWrittenFolderApproval(approvalText)) {
      push('state:changed', await buildState());
    }
    const accepted = await sendDesktopInput(input, undefined, steerConversationId);
    try { logInfo('main window send admitted'); } catch { /* Admission already belongs to the outbox. */ }
    return accepted;
  });
  handle('schedules:list', async () => chatScheduler.list());
  handle('schedules:createCron', async payload => {
    if (getConfig().readOnly) throw new Error('Read-only mode prevents creating schedules.');
    const draft = z.object({ key: z.string().uuid(), sourceSessionId: z.string().min(8).max(64).optional(),
      sourceProjectId: z.string().uuid().optional(),
      title: z.string().trim().min(1).max(160), message: z.string().trim().min(1).max(16000), cron: z.string().trim().min(1).max(120),
      runProvider: z.enum(CHAT_PROVIDERS), model: z.string().min(1).max(200),
      reasoningEffort: z.enum(REASONING_EFFORTS).nullable(), modelSurface: z.enum(['chat', 'work']).optional() }).strict()
      .refine(row => !!row.sourceSessionId !== !!row.sourceProjectId, 'Choose either a project or a source chat.').parse(payload);
    const { sourceSessionId, sourceProjectId, ...job } = draft;
    if (sourceProjectId) return chatScheduler.create({ sessionId: null, projectId: sourceProjectId, provider: job.runProvider }, job);
    const session = sourceSessionId ? await getSession(sourceSessionId) : null;
    const provider = chatProviderForStoredConversation(session?.conversationId);
    if (!session?.conversationId || !provider) throw new Error('Choose an available source chat.');
    return chatScheduler.create({ sessionId: session.id, provider }, job);
  });
  handle('schedules:cancel', async payload => chatScheduler.change(z.object({ id: z.string().uuid() }).strict().parse(payload).id, { enabled: false }));
  handle('schedules:resume', async payload => chatScheduler.change(z.object({ id: z.string().uuid() }).strict().parse(payload).id, { enabled: true }));
  handle('schedules:delete', async payload => chatScheduler.delete(z.object({ id: z.string().uuid() }).strict().parse(payload).id));
  handle('sessions:outbox', async () => (await listInputs()).filter((row) => row.purpose !== 'decision'));
  handle('sessions:reorderInputs', async (payload) => {
    const { sessionId, ids } = z.object({ sessionId: z.string().min(8).max(64), ids: z.array(z.string().uuid()).min(1).max(10000) }).parse(payload);
    return reorderQueuedInputs(sessionId, ids);
  });
  handle('sessions:retryBrowser', async (payload) => retryQueuedInputBrowser(z.object({ id: z.string().uuid() }).parse(payload).id));
  handle('sessions:pausedHelpers', async () => pausedBrowserHelpers());
  // What a working chat's tool calls are doing right now, for its live caption.
  handle('sessions:runningTools', async (payload) => {
    const { conversationIds } = z.object({ conversationIds: z.array(z.string().min(1).max(200)).max(16) }).parse(payload);
    return runningToolActivity(conversationIds);
  });
  handle('sessions:runningProcesses', async (payload) => {
    const { sessionId } = z.object({
      sessionId: z.string().min(8).max(64).regex(/^[0-9a-z-]+$/i)
    }).parse(payload);
    return runningExecProcesses(sessionId);
  });
  handle('sessions:stopProcess', async (payload) => {
    const { sessionId, processId, incarnation } = z.object({
      sessionId: z.string().min(8).max(64).regex(/^[0-9a-z-]+$/i),
      processId: z.number().int().min(1_000).max(Number.MAX_SAFE_INTEGER),
      incarnation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
    }).parse(payload);
    return stopExecProcess(sessionId, processId, incarnation);
  });
  handle('sessions:dismissProcess', async (payload) => {
    const { sessionId, processId, incarnation } = z.object({
      sessionId: z.string().min(8).max(64).regex(/^[0-9a-z-]+$/i),
      processId: z.number().int().min(1_000).max(Number.MAX_SAFE_INTEGER),
      incarnation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
    }).parse(payload);
    return dismissWslCustodyProcess(sessionId, processId, incarnation);
  });
  // The window armed its Keychain notice; the first Keychain read may start.
  handle('keychain:noticeReady', async () => keychainNoticeReady());
  // The round outlines (shared/turn-trace.ts) of the turns a timeline shows.
  handle('sessions:traces', async (payload) => {
    const { id, turnIds } = z.object({
      id: z.string().min(8).max(64).regex(/^[0-9a-z-]+$/i),
      turnIds: z.array(z.string().min(1).max(100)).max(64)
    }).parse(payload);
    return readTurnTraces(id, turnIds);
  });
  handle('sessions:retryHelper', async (payload) => {
    const { id, sourceSessionId } = z.object({ id: z.string().uuid(), sourceSessionId: z.string().min(8).max(64) }).parse(payload);
    return retryGoalBrowserHelper(sourceSessionId, id);
  });
  handle('sessions:sendQueuedNow', async (payload) => {
    const { id, intent } = z.object({ id: z.string().uuid(), intent: z.object({
      delivery: z.enum(['tool', 'direct', 'idle']), turnId: z.string().min(1).max(256).nullable()
    }).strict().optional() }).strict().parse(payload);
    const sent = await sendQueuedDesktopInputNow(id, intent);
    if (sent) wakeBrowserWork();
    return sent;
  });
  handle('sessions:editInput', async (payload) => { const { id, text, afterTurn } = z.object({ id: z.string().uuid(), text: inputArgs.shape.text, afterTurn: z.boolean().optional() }).parse(payload); return editQueuedInput(id, text, afterTurn); });
  handle('sessions:cancelInput', async (payload) => cancelDesktopInput(z.object({ id: z.string().uuid() }).parse(payload).id));
  handle('sessions:inputAutomation', async payload => {
    const { id, mode, loopAfterTurn } = z.object({ id: z.string().uuid(), mode: z.enum(['off', 'goal', 'loop']), loopAfterTurn: z.boolean().optional() }).parse(payload);
    return setInputAutomation(id, mode, loopAfterTurn);
  });
  handle('window:getZoom', async () => (getWindow()?.webContents.getZoomFactor() ?? UI_BASE_ZOOM) / UI_BASE_ZOOM);
  handle('window:zoom', async (payload) => {
    const { factor } = z.object({ factor: z.number().min(0.75).max(1.5) }).parse(payload);
    getWindow()?.webContents.setZoomFactor(factor * UI_BASE_ZOOM);
    return factor;
  });

  handle('sessions:openChat', async (payload) => {
    const { id } = sessionIdArg.parse(payload);
    await openSessionChat(id);
    return true;
  });
  handle('sessions:replyImage', async payload => {
    const { id, messageId, url } = z.object({ id: z.string().uuid(), messageId: z.string().min(1).max(200),
      url: z.string().max(2100) }).strict().parse(payload);
    return recordedReplyImage(id, messageId, url);
  });
  handle('sessions:openFileLink', async payload => {
    const { id, messageId, href } = z.object({ id: z.string().uuid(), messageId: z.string().min(1).max(200), href: z.string().max(2100) }).strict().parse(payload);
    const recorded = await recordedProviderFileLink(id, messageId, href);
    const allowed = async () => { try { return (await recordedProviderFileLink(id, messageId, href)).conversationId === recorded.conversationId; } catch { return false; } };
    const result = await browserControl.execute('native_file_link', { messageId, href }, `session:${id}`, recorded.conversationId, allowed);
    if (result.error && /^NATIVE_LINK_(?:NOT_OPEN|MESSAGE_UNAVAILABLE|UNAVAILABLE)(?::|$)/.test(result.error) && await allowed()) {
      await openSessionChat(id);
      return true;
    }
    if (result.error) throw new Error(result.error);
    return true;
  });

  // Gemini's tool approval card, answered in the app (approval-wait.ts). Only a person's click
  // in the renderer reaches `answerApproval`; the page presses the button for that exact card.
  handle('sessions:approvalCard', async (payload) => {
    const { id } = sessionIdArg.parse(payload);
    const conversationId = (await getSession(id))?.conversationId;
    return conversationId ? approvalCardView(conversationId) : null;
  });
  handle('sessions:answerApproval', async (payload) => {
    const { id, cardId, choice } = sessionIdArg.extend({ cardId: z.string().min(8).max(64), choice: z.enum(['allow', 'always', 'deny']) })
      .strict().parse(payload);
    const conversationId = (await getSession(id))?.conversationId;
    if (!conversationId) return { ok: false as const, error: 'no_card' as const };
    const answer = requestApprovalAnswer(conversationId, cardId, choice);
    if (answer.ok) {
      logInfo(`approval card: the user chose ${choice} in the app for ${conversationId}`);
      return { ok: true as const };
    }
    return answer;
  });

  // Selecting a chat in the app selects its tab in the Background chats window (#1249). Only
  // the newest selection counts: a slower lookup for an earlier click must not win (#1267).
  let followSelection = 0;
  handle('sessions:followTab', async (payload) => {
    const { id } = sessionIdArg.parse(payload);
    const selection = ++followSelection;
    const conversationId = (await getSession(id))?.conversationId;
    if (selection !== followSelection) return { phase: 'refused' as const, reason: 'Selection changed.' };
    if (isChatProviderConversationId(conversationId)) return ensureSelectedChatReady(id);
    const opening = conversationId ? null : await pendingOpeningTabReadiness(id);
    if (selection !== followSelection) return { phase: 'refused' as const, reason: 'Selection changed.' };
    if (opening) return opening;
    return { phase: 'refused' as const, reason: 'This chat has no current provider conversation.' };
  });
  handle('sessions:tabReadiness', async payload => {
    const { id } = sessionIdArg.parse(payload);
    const conversationId = (await getSession(id))?.conversationId ?? null;
    return conversationId ? selectedChatReadinessFor(id, conversationId)
      : await pendingOpeningTabReadiness(id) ?? { phase: 'refused' as const, reason: 'This chat has no current provider conversation.' };
  });

  /**
   * Blocks or releases the provider conversation this session is attached to.
   *
   * The renderer names a session, never a conversation, for the same reason `sessions:openChat`
   * does: the stored conversation id is re-read and validated here, so a renderer-supplied id
   * can neither invent a conversation nor block one it is not looking at. A session with no
   * conversation has no rogue turn to stop and is refused rather than silently ignored.
   */
  handle('sessions:block', async (payload) => {
    const { id, blocked } = z
      .object({ id: z.string().min(8).max(64).regex(/^[0-9a-z-]+$/i), blocked: z.boolean() })
      .parse(payload);
    if (deletingSessionIds.has(id)) {
      throw new Error('This session is being deleted; its block cannot be changed');
    }
    const conversationId = await withSessionMutationFence(id, async (summary) => {
      if (deletingSessionIds.has(id)) {
        throw new Error('This session is being deleted; its block cannot be changed');
      }
      const currentConversationId = summary.conversationId;
      if (!isChatProviderConversationId(currentConversationId)) {
        throw new Error('This session has no valid provider conversation');
      }
      setChatsBlocked(
        blocked
          ? [currentConversationId]
          : [currentConversationId, ...committedResumeAncestorsFromSummary(summary, currentConversationId)],
        blocked
      );
      return currentConversationId;
    });
    logInfo(
      blocked
        ? `conversation ${conversationId} blocked; its tool calls are refused until it is released`
        : `conversation ${conversationId} released; its tool calls run again`
    );
    // A blocked worker chat frees its swarm slot now, not on the next 30-second pass: the
    // user pressing Block on a worker is usually about to start something in its place.
    if (blocked) await sweepStaleSwarm().catch(() => undefined);
    refreshPetOverlayActivities();
    return blockedChatIds();
  });

  handle('sessions:trust', async (payload) => {
    const { id, expectedConversationId, trusted } = z
      .object({
        id: z.string().min(8).max(64).regex(/^[0-9a-z-]+$/i),
        expectedConversationId: z.string().min(8).max(64).regex(/^[0-9a-z-]+$/i),
        trusted: z.boolean()
      })
      .parse(payload);
    if (deletingSessionIds.has(id)) {
      throw new Error('This session is being deleted; its trust cannot be changed');
    }
    const conversationId = await withSessionMutationFence(id, async (summary) => {
      // Delete may have started while this operation was waiting behind an earlier session write.
      // If Trust entered this queue first it linearizes before Delete; otherwise the tombstone wins.
      if (deletingSessionIds.has(id)) {
        throw new Error('This session is being deleted; its trust cannot be changed');
      }
      const currentConversationId = summary.conversationId;
      if (!isChatProviderConversationId(currentConversationId)) {
        throw new Error('This session has no valid provider conversation');
      }
      if (currentConversationId !== expectedConversationId) {
        throw new Error('This session moved to another provider conversation; refresh the chat list before changing trust');
      }
      const workerOwner = workerPrimeOwner(currentConversationId);
      if (trusted && (workerOwner.owned || summary.origin?.kind === 'worker')) {
        throw new Error('Worker chats cannot be trusted directly; trust the owning prime chat instead');
      }
      // The current resumed row is the only UI handle left after A -> B. Its Untrust action must
      // remove every explicit Trust entry that can still grant B through committed provenance;
      // deleting only B would immediately fall through to a still-trusted A. Worker Untrust is
      // deliberately exact-only so stale pre-fix worker entries can be cleaned without touching
      // the owning prime.
      const trustTargets = !trusted && !workerOwner.owned
        ? [currentConversationId, ...committedResumeAncestorsFromSummary(summary, currentConversationId)]
        : [currentConversationId];
      await setChatsTrusted(trustTargets, trusted);
      return currentConversationId;
    });
    logInfo(trusted
      ? `conversation ${conversationId} trusted for strict chat allowlisting`
      : `conversation ${conversationId} removed from strict chat allowlisting`);
    return trustedChatIds();
  });

  // Search chats by title and by what was said in them (#1107).
  handle('sessions:search', async (payload) => {
    const { query } = z.object({ query: z.string().max(200) }).parse(payload);
    return searchSessions(query);
  });
  // Where a text match is in its chat, so opening the result shows that message.
  handle('sessions:find', async (payload) => {
    const { id, query } = z.object({ id: z.string().min(8).max(64).regex(/^[0-9a-z-]+$/i), query: z.string().max(200) }).strict().parse(payload);
    return findInSession(id, query);
  });
  handle('sessions:locate-match', async (payload) => {
    const { id, query } = sessionIdArg.extend({ query: z.string().max(200) }).parse(payload);
    return locateSearchMatch(id, query);
  });
  handle('sessions:rename', async (payload) => {
    const { id, title } = sessionNameArg.parse(payload);
    if (!await getSession(id)) throw new Error('Session not found');
    const name = cleanSessionName(title);
    if (name) await renameSession(id, name, 'manual');
    else await clearSessionName(id);
    notifyChanged(id);
    return true;
  });
  handle('sessions:delete', async (payload) => {
    const { id } = sessionIdArg.parse(payload);
    if (deletingSessionIds.has(id)) throw new Error('This session is already being deleted');
    deletingSessionIds.add(id);
    try {
      const summary = await getSession(id);
      // Trust is permission. Revoke it durably before any other deletion side effect; otherwise
      // a failed disk commit could leave this chat both trusted and newly unblocked, with its row
      // already gone and no user control left to repair that authority.
      if (summary?.conversationId) {
        await setChatsTrusted([
          summary.conversationId,
          ...committedResumeAncestorsFromSummary(summary, summary.conversationId)
        ], false);
      }
      // Detach first. The recorder maps live Gemini conversations to session ids, so
      // deleting the folder underneath a live one left it appending to a session that no
      // longer existed — the events went to a resurrected half-session with no summary.
      // Forgetting the mapping makes the next observation open a fresh session instead.
      const detached = forgetSession(id);
      // Release first. The current resumed row is also the only UI handle for a Block on one of
      // its committed predecessors, so deleting the row must clear that whole policy lineage.
      // Otherwise a hidden source block survives with no remaining row that can release it.
      if (summary?.conversationId) {
        setChatsBlocked([
          summary.conversationId,
          ...committedResumeAncestorsFromSummary(summary, summary.conversationId)
        ], false);
      }
      await deleteSession(id);
      logInfo(
        detached.length > 0
          ? `session ${id} deleted; ${detached.length} live conversation(s) will start a new session`
          : `session ${id} deleted`
      );
      return true;
    } finally {
      deletingSessionIds.delete(id);
    }
  });

  handle('handoff:get', async (payload) => {
    const { id, handoffId } = z
      .object({
        id: z.string().min(8).max(64).regex(/^[0-9a-z-]+$/i),
        handoffId: z.string().min(8).max(64).regex(/^[0-9a-z-]+$/i).optional()
      })
      .parse(payload);
    if (handoffId) return readHandoff(id, handoffId);
    const summary = await getSession(id);
    return summary?.lastHandoffId ? readHandoff(id, summary.lastHandoffId) : null;
  });

  // ---------------------------------------------------------------- bridge

  handle('bridge:unpair', async () => {
    await unpair();
    return buildState();
  });

  handle('bridge:diagnostics', async () => companionDiagnostics());

  handle('bridge:downloadExtension', async () => {
    // This is a recovery path for the extension bundled with *this installed app*. Never use
    // releases/latest here: an old app must not fetch a newer extension with a newer protocol.
    const dir = extensionDir();
    if (!dir) throw new Error('The bundled OneCode Companion is missing. Restore it from this separate app distribution.');
    const error = await shell.openPath(dir);
    if (error) throw new Error(error);
    return true;
  });

  /**
   * Opens the folder Chrome should load the extension from.
   *
   * The renderer never learns the path unless it asks for it here, and all it can do
   * with the answer is show it; the open itself happens in the main process against a
   * path the renderer did not choose.
   */
  handle('bridge:openExtensionFolder', async () => {
    const dir = extensionDir();
    if (!dir) {
      throw new Error(
        'The extension folder is missing from this installation. Reinstall the app, or use the extension/ folder from the source checkout.'
      );
    }
    const error = await shell.openPath(dir);
    if (error) throw new Error(`Could not open the extension folder: ${error}`);
    return dir;
  });

  handle('bridge:extensionPath', async () => extensionDir());

  // ----------------------------------------------------------------- swarm

  handle('swarm:get', async () => swarmState());
  handle('swarm:reset', async () => {
    resetSwarm();
    if (!(await persistAgentAuthorityNow())) {
      throw new Error('The cleared run could not be made durable. Retry clearing the swarm.');
    }
    return swarmState();
  });
  /**
   * Clearing one row in the app: the prime ends the run, a worker frees its own slot.
   *
   * The queued bootstrap is withdrawn here rather than from inside the broker. The broker
   * deliberately knows nothing about HTTP or tabs, and `drop()` reaches `failAgent` from
   * inside a delivery — cancelling from there would re-enter it. An IPC call never is.
   * `tidyCommands()` would retire the command on its own at the next poll; doing it now is
   * what stops a tab opening for a slot the user has just cleared.
   */
  handle('swarm:clearAgent', async (payload) => {
    const { id, runId } = z.object({ id: agentIdArg, runId: z.string().min(1).max(200).optional() }).parse(typeof payload === 'string' ? { id: payload } : payload);
    const outcome = clearAgent(id, runId);
    if (outcome.cleared !== 'none') {
      if (!(await persistAgentAuthorityNow())) {
        throw new Error('The agent clear could not be made durable. Retry the clear action.');
      }
      if (outcome.cleared === 'worker') cancelWorkerCommands(outcome.reason, id, runId);
    }
    // The prime's report stays in the main process: the renderer needs the outcome, not
    // the message queued for the prime agent.
    return { cleared: outcome.cleared, reason: outcome.reason, swarm: swarmState() };
  });

  // Retiring a worker must never silently erase its branch, ignored files or uncommitted
  // work. The UI offers a review after finished/failed/cleared (including after restart).
  // Lookup is *on demand*: startup only restores worktrees for still-broker-owned workers.
  const worktreeCleanupId = z.object({
    runId: z.string().uuid(),
    agentId: z.string().regex(/^worker-[1-9][0-9]{0,5}$/)
  }).strict();
  handle('swarm:worktreeCleanupList', async (): Promise<WorkerWorktreeCleanupOffer[]> => {
    try {
      if (!(await persistAgentAuthorityNow())) throw new Error('worker authority could not be persisted');
      const candidates = await listOfferedWorkerWorktrees(getConfig().roots, managedWorktreeCleanupOffers());
      return candidates.map(candidate => ({
        runId: candidate.runId,
        agentId: candidate.agentId,
        reason: candidate.reason,
        label: managedWorktreeCleanupOffers().find(offer =>
          offer.runId === candidate.runId && offer.agentId === candidate.agentId)?.label,
        workspace: candidate.workspace,
        dirty: candidate.dirty,
        ignoredFiles: candidate.ignoredFiles,
        uniqueCommits: candidate.uniqueCommits,
        changeCount: candidate.changes.length
      }));
    } catch (error) {
      // Native paths from Git failures belong to local logs, never the browser/AI surface.
      logInfo(`worktree cleanup inspection failed: ${error instanceof Error ? error.message : String(error)}`);
      throw new Error('Could not review retained worker worktrees. Check the local app logs.');
    }
  });
  handle('swarm:worktreeCleanupRemove', async (payload) => {
    const { runId, agentId } = worktreeCleanupId.parse(payload);
    if (!(await persistAgentAuthorityNow())) throw new Error('Cleanup could not confirm durable worker retirement. No files were removed.');
    const offer = managedWorktreeCleanupOffers().find(entry => entry.runId === runId && entry.agentId === agentId);
    if (!offer) throw new Error('This worker cleanup offer is no longer available. Refresh the list.');
    let candidate: Awaited<ReturnType<typeof listOfferedWorkerWorktrees>>[number] | undefined;
    try {
      candidate = (await listOfferedWorkerWorktrees(getConfig().roots, [offer]))[0];
    } catch (error) {
      logInfo(`worktree cleanup preview failed: ${error instanceof Error ? error.message : String(error)}`);
      throw new Error('Could not verify this worker checkout. No files were removed.');
    }
    if (!candidate) throw new Error('This checkout is missing or has no verified cleanup owner. No files were removed.');
    // The native confirmation must describe a complete, byte-verified snapshot.
    // A bounded/truncated inspection cannot authorize discarding files.
    if (candidate.changesTruncated || !candidate.contentFingerprint) {
      throw new Error('Could not safely inspect all contents of this worker checkout. No files were removed.');
    }
    // The preview is shown only in the trusted desktop confirmation, not the renderer
    // or a model-facing tool. List bounded relative paths instead of native paths.
    const changedFiles = candidate.changes.slice(0, 25).map(name =>
      `  - ${name.replace(/[\x00-\x1f\x7f]/g, '?').slice(0, 180)}`);
    const details = [
      `Checkout: ${candidate.workspace}`,
      candidate.changes.length
        ? `${candidate.changes.length} uncommitted/ignored paths would be discarded:`
        : 'No uncommitted or ignored paths were detected.',
      ...changedFiles,
      candidate.changes.length > changedFiles.length || candidate.changesTruncated
        ? 'Additional paths are not shown; review the checkout before confirming.' : '',
      candidate.ignoredFiles ? 'Ignored files are included in the removal.' : '',
      candidate.uniqueCommits ? 'Commits made only on this branch will remain in Git.' : '',
      'This action removes the entire checkout directory, including tracked working files, ignored files and uncommitted changes. The Git branch and its commits are kept. Uncommitted files cannot be recovered from Git.'
    ].filter(Boolean).join('\n');
    // Approval is acquired in the trusted main process, not supplied as a boolean by renderer
    // or model. Default is cancellation, even for an apparently clean checkout.
    const { response } = await dialog.showMessageBox({
      type: 'warning',
      title: 'Remove worker Git checkout?',
      message: 'Review the worker checkout before removing it',
      detail: details,
      buttons: ['Keep checkout', 'Remove checkout; preserve Git branch'],
      defaultId: 0,
      cancelId: 0,
      noLink: true
    });
    if (response !== 1) return { removed: false, branchPreserved: true };
    // Git's name/size status can stay identical across same-size byte edits.
    // Compare the complete content fingerprint, including ignored/untracked files.
    // The manager also checks this fingerprint inside its mutation fence.
    let fresh: typeof candidate | undefined;
    try {
      fresh = (await listOfferedWorkerWorktrees(getConfig().roots, [offer]))[0];
    } catch (error) {
      logInfo(`worktree cleanup reinspection failed: ${error instanceof Error ? error.message : String(error)}`);
      throw new Error('Could not recheck this checkout after confirmation. No files were removed.');
    }
    if (!fresh || fresh.workspace !== candidate.workspace || fresh.branch !== candidate.branch ||
        fresh.headOid !== candidate.headOid || fresh.dirty !== candidate.dirty ||
        fresh.ignoredFiles !== candidate.ignoredFiles || fresh.uniqueCommits !== candidate.uniqueCommits ||
        fresh.changesTruncated || !fresh.contentFingerprint ||
        fresh.contentFingerprint !== candidate.contentFingerprint ||
        JSON.stringify(fresh.changes) !== JSON.stringify(candidate.changes)) {
      throw new Error('The checkout changed while you were reviewing it. No files were removed.');
    }
    // Root approval and exact broker-offer identity are checked again after user interaction.
    if (!(await persistAgentAuthorityNow())) throw new Error('Cleanup could not reconfirm durable worker retirement. No files were removed.');
    const current = managedWorktreeCleanupOffers().find(entry => entry.runId === runId && entry.agentId === agentId);
    if (!current || current.createdAt !== offer.createdAt || current.reason !== offer.reason) {
      throw new Error('Cleanup ownership changed during confirmation. No files were removed.');
    }
    // A cleared worker's child processes do not stop merely because its broker row was
    // retired. Refuse destructive removal while any tool may still be writing files.
    if (inFlightToolCalls() > 0) {
      throw new Error('Local tools are still executing. No worker files were removed.');
    }
    try {
      const result = await disposeOfferedWorkerWorktree(getConfig().roots, current,
        unifiedExecManager.listProcesses().map(process => process.cwd), candidate.contentFingerprint);
      if (result.removed && acknowledgeManagedWorktreeCleanupOffer(runId, agentId)) {
        // The files are already removed at this point. Failure to persist the acknowledgment
        // is a recoverable stale UI offer, not permission to claim that deletion failed.
        try {
          if (!(await persistAgentAuthorityNow())) logInfo('worktree cleanup acknowledgment could not be persisted');
        } catch (error) {
          logInfo(`worktree cleanup acknowledgment persistence failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return { removed: result.removed, branchPreserved: !result.branchRemoved };
    } catch (error) {
      logInfo(`worktree cleanup removal refused: ${error instanceof Error ? error.message : String(error)}`);
      if (error instanceof WorkerWorktreeError && error.code === 'WORKTREE_CONTENT_CHANGED') {
        throw new Error('The checkout changed while you were reviewing it. No files were removed.');
      }
      throw new Error('The checkout was not removed safely. Inspect the local app logs for details.');
    }
  });


  // Push updates so the UI reflects tunnel progress without polling. buildState() crosses
  // async secret/bridge reads, so an older snapshot can otherwise resolve after a newer one and
  // repaint stale config/status. Latest-request-wins makes the push stream monotonic.
  /**
   * Sends to the renderer, if there still is one.
   *
   * A null window was always handled; a *destroyed* one was not. Electron keeps the object
   * alive after the window is gone, so `getWindow()` stays truthy and merely reading
   * `.webContents` off it throws. That is not just a missed repaint: `onLog` runs inside
   * `log()`, synchronously, on the caller's own stack — so once the window was destroyed,
   * every log line written during teardown threw into whatever was writing it. The MCP drain's
   * force-close timer died on its own `logWarn` before it could force anything, and the app
   * sat draining a half-closed tunnel socket forever, with no window, no tray, and the
   * single-instance lock still held.
   */
  const push = (channel: string, ...args: unknown[]): void => {
    const target = getWindow();
    if (!target || target.isDestroyed()) return;
    target.webContents.send(channel, ...args);
  };
  configureInputDelivery({
    recoveryAllowed: recoveryInputAllowed,
    callsHoldRecovery: recoveryHeldByCalls,
    activity: sessionInputActivity,
    wakeDecision: async (entry, signal) => {
      signal.throwIfAborted();
      if (!await startBridge()) throw new Error('The browser bridge could not start');
      signal.throwIfAborted();
      const marker = `cos-input=${encodeURIComponent(entry.id)}`;
      const provider: ChatProvider = chatProviderForConversation(entry.conversationId, entry.chatProvider ?? getConfig().ui.chatProvider ?? DEFAULT_CHAT_PROVIDER);
      const base = entry.conversationId ? chatUrl(entry.conversationId) : chatProviderHomeUrl(provider);
      const separator = base.includes('?') ? '&' : '?';
      await wakeBrowserUrl(entry.conversationId ? base
        : `${base}${separator}${entry.lifetime === 'temporary-planner' ? 'temporary-chat=true&' : ''}${marker}#${marker}`);
    },
    bindHelper: async (conversationId, fromSessionId) => {
      const source = fromSessionId ? await getSession(fromSessionId) : null;
      if (source?.conversationId === conversationId || source?.chatIds.includes(conversationId)) return;
      await noteChatOrigin(conversationId, { kind: 'helper', fromSessionId, agentId: null, task: '' });
    },
    trustOpening: async (sessionId, conversationId) => {
      // Composer openings use the same deletion/rebind fence as an explicit Trust click. The
      // second tombstone check and synchronous queue admission ensure Delete either wins before
      // this grant or durably revokes it afterwards; no orphan permission can survive the row.
      if (deletingSessionIds.has(sessionId)) return false;
      return withSessionMutationFence(sessionId, async (summary) => {
        if (deletingSessionIds.has(sessionId) || summary.conversationId !== conversationId || summary.origin?.kind === 'worker') return false;
        await setChatsTrusted([conversationId], true);
        return true;
      });
    },
    changed: () => push('session:changed'),
    recordDelivered: (entry, anchorCommitted) => getConfig().sessions.record ? recordDeliveredInput(entry, anchorCommitted) : Promise.resolve(true),
    prepareText: async (entry, limits, authored, routingInstructions) => {
      const control = entry.conversationId ? goalSwitchFor(entry.conversationId) : getConfig().goal;
      const mode = entry.automation ?? (control.enabled ? control.mode : 'off');
      const text = mode === 'goal' && goalBackendFor('goal') === 'templates' && !entry.text.includes(GOAL_MARKER_INSTRUCTION)
        ? entry.text + GOAL_MARKER_INSTRUCTION : entry.text;
      // Only the opening user input owns executor setup. Existing chats, queued
      // checkpoints and automatic continuations already have their instructions.
      return (entry.opening || !entry.sessionId) && !entry.conversationId && !entry.finishOwner && entry.mode !== 'finish'
        ? prepareSessionPrompt(text, { ...entry, routingInstructions }, limits, authored)
        : !entry.finishOwner && entry.purpose !== 'decision' ? prepareSkillFollowup(text, authored, limits, { ...entry, routingInstructions }) : text;
    },
    applyAutomation: async (conversationId, automation, phase, objective, loopAfterTurn) => {
      // This message supersedes the old final; never pick that old final up merely
      // because the composer enabled Goal for the next turn.
      const mode = automation === 'off' ? goalSwitchFor(conversationId).mode : automation;
      // Reserve switch ordering immediately, before awaiting another ledger write.
      // A user Off arriving during persistence must remain later than this attempt.
      const switchWrite = setGoalSwitchNow(conversationId, mode, automation !== 'off', loopAfterTurn);
      const [held] = await Promise.all([switchWrite, setGoalReplyActiveNow(conversationId, false)]);
      // A fresh chat can finish before its send ACK arrives. Its newest final is
      // this message's own response, so it may be picked up after binding.
      // Objective ownership transfers with delivery even if the user switched Off
      // before the fresh chat acquired its identity. The saved Off row remains the
      // execution authority; retaining authored text must never imply reactivation.
      if (objective !== undefined) await setGoalObjectiveNow(conversationId, objective);
      const live = goalSwitchFor(conversationId);
      if (phase === 'after-send' && held.enabled && live.enabled && live.mode === held.mode) await setGoalReplyActiveNow(conversationId, true);
    }
  });

  const publishState = statePublisher(buildState, state => push('state:changed', state),
    error => logWarn(`Desktop state refresh failed: ${(error as Error).message}`));
  const pushState = (): void => {
    const window = getWindow();
    if (window && !window.isDestroyed()) publishState();
  };
  onStatusChange(pushState);
  onRemotePreferencesChange(pushState);
  onRecordingStorageFullChange(pushState);
  onBridgeChange(pushState);
  onCosBrowserSignInChange(pushState);
  onConnectorProofChange(pushState);
  onPluginRefreshChange(pushState);
  // A project's native Gemini Project changes from the browser; the sidebar and a waiting new chat say so.
  onProjectLinkChange(() => push('session:changed'));
  // A creation armed before the app last quit becomes uncertain on time, not on the browser's next pass.
  void expireArmedProjectCreates().catch(() => undefined);
  registerPluginIpc(handle, getWindow, pushState);
  // Draft stages belong to session controls; state:changed only refreshes settings.
  onGoalChange(() => push('session:changed'));
  handle('tasks:cancel', async payload => cancelTaskRequest(z.object({ requestId: z.string().uuid() }).parse(payload).requestId));
  handle('sessions:goalOpening', async payload => {
    const { text, mode, requestId } = z.object({ text: z.string().trim().min(1).max(16000),
      mode: z.enum(['goal', 'loop']), requestId: z.string().uuid() }).parse(payload);
    const backend = goalBackendFor(mode);
    const publish = (progress: import('../shared/task-progress.js').TaskProgressUpdate) => push('task:progress', { requestId, ...progress });
    return runTaskRequest(requestId, JSON.stringify(['goal', text, mode]), async signal => {
      if (goalBackendFor(mode) !== backend) throw new Error('task_settings_changed');
      const drafted = await draftOpeningMessage(text, mode, publish, signal);
      if ('error' in drafted) throw nativeGoalFailure(drafted.error, backend, drafted.retryAfterMs);
      signal.throwIfAborted(); publish({ phase: 'ready', text: drafted.reply.slice(-8000) });
      return drafted;
    }, publish);
  });
  configureChatModelDiscovery({ changed: catalog => push('chatModels:changed', catalog), wake: async (nonce, allowOpen, provider) => {
    if (!await startBridge()) throw new Error('The browser bridge could not start');
    if (allowOpen) {
      const base = chatProviderHomeUrl(provider);
      await wakeBrowserUrl(`${base}${base.includes('?') ? '&' : '?'}cos-model-catalog=${nonce}`, true, true);
      // The approval prompt it describes comes with Gemini's first Core tool call, which needs a Core
      // tunnel. On a fresh install, discovery opened Gemini before any of that existed and the
      // reminder read "One last step" at step 0 of 6; Setup's last card keeps it until then.
      if (getConfig().tunnel.tunnelId.trim()) push('setup:toolApprovalNotice');
    }
  } });
  onUpdateChange(pushState);
  onMacOSDesktopAccessChange(pushState);
  onLog((entry) => push('log:entry', entry));
  // Recorder pushes name their exact transcript owners; payload-less pushes are catalog/control only.
  onSessionChange(change => push('session:changed', change));
  onLocalModelText(snapshot => push('session:localModelText', snapshot));
  onBackgroundExecChange(() => push('sessions:backgroundExecChanged'));
  onSwarmChange(() => push('swarm:changed', swarmState()));
}
