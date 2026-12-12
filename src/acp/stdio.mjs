import { AcpAgent, RpcError } from './agent.mjs';
import { connectRuntime } from './runtime.mjs';

const MAX_LINE = 512 * 1024;
export function serveStdio(agent, input = process.stdin, output = process.stdout) {
  let buffer = Buffer.alloc(0), closed = false;
  const pending = new Map(), outgoing = new Map();
  let nextRequest = 0;
  const send = value => { if (!closed) output.write(JSON.stringify(value) + '\n'); };
  const error = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });
  const handle = async line => {
    let request;
    try { request = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line)); }
    catch { error(null, -32700, 'Invalid JSON'); return; }
    if (request?.jsonrpc === '2.0' && typeof request.method === 'undefined' && outgoing.has(request.id)) {
      outgoing.get(request.id)(request.result);
      return;
    }
    if (!request || request.jsonrpc !== '2.0' || typeof request.method !== 'string' ||
        (Object.hasOwn(request, 'id') && typeof request.id !== 'string' && !Number.isSafeInteger(request.id))) {
      error(null, -32600, 'Invalid request'); return;
    }
    const hasId = Object.hasOwn(request, 'id');
    if (!hasId && request.method === '$/cancel_request') {
      pending.get(request.params?.requestId)?.abort();
      return;
    }
    // Never execute a prompt without a response ID.
    if (!hasId && request.method !== 'session/cancel') return;
    if (hasId && pending.has(request.id)) { error(null, -32600, 'Request ID is already pending'); return; }
    const controller = new AbortController();
    if (hasId) pending.set(request.id, controller);
    let responded = false;
    const respond = result => {
      if (!hasId || responded) return;
      responded = true;
      pending.delete(request.id);
      send({ jsonrpc: '2.0', id: request.id, result });
    };
    try {
      const result = await agent.dispatch(request.method, request.params, { respond, signal: controller.signal });
      if (hasId && !responded) {
        respond(result);
        agent.afterResponse?.(request.method, request.params, result);
      }
    } catch (e) {
      if (hasId && !responded) {
        pending.delete(request.id);
        error(request.id, e instanceof RpcError ? e.code : -32603,
          e instanceof RpcError || e?.name === 'RuntimeError' ? e.message : 'OneCode runtime request failed');
      }
    }
  };
  function requestClient(method, params, signal) {
    if (closed || signal.aborted) return Promise.resolve(null);
    const id = 'onecode:' + ++nextRequest;
    return new Promise(resolve => {
      const finish = result => {
        outgoing.delete(id);
        signal.removeEventListener('abort', abort);
        clearTimeout(timer);
        resolve(result);
      };
      const abort = () => {
        send({ jsonrpc: '2.0', method: '$/cancel_request', params: { requestId: id } });
        finish(null);
      };
      const timer = setTimeout(abort, 75_000);
      signal.addEventListener('abort', abort, { once: true });
      outgoing.set(id, finish);
      send({ jsonrpc: '2.0', id, method, params });
    });
  }
  const close = () => {
    if (closed) return;
    closed = true;
    for (const finish of outgoing.values()) finish(null);
    agent.close();
  };
  input.on('data', chunk => {
    if (closed) return;
    for (let start = 0; start < chunk.length;) {
      const newline = chunk.indexOf(10, start);
      const end = newline === -1 ? chunk.length : newline;
      if (buffer.length + end - start > MAX_LINE) { error(null, -32600, 'ACP message too large'); close(); input.pause(); return; }
      buffer = Buffer.concat([buffer, chunk.subarray(start, end)]);
      if (newline === -1) break;
      const line = buffer; buffer = Buffer.alloc(0); start = newline + 1;
      void handle(line);
    }
  });
  input.on('end', close); input.on('error', close); output.on('error', close);
  return { send, close, requestClient };
}

export async function main() {
  try {
    const runtime = await connectRuntime(process.env.ONECODE_CONTROL_DIR, process.env.ONECODE_ACP_CLIENT);
    let transport;
    const agent = new AcpAgent(runtime, (method, params) => transport.send({ jsonrpc: '2.0', method, params }),
      { provider: process.env.ONECODE_ACP_PROVIDER || 'chatgpt',
        requestClient: (...args) => transport.requestClient(...args) });
    transport = serveStdio(agent);
  } catch {
    // No credentials, paths or endpoint metadata in startup diagnostics.
    process.stderr.write('OneCode ACP: start the preview Desktop build, enable Local control API and Allow actions, and check ONECODE_CONTROL_DIR and ONECODE_ACP_PROVIDER.\n');
    process.exitCode = 1;
  }
}
