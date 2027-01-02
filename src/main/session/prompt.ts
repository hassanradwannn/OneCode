import path from 'node:path';
import { readFileStream } from '../codex/filesystem.js';
import { effectiveCapabilities, getConfig } from '../config.js';
import { currentCoreInstructions, USER_STEP_INSTRUCTIONS } from '../mcp/instructions.js';
import { withMcpProvider } from '../mcp/provider-context.js';
import { geminiBindingsEnabled } from '../gemini/bindings.js';
import { chatProviderForConversation, DEFAULT_CHAT_PROVIDER, isBrowserChatProvider, isLocalApiProvider, type ChatProvider } from '../../shared/chat-provider.js';
import { getSession } from './store.js';
import { getSessionProject, projectWorkspace, relatedFolderContext } from '../projects.js';
import { resolvePath } from '../sandbox.js';
import { MAX_BROWSER_MESSAGE_CHARS, prependUserPrompt } from '../../shared/user-prompt.js';
import { selectedSkillInstructions, type SelectedSkill } from './skill-prompt.js';
import { listSkillLibrary, SKILL_DISCOVERY_INSTRUCTIONS } from '../skill-library.js';
import { SESSION_HISTORY_INSTRUCTIONS } from './history-files.js';
import { pluginManager } from '../plugins/manager.js';
import { pluginDiscoveryInstructions } from '../mcp/plugin-discovery.js';
import { TOOL_USE_GUIDANCE } from '../mcp/tool-guidance.js';
import { configuredConnectorName } from '../mcp/surfaces.js';
import { ARTIFACT_FLOW_REMINDER } from '../mcp/artifact-discovery.js';
import { WORKSPACE_OUTPUT_INSTRUCTIONS } from '../../shared/workspace-link.js';
import type { RoutedSkillSelection } from '../../shared/skill-routing.js';

type PromptScope = { chatProvider?: ChatProvider; routingInstructions?: string; sessionId?: string | null; projectId?: string | null; opening?: boolean; autoSkills?: readonly RoutedSkillSelection[];
  /** Verified broker-owned worker checkout; the selected project is only the source of instructions. */
  workingDirectory?: string;
};
export type PromptLimits = { maxChars: number; maxBytes: number };
type ProjectInstructions = { directory: string; text: string; truncated: boolean };
const limits: PromptLimits = { maxChars: MAX_BROWSER_MESSAGE_CHARS, maxBytes: Infinity };
const cutNotice = '\n\n[Cut off because of the message limit. Read AGENTS.md yourself for the remaining instructions.]';
/** Applied only to an app-authored opening, never a follow-up or recovery Send. */
const FIRST_TURN_TOOLS = TOOL_USE_GUIDANCE;

const promptFolder = (scope: PromptScope) => scope.sessionId ? getSessionProject(scope.sessionId)
  : scope.projectId ? projectWorkspace(scope.projectId) : Promise.resolve(null);

function userStepInstructions(provider: ChatProvider): string {
  return !isBrowserChatProvider(provider)
    ? 'For a step only the person can do, use ask_user_to_run if exposed. Check their answer with user_request_status before continuing dependent work.'
    : `Current Core connector: ${JSON.stringify(configuredConnectorName('core'))}. ${USER_STEP_INSTRUCTIONS}`;
}

/** Native invocation and live references only; MCP initialization owns the reusable manual. */
function geminiOpeningInstructions(useNativeSkill: boolean, greeting = false): string {
  const config = getConfig();
  return [
    useNativeSkill ? '@onecode-gemini' : 'Use OneCode tool schemas; discover missing relevant integrations with plugins action=list. Verify results.',
    ...(!greeting && effectiveCapabilities(config).create ? [ARTIFACT_FLOW_REMINDER] : []),
    ...(pluginManager.tools().length ? [pluginDiscoveryInstructions(configuredConnectorName('core'), 'gemini')] : []),
    `Platform: ${process.platform}. Approved roots now: ${config.roots.map(root => `/${root.name} (${root.path})`).join(', ') || 'none'}. Folder grants apply immediately; cached lists may be stale.`,
    'Recurring checks: Core automations; set interval_minutes and message, verify the returned schedule id.',
    ...(effectiveCapabilities(config).read ? ['Local skills: read /skills/.catalog.json, then the chosen SKILL.md.', 'Local chat history: read /sessions/.catalog.json, then the relevant history.md.'] : []),
    ...(config.mcp.instructions.trim() ? ["The user's current standing instructions:", config.mcp.instructions.trim()] : [])
  ].join('\n\n');
}

/** Reusable native skill owns the manual; this message supplies only live state. */
function chatgptSkillInstructions(): string {
  const config = getConfig();
  return [
    'Recurring checks: Core automations; set interval_minutes and message, verify the returned schedule id.',
    `Use the onecode-chatgpt skill installed in the ChatGPT browser backend; do not look for it in the local /skills catalog. Current OneCode connector: ${JSON.stringify(configuredConnectorName('core'))}.`,
    `Platform: ${process.platform}. Approved roots now: ${config.roots.map(root => `/${root.name} (${root.path})`).join(', ') || 'none'}. Folder-picker grants apply immediately to existing chats and workers; an older prompt or cached tool description is not the current root list.`,
    ...(effectiveCapabilities(config).read ? ['Live local references: /skills/.catalog.json and /sessions/.catalog.json; read only relevant entries.'] : []),
    ...(pluginManager.tools().length ? ['When the task needs a missing integration, use tools.plugins({action:"list",query:"relevant capability"}) inside Core exec with the current task authorization. Use the returned schemas and the live plugin bridge for Computer use.'] : []),
    ...(config.mcp.instructions.trim() ? ["The user's current standing instructions:", config.mcp.instructions.trim()] : [])
  ].join('\n\n');
}

/** Reusable MCP schemas/optional native skill carry the manual; openings carry live state only. */
function claudeOpeningInstructions(): string {
  const config = getConfig();
  return [
    'Use OneCode tool schemas. Discover missing relevant integrations with Core plugins {action:"list"}. Verify results.',
    `Current Core connector: ${JSON.stringify(configuredConnectorName('core'))}.`,
    `Platform: ${process.platform}. Approved roots now: ${config.roots.map(root => `/${root.name} (${root.path})`).join(', ') || 'none'}. Folder grants apply immediately; cached roots may be stale.`,
    ...(effectiveCapabilities(config).create ? [ARTIFACT_FLOW_REMINDER] : []),
    ...(effectiveCapabilities(config).read ? ['Live local references: /skills/.catalog.json and /sessions/.catalog.json; read only relevant entries.'] : []),
    'Recurring checks: Core automations; set interval_minutes and message, verify the returned schedule id.',
    ...(config.mcp.instructions.trim() ? ["The user's current standing instructions:", config.mcp.instructions.trim()] : [])
  ].join('\n\n');
}
/** Lean opening context for local models (Strata/Ollama): live roots & pointers only, zero duplication with LOCAL_SYSTEM. */
function localApiOpeningInstructions(): string {
  const config = getConfig();
  return [
    `Platform: ${process.platform}. Approved roots: ${config.roots.map(root => `/${root.name} (${root.path})`).join(', ') || 'none'}.`,
    ...(effectiveCapabilities(config).read ? ['Local catalogs (read only when needed): /skills/.catalog.json, /sessions/.catalog.json.'] : []),
    ...(pluginManager.tools().length ? ['Discover missing integrations with plugins {action:"list",query:"..."}.'] : []),
    ...(config.mcp.instructions.trim() ? ["User standing instructions:", config.mcp.instructions.trim()] : [])
  ].join('\n\n');
}
/** API-only provider; no browser mention, native skill or extension prerequisite. */
function apiOpeningInstructions(): string {
  const config = getConfig();
  return [
    'OneCode API sessions execute tool calls locally. Use only the function schemas exposed in the API request.',
    'If tools are missing or the model cannot call them, report that without claiming work ran. Never replay an uncertain action.',
    `Platform: ${process.platform}. Approved roots now: ${config.roots.map(root => `/${root.name} (${root.path})`).join(', ') || 'none'}. Use the selected project or inspect these roots before choosing a working directory. Do not assume a file exists because an earlier response described it.`,
    ...(effectiveCapabilities(config).read ? ['Read the selected project instructions through available OneCode tools. Local references: /skills/.catalog.json and /sessions/.catalog.json.'] : []),
    ...(effectiveCapabilities(config).create ? [ARTIFACT_FLOW_REMINDER] : []),
    ...(pluginManager.tools().length ? ['Only when relevant, discover a missing integration through plugins {action:"list",query:"relevant capability"}; inspect its schema before invoking it.'] : []),
    ...(config.mcp.instructions.trim() ? ["The user's current standing instructions:", config.mcp.instructions.trim()] : [])
  ].join('\n\n');
}

/** One selected folder, never cwd inference, global discovery or a recursive document scan. */
async function projectInstructions(scope: PromptScope): Promise<ProjectInstructions | null> {
  if (!scope.sessionId && !scope.projectId) return null;
  // Existing sessions own their project; a caller-provided project cannot replace that binding.
  const folder = scope.sessionId ? await getSessionProject(scope.sessionId)
    : await projectWorkspace(scope.projectId!);
  if (!folder) return null;
  const directoryOnly = { directory: folder.virtual, text: '', truncated: false };
  if (!effectiveCapabilities(getConfig()).read) return directoryOnly;
  const filename = path.join(folder.real, 'AGENTS.md');
  try {
    const resolved = await resolvePath(folder.ideRoot ? [folder.ideRoot] : getConfig().roots, filename, { allowMissing: true });
    // At most four UTF-8 bytes per available UTF-16 code unit, plus one byte to detect overflow.
    // Stream a bounded prefix so even a gigabyte AGENTS.md never becomes a gigabyte allocation.
    const budget = MAX_BROWSER_MESSAGE_CHARS * 4;
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of readFileStream(resolved.real)) {
      const kept = chunk.subarray(0, Math.max(0, budget + 1 - bytes));
      chunks.push(kept);
      bytes += kept.length;
      if (bytes > budget) break;
    }
    const data = Buffer.concat(chunks);
    // Streaming decode leaves an incomplete final codepoint out of a shortened prefix.
    const text = new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, budget), { stream: bytes > budget });
    if (text.includes('\0')) throw new Error('AGENTS.md must be a UTF-8 text file');
    // Permission/path changes during the asynchronous read cannot publish another folder's text.
    const current = scope.sessionId ? await getSessionProject(scope.sessionId) : await projectWorkspace(scope.projectId!);
    const checked = await resolvePath(current?.ideRoot ? [current.ideRoot] : getConfig().roots, filename);
    if (!current || current.real !== folder.real || checked.real !== resolved.real || !effectiveCapabilities(getConfig()).read)
      throw new Error('Project instructions changed location or permission while being read');
    return { directory: current.virtual, text: text.trim() ? text : '', truncated: bytes > budget };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      const current = scope.sessionId ? await getSessionProject(scope.sessionId) : await projectWorkspace(scope.projectId!);
      if (current?.real === folder.real) return { ...directoryOnly, directory: current.virtual };
    }
    // Do not expose native filesystem paths through the browser bridge's error response.
    throw new Error('Could not read the selected folder\'s AGENTS.md safely');
  }
}

/** Preserve Core/task; reduce AGENTS to 5k before sharing remaining space across Skills. */
export function fitSessionPrompt(text: string, core: string, agents: ProjectInstructions | null = null, budget = limits, skills: SelectedSkill[] = [], workingDirectory?: string, compactProject = false): string {
  const fits = (value: string): boolean => value.length <= Math.min(MAX_BROWSER_MESSAGE_CHARS, budget.maxChars) &&
    Buffer.byteLength(value, 'utf8') <= budget.maxBytes;
  const projectHeader = workingDirectory
    ? compactProject
      ? `Worker working directory (allocated Git worktree): ${workingDirectory}\nKeep task changes here; source project AGENTS.md supplies instructions only.`
      : `Worker working directory (allocated Git worktree): ${workingDirectory}\nUse this directory as your default working directory and keep worker task changes in this allocated worktree. The source project's AGENTS.md supplies instructions only; never use the source project as your working directory. This worktree grants no additional filesystem permissions.`
    : agents ? compactProject
      ? `Selected project directory: ${agents.directory}\nUse this working directory.`
      : `Selected project directory: ${agents.directory}\nUse this directory as your default working directory and keep task work there unless the user or task requires another approved location. This project association grants no additional filesystem permissions.` : '';
  const mandatory = [core, projectHeader].filter(Boolean).join('\n\n');
  const base = prependUserPrompt(text, mandatory);
  if (!fits(base)) throw new Error('The message and main instructions exceed the delivery limit (maximum 96,000 characters). Shorten the message or standing instructions.');
  const content = agents?.text.replace(/\r\n?/g, '\n') ?? '';
  const prefix = (value: string, length: number): string => {
    if (length > 0 && length < value.length && /[\uD800-\uDBFF]/.test(value[length - 1]!)) length--;
    return value.slice(0, length);
  };
  const render = (length: number, skillCap = Infinity): string => {
    const sections = skills.map(skill => {
      const body = prefix(skill.text, skillCap);
      const filename = skill.path ?? `/skills/${skill.id}/SKILL.md`;
      const notice = body.length < skill.text.length
        ? `\n\n[Shortened to fit the message. Read ${filename} for the remaining instructions.]` : '';
      return `# Selected skill: /${skill.id}\nPath: ${filename}\n\n<SKILL_INSTRUCTIONS>\n${body}${notice}\n</SKILL_INSTRUCTIONS>`;
    });
    if (agents && content) sections.push(`${projectHeader}\n\n${workingDirectory ? '# Source project AGENTS.md instructions (reference only; not a working directory)' : `# AGENTS.md instructions for ${agents.directory}`}${compactProject ? `\nPath: ${agents.directory.replace(/\/$/, '')}/AGENTS.md\nFollow these project instructions.` : ''}\n\n<INSTRUCTIONS>\n${prefix(content, length)}${length < content.length || agents.truncated ? cutNotice : ''}\n</INSTRUCTIONS>`);
    else if (projectHeader) sections.push(projectHeader);
    return prependUserPrompt(text, [core, ...sections].filter(Boolean).join('\n\n'));
  };
  const full = render(content.length);
  if (fits(full)) return full;
  const largestFit = (low: number, high: number, candidate: (n: number) => string): string => {
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (fits(candidate(middle))) low = middle;
      else high = middle - 1;
    }
    return candidate(low);
  };
  // Without Skills, retain the existing AGENTS-only fitting behavior.
  if (!skills.length) {
    if (!fits(render(0))) return base;
    return largestFit(0, content.length, n => render(n));
  }
  // Include the whole code point crossing the floor rather than dropping below it.
  let floor = Math.min(5_000, content.length);
  if (floor < content.length && /[\uD800-\uDBFF]/.test(content[floor - 1] ?? '')) floor++;
  if (fits(render(floor))) return largestFit(floor, content.length, n => render(n));
  // A common prefix cap shares space across all selected files; later skills never vanish.
  if (!fits(render(floor, 0))) throw new Error('The message, main instructions, 5,000-character AGENTS minimum and selected skill references exceed the delivery limit. Shorten the message or standing instructions.');
  return largestFit(0, Math.max(...skills.map(skill => skill.text.length)), n => render(floor, n));
}

/** Opening normal/worker messages only. Callers own first-message eligibility;
 * follow-ups, helpers, handoff requests and resumed bootstraps never call this. */
export async function prepareSessionPrompt(text: string, scope: PromptScope = {}, budget = limits, authored = text): Promise<string> {
  const folder = await promptFolder(scope);
  const skillScope = { projectPath: folder?.real ?? null };
  // Automatic routing has already frozen its decision from the app's published Skill catalog at
  // admission, so those Skills come from that catalog: only the selected body is read below. Every
  // other Skill the chat can use is still listed, exactly as without routing.
  const config = getConfig();
  const session = scope.sessionId ? await getSession(scope.sessionId) : null;
  const related = effectiveCapabilities(config).read ? await relatedFolderContext(scope.sessionId ? session?.projectId : scope.projectId) : null;
  const provider = chatProviderForConversation(session?.conversationId, scope.chatProvider ?? config.ui.chatProvider ?? DEFAULT_CHAT_PROVIDER);
  const chatgptSkill = provider === 'chatgpt' && config.mcp.useChatgptWebSkill === true;
  const localApi = isLocalApiProvider(provider);
  const compact = provider === 'claude' || !isBrowserChatProvider(provider) || chatgptSkill || provider === 'gemini' && (geminiBindingsEnabled() || config.mcp.useGeminiWebSkill === true);
  // Gemini does not need an unselected local catalog in every opening. Explicit
  // selections still resolve through the same scoped library and revision checks.
  const library = compact ? undefined : await listSkillLibrary(scope.autoSkills !== undefined ? { ...skillScope, managedFromCatalog: true } : skillScope);
  const greeting = /^(?:hi|hello|hey|thanks|thank you)[!.?]*$/i.test(authored.trim());
  const core = [provider === 'chatgpt' ? scope.routingInstructions : null,
    compact ? (provider === 'claude' ? claudeOpeningInstructions() : localApi ? localApiOpeningInstructions() : !isBrowserChatProvider(provider) ? apiOpeningInstructions() : chatgptSkill ? chatgptSkillInstructions() : geminiOpeningInstructions(!scope.opening && config.mcp.useGeminiWebSkill === true, greeting)) : await withMcpProvider(provider, () => currentCoreInstructions(library)),
    ...(compact ? [!isBrowserChatProvider(provider) ? null : FIRST_TURN_TOOLS, localApi ? null : WORKSPACE_OUTPUT_INSTRUCTIONS, config.sessions.record && !greeting && !localApi ? userStepInstructions(provider) : null] : []), related,
    provider !== 'chatgpt' ? scope.routingInstructions : null].filter(Boolean).join('\n\n');
  const skills = await selectedSkillInstructions(authored, skillScope, library, scope.autoSkills, localApi);
  fitSessionPrompt(text, core, null, budget, [], scope.workingDirectory, compact); // Only Core/task overflow is mandatory.
  const agents = await projectInstructions(scope);
  if ((await promptFolder(scope))?.real !== folder?.real) throw new Error('The selected project changed during Skill preparation');
  return fitSessionPrompt(text, core, agents, budget, skills, scope.workingDirectory, compact);
}

/** Follow-ups retain live discovery guidance without repeating opening setup or a stale catalog. */
export async function prepareSkillFollowup(text: string, authored: string, budget = limits, scope: PromptScope = {}): Promise<string> {
  const folder = await promptFolder(scope);
  const session = scope.sessionId ? await getSession(scope.sessionId) : null;
  const provider = chatProviderForConversation(session?.conversationId, scope.chatProvider ?? getConfig().ui.chatProvider ?? DEFAULT_CHAT_PROVIDER);
  const localApi = isLocalApiProvider(provider);
  const skills = await selectedSkillInstructions(authored, { projectPath: folder?.real ?? null }, undefined, scope.autoSkills, localApi);
  if ((await promptFolder(scope))?.real !== folder?.real) throw new Error('The selected project changed during Skill preparation');
  const related = effectiveCapabilities(getConfig()).read ? await relatedFolderContext(scope.sessionId ? session?.projectId : scope.projectId) : null;
  // Local API models keep LOCAL_SYSTEM on every turn; never bloat follow-up user
  // messages with repeated boilerplate when no new skill or routing context applies.
  if (localApi) {
    const localExtra = [
      ...(scope.routingInstructions ? [scope.routingInstructions] : []),
      ...(related ? [related] : [])
    ].join('\n\n');
    return skills.length || localExtra ? fitSessionPrompt(text, localExtra, null, budget, skills) : text;
  }
  const compactSkill = provider === 'chatgpt' && getConfig().mcp.useChatgptWebSkill === true || provider === 'claude' || !isBrowserChatProvider(provider);
  const discovery = [
    ...(scope.routingInstructions ? [scope.routingInstructions] : []),
    ...(isBrowserChatProvider(provider) ? [TOOL_USE_GUIDANCE] : []),
    ...(related ? [related] : []),
    WORKSPACE_OUTPUT_INSTRUCTIONS,
    ...(getConfig().sessions.record ? [userStepInstructions(provider)] : []),
    ...((provider === 'gemini' || provider === 'claude' || !isBrowserChatProvider(provider)) && effectiveCapabilities(getConfig()).create ? [ARTIFACT_FLOW_REMINDER] : []),
    ...(effectiveCapabilities(getConfig()).read ? compactSkill
      ? [`${provider === 'chatgpt' ? 'Use the installed onecode-chatgpt skill. ' : ''}Live references: /skills/.catalog.json and /sessions/.catalog.json; read only relevant entries.`]
      : [SKILL_DISCOVERY_INSTRUCTIONS, SESSION_HISTORY_INSTRUCTIONS] : []),
    ...(pluginManager.tools().length ? [compactSkill
      ? provider === 'chatgpt'
        ? `Current Core: ${JSON.stringify(configuredConnectorName('core'))}. If the task requires a missing integration, run tools.plugins({action:"list",query:"relevant capability"}) through Core exec with the current task authorization.`
        : `Current Core: ${JSON.stringify(configuredConnectorName('core'))}; discover missing relevant tools through plugins {action:"list",query:"relevant capability"}.`
      : pluginDiscoveryInstructions(configuredConnectorName('core'), provider)] : [])
  ].join('\n\n');
  return skills.length || discovery ? fitSessionPrompt(text, discovery, null, budget, skills) : text;
}
