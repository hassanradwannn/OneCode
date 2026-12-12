import { z } from "zod";
import { actionsAllowed } from "./control-actions.js";
import { RequestError, projectInput, projectReadableEvent } from "./control-reads.js";
import { listProjects, resolveRelatedFolder } from "./projects.js";
import { nativePathIdentity } from "./sandbox.js";
import { listInputs, deliveryProof } from "./session/input.js";
import { readSessionEvents, readSession } from "./session/read-model.js";
import { redactSecretText } from "./redaction.js";
import { positionOf } from "../shared/chronology.js";
import { getConfig } from "./config.js";
import { inFlightToolCalls } from "./mcp/call-context.js";

// Trusted-local developer preview only. These are reads on the existing authenticated
// control listener, not a new execution or filesystem permission surface.
const INPUT = /^\/v1\/acp\/inputs\/([0-9a-f-]{36})$/;
const PAGE = 32;
const MAX_TEXT = 256 * 1024;
let reading = 0;

function query(params: URLSearchParams, key: string): string {
  const values = [...params];
  if (values.length !== 1 || values[0]?.[0] !== key) throw new RequestError(400, "invalid_query");
  return values[0][1];
}

export async function serveAcpRead(route: string, params: URLSearchParams): Promise<unknown | undefined> {
  const match = INPUT.exec(route);
  if (route !== "/v1/acp/project" && !match) return undefined;
  if (!actionsAllowed()) throw new RequestError(403, "actions_disabled");
  if (getConfig().controlApi.acpEnabled !== true) throw new RequestError(403, "acp_disabled");
  if (!getConfig().sessions.record) throw new RequestError(409, "session_recording_required");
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
  const cursor = query(params, "from");
  if (!/^\d{1,8}$/.test(cursor) || Number(cursor) > 10_000_000) throw new RequestError(400, "invalid_query");
  const from = Number(cursor);
  if (reading >= 2) throw new RequestError(503, "busy");
  reading++;
  try {
    const row = (await listInputs()).find(i => i.id === match![1] && i.purpose !== "decision");
    if (!row) throw new RequestError(404, "input_not_found");
    const input = projectInput(row);
    const empty = { input, turnId: null, canStop: false, endOrigin: null, events: [], nextFrom: from };
    const sessionId = row.deliveredSessionId ?? row.sessionId;
    if (deliveryProof(row) !== "sent" || !sessionId || !row.messageId || !row.historyAnchored || !row.historySeq) return empty;
    const session = await readSession(sessionId);
    if (!session || session.conversationId !== row.conversationId) throw new RequestError(409, "session_changed");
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
    const events = page.events.filter(e => e.turnId === turnId && positionOf(e) >= turn.origin).map(e => {
      const projected = projectReadableEvent(e);
      if (e.kind === "assistant_message" && !projected.unreadable) {
        const full = redactSecretText(e.message.text);
        let end = Math.min(full.length, MAX_TEXT);
        if (end < full.length && /[\uD800-\uDBFF]/.test(full[end - 1]!)) end--;
        return { ...projected, message: { text: full.slice(0, end), chars: e.message.chars, truncated: e.message.truncated || end < full.length } };
      }
      return projected;
    });
    if (!actionsAllowed() || getConfig().controlApi.acpEnabled !== true) throw new RequestError(403, "acp_disabled");
    // A recorded end while tool receipts are still landing is not enough to release a prompt.
    const canStop = after.activeTurnId === turnId && current.endOrigin === undefined;
    const settled = after.activeTurnId !== turnId && !!row.conversationId && inFlightToolCalls(row.conversationId) === 0;
    return { input, turnId, canStop, endOrigin: settled ? current.endOrigin ?? null : null, events, nextFrom: page.nextFrom };
  } finally { reading--; }
}
