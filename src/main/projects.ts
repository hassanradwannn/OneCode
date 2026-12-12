import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { rawPromises as fs } from './rawfs.js';
import { readDurable, writeDurableNow } from './durable.js';
import { getConfig } from './config.js';
import { isContained, nativePathIdentity, resolvePath, toVirtualPath } from './sandbox.js';
import { bindSessionProject, findSessionByConversation, getSession, indexedSessions, moveSessionProject, sessionsRoot } from './session/store.js';
import { inFlightToolCalls } from './mcp/call-context.js';
import type { SessionSummary } from '../shared/session.js';
import { CHATGPT_PROJECT_ID, MAX_RELATED_FOLDERS, PROJECT_COLORS, type ChatgptProjectLink, type LocalProject, type ProjectColor, type RelatedFolderChoice } from '../shared/projects.js';
import type { Root } from '../shared/types.js';

const at = z.number().finite().nonnegative();
const requestId = z.string().uuid();
const chatgptSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('requested'), requestId, updatedAt: at }),
  z.object({ state: z.literal('claimed'), requestId, owner: z.string().min(1).max(64), updatedAt: at }),
  z.object({ state: z.literal('creating'), requestId, owner: z.string().min(1).max(64), updatedAt: at }),
  z.object({ state: z.literal('linked'), id: z.string().regex(CHATGPT_PROJECT_ID), updatedAt: at }),
  z.object({ state: z.literal('failed'), requestId, error: z.string().max(500), updatedAt: at }),
  z.object({ state: z.literal('uncertain'), requestId, error: z.string().max(500), updatedAt: at })
]);
const projectSchema = z.object({
  id: z.string().uuid(), name: z.string().min(1).max(160), path: z.string().min(1).max(32768),
  color: z.enum(PROJECT_COLORS).optional(),
  createdAt: z.number().finite().nonnegative(), ungrouped: z.boolean().optional(),
  chatgpt: chatgptSchema.optional(),
  relatedFolders: z.array(z.string().min(1).max(32768)).max(MAX_RELATED_FOLDERS).optional(),
  ideWorkspace: z.object({ device: z.string().regex(/^\d+$/u), inode: z.string().regex(/^\d+$/u) }).strict().optional()
});
const catalogSchema = z.array(projectSchema).max(712);
let mutations: Promise<unknown> = Promise.resolve();
const samePath = (a: string, b: string) => nativePathIdentity(a) === nativePathIdentity(b);

export async function listProjects(): Promise<LocalProject[]> {
  const raw = await readDurable<unknown>('projects');
  if (raw === null) return [];
  const parsed = catalogSchema.safeParse(raw);
  if (!parsed.success || new Set(parsed.data.map(row => row.id)).size !== parsed.data.length) throw new Error('Project catalog is invalid');
  return parsed.data;
}
export async function getProject(id: string): Promise<LocalProject | null> {
  return (await listProjects()).find(project => project.id === id) ?? null;
}

/** Context can name an existing directory anywhere within an approved root. */
export async function resolveRelatedFolder(folder: string, roots: readonly Root[] = getConfig().roots): Promise<RelatedFolderChoice | null> {
  if (!path.isAbsolute(folder)) return null;
  for (const root of roots) {
    if (root.kind === 'file' || !isContained(root.path, folder)) continue;
    try {
      const resolved = await resolvePath(roots, toVirtualPath(root, root.path, folder));
      if (samePath(resolved.real, folder) && (await fs.stat(resolved.real)).isDirectory())
        return { path: resolved.real, virtual: resolved.virtual };
    } catch { /* An unavailable root cannot supply context. */ }
  }
  return null;
}

export async function relatedFolderChoices(id: string): Promise<{ project: LocalProject; choices: RelatedFolderChoice[] }> {
  const project = await getProject(id);
  if (!project || project.ungrouped) throw new Error('Project not found');
  const roots = getConfig().roots;
  const choices: RelatedFolderChoice[] = roots.filter(root => root.kind !== 'file' && !samePath(root.path, project.path))
    .map(root => ({ path: root.path, virtual: `/${root.name}` }));
  const selected = new Set<string>();
  for (const folder of project.relatedFolders ?? []) {
    if (samePath(folder, project.path)) continue;
    const index = choices.findIndex(choice => samePath(choice.path, folder));
    const choice = await resolveRelatedFolder(folder, roots) ?? { path: folder, virtual: null };
    if (index === -1) choices.push(choice); else choices[index] = choice;
    selected.add(choice.path);
  }
  return { project: { ...project, relatedFolders: [...selected] }, choices };
}

export function setRelatedFolders(projectId: string, folders: readonly string[]): Promise<LocalProject> {
  const operation = mutations.then(async () => {
    z.array(z.string().min(1).max(32768)).max(MAX_RELATED_FOLDERS).parse(folders);
    const projects = await listProjects();
    const project = projects.find(row => row.id === projectId && !row.ungrouped);
    if (!project) throw new Error('Project not found');
    const roots = getConfig().roots;
    const selected: string[] = [];
    for (const folder of folders) {
      const approved = await resolveRelatedFolder(folder, roots);
      const canonical = approved?.path ?? project.relatedFolders?.find(saved => saved === folder);
      if (!canonical) throw new Error('Choose a related folder from your approved folders');
      if (!samePath(canonical, project.path) && !selected.some(other => samePath(other, canonical))) selected.push(canonical);
    }
    if (JSON.stringify(project.relatedFolders ?? []) === JSON.stringify(selected)) return project;
    const updated = { ...project, relatedFolders: selected };
    await writeDurableNow('projects', projects.map(row => row.id === projectId ? updated : row));
    return updated;
  });
  mutations = operation.catch(() => undefined);
  return operation;
}

export async function relatedFolderContext(projectId: string | null | undefined): Promise<string | null> {
  if (!projectId) return null;
  const project = await getProject(projectId);
  if (!project?.relatedFolders?.length) return null;
  const roots = getConfig().roots;
  const visible = await Promise.all(project.relatedFolders.map(async folder => (await resolveRelatedFolder(folder, roots))?.virtual));
  const paths = visible.filter(Boolean);
  return paths.length ? `Related project folders for context: ${JSON.stringify(paths)}. Use the project's working folder. Current folder approvals govern access.` : null;
}
/** Folder picker callers approve roots separately; project selection cannot widen them. */
export function addProject(folderPath: string): Promise<LocalProject> {
  const operation = mutations.then(async () => {
    if (!path.isAbsolute(folderPath)) throw new Error('Choose an absolute local project folder');
    const resolved = await resolvePath(getConfig().roots, folderPath);
    if (!(await fs.stat(resolved.real)).isDirectory()) throw new Error('Choose a project folder');
    const projects = await listProjects();
    const existing = projects.find(project => !project.ideWorkspace && samePath(project.path, resolved.real));
    if (existing) {
      if (!existing.ungrouped) return existing;
      const { ungrouped: _, ...restored } = existing;
      await writeDurableNow('projects', projects.map(project => project.id === existing.id ? restored : project));
      return restored;
    }
    if (projects.filter(project => !project.ideWorkspace).length >= 200) throw new Error('Project catalog limit reached');
    // Only a project created here gets a native Gemini Project; an existing or restored one
    // above keeps exactly what it had.
    const project: LocalProject = { id: randomUUID(), name: (path.basename(resolved.real) || resolved.real).slice(0, 160), path: resolved.real, createdAt: Date.now() };
    await writeDurableNow('projects', [...projects, project]);
    return project;
  });
  mutations = operation.catch(() => undefined);
  return operation;
}

/** Presentation metadata only; changing it never revalidates or alters project workspace authority. */
export function setProjectColor(projectId: string, color: ProjectColor | null): Promise<LocalProject> {
  const operation = mutations.then(async () => {
    z.string().uuid().parse(projectId);
    const normalized = z.enum(PROJECT_COLORS).nullable().parse(color);
    const projects = await listProjects();
    const project = projects.find(row => row.id === projectId);
    if (!project) throw new Error('Project not found');
    if (project.color === (normalized ?? undefined)) return project;
    const { color: _, ...withoutColor } = project;
    const updated: LocalProject = normalized ? { ...withoutColor, color: normalized } : withoutColor;
    await writeDurableNow('projects', projects.map(row => row.id === projectId ? updated : row));
    return updated;
  });
  mutations = operation.catch(() => undefined);
  return operation;
}

/** Remove only the grouping. One catalog commit also covers unloaded sessions and
 * in-flight inputs without rewriting their durable workspace/receipt identities. */
export function removeProject(id: string): Promise<LocalProject> {
  const operation = mutations.then(async () => {
    z.string().uuid().parse(id);
    const projects = await listProjects();
    const project = projects.find(row => row.id === id);
    if (!project) throw new Error('Project not found');
    const removed = { ...project, ungrouped: true };
    if (!project.ungrouped) await writeDurableNow('projects', projects.map(row => row.id === id ? removed : row));
    return removed;
  });
  mutations = operation.catch(() => undefined);
  return operation;
}
export async function assignSessionProject(sessionId: string, projectId: string): Promise<void> {
  const project = await getProject(projectId);
  if (!project) throw new Error('Project not found');
  await resolveProject(project);
  await bindSessionProject(sessionId, project.id);
}

export function moveChatToProject(sessionId: string, projectId: string | null, expectedProjectId: string | null): Promise<{ from: string | null; moved: string[] }> {
  const operation = mutations.then(async () => {
    const session = await getSession(sessionId);
    if (!session || (session.projectId ?? null) !== expectedProjectId) throw new Error('The chat moved or is unavailable. Refresh before trying again.');
    if (session.origin?.kind === 'worker' || session.origin?.kind === 'helper') throw new Error('A sub-agent chat follows its main chat');
    if (projectId) {
      const project = await getProject(projectId);
      if (!project || project.ungrouped) throw new Error('Project not found');
      await resolveProject(project);
    }
    const { listInputs } = await import('./session/input.js');
    const queued = new Set((await listInputs()).filter(input => ['queued', 'browser', 'tool', 'decision'].includes(input.state)).map(input => input.sessionId));
    const validate = async (row: Readonly<SessionSummary>): Promise<void> => {
      if (row.activeTurnId || row.conversationId && inFlightToolCalls(row.conversationId) || queued.has(row.id))
        throw new Error('Wait for this chat and its sub-agents to finish before moving it.');
    };
    const children = new Map<string, SessionSummary[]>();
    for (const row of await indexedSessions()) {
      const parent = row.origin?.fromSessionId;
      if (!parent || (row.origin?.kind !== 'worker' && row.origin?.kind !== 'helper')) continue;
      const siblings = children.get(parent) ?? [];
      siblings.push(row); children.set(parent, siblings);
    }
    const family = [session];
    const seen = new Set([session.id]);
    for (const row of family) for (const child of children.get(row.id) ?? []) {
      if (seen.has(child.id)) continue;
      seen.add(child.id); family.push(child);
    }
    for (const row of family) await validate(row);
    const changed = family.filter(row => (row.projectId ?? null) !== projectId).reverse();
    // Save the main chat last. A failed write can be retried from the same
    // visible source, and descendants already moved need no second write.
    for (const row of changed) await moveSessionProject(row.id, projectId, row.projectId ?? null, validate);
    return { from: expectedProjectId, moved: changed.map(row => row.id) };
  });
  mutations = operation.catch(() => undefined);
  return operation;
}
type ProjectWorkspace = { virtual: string; real: string; ideRoot?: Root };
const IDE_ROOT = 'workspace';
async function readIdeDirectory(requested: string) {
  if (!path.isAbsolute(requested)) throw new Error('An absolute IDE workspace path is required');
  const real = await fs.realpath(requested);
  const state = sessionsRoot();
  // A project must not make OneCode's own authority files available to a provider.
  const profile = state && path.dirname(state);
  if (profile && (isContained(profile, real) || isContained(real, profile)))
    throw new Error('The IDE workspace overlaps the private OneCode profile');
  const stat = await fs.stat(real, { bigint: true });
  if (!stat.isDirectory()) throw new Error('The IDE workspace is not a directory');
  return { real, device: stat.dev.toString(), inode: stat.ino.toString() };
}

/** The authenticated ACP listener can register an exact cwd without adding a global root. */
export function registerIdeWorkspace(cwd: string): Promise<LocalProject> {
  const operation = mutations.then(async () => {
    const folder = await readIdeDirectory(cwd);
    const projects = await listProjects();
    const existing = projects.filter(project => samePath(project.path, folder.real));
    const matching = existing.find(project =>
      project.ideWorkspace?.device === folder.device && project.ideWorkspace.inode === folder.inode);
    if (matching) return matching;
    const desktop = existing.find(project => !project.ideWorkspace);
    if (desktop && await resolveRelatedFolder(folder.real)) return desktop;
    if (projects.filter(project => project.ideWorkspace).length >= 512) throw new Error('IDE workspace catalog limit reached');
    const project: LocalProject = { id: randomUUID(), name: (path.basename(folder.real) || folder.real).slice(0, 160),
      path: folder.real, createdAt: Date.now(), ungrouped: true,
      ideWorkspace: { device: folder.device, inode: folder.inode } };
    await writeDurableNow('projects', [...projects, project]);
    return project;
  });
  mutations = operation.catch(() => undefined);
  return operation;
}

export async function projectWorkspace(projectId: string): Promise<ProjectWorkspace> {
  const project = await getProject(projectId);
  if (!project) throw new Error('Project not found');
  return resolveProject(project);
}
async function resolveProject(project: LocalProject): Promise<ProjectWorkspace> {
  if (project.ideWorkspace) {
    const folder = await readIdeDirectory(project.path);
    if (!samePath(folder.real, project.path) || folder.device !== project.ideWorkspace.device ||
        folder.inode !== project.ideWorkspace.inode) throw new Error('The IDE workspace changed or is unavailable');
    return { virtual: '/' + IDE_ROOT, real: folder.real, ideRoot: { name: IDE_ROOT, path: folder.real } };
  }
  const resolved = await resolvePath(getConfig().roots, project.path);
  if (!samePath(resolved.real, project.path) || !(await fs.stat(resolved.real)).isDirectory()) throw new Error('Project folder changed or is unavailable');
  return { virtual: resolved.virtual, real: resolved.real };
}
/** Null means no project. A broken explicit binding is an error, never permission to guess cwd. */
export async function getSessionProject(sessionId: string): Promise<ProjectWorkspace | null> {
  const session = await getSession(sessionId);
  if (!session?.projectId) return null;
  const project = await getProject(session.projectId);
  if (!project) throw new Error('The session project is unavailable');
  return resolveProject(project);
}
/** The broker supplies an exact prime conversation; unrelated families are never consulted. */
export async function inheritSessionProject(sessionId: string, primeConversationId: string): Promise<void> {
  const prime = await findSessionByConversation(primeConversationId, { requireUnique: true });
  if (prime?.conversationId !== primeConversationId || !prime.projectId) return;
  await assignSessionProject(sessionId, prime.projectId);
}

/** A page may hold an unarmed claim this long before the request is offered to another. */
export const PROJECT_CREATE_CLAIM_MS = 60_000;
/** An armed creation whose id has not come back by then may or may not exist in Gemini. */
export const PROJECT_CREATE_ARMED_MS = 60_000;

const linkListeners = new Set<() => void>();
/** Hears every committed change of a project's native Gemini Project link. */
export function onProjectLinkChange(listener: () => void): () => void {
  linkListeners.add(listener);
  return () => linkListeners.delete(listener);
}

function updateChatgptLink(match: (link: ChatgptProjectLink, project: LocalProject) => boolean,
  next: (link: ChatgptProjectLink, now: number) => ChatgptProjectLink | null): Promise<LocalProject | null> {
  const operation = mutations.then(async () => {
    const projects = await listProjects();
    const project = projects.find(row => row.chatgpt && match(row.chatgpt, row));
    if (!project?.chatgpt) return null;
    const changed = next(project.chatgpt, Date.now());
    if (!changed) return null;
    const updated: LocalProject = { ...project, chatgpt: changed };
    await writeDurableNow('projects', projects.map(row => row.id === project.id ? updated : row));
    for (const listener of linkListeners) { try { listener(); } catch { /* presentation only */ } }
    return updated;
  });
  mutations = operation.catch(() => undefined);
  return operation;
}
const forRequest = (id: string) => (link: ChatgptProjectLink) => 'requestId' in link && link.requestId === id;
const claimLapsed = (link: ChatgptProjectLink, now: number) => link.state === 'claimed' && now - link.updatedAt >= PROJECT_CREATE_CLAIM_MS;

/**
 * Native Gemini Projects still to create, for the browser to pick up.
 *
 * An armed creation that outlived its window turns `uncertain` here, never back into a request:
 * its click may have created a Project whose id was lost, and only the person may ask again.
 */
export async function pendingProjectCreates(): Promise<Array<{ id: string; projectId: string; name: string; state: 'requested' | 'claimed' | 'creating' }>> {
  await expireArmedProjectCreates();
  // In-progress ones are listed too, so the browser keeps the tab doing them; only `requested`
  // (or a claim that lapsed) is offered to a page again.
  return (await listProjects()).flatMap(project => {
    const link = project.chatgpt;
    if (project.ungrouped || !link || !['requested', 'claimed', 'creating'].includes(link.state)) return [];
    const state = link.state === 'claimed' && claimLapsed(link, Date.now()) ? 'requested' : link.state as 'requested' | 'claimed' | 'creating';
    return [{ id: (link as { requestId: string }).requestId, projectId: project.id, name: project.name, state }];
  });
}

let armedSweep: NodeJS.Timeout | null = null;
/**
 * Turns an armed creation that outlived its window `uncertain`, and keeps a timer for the next one.
 *
 * The app owns this clock: waiting for the browser's next status pass left a creation armed by a
 * page the app quit under `creating` with nothing on screen (measured 2026-10-10).
 */
export async function expireArmedProjectCreates(): Promise<void> {
  const now = Date.now();
  let next = Infinity;
  for (const project of await listProjects()) {
    const link = project.chatgpt;
    if (link?.state !== 'creating') continue;
    if (now - link.updatedAt >= PROJECT_CREATE_ARMED_MS) {
      // Only the very arm this pass saw: a newer one has its own window.
      await updateChatgptLink(forRequest(link.requestId), (current, at) => current.state === 'creating' && current.updatedAt === link.updatedAt
        ? { state: 'uncertain', requestId: current.requestId, error: 'The provider did not show the new Project in time', updatedAt: at } : null);
    } else next = Math.min(next, link.updatedAt + PROJECT_CREATE_ARMED_MS);
  }
  if (armedSweep) clearTimeout(armedSweep);
  armedSweep = null;
  if (Number.isFinite(next)) {
    armedSweep = setTimeout(() => { armedSweep = null; void expireArmedProjectCreates().catch(() => undefined); }, Math.max(0, next - Date.now()) + 50);
    armedSweep.unref?.();
  }
}

/** One page takes the request before touching Gemini; nothing exists remotely yet. */
export async function claimProjectCreate(id: string, owner: string): Promise<boolean> {
  return !!await updateChatgptLink(forRequest(id), (link, now) =>
    link.state === 'requested' || (link.state === 'claimed' && (link.owner === owner || claimLapsed(link, now)))
      ? { state: 'claimed', requestId: id, owner, updatedAt: now } : null);
}

/** Written before the click that creates the Project: from here it may exist without our knowing its id. */
export async function armProjectCreate(id: string, owner: string): Promise<boolean> {
  const armed = !!await updateChatgptLink(forRequest(id), (link, now) =>
    link.state === 'claimed' && link.owner === owner && !claimLapsed(link, now)
      ? { state: 'creating', requestId: id, owner, updatedAt: now } : null);
  if (armed) await expireArmedProjectCreates();
  return armed;
}

/** The id Gemini showed on the new Project's own page, from the page that created it. */
export async function completeProjectCreate(id: string, owner: string, chatgptId: string): Promise<boolean> {
  if (!CHATGPT_PROJECT_ID.test(chatgptId)) return false;
  return !!await updateChatgptLink(forRequest(id), (link, now) =>
    link.state === 'creating' && link.owner === owner ? { state: 'linked', id: chatgptId, updatedAt: now } : null);
}

/** Before the click nothing was created and the request simply failed; after it, it is uncertain. */
export async function failProjectCreate(id: string, owner: string, error: string): Promise<boolean> {
  const why = error.slice(0, 500) || 'unknown error';
  return !!await updateChatgptLink(forRequest(id), (link, now) =>
    link.state === 'claimed' && link.owner === owner ? { state: 'failed', requestId: id, error: why, updatedAt: now }
      : link.state === 'creating' && link.owner === owner ? { state: 'uncertain', requestId: id, error: why, updatedAt: now } : null);
}

/** The person asks again after a failed or uncertain creation; uncertain may leave a second Project. */
export async function retryProjectCreate(projectId: string): Promise<LocalProject | null> {
  z.string().uuid().parse(projectId);
  return updateChatgptLink((_link, project) => project.id === projectId, (link, now) =>
    link.state === 'failed' || link.state === 'uncertain' ? { state: 'requested', requestId: randomUUID(), updatedAt: now } : null);
}

/**
 * Gemini no longer opens a linked Project: a new chat's tab for it landed on Gemini's home
 * (measured 2026-10-10: a deleted Project's page redirects there). The link becomes `failed`, so the
 * chat waiting for it says so and Retry creates a new Project; nothing is recreated on its own.
 */
export async function markProjectGone(projectId: string, chatgptId: string): Promise<boolean> {
  return !!await updateChatgptLink((link, project) => project.id === projectId && link.state === 'linked' && link.id === chatgptId,
    (_link, now) => ({ state: 'failed', requestId: randomUUID(), error: 'The provider no longer opens this Project', updatedAt: now }));
}
