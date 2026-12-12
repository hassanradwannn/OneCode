import { readFile } from 'node:fs/promises';
import path from 'node:path';

export class RuntimeError extends Error {
  constructor(message, status, definitive = false) {
    super(message); this.name = 'RuntimeError'; this.status = status; this.definitive = definitive;
  }
}

// Developer preview uses the already opt-in trusted-local Control API.
// Credentials stay in this process, never in ACP messages or stdout.
export async function connectRuntime(directory) {
  if (!directory || !path.isAbsolute(directory)) throw new Error('Set ONECODE_CONTROL_DIR to the absolute control-api directory of the running OneCode profile');
  const endpoint = JSON.parse(await readFile(path.join(directory, 'endpoint.json'), 'utf8'));
  const token = (await readFile(path.join(directory, 'acp-token'), 'utf8')).trim();
  if (endpoint.protocol !== 1 || !Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535 ||
      !Number.isInteger(endpoint.pid) || !/^[A-Za-z0-9_-]{43}$/.test(token))
    throw new Error('Invalid OneCode control endpoint');
  const base = 'http://127.0.0.1:' + endpoint.port;
  async function request(route, body) {
    let response;
    try {
      response = await fetch(base + route, { method: body === undefined ? 'GET' : 'POST',
        headers: { Authorization: 'Bearer ' + token, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: 'error',
        signal: AbortSignal.timeout(body === undefined ? 15000 : 30000) });
    } catch { throw new RuntimeError('OneCode connection interrupted; delivery may be unresolved'); }
    if (!response.ok) {
      // Never classify timeout/internal errors as proof a mutation did not run.
      const definitive = [400, 401, 403, 404, 405, 413, 415].includes(response.status);
      throw new RuntimeError('OneCode rejected the request (HTTP ' + response.status + ')', response.status, definitive);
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
    sessions: (provider, projectId, cursor) => request('/v1/acp/sessions?' + new URLSearchParams({
      provider, ...(projectId ? { projectId } : {}), ...(cursor ? { cursor } : {}) })),
    session: id => request('/v1/acp/sessions/' + encodeURIComponent(id)),
    send: body => request('/v1/acp/inputs', body),
    input: (id, from) => request('/v1/acp/inputs/' + encodeURIComponent(id) + '?from=' + from),
    cancel: id => request('/v1/acp/inputs/' + encodeURIComponent(id) + '/cancel', {}),
    stop: (id, turnId) => request('/v1/acp/sessions/' + encodeURIComponent(id) + '/stop', { turnId })
  };
}
