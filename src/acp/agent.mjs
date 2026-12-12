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
const toolKinds = new Map([['read', 'read'], ['search', 'search'], ['edit', 'edit'], ['create', 'edit'],
  ['delete', 'delete'], ['move', 'move'], ['run', 'execute'], ['process', 'execute'], ['browse', 'fetch']]);
const planStatuses = new Set(['pending', 'in_progress', 'completed']);
const CURRENT = '__onecode_current__';
function configOptions(session) {
  const catalog = session.catalog;
  if (!catalog?.models?.length) return [];
  const models = catalog.models;
  const model = models.find(m => m.id === session.model);
  const options = [{ id: 'model', name: 'Model', type: 'select', category: 'model',
    currentValue: model ? 'model:' + model.id : CURRENT,
    options: [{ value: CURRENT, name: catalog.defaultModelLabel || 'Current model' },
      ...models.map(m => ({ value: 'model:' + m.id, name: m.name }))] }];
  if (model?.efforts?.length) options.push({ id: 'reasoning', name: 'Reasoning effort', type: 'select',
    category: 'thought_level', currentValue: session.reasoningEffort ?? CURRENT,
    options: [{ value: CURRENT, name: catalog.defaultEffortLabel || 'Current effort' },
      ...model.efforts.map(e => ({ value: e.id, name: e.name }))] });
  return options;
}

// Only recorded, redacted data crosses the ACP boundary. A completed receipt is
// not evidence that we observed its start, so never invent an in-progress card.
function toolUpdate(tool) {
  const content = [];
  if (tool.result?.text) content.push({ type: 'content', content: { type: 'text',
    text: tool.result.text + (tool.result.truncated ? '\n[OneCode output truncated]' : '') } });
  for (const diff of tool.diffs ?? []) content.push({ type: 'diff', path: diff.path,
    oldText: diff.oldText, newText: diff.newText });
  return { title: tool.summary?.title || tool.name || 'OneCode tool',
    kind: toolKinds.get(tool.summary?.kind) ?? 'other',
    status: tool.outcome === 'ok' ? 'completed' : 'failed',
    ...(tool.args?.text ? { rawInput: { text: tool.args.text, truncated: !!tool.args.truncated } } : {}),
    ...(content.length ? { content } : {}),
    ...(tool.locations?.length ? { locations: tool.locations.map(path => ({ path })) } : {}) };
}

function recordedPlan(tool) {
  if (tool.name !== 'update_plan' || tool.outcome !== 'ok' || tool.args?.truncated) return null;
  try {
    const plan = JSON.parse(tool.args.text).plan;
    if (!Array.isArray(plan) || plan.length > 12 || plan.some(p => !p || typeof p.step !== 'string' ||
      !p.step.trim() || p.step.length > 160 || !planStatuses.has(p.status))) return null;
    return plan.map(p => ({ content: p.step, priority: 'medium', status: p.status === 'in_progress' ? 'in_progress' : p.status }));
  } catch { return null; }
}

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
          mcpCapabilities: { http: false, sse: false, stdio: false },
          sessionCapabilities: { close: {}, resume: {}, list: {} } }, authMethods: [] };
    }
    if (!this.initialized || this.closed) throw failed('ACP connection is not initialized');
    switch (method) {
      case 'session/new': return this.newSession(params);
      case 'session/resume': return this.resumeSession(params);
      case 'session/list': return this.listSessions(params);
      case 'session/set_config_option': return this.setConfig(params);
      case 'session/prompt': return this.prompt(params);
      case 'session/cancel': this.cancel(params); return null;
      case 'session/close': return this.closeSession(params);
      default: throw new RpcError(-32601, 'Method not supported by OneCode ACP Preview');
    }
  }
  async workspace({ cwd, mcpServers, additionalDirectories = [], systemPrompt }) {
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || cwd.length > 32768) throw invalid('An absolute workspace directory is required');
    if (!Array.isArray(mcpServers)) throw invalid('mcpServers must be an array');
    if (mcpServers.length) throw invalid('IDE-supplied MCP servers are not supported; configure tools in OneCode');
    if (systemPrompt != null) throw invalid('Custom system prompts are not supported');
    const projectId = await this.runtime.project(cwd);
    if (!uuid.test(projectId)) throw failed('Invalid project receipt');
    if (!Array.isArray(additionalDirectories) || additionalDirectories.length > 20 ||
        additionalDirectories.some(dir => typeof dir !== 'string' || !path.isAbsolute(dir)))
      throw invalid('Invalid additional workspace directories');
    for (const dir of additionalDirectories) {
      if (!this.runtime.reference) throw invalid('Additional directories require an updated OneCode runtime');
      await this.runtime.reference(projectId, dir, 'directory');
    }
    return projectId;
  }
  async newSession(params) {
    const projectId = await this.workspace(params);
    if (this.closed || this.sessions.size >= 32) throw failed('Connection closed or too many ACP sessions');
    const id = randomUUID();
    const session = { id, cwd: params.cwd, projectId, runtimeId: null, active: null, blocked: false,
      catalog: this.runtime.catalog ? await this.runtime.catalog(this.provider) : null, model: null, reasoningEffort: null };
    this.sessions.set(id, session);
    return { sessionId: id, configOptions: configOptions(session) };
  }
  async resumeSession(params) {
    const id = params.sessionId;
    if (typeof id !== 'string' || !uuid.test(id) || this.sessions.has(id)) throw invalid('Invalid or already open ACP session');
    const projectId = await this.workspace(params);
    const detail = await this.runtime.session(id);
    if (detail?.session?.id !== id || detail.session.projectId !== projectId || detail.session.provider !== this.provider ||
      !detail.session.conversationId || detail.session.activeTurnId || !detail.live ||
      detail.live.activeTurnId || detail.live.stopPending || detail.live.blocked)
      throw failed('Saved OneCode session is unavailable, busy, or belongs to another project/provider');
    const session = { id, cwd: params.cwd, projectId, runtimeId: id, active: null, blocked: false,
      catalog: this.runtime.catalog ? await this.runtime.catalog(this.provider) : null, model: null, reasoningEffort: null };
    if (this.closed || this.sessions.size >= 32 || this.sessions.has(id)) throw failed('Connection closed or too many ACP sessions');
    this.sessions.set(id, session);
    return { configOptions: configOptions(session) };
  }
  async listSessions({ cwd, cursor }) {
    if (!this.runtime.sessions) throw failed('Session listing requires an updated OneCode runtime');
    if (cwd !== undefined && (typeof cwd !== 'string' || !path.isAbsolute(cwd))) throw invalid('Invalid workspace directory');
    if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length > 128)) throw invalid('Invalid session cursor');
    const projectId = cwd === undefined ? undefined : await this.runtime.project(cwd);
    if (projectId !== undefined && !uuid.test(projectId)) throw failed('Invalid project receipt');
    return this.runtime.sessions(this.provider, projectId, cursor);
  }
  async setConfig({ sessionId, configId, value }) {
    const session = this.session(sessionId);
    if (session.active || session.blocked) throw failed('Session is busy or unresolved');
    if (typeof value !== 'string' || !this.runtime.catalog) throw invalid('Invalid configuration value');
    const catalog = await this.runtime.catalog(this.provider);
    if (session.active || session.blocked || this.sessions.get(sessionId) !== session) throw failed('Session changed');
    const selected = catalog.models.find(m => 'model:' + m.id === value);
    if (configId === 'model') {
      if (value !== CURRENT && !selected) throw invalid('Model unavailable in the current provider catalog');
      session.model = selected?.id ?? null;
      session.reasoningEffort = null;
    } else if (configId === 'reasoning') {
      const model = catalog.models.find(m => m.id === session.model);
      if (!model || value !== CURRENT && !model.efforts.some(e => e.id === value)) throw invalid('Reasoning effort unavailable for this model');
      session.reasoningEffort = value === CURRENT ? null : value;
    } else throw invalid('Unknown configuration option');
    session.catalog = catalog;
    return { configOptions: configOptions(session) };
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
  closeSession({ sessionId }) {
    const session = this.session(sessionId);
    if (session.active) throw failed('Cancel and wait for the active prompt before closing');
    this.sessions.delete(sessionId);
    return {};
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
    if (!Array.isArray(prompt) || !prompt.length || prompt.length > 128)
      throw invalid('Invalid prompt content');
    const task = { id: session.runtimeId ? randomUUID() : session.id, cancelRequested: false, cancelAttempted: false, stopAttempted: false,
      turnId: null, dispatched: false };
    session.active = task;
    try {
      if (await this.runtime.project(session.cwd) !== session.projectId) throw failed('Workspace approval or project changed');
      const parts = [];
      for (const block of prompt) {
        if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text);
        else if (block?.type === 'resource_link' && typeof block.uri === 'string' && this.runtime.reference) {
          const ref = await this.runtime.reference(session.projectId, block.uri, 'file');
          if (typeof ref?.virtual !== 'string' || !ref.virtual.startsWith('/')) throw failed('Invalid file reference receipt');
          parts.push('Referenced project file (use OneCode read tools): ' + JSON.stringify(ref.virtual));
        } else throw invalid('Only text and approved local file links are supported in this preview');
      }
      const text = parts.join('\n').trim();
      if (!text || text.length > 64000) throw invalid('Prompt must contain 1 to 64000 characters');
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
        const response = await this.runtime.send({ id: task.id, acpSessionId: session.id, text,
          provider: this.provider, projectId: session.projectId,
          model: session.model, reasoningEffort: session.reasoningEffort });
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
    const answers = new Map(), tools = new Map(), emitted = new Map();
    const emitAnswer = (answer, text) => {
      const prior = emitted.get(answer.messageId) ?? '';
      if (!answer.message.text.startsWith(prior) || !answer.message.text.startsWith(text))
        throw failed('OneCode revised previously streamed text; inspect the canonical Desktop transcript');
      if (prior.startsWith(text)) return;
      if (!text.startsWith(prior)) throw failed('OneCode response changed during streaming');
      this.update(session, { sessionUpdate: 'agent_message_chunk', messageId: answer.messageId,
        content: { type: 'text', text: text.slice(prior.length) } });
      emitted.set(answer.messageId, text);
    };
    const flushApiBefore = position => {
      for (const answer of [...answers.values()].sort((a, b) => a.position - b.position)) {
        if (answer.acpAppendOnly && answer.position < position && !answer.message.truncated)
          emitAnswer(answer, answer.message.text);
      }
    };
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
          // Browser snapshots may revise old text. Only explicitly identified
          // API-runner prefixes may be streamed before canonical settlement.
          if (!event.message.text.startsWith(emitted.get(event.messageId) ?? ''))
            throw failed('OneCode revised previously streamed text; inspect the canonical Desktop transcript');
          answerChars += event.message.text.length - (answers.get(event.messageId)?.message.text.length ?? 0);
          if (answerChars > 4 * 1024 * 1024 || answers.size >= 4096 && !answers.has(event.messageId))
            throw failed('OneCode response exceeded the preview projection budget');
          answers.set(event.messageId, event);
          if (event.acpAppendOnly && typeof event.streamText === 'string') {
            flushApiBefore(event.position);
            emitAnswer(event, event.streamText);
          }
        } else if (event.kind === 'tool_call' && event.tool?.callId) {
          flushApiBefore(event.position);
          const tool = event.tool;
          const previous = tools.get(tool.callId);
          if (previous === undefined && tools.size >= 4096) throw failed('OneCode tool projection budget exceeded');
          if (previous !== undefined && event.seq <= previous) continue;
          tools.set(tool.callId, event.seq);
          this.update(session, { sessionUpdate: previous === undefined ? 'tool_call' : 'tool_call_update',
            toolCallId: tool.callId, ...toolUpdate(tool) });
          const plan = recordedPlan(tool);
          if (plan) this.update(session, { sessionUpdate: 'plan', entries: plan });
        } else if (event.kind === 'turn_end') terminal = event;
      }
      // Running tools carry the exact same dispatcher-generated ID as their
      // eventual receipt. Never synthesize a completion from disappearance.
      for (const tool of page.runningTools ?? []) {
        if (!tool?.callId || typeof tool.title !== 'string' || tools.has(tool.callId)) continue;
        if (tools.size >= 4096) throw failed('OneCode tool projection budget exceeded');
        tools.set(tool.callId, -1);
        this.update(session, { sessionUpdate: 'tool_call', toolCallId: tool.callId,
          title: tool.title, kind: toolKinds.get(tool.kind) ?? 'other', status: 'in_progress' });
      }
      const advanced = page.nextFrom > from;
      from = page.nextFrom;
      if (terminal && page.endOrigin === terminal.position && terminalOutcomes.has(terminal.outcome) && !advanced) {
        if (stableEnd === terminal.seq) {
          if (terminal.outcome !== 'completed' && terminal.outcome !== 'stopped')
            throw failed('OneCode turn did not complete normally; inspect Desktop');
          if ([...answers.values()].some(answer => answer.message.truncated))
            throw failed('OneCode response exceeded the preview projection limit');
          for (const [callId, seq] of tools) if (seq === -1) {
            this.update(session, { sessionUpdate: 'tool_call_update', toolCallId: callId, status: 'failed',
              content: [{ type: 'content', content: { type: 'text', text: 'The durable OneCode tool receipt is unavailable.' } }] });
            throw failed('A running tool has no durable completion receipt; inspect Desktop');
          }
          for (const answer of [...answers.values()].sort((a, b) => a.position - b.position)) {
            if (answer.message.text) emitAnswer(answer, answer.message.text);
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
