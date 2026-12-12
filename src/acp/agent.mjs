import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';

export class RpcError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const invalid = message => new RpcError(-32602, message);
const failed = message => new RpcError(-32000, message);
const providers = new Set(['chatgpt', 'gemini', 'claude', 'openrouter', 'ollama']);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const terminalOutcomes = new Set(['completed', 'failed', 'stopped', 'interrupted', 'stalled', 'unknown']);

// Connection-local ACP handles, not native provider identities.
export class AcpAgent {
  constructor(runtime, notify, { provider = 'chatgpt', version = '0.1.0-preview', pollMs = 1500,
    timeoutMs = 60 * 60 * 1000 } = {}) {
    if (!providers.has(provider)) throw new Error('Unsupported configured provider');
    this.runtime = runtime; this.notify = notify; this.provider = provider; this.version = version;
    this.pollMs = pollMs; this.timeoutMs = timeoutMs;
    this.initialized = false; this.sessions = new Map(); this.closed = false;
  }
  async dispatch(method, params = {}) {
    if (!params || typeof params !== 'object' || Array.isArray(params)) throw invalid('Invalid params');
    if (method === 'initialize') {
      if (this.initialized) throw failed('Already initialized');
      if (!Number.isSafeInteger(params.protocolVersion) || params.protocolVersion < 1) throw invalid('Invalid protocol version');
      this.initialized = true;
      return { protocolVersion: 1, agentInfo: { name: 'onecode', title: 'OneCode ACP Preview', version: this.version },
        agentCapabilities: { loadSession: false, promptCapabilities: { image: false, audio: false, embeddedContext: false },
          mcpCapabilities: { http: false, sse: false } }, authMethods: [] };
    }
    if (!this.initialized || this.closed) throw failed('ACP connection is not initialized');
    switch (method) {
      case 'session/new': return this.newSession(params);
      case 'session/prompt': return this.prompt(params);
      case 'session/cancel': this.cancel(params); return null;
      default: throw new RpcError(-32601, 'Method not supported by OneCode ACP Preview');
    }
  }
  async newSession({ cwd, mcpServers }) {
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || cwd.length > 32768) throw invalid('An absolute workspace directory is required');
    if (!Array.isArray(mcpServers)) throw invalid('mcpServers must be an array');
    if (mcpServers.length) throw invalid('IDE-supplied MCP servers are not supported; configure tools in OneCode');
    const projectId = await this.runtime.project(cwd);
    if (!uuid.test(projectId)) throw failed('Invalid project receipt');
    if (this.closed || this.sessions.size >= 32) throw failed('Connection closed or too many ACP sessions');
    const id = randomUUID();
    this.sessions.set(id, { id, cwd, projectId, runtimeId: null, active: null, blocked: false });
    return { sessionId: id };
  }
  session(id) {
    const session = this.sessions.get(id);
    if (!session) throw invalid('Unknown session on this ACP connection');
    return session;
  }
  cancel({ sessionId }) {
    const session = this.session(sessionId);
    if (session.active) session.active.cancelRequested = true;
  }
  close() { this.closed = true; }
  update(session, update) {
    if (!this.closed) this.notify('session/update', { sessionId: session.id, update });
  }
  async prompt({ sessionId, prompt }) {
    const session = this.session(sessionId);
    if (session.blocked) throw failed('Previous delivery is unresolved; review it in OneCode Desktop and open a new ACP session');
    if (session.active) throw failed('A prompt is already running in this session');
    if ([...this.sessions.values()].filter(s => s.active).length >= 2) throw failed('Too many active ACP prompts on this connection');
    if (!Array.isArray(prompt) || !prompt.length || prompt.some(p => p?.type !== 'text' || typeof p.text !== 'string'))
      throw invalid('Only text prompt content is supported in this preview');
    const text = prompt.map(p => p.text).join('\n').trim();
    if (!text || text.length > 64000) throw invalid('Prompt must contain 1 to 64000 characters');
    const task = { id: randomUUID(), cancelRequested: false, cancelAttempted: false, stopAttempted: false,
      turnId: null, dispatched: false };
    session.active = task;
    try {
      if (await this.runtime.project(session.cwd) !== session.projectId) throw failed('Workspace approval or project changed');
      if (session.runtimeId) {
        const detail = await this.runtime.session(session.runtimeId);
        if (detail?.session?.id !== session.runtimeId || detail.session.projectId !== session.projectId ||
            !detail.session.conversationId || detail.session.activeTurnId || !detail.live ||
            detail.live.activeTurnId || detail.live.stopPending || detail.live.blocked)
          throw failed('Desktop session changed or is busy');
      }
      if (task.cancelRequested) return { stopReason: 'cancelled' };
      if (this.closed) throw failed('ACP connection closed');
      const expectedId = session.runtimeId ?? task.id;
      task.dispatched = true;
      // Never replay an uncertain POST. Reconcile only its original durable input ID.
      try {
        const response = await this.runtime.send({ id: task.id, text, ...(session.runtimeId
          ? { sessionId: session.runtimeId } : { provider: this.provider, projectId: session.projectId }) });
        if (response?.input?.id !== task.id || response.input.sessionId !== expectedId)
          throw failed('Unexpected input receipt');
      } catch (error) {
        if (error?.definitive) { task.dispatched = false; throw error; }
      }
      return await this.follow(session, task, expectedId);
    } catch (error) {
      if (task.dispatched) session.blocked = true;
      throw error;
    } finally { session.active = null; }
  }
  async follow(session, task, expectedId) {
    let from = 0, terminal = null, stableEnd = null, seenReceipt = false;
    const answers = new Map(), tools = new Set();
    let answerChars = 0;
    const started = Date.now();
    while (!this.closed && Date.now() - started < this.timeoutMs) {
      let page;
      try { page = await this.runtime.input(task.id, from); }
      catch (error) {
        if ((error?.status === 404 && !seenReceipt && Date.now() - started < 30000) ||
            [429, 503].includes(error?.status)) { await delay(this.pollMs); continue; }
        throw error;
      }
      seenReceipt = true;
      const row = page?.input;
      if (row?.id !== task.id || row.sessionId !== expectedId ||
          (row.deliveredSessionId && row.deliveredSessionId !== expectedId))
        throw failed('Input ownership changed');
      if (row.delivery === 'not_sent') {
        if (task.cancelRequested && row.state === 'cancelled') return { stopReason: 'cancelled' };
        throw failed('OneCode did not deliver the prompt; review Desktop');
      }
      if (row.delivery === 'unconfirmed') throw failed('Delivery unconfirmed; inspect the original task in Desktop');
      if (row.delivery === 'sent') session.runtimeId = expectedId;
      if (page.turnId) {
        if (task.turnId && task.turnId !== page.turnId) throw failed('Turn ownership changed');
        task.turnId = page.turnId;
      }
      if (task.cancelRequested && row.delivery === 'pending' && !task.cancelAttempted) {
        task.cancelAttempted = true;
        try { await this.runtime.cancel(task.id); } catch { /* only the original receipt can prove cancellation */ }
      }
      if (task.cancelRequested && task.turnId && page.canStop === true && !task.stopAttempted) {
        task.stopAttempted = true;
        try { await this.runtime.stop(expectedId, task.turnId); } catch { /* never repeat an uncertain Stop */ }
      }
      if (!Array.isArray(page.events) || !Number.isSafeInteger(page.nextFrom) || page.nextFrom < from)
        throw failed('Invalid event cursor');
      for (const event of page.events.toSorted((a, b) => a.seq - b.seq)) {
        if (event.turnId !== task.turnId || !task.turnId) throw failed('Foreign turn event');
        if (event.unreadable) throw failed('OneCode could not read an owned event');
        if (event.kind === 'assistant_message' && event.messageId && event.message) {
          // ACP chunks are append-only; browser snapshots may revise old text.
          // Retain canonical revisions and emit once terminal evidence settles.
          answerChars += event.message.text.length - (answers.get(event.messageId)?.message.text.length ?? 0);
          if (answerChars > 4 * 1024 * 1024 || answers.size >= 4096 && !answers.has(event.messageId))
            throw failed('OneCode response exceeded the preview projection budget');
          answers.set(event.messageId, event);
        } else if (event.kind === 'tool_call' && event.tool?.callId && !tools.has(event.tool.callId)) {
          if (tools.size >= 4096) throw failed('OneCode tool projection budget exceeded');
          tools.add(event.tool.callId);
          const tool = event.tool;
          this.update(session, { sessionUpdate: 'tool_call', toolCallId: tool.callId,
            title: tool.summary?.title || tool.name || 'OneCode tool', kind: 'other',
            status: tool.outcome === 'ok' ? 'completed' : 'failed' });
        } else if (event.kind === 'turn_end') terminal = event;
      }
      const advanced = page.nextFrom > from;
      from = page.nextFrom;
      if (terminal && page.endOrigin === terminal.position && terminalOutcomes.has(terminal.outcome) && !advanced) {
        if (stableEnd === terminal.seq) {
          if (terminal.outcome !== 'completed' && terminal.outcome !== 'stopped')
            throw failed('OneCode turn did not complete normally; inspect Desktop');
          if ([...answers.values()].some(answer => answer.message.truncated))
            throw failed('OneCode response exceeded the preview projection limit');
          for (const answer of [...answers.values()].sort((a, b) => a.position - b.position)) {
            if (answer.message.text) this.update(session, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: answer.message.text } });
          }
          return { stopReason: terminal.outcome === 'stopped' ? 'cancelled' : 'end_turn' };
        }
        stableEnd = terminal.seq;
      } else stableEnd = null;
      if (!advanced) await delay(this.pollMs);
    }
    throw failed('Turn not confirmed complete; inspect the original task in Desktop');
  }
}
