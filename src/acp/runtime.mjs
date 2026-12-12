import { readFile } from 'node:fs/promises';
import path from 'node:path';

const knownErrors = new Map([
  ['workspace_unavailable', 'OneCode could not open the working folder sent by the IDE. Check that it exists and is accessible.'],
  ['workspace_not_approved', 'This OneCode version requires a registered workspace folder. Update OneCode to open IDE folders directly.'],
  ['workspace_project_required', 'This OneCode version requires a registered workspace folder. Update OneCode to open IDE folders directly.'],
  ['reference_not_approved', 'The referenced file or directory is outside the workspace or cannot be read.'],
  ['acp_disabled', 'Enable ACP in the OneCode profile connected to this IDE.'],
  ['actions_disabled', 'Enable Local control API and Allow actions in the OneCode profile connected to this IDE.'],
  ['session_recording_required', 'Enable session recording in the OneCode profile connected to this IDE.'],
  ['mcp_endpoint_not_authorized', 'Enable the matching connected HTTP server in OneCode Plugins.']
]);

export class RuntimeError extends Error {
  constructor(message, status, definitive = false) {
    super(message); this.name = 'RuntimeError'; this.status = status; this.definitive = definitive;
  }
}

// Developer preview uses the already opt-in trusted-local Control API.
// Credentials stay in this process, never in ACP messages or stdout.
export async function connectRuntime(directory, clientId = '') {
  if (clientId && !/^[0-9a-f-]{36}$/u.test(clientId)) throw new Error('Invalid OneCode ACP pairing');
  if (!directory || !path.isAbsolute(directory)) throw new Error('Set ONECODE_CONTROL_DIR to the absolute control-api directory of the running OneCode profile');
  const endpoint = JSON.parse(await readFile(path.join(directory, 'endpoint.json'), 'utf8'));
  const token = (await readFile(path.join(directory, clientId ? 'acp-client-' + clientId : 'acp-token'), 'utf8')).trim();
  if (endpoint.protocol !== 1 || !Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535 ||
      !Number.isInteger(endpoint.pid) || !/^[A-Za-z0-9_-]{43}$/.test(token))
    throw new Error('Invalid OneCode control endpoint');
  const base = 'http://127.0.0.1:' + endpoint.port;
  async function request(route, body) {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    if (payload !== undefined && Buffer.byteLength(payload) > 512 * 1024)
      throw new RuntimeError('OneCode request exceeds the local transfer limit', 413, true);
    let response;
    try {
      response = await fetch(base + route, { method: body === undefined ? 'GET' : 'POST',
        headers: { Authorization: 'Bearer ' + (clientId ? clientId + '.' : '') + token, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(payload === undefined ? {} : { body: payload }), redirect: 'error',
        signal: AbortSignal.timeout(body === undefined ? 15000 : 30000) });
    } catch { throw new RuntimeError('OneCode connection interrupted; delivery may be unresolved'); }
    if (!response.ok) {
      // Never classify timeout/internal errors as proof a mutation did not run.
      const definitive = [400, 401, 403, 404, 405, 413, 415].includes(response.status);
      const payload = await response.json().catch(() => null);
      const message = knownErrors.get(payload?.error) ?? 'OneCode rejected the request (HTTP ' + response.status + ')';
      throw new RuntimeError(message, response.status, definitive);
    }
    try { return await response.json(); }
    catch { throw new RuntimeError('Invalid OneCode response'); }
  }
  const health = await request('/v1/health');
  if (health.protocol !== 1 || health.pid !== endpoint.pid || !health.actions?.enabled ||
      !health.routes?.includes('/v1/acp/project') || !health.routes?.includes('/v1/acp/inputs/{id}') ||
      !health.routes?.includes('/v1/acp/sessions/{id}') || !health.routes?.includes('/v1/acp/catalog'))
    throw new Error('Start an ACP-preview OneCode build and enable Local control API and Allow actions');
  return {
    project: async cwd => (await request('/v1/acp/project?' + new URLSearchParams({ cwd }))).projectId,
    reference: (projectId, target, kind) => request('/v1/acp/reference?' + new URLSearchParams({ projectId, target, kind })),
    catalog: provider => request('/v1/acp/catalog?' + new URLSearchParams({ provider })),
    mcp: health.routes.includes('/v1/acp/mcp') ? endpoint => request('/v1/acp/mcp?' + new URLSearchParams({ endpoint })) : null,
    permission: (id, turnId, cardId, choice) => request('/v1/acp/sessions/' + encodeURIComponent(id) + '/permission',
      { turnId, cardId, choice }),
    sessions: (provider, projectId, cursor) => request('/v1/acp/sessions?' + new URLSearchParams({
      ...(provider ? { provider } : {}), ...(projectId ? { projectId } : {}), ...(cursor ? { cursor } : {}) })),
    session: id => request('/v1/acp/sessions/' + encodeURIComponent(id)),
    history: (id, inputId, before) => request('/v1/acp/sessions/' + encodeURIComponent(id) + '?' +
      new URLSearchParams({ inputId, ...(before === null ? {} : { before }) })),
    send: body => request('/v1/acp/inputs', body),
    input: (id, from) => request('/v1/acp/inputs/' + encodeURIComponent(id) + '?from=' + from),
    cancel: id => request('/v1/acp/inputs/' + encodeURIComponent(id) + '/cancel', {}),
    stop: (id, turnId) => request('/v1/acp/sessions/' + encodeURIComponent(id) + '/stop', { turnId })
  };
}
