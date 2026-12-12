import { z } from "zod";
import { approvalCardView } from "./approval-wait.js";
import { pluginManager } from "./plugins/manager.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { rawPromises as fs } from "./rawfs.js";
import { actionsAllowed } from "./control-actions.js";
import { RequestError, projectInput, projectReadableEvent, serveRead } from "./control-reads.js";
import { listProjects, resolveRelatedFolder, getProject } from "./projects.js";
import { nativePathIdentity, isContained, resolvePath } from "./sandbox.js";
import { listInputs, deliveryProof } from "./session/input.js";
import { readSessionEvents, readSession } from "./session/read-model.js";
import { redactSecretText } from "./redaction.js";
import { positionOf } from "../shared/chronology.js";
import { getConfig } from "./config.js";
import { inFlightToolCalls, runningAcpTools } from "./mcp/call-context.js";
import { readAsset } from "./session/store.js";
import { acpCancelledBeforeInsertion, acpInputOwner, acpOwner, acpOwners, requireAcpProject, settledAcpSession } from "./acp-sessions.js";
import { CHAT_PROVIDERS, chatProviderForStoredConversation } from "../shared/chat-provider.js";
import { getChatModels } from "./chat-models.js";
import { currentModelChoiceLabel, currentEffortChoiceLabel, nativeReasoningControl } from "../shared/chat-models.js";

// Trusted-local developer preview only. These are reads on the existing authenticated
// control listener, not a new execution or filesystem permission surface.
const INPUT = /^\/v1\/acp\/inputs\/([0-9a-f-]{36})$/;
const SESSION = /^\/v1\/acp\/sessions\/([0-9a-f-]{36})$/;
const PAGE = 32;
const MAX_TEXT = 256 * 1024;
let reading = 0;

// API runner snapshots grow within one answer id; retries allocate a new id.
// Keep the unfinished line and any potentially credential-bearing line private
// until canonical completion, so a token split across snapshots is not leaked.
function apiStreamingPrefix(text: string): string {
  const last = text.lastIndexOf("\n");
  if (last < 0) return "";
  const complete = text.slice(0, last + 1);
  const suspicious = /(?:-----|\bauthorization\b|\bbearer\b|\bsk-|\bgh[pousr]_|github_pat_|\bxox[abposr]-|\b(?:AKIA|ASIA)|\bAIza|\b[sr]k_(?:live|test)_|\bey[A-Za-z0-9_-]|:\/\/|\/mcp\/)/i;
  let end = 0;
  for (const line of complete.split("\n").slice(0, -1)) {
    if (suspicious.test(line) || redactSecretText(line) !== line) break;
    end += line.length + 1;
  }
  return complete.slice(0, end);
}

// Resolve against current approved roots AND the registered project's context.
// A client-supplied link or directory is never itself a new folder permission.
async function scopedPath(projectId: string, target: string, directory = false) {
  const project = await getProject(projectId);
  if (!project || !await resolveRelatedFolder(project.path)) throw new RequestError(403, "workspace_not_approved");
  const config = getConfig();
  try {
    if (!config.capabilities.read) throw new Error("read disabled");
    const resolved = await resolvePath(config.roots, target);
    const folders = [project.path, ...(project.relatedFolders ?? [])];
    if (!folders.some(folder => isContained(folder, resolved.real))) throw new Error("outside project");
    if (directory ? !(await fs.stat(resolved.real)).isDirectory() : !(await fs.stat(resolved.real)).isFile())
      throw new Error("wrong target kind");
    if (!actionsAllowed() || getConfig().controlApi.acpEnabled !== true || !getConfig().capabilities.read)
      throw new Error("disabled");
    return resolved;
  } catch { throw new RequestError(403, "reference_not_approved"); }
}

async function reference(params: URLSearchParams) {
  const fields = [...params];
  if (fields.length !== 3 || ["projectId", "target", "kind"].some(key => params.getAll(key).length !== 1))
    throw new RequestError(400, "invalid_query");
  const projectId = params.get("projectId")!, target = params.get("target")!, kind = params.get("kind");
  if (!z.string().uuid().safeParse(projectId).success || target.length > 4096 ||
      (kind !== "file" && kind !== "directory")) throw new RequestError(400, "invalid_reference");
  let native: string;
  try {
    if (kind === "directory") native = target;
    else {
      const url = new URL(target);
      if (url.protocol !== "file:" || url.host && url.host !== "localhost" || url.search || url.hash)
        throw new Error("not a local file");
      native = fileURLToPath(url);
    }
    if (!path.isAbsolute(native)) throw new Error("not absolute");
  } catch { throw new RequestError(400, "invalid_reference"); }
  const resolved = await scopedPath(projectId, native, kind === "directory");
  return { virtual: resolved.virtual };
}

function catalog(params: URLSearchParams) {
  const provider = z.enum(CHAT_PROVIDERS).safeParse(query(params, "provider"));
  if (!provider.success) throw new RequestError(400, "invalid_provider");
  const models = getChatModels(provider.data);
  return {
    state: models.state, defaultModelLabel: currentModelChoiceLabel(provider.data),
    defaultEffortLabel: currentEffortChoiceLabel(provider.data),
    models: models.state !== "ready" ? [] : models.models.slice(0, 1000).map(model => ({
      id: model.id, name: redactSecretText(model.label),
      efforts: nativeReasoningControl(model, provider.data) ? model.efforts.map(id => ({
        id, name: redactSecretText(model.effortLabels?.[id] ?? id)
      })) : []
    })).filter(model => model.id.length <= 200 && redactSecretText(model.id) === model.id)
  };
}

async function sessionList(params: URLSearchParams, clientId?: string) {
  const keys = [...params.keys()];
  if (keys.some(key => !["provider", "projectId", "cursor"].includes(key) || params.getAll(key).length !== 1))
    throw new RequestError(400, "invalid_query");
  const provider = z.enum(CHAT_PROVIDERS).nullable().safeParse(params.get("provider"));
  const projectId = params.get("projectId");
  const cursor = params.get("cursor");
  if (!provider.success || projectId !== null && !z.string().uuid().safeParse(projectId).success ||
      cursor !== null && !/^\d{1,16}\.[0-9a-f-]{36}$/.test(cursor)) throw new RequestError(400, "invalid_query");
  const rows = (await acpOwners()).filter(row => row.clientId === clientId && (!provider.data || row.provider === provider.data) &&
    (!projectId || row.projectId === projectId)).sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id));
  const sessions = [];
  let nextCursor: string | undefined;
  const boundary = cursor?.split(".");
  for (const row of rows) {
    if (boundary && (row.updatedAt > Number(boundary[0]) ||
        row.updatedAt === Number(boundary[0]) && row.id.localeCompare(boundary[1]!) >= 0)) continue;
    try {
      const project = await requireAcpProject(row.projectId);
      const summary = await settledAcpSession(row);
      if (sessions.length === 20) { nextCursor = sessions[19]!.cursor; break; }
      sessions.push({ sessionId: row.id, cwd: project.path, title: redactSecretText(summary.title).slice(0, 200),
        updatedAt: new Date(row.updatedAt).toISOString(), cursor: row.updatedAt + "." + row.id });
    } catch { /* Unavailable and unresolved sessions are not safe to resume. */ }
  }
  return { sessions: sessions.map(({ cursor: _cursor, ...session }) => session), ...(nextCursor ? { nextCursor } : {}) };
}

function query(params: URLSearchParams, key: string): string {
  const values = [...params];
  if (values.length !== 1 || values[0]?.[0] !== key) throw new RequestError(400, "invalid_query");
  return values[0][1];
}

export async function serveAcpRead(route: string, params: URLSearchParams, scoped = false, clientId?: string): Promise<unknown | undefined> {
  const match = INPUT.exec(route);
  const sessionMatch = SESSION.exec(route);
  if (!["/v1/acp/project", "/v1/acp/reference", "/v1/acp/catalog", "/v1/acp/sessions", "/v1/acp/mcp"].includes(route) && !match && !sessionMatch) return undefined;
  if (!actionsAllowed()) throw new RequestError(403, "actions_disabled");
  if (getConfig().controlApi.acpEnabled !== true) throw new RequestError(403, "acp_disabled");
  if (!getConfig().sessions.record) throw new RequestError(409, "session_recording_required");
  if (route === "/v1/acp/reference") return reference(params);
  if (route === "/v1/acp/mcp") {
    const endpoint = query(params, "endpoint");
    if (endpoint.length > 2048) throw new RequestError(400, "invalid_mcp_endpoint");
    const approved = pluginManager.snapshot().plugins.filter(plugin =>
      plugin.enabled && plugin.status === "ready" && plugin.source.kind === "remote" && plugin.source.url === endpoint);
    if (approved.length !== 1) throw new RequestError(403, "mcp_endpoint_not_authorized");
    return { name: redactSecretText(approved[0]!.name) };
  }
  if (route === "/v1/acp/catalog") return catalog(params);
  if (route === "/v1/acp/sessions") return sessionList(params, clientId);
  if (sessionMatch) {
    if (!z.string().uuid().safeParse(sessionMatch[1]).success) throw new RequestError(400, "invalid_query");
    const history = params.get("inputId");
    const before = params.get("before");
    const keys = [...params.keys()];
    if (keys.some(key => !["inputId", "before"].includes(key) || params.getAll(key).length !== 1) ||
        keys.length && !z.string().uuid().safeParse(history).success ||
        before !== null && (!/^\d{1,16}$/u.test(before) || !Number.isSafeInteger(Number(before)) || Number(before) < 1))
      throw new RequestError(400, "invalid_query");
    const owner = await acpOwner(sessionMatch[1]!, clientId);
    const summary = await settledAcpSession(owner);
    if (history !== null && history !== owner.lastInputId) throw new RequestError(409, "acp_session_changed");
    let detail: unknown;
    if (history !== null) {
      const page = await readSessionEvents(owner.id, { before: before === null ? undefined : Number(before),
        limit: PAGE, byResidence: false, kinds: ["user_message", "assistant_message", "tool_call"] });
      if (!page || page.summary.conversationId !== summary.conversationId) throw new RequestError(409, "acp_session_changed");
      detail = { events: page.events.map(event => projectReadableEvent(event, true)), nextBefore: page.nextBefore };
    } else {
      const session = await serveRead("/v1/sessions/" + owner.id, new URLSearchParams({ live: "1" }));
      detail = { ...session as object, lastInputId: owner.lastInputId };
    }
    const currentOwner = await acpOwner(owner.id, clientId);
    const after = await settledAcpSession(currentOwner);
    if (currentOwner.lastInputId !== owner.lastInputId || after.conversationId !== summary.conversationId)
      throw new RequestError(409, "acp_session_changed");
    return detail;
  }
  if (route === "/v1/acp/project") {
    const cwd = query(params, "cwd");
    if (!cwd || cwd.length > 32768) throw new RequestError(400, "invalid_query");
    // An IDE cwd cannot add a root or create a project. Require an exact approved project.
    const resolved = await resolveRelatedFolder(cwd);
    if (!resolved) throw new RequestError(403, "workspace_not_approved");
    const projects = (await listProjects()).filter(p => nativePathIdentity(p.path) === nativePathIdentity(resolved.path));
    if (projects.length !== 1) throw new RequestError(409, "workspace_project_required");
    return { projectId: projects[0]!.id };
  }
  if (!z.string().uuid().safeParse(match![1]).success) throw new RequestError(400, "invalid_input_id");
  const owner = scoped ? await acpInputOwner(match![1]!, clientId) : null;
  const cursor = query(params, "from");
  if (!/^\d{1,8}$/.test(cursor) || Number(cursor) > 10_000_000) throw new RequestError(400, "invalid_query");
  const from = Number(cursor);
  if (reading >= 2) throw new RequestError(503, "busy");
  reading++;
  try {
    const row = (await listInputs()).find(i => i.id === match![1] && i.purpose !== "decision");
    if (!row) throw new RequestError(404, "input_not_found");
    if (owner && (row.sessionId !== owner.id || row.deliveredSessionId && row.deliveredSessionId !== owner.id))
      throw new RequestError(409, "acp_session_changed");
    const input = projectInput(row);
    const cancelledBeforeInsertion = owner && acpCancelledBeforeInsertion(row);
    const empty = { input, turnId: null, canStop: false, endOrigin: null, events: [], nextFrom: from,
      canCancel: row.state === "queued" || row.state === "browser" &&
        (deliveryProof(row) === "pending" || owner?.provider === "ollama" || owner?.provider === "openrouter"),
      cancelledBeforeInsertion: Boolean(cancelledBeforeInsertion),
      reusableAfterCancel: Boolean(cancelledBeforeInsertion && (owner.previousInputId || row.conversationId)) };
    const sessionId = row.deliveredSessionId ?? row.sessionId;
    if (deliveryProof(row) !== "sent" || !sessionId || !row.messageId || !row.historyAnchored || !row.historySeq) return empty;
    const session = await readSession(sessionId);
    if (!session || session.conversationId !== row.conversationId) throw new RequestError(409, "session_changed");
    if (owner && session.projectId !== owner.projectId) throw new RequestError(409, "acp_session_changed");
    if (session.origin?.kind === "worker" || session.origin?.kind === "helper") throw new RequestError(409, "session_not_controllable");
    const turns = Object.entries(session.timelineTurns ?? {}).filter(([, t]) => t.questionId === row.messageId);
    if (turns.length > 1) throw new RequestError(409, "turn_ownership_ambiguous");
    if (!turns.length) return empty;
    const [turnId, turn] = turns[0]!;
    if (turn.origin < row.historySeq) throw new RequestError(409, "turn_ownership_ambiguous");
    const page = await readSessionEvents(sessionId, { from: Math.max(from, row.historySeq), limit: PAGE });
    if (!page || page.summary.conversationId !== row.conversationId) throw new RequestError(409, "session_changed");
    const after = await readSession(sessionId);
    if (!after || after.conversationId !== row.conversationId) throw new RequestError(409, "session_changed");
    const current = after.timelineTurns?.[turnId];
    if (!current || current.questionId !== row.messageId || current.origin !== turn.origin ||
        Object.values(after.timelineTurns ?? {}).filter(t => t.questionId === row.messageId).length !== 1)
      throw new RequestError(409, "turn_ownership_ambiguous");
    let diffBudget = 96 * 1024;
    const events = [];
    const provider = chatProviderForStoredConversation(after.conversationId);
    const api = provider === "openrouter" || provider === "ollama";
    for (const e of page.events.filter(e => e.turnId === turnId && positionOf(e) >= turn.origin)) {
      const projected = projectReadableEvent(e);
      if (e.kind === "assistant_message" && !projected.unreadable) {
        const full = redactSecretText(e.message.text);
        let end = Math.min(full.length, MAX_TEXT);
        if (end < full.length && /[\uD800-\uDBFF]/.test(full[end - 1]!)) end--;
        const truncated = e.message.truncated || end < full.length;
        const appendOnly = api && e.source === "app" && !truncated;
        events.push({ ...projected, message: { text: full.slice(0, end), chars: e.message.chars, truncated },
          ...(!truncated ? { streamText: apiStreamingPrefix(e.message.text) } : {}),
          ...(appendOnly ? { acpAppendOnly: true } : {}) });
      } else if (e.kind === "tool_call" && projected.tool && !projected.unreadable && after.projectId) {
        const locations: string[] = [];
        const diffs: Array<{ path: string; oldText: string; newText: string }> = [];
        for (const change of (e.call.changes ?? []).slice(0, 8)) {
          try {
            // Historical paths may be gone (e.g. deleted files); omit uncertain
            // locations instead of exposing an unapproved or invented native path.
            const resolved = await scopedPath(after.projectId, change.path);
            if (redactSecretText(resolved.real) !== resolved.real) continue;
            locations.push(resolved.real);
            if (!change.reviewAssetId || diffBudget <= 0) continue;
            const data = await readAsset(sessionId, change.reviewAssetId, Math.min(diffBudget, 64 * 1024));
            if (!data) continue;
            const parsed = JSON.parse(data.toString("utf8")) as { before?: unknown; after?: unknown };
            if (typeof parsed.before !== "string" || typeof parsed.after !== "string") continue;
            // Redacted diff bodies would misrepresent the edit; omit those diffs.
            if (redactSecretText(parsed.before) !== parsed.before || redactSecretText(parsed.after) !== parsed.after) continue;
            diffBudget -= data.length;
            diffs.push({ path: resolved.real, oldText: parsed.before, newText: parsed.after });
          } catch { /* Missing, unapproved or oversized historical evidence is optional. */ }
        }
        events.push({ ...projected, tool: { ...projected.tool, locations, diffs } });
      } else {
        events.push(projected);
      }
    }
    const latest = await readSession(sessionId);
    const latestTurn = latest?.timelineTurns?.[turnId];
    if (!latest || latest.conversationId !== row.conversationId || latest.projectId !== after.projectId ||
        !latestTurn || latestTurn.questionId !== row.messageId || latestTurn.origin !== turn.origin ||
        Object.values(latest.timelineTurns ?? {}).filter(t => t.questionId === row.messageId).length !== 1)
      throw new RequestError(409, "session_changed");
    if (owner) await acpInputOwner(match![1]!, clientId);
    if (!actionsAllowed() || getConfig().controlApi.acpEnabled !== true) throw new RequestError(403, "acp_disabled");
    if (!getConfig().sessions.record) throw new RequestError(409, "session_recording_required");
    // A recorded end while tool receipts are still landing is not enough to release a prompt.
    const canStop = latest.activeTurnId === turnId && latestTurn.endOrigin === undefined;
    const settled = latest.activeTurnId !== turnId && !!row.conversationId && inFlightToolCalls(row.conversationId) === 0;
    const card = canStop && provider === "gemini" && row.conversationId ? approvalCardView(row.conversationId) : null;
    const permission = card && !card.answer ? { id: card.id, allow: card.allow, lines: card.lines.map(redactSecretText) } : null;
    const runningTools = latest.activeTurnId === turnId && row.conversationId ?
      runningAcpTools(row.conversationId, sessionId, turnId).map(tool => ({ ...tool, title: redactSecretText(tool.title).slice(0, 240) })) : [];
    return { input, turnId, canStop, endOrigin: settled ? latestTurn.endOrigin ?? null : null, events, runningTools, permission, nextFrom: page.nextFrom };
  } finally { reading--; }
}
