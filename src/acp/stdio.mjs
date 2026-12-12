import { AcpAgent, RpcError } from './agent.mjs';
import { connectRuntime } from './runtime.mjs';

const MAX_LINE = 512 * 1024;
export function serveStdio(agent, input = process.stdin, output = process.stdout) {
  let buffer = Buffer.alloc(0), closed = false;
  const send = value => { if (!closed) output.write(JSON.stringify(value) + '\n'); };
  const error = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });
  const handle = async line => {
    let request;
    try { request = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line)); }
    catch { error(null, -32700, 'Invalid JSON'); return; }
    if (!request || request.jsonrpc !== '2.0' || typeof request.method !== 'string' ||
        (Object.hasOwn(request, 'id') && typeof request.id !== 'string' && !Number.isSafeInteger(request.id))) {
      error(null, -32600, 'Invalid request'); return;
    }
    const hasId = Object.hasOwn(request, 'id');
    // Only cancellation is a supported notification; never execute a prompt with no response ID.
    if (!hasId && request.method !== 'session/cancel') return;
    try {
      const result = await agent.dispatch(request.method, request.params);
      if (hasId) send({ jsonrpc: '2.0', id: request.id, result });
    } catch (e) {
      if (hasId) error(request.id, e instanceof RpcError ? e.code : -32000,
        e instanceof RpcError || e?.name === 'RuntimeError' ? e.message : 'OneCode runtime request failed');
    }
  };
  const close = () => { if (!closed) { closed = true; agent.close(); } };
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
  return { send, close };
}

export async function main() {
  try {
    const runtime = await connectRuntime(process.env.ONECODE_CONTROL_DIR);
    let transport;
    const agent = new AcpAgent(runtime, (method, params) => transport.send({ jsonrpc: '2.0', method, params }),
      { provider: process.env.ONECODE_ACP_PROVIDER || 'chatgpt' });
    transport = serveStdio(agent);
  } catch {
    // No credentials, paths or endpoint metadata in startup diagnostics.
    process.stderr.write('OneCode ACP: start the preview Desktop build, enable Local control API and Allow actions, and check ONECODE_CONTROL_DIR and ONECODE_ACP_PROVIDER.\n');
    process.exitCode = 1;
  }
}
