import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';

export class RpcError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const invalid = message => new RpcError(-32602, message);
const failed = message => new RpcError(-32603, message);
const providers = new Map([
  ['chatgpt', 'ChatGPT'], ['gemini', 'Gemini'], ['claude', 'Claude'],
  ['openrouter', 'OpenRouter'], ['ollama', 'Ollama'], ['strata', 'Strata']
]);
const commands = [
  { name: 'provider', description: 'Show providers or select one before the first prompt', input: { hint: '[provider ID]' } },
  { name: 'model', description: 'Show available models or select a model for this session', input: { hint: '[model ID or current]' } }
];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const terminalOutcomes = new Set(['completed', 'failed', 'stopped', 'interrupted', 'stalled', 'unknown']);
const toolKinds = new Map([['read', 'read'], ['search', 'search'], ['edit', 'edit'], ['create', 'edit'],
  ['delete', 'delete'], ['move', 'move'], ['run', 'execute'], ['process', 'execute'], ['browse', 'fetch']]);
const planStatuses = new Set(['pending', 'in_progress', 'completed']);
const CURRENT = '__onecode_current__';
const optionNames = ['provider', 'model', 'reasoning'];
const currentModel = provider => 'current:' + provider;
const modelValue = (session, provider, id) => 'model:' + (session.ideCatalog ? provider + ':' : '') + id;
const optionId = (session, name) => session.optionEpochs[name] ? name + ':' + session.optionEpochs[name] : name;

// IDEs may reapply a saved selection when the new option list arrives. Retire
// the IDs whose meaning changed so an old preference cannot undo the switch.
function renewOptionIds(session, names) {
  const epoch = randomUUID();
  for (const name of names) session.optionEpochs[name] = epoch;
}

function configOptions(session) {
  const catalog = session.catalog;
  const provider = { id: optionId(session, 'provider'), name: 'Provider', type: 'select', category: '_onecode/provider',
    currentValue: session.provider, options: [...providers].map(([value, name]) => ({ value, name })) };
  const options = session.runtimeId ? [] : [provider];
  if (!catalog) return options;
  const models = catalog.models;
  const model = models.find(m => m.id === session.model);
  const catalogs = session.ideCatalog && !session.runtimeId ? session.ideCatalog : new Map([[session.provider, catalog]]);
  const choices = [...catalogs].flatMap(([id, list]) => {
    const label = providers.get(id);
    return [{ value: currentModel(id), name: id === 'ollama' ? 'Select an Ollama model' : id === 'strata' ? 'Select a Strata model' : label + ' default' },
      ...list.models.map(m => ({ value: modelValue(session, id, m.id), name: session.ideCatalog ? label + ' · ' + m.name : m.name }))];
  });
  options.push({ id: optionId(session, 'model'), name: 'Model', type: 'select', category: 'model',
    currentValue: model ? modelValue(session, session.provider, model.id) : currentModel(session.provider), options: choices });
  if (model?.efforts?.length) options.push({ id: optionId(session, 'reasoning'), name: 'Reasoning effort', type: 'select',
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
  constructor(runtime, notify, { provider = 'chatgpt', version = '0.1.0-preview', pollMs = 1500, requestClient,
    timeoutMs = 60 * 60 * 1000 } = {}) {
    if (!providers.has(provider)) throw new Error('Unsupported configured provider');
    this.runtime = runtime; this.notify = notify; this.provider = provider; this.version = version;
    this.pollMs = pollMs; this.timeoutMs = timeoutMs;
    this.requestClient = requestClient;
    this.protocol = 0; this.replaceBrowserText = false; this.started = false; this.sessions = new Map(); this.closed = false;
  }
  async dispatch(method, params = {}, transport = {}) {
    if (!params || typeof params !== 'object' || Array.isArray(params)) throw invalid('Invalid params');
    if (method === 'initialize') {
      if (this.started || this.closed) throw failed('Already initialized');
      if (!Number.isSafeInteger(params.protocolVersion) || params.protocolVersion < 1) throw invalid('Invalid protocol version');
      const info = { name: 'onecode', title: 'OneCode ACP Preview', version: this.version };
      if (params.protocolVersion >= 2 && params.info &&
          typeof params.info.name === 'string' && typeof params.info.version === 'string') {
        this.protocol = 2;
        // OpenIDEA 0.1.x flattens whole-message replacements into appended chunks.
        this.openIdeaCatalog = /^openidea$/i.test(params.info.name) && /^0\.1\./.test(params.info.version);
        this.replaceBrowserText = !/openidea/i.test(params.info.name) || !/^0\.1\./.test(params.info.version);
        return { protocolVersion: 2, info, capabilities: { session: {
          prompt: { image: {}, embeddedContext: {} }, ...(this.runtime.mcp ? { mcp: { http: {} } } : {})
        } }, authMethods: [] };
      }
      this.protocol = 1;
      return { protocolVersion: 1, agentInfo: info,
        agentCapabilities: { loadSession: Boolean(this.runtime.history),
          promptCapabilities: { image: true, audio: false, embeddedContext: true },
          mcpCapabilities: { http: Boolean(this.runtime.mcp), sse: false, stdio: false },
          sessionCapabilities: { close: {}, resume: {}, list: {} } }, authMethods: [] };
    }
    if (!this.protocol || this.closed) throw failed('ACP connection is not initialized');
    this.started = true;
    switch (method) {
      case 'session/new': return this.newSession(params);
      case 'session/resume': return this.resumeSession(params);
      case 'session/load':
        if (this.protocol === 1) return this.resumeSession(params, true);
        throw new RpcError(-32601, 'Use session/resume with a replay cursor');
      case 'session/list': return this.listSessions(params);
      case 'session/set_config_option': return this.setConfig(params);
      case 'session/set_model': {
        if (this.protocol !== 1) throw new RpcError(-32601, 'Use session/set_config_option');
        if (typeof params.modelId !== 'string') throw invalid('Invalid model ID');
        const value = params.modelId === CURRENT || params.modelId.startsWith('current:') ?
          params.modelId : 'model:' + params.modelId;
        const configId = optionId(this.session(params.sessionId), 'model');
        await this.setConfig({ sessionId: params.sessionId, configId, value });
        return {};
      }
      case 'session/prompt': return this.prompt(params, transport);
      case 'session/cancel': this.cancel(params); return this.protocol === 2 ? {} : null;
      case 'session/close': return this.closeSession(params);
      default: throw new RpcError(-32601, 'Method not supported by OneCode ACP Preview');
    }
  }
  async workspace({ cwd, mcpServers, additionalDirectories = [], systemPrompt }) {
    if (mcpServers === undefined && this.protocol === 2) mcpServers = [];
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || cwd.length > 32768) throw invalid('An absolute workspace directory is required');
    if (!Array.isArray(mcpServers)) throw invalid('mcpServers must be an array');
    if (mcpServers.length > 16 || mcpServers.some(server => server?.type !== 'http' ||
        typeof server.url !== 'string' || !Array.isArray(server.headers ?? []) || server.headers?.length))
      throw invalid('Use only HTTP MCP plugins already enabled in OneCode, without IDE-supplied headers');
    for (const server of mcpServers) {
      if (!this.runtime.mcp) throw invalid('Managed MCP plugins require an updated OneCode runtime');
      await this.runtime.mcp(server.url);
    }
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
    const session = await this.openSession(id, params.cwd, projectId, this.provider, null);
    return { sessionId: id, ...this.sessionOptions(session) };
  }
  async resumeSession(params, load = false) {
    const id = params.sessionId;
    const cursor = params.replayFrom;
    if (cursor != null && (this.protocol !== 2 || cursor?.type !== 'start'))
      throw invalid('Only the start replay cursor is supported');
    const replay = load || cursor != null;
    if (typeof id !== 'string' || !uuid.test(id) || this.sessions.has(id)) throw invalid('Invalid or already open ACP session');
    const projectId = await this.workspace(params);
    const detail = await this.runtime.session(id);
    if (detail?.session?.id !== id || detail.session.projectId !== projectId || !providers.has(detail.session.provider) ||
      !detail.session.conversationId || detail.session.activeTurnId || !detail.live ||
      detail.live.activeTurnId || detail.live.stopPending || detail.live.blocked)
      throw failed('Saved OneCode session is unavailable, busy, or belongs to another project/provider');
    const history = replay ? await this.readHistory(id, detail.lastInputId) : [];
    const session = await this.openSession(id, params.cwd, projectId, detail.session.provider, id);
    for (const event of history) this.replayEvent(session, event);
    if (this.protocol === 2) {
      if (replay) this.update(session, { sessionUpdate: 'replay_complete' });
      this.update(session, { sessionUpdate: 'state_update', state: 'idle' });
    }
    return this.sessionOptions(session);
  }
  async openSession(id, cwd, projectId, provider, runtimeId) {
    const catalog = this.runtime.catalog ? await this.runtime.catalog(provider) : null;
    // OpenIDEA 0.1 uses a catalog read from a separate session to render every
    // task's model menu. Give that catalog the same provider-qualified choices.
    const ideCatalog = this.openIdeaCatalog && catalog ? new Map([[provider, catalog]]) : null;
    if (ideCatalog && !runtimeId) {
      const others = [...providers.keys()].filter(id => id !== provider);
      const results = await Promise.allSettled(others.map(id => this.runtime.catalog(id)));
      for (const [index, result] of results.entries()) {
        if (result.status === 'fulfilled') ideCatalog.set(others[index], result.value);
      }
    }
    if (this.closed || this.sessions.size >= 32 || this.sessions.has(id)) throw failed('Connection closed or too many ACP sessions');
    const session = { id, cwd, projectId, provider, runtimeId, catalog, ideCatalog, optionEpochs: {},
      active: null, held: [], openingId: id, configuring: false, blocked: false, model: null, reasoningEffort: null };
    this.sessions.set(id, session);
    return session;
  }
  async readHistory(sessionId, inputId) {
    if (!this.runtime.history || !uuid.test(inputId ?? '')) throw failed('Saved history requires an updated OneCode runtime');
    const history = [];
    let before = null, bytes = 0;
    do {
      const page = await this.runtime.history(sessionId, inputId, before);
      if (!Array.isArray(page?.events) || page.events.length > 32 ||
          (page.nextBefore !== null && (!Number.isSafeInteger(page.nextBefore) ||
           page.nextBefore < 1 || before !== null && page.nextBefore >= before)))
        throw failed('Invalid history receipt');
      if (page.events.some(event => event.unreadable)) throw failed('OneCode could not read the saved history');
      bytes += Buffer.byteLength(JSON.stringify(page.events));
      if (bytes > 12 * 1024 * 1024 || history.length >= 256) throw failed('Saved history exceeds the replay limit');
      history.push(page.events);
      before = page.nextBefore;
    } while (before !== null);
    return history.reverse().flatMap(events => events.toSorted((a, b) => a.position - b.position));
  }
  replayEvent(session, event) {
    const { kind, message, messageId, tool } = event;
    if ((kind === 'user_message' || kind === 'assistant_message') && messageId && message) {
      const role = kind === 'user_message' ? 'user_message' : 'agent_message';
      const text = message.text + (message.truncated ? '\n[OneCode transcript truncated]' : '');
      const content = { type: 'text', text };
      this.update(session, this.protocol === 2 ? { sessionUpdate: role, messageId, content: [content] }
        : { sessionUpdate: role + '_chunk', messageId, content });
    } else if (kind === 'tool_call' && tool?.callId) {
      this.update(session, { sessionUpdate: 'tool_call', toolCallId: tool.callId, ...toolUpdate(tool) });
      const plan = recordedPlan(tool);
      if (plan) this.update(session, { sessionUpdate: 'plan', entries: plan });
    }
  }
  options(session) {
    return configOptions(session).map(({ id, ...option }) => this.protocol === 2 ? { configId: id, ...option } : { id, ...option });
  }
  sessionOptions(session) {
    const options = this.options(session);
    if (this.protocol === 2) return { configOptions: options, availableCommands: this.availableCommands(session) };
    const model = options.find(option => option.category === 'model');
    return { configOptions: options, ...(model ? { models: {
      currentModelId: session.model ?? currentModel(session.provider),
      availableModels: model.options.map(option => ({ modelId: option.value.replace(/^model:/u, ''), name: option.name }))
    } } : {}) };
  }
  availableCommands(session) {
    const providerChoices = session.runtimeId ? [] : [...providers].map(([name, description]) => ({ name, description }));
    const modelChoices = [{ name: 'current', description: 'Use the provider default' },
      ...(session.catalog?.models ?? []).map(model => ({ name: model.id, description: model.name }))];
    return commands.map(command => {
      const choices = command.name === 'provider' ? providerChoices : modelChoices;
      return { ...command, ...(this.protocol === 2 ? { type: 'command' } : {}),
        input: { ...command.input, ...(this.protocol === 2 ? { type: 'text' } : {}), choices } };
    });
  }
  publishOptions(session, update = { configOptions: this.options(session) }) {
    this.update(session, { sessionUpdate: 'config_option_update', ...update });
    this.update(session, { sessionUpdate: 'available_commands_update', availableCommands: this.availableCommands(session) });
  }
  afterResponse(method, params, result) {
    if (this.protocol !== 1 || (method !== 'session/new' && method !== 'session/resume' && method !== 'session/load')) return;
    const session = this.sessions.get(result?.sessionId ?? params.sessionId);
    if (session) this.update(session, { sessionUpdate: 'available_commands_update', availableCommands: this.availableCommands(session) });
  }
  async listSessions({ cwd, cursor }) {
    if (!this.runtime.sessions) throw failed('Session listing requires an updated OneCode runtime');
    if (cwd !== undefined && (typeof cwd !== 'string' || !path.isAbsolute(cwd))) throw invalid('Invalid workspace directory');
    if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length > 128)) throw invalid('Invalid session cursor');
    const projectId = cwd === undefined ? undefined : await this.runtime.project(cwd);
    if (projectId !== undefined && !uuid.test(projectId)) throw failed('Invalid project receipt');
    return this.runtime.sessions(undefined, projectId, cursor);
  }
  async setConfig({ sessionId, configId, value }, activeCommand = null) {
    const session = this.session(sessionId);
    if (typeof configId !== 'string' || typeof value !== 'string' || !this.runtime.catalog)
      throw invalid('Invalid configuration option or value');
    const [name, epoch, extra] = configId.split(':');
    if (!optionNames.includes(name) || extra !== undefined || (epoch !== undefined && !uuid.test(epoch)))
      throw invalid('Unknown configuration option');
    if (configId !== optionId(session, name)) return { configOptions: this.options(session) };
    if (session.active !== activeCommand || session.configuring || session.blocked) throw failed('Session is busy or unresolved');
    const modelProvider = name === 'model' && session.ideCatalog
      ? /^(?:model|current):([a-z]+)(?::|$)/u.exec(value)?.[1] : null;
    const provider = name === 'provider' ? value : modelProvider ?? session.provider;
    if (!providers.has(provider)) throw invalid('Unknown provider. Use /provider to see valid commands.');
    if (provider !== session.provider && session.runtimeId) throw invalid('Open a new session to change the provider');
    session.configuring = true;
    try {
      const catalog = await this.runtime.catalog(provider);
      if (this.closed || this.sessions.get(sessionId) !== session || activeCommand?.cancelRequested) throw failed('Session changed');
      this.applyConfig(session, name, value, provider, catalog, Boolean(activeCommand));
      const update = { configOptions: this.options(session) };
      if (!activeCommand) this.publishOptions(session, update);
      return update;
    } finally { session.configuring = false; }
  }
  applyConfig(session, name, value, provider, catalog, fromCommand) {
    const selected = catalog.models.find(m => modelValue(session, provider, m.id) === value);
    if (name === 'model') {
      if (value !== CURRENT && value !== currentModel(provider) && !selected)
        throw invalid('Model unavailable for ' + providers.get(session.provider));
    } else if (name === 'reasoning') {
      const model = catalog.models.find(m => m.id === session.model);
      if (!model || value !== CURRENT && !model.efforts.some(e => e.id === value)) throw invalid('Reasoning effort unavailable for this model');
      session.reasoningEffort = value === CURRENT ? null : value;
    }
    if (session.provider !== provider) {
      session.provider = provider;
      session.model = selected?.id ?? null;
      session.reasoningEffort = null;
      renewOptionIds(session, optionNames);
    } else if (name === 'model' && (selected?.id ?? null) !== session.model) {
      session.model = selected?.id ?? null;
      session.reasoningEffort = null;
      renewOptionIds(session, fromCommand ? ['model', 'reasoning'] : ['reasoning']);
    }
    this.updateCatalog(session, catalog);
  }
  updateCatalog(session, catalog) {
    session.catalog = catalog;
    session.ideCatalog?.set(session.provider, catalog);
  }
  async runCommand(session, task, command) {
    const [, name, argument = ''] = command;
    const isProvider = name === 'provider';
    const choices = isProvider ? [...providers].map(([id, label]) => ({ id, label })) : session.catalog?.models ?? [];
    const selected = choices.find(choice => (isProvider ? argument.toLowerCase() : argument) === choice.id ||
      argument.toLowerCase() === (choice.id + ' — ' + (choice.label ?? choice.name)).toLowerCase());
    if (task.cancelRequested) return { stopReason: 'cancelled' };
    let options;
    if (argument) {
      const value = isProvider ? selected?.id ?? argument.toLowerCase() :
        argument === 'current' ? currentModel(session.provider) : modelValue(session, session.provider, selected?.id ?? argument);
      options = await this.setConfig({ sessionId: session.id, configId: optionId(session, name), value }, task);
    } else if (!isProvider && this.runtime.catalog) this.updateCatalog(session, await this.runtime.catalog(session.provider));
    if (task.cancelRequested) return { stopReason: 'cancelled' };
    task.accept(randomUUID());
    if (options || !isProvider) this.publishOptions(session, options);
    const provider = providers.get(session.provider);
    const current = isProvider ? 'Provider: ' + provider :
      'Model: ' + (session.catalog?.models.find(model => model.id === session.model)?.name ?? provider + ' default');
    const entries = isProvider ? choices : session.catalog?.models ?? [];
    const list = isProvider && session.runtimeId ? '\nOpen a new session to change the provider.' :
      entries.length ? '\n' + entries.slice(0, 100).map(choice => '/' + name + ' ' + choice.id).join('\n') :
        '\nOneCode has not detected selectable ' + provider + ' models yet.';
    this.update(session, { sessionUpdate: 'agent_message_chunk', messageId: randomUUID(),
      content: { type: 'text', text: current + (!argument ? list : '') } });
    return { stopReason: 'end_turn' };
  }
  session(id) {
    const session = this.sessions.get(id);
    if (!session) throw this.protocol === 2 ? new RpcError(-32002, 'Unknown session') : invalid('Unknown session on this ACP connection');
    return session;
  }
  cancel({ sessionId }) {
    const session = this.session(sessionId);
    if (session.active) session.active.cancelRequested = true;
    for (const held of session.held) held.abort();
  }
  async closeSession({ sessionId }) {
    if (this.protocol === 2 && !this.sessions.has(sessionId)) return {};
    const session = this.session(sessionId);
    if (session.active && this.protocol === 2) {
      this.cancel({ sessionId });
      await session.active.done;
    }
    if (session.active || session.configuring) throw failed('Wait for the active operation before closing');
    if (session.blocked) throw failed('The provider turn is unresolved; inspect it in OneCode');
    this.sessions.delete(sessionId);
    return {};
  }
  close() { this.closed = true; }
  update(session, update) {
    if (this.closed) return;
    if (this.protocol === 2) {
      if (update.sessionUpdate === 'tool_call') update = { ...update, sessionUpdate: 'tool_call_update' };
      if (update.sessionUpdate === 'plan') update = { sessionUpdate: 'plan_update',
        plan: { type: 'items', planId: 'onecode-plan', entries: update.entries } };
    }
    this.notify('session/update', { sessionId: session.id, update });
  }
  async prompt({ sessionId, prompt }, { respond, signal } = {}) {
    const session = this.session(sessionId);
    if (session.blocked) throw failed('Previous delivery is unresolved; review it in OneCode Desktop and open a new ACP session');
    if (!Array.isArray(prompt) || !prompt.length || prompt.length > 128) throw invalid('Invalid prompt content');
    if (this.protocol === 2 && (session.active || session.held.length)) await this.waitForTurn(session, signal);
    if (session.blocked || session.configuring || this.sessions.get(sessionId) !== session) {
      if (!session.active) session.held[0]?.wake();
      throw failed('Session is blocked, closed or changing configuration');
    }
    if (session.active) throw failed('A prompt is already running in this session');
    if ([...this.sessions.values()].filter(s => s.active).length >= 2) {
      session.held[0]?.wake();
      throw failed('Too many active ACP prompts on this connection');
    }
    let done, acceptedId, outcome, acceptedFailure;
    const task = { id: session.runtimeId ? randomUUID() : session.openingId, cancelRequested: signal?.aborted ?? false,
      cancelAttempted: false, stopAttempted: false, turnId: null, dispatched: false,
      done: new Promise(resolve => { done = resolve; }),
      accept: messageId => {
        if (this.protocol !== 2 || acceptedId) return;
        acceptedId = messageId;
        this.update(session, { sessionUpdate: 'user_message', messageId, content: prompt });
        this.update(session, { sessionUpdate: 'state_update', state: 'running' });
        respond?.({ messageId });
      }
    };
    const abort = () => { task.cancelRequested = true; };
    signal?.addEventListener('abort', abort, { once: true });
    session.active = task;
    try {
      if (await this.runtime.project(session.cwd) !== session.projectId) throw failed('The IDE workspace changed');
      const command = prompt.length === 1 && prompt[0]?.type === 'text' && typeof prompt[0].text === 'string' &&
        /^\/(provider|model)(?:[ \t]+([^\r\n]+))?$/u.exec(prompt[0].text.trim());
      if (command) {
        outcome = await this.runCommand(session, task, command);
        return this.promptResult(outcome, acceptedId);
      }
      const parts = [], images = [];
      let imageBytes = 0;
      for (const block of prompt) {
        if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text);
        else if (block?.type === 'resource' && typeof block.resource?.text === 'string') {
          const label = typeof block.resource.uri === 'string' ? block.resource.uri.slice(0, 1000) : '';
          parts.push('IDE-provided resource ' + JSON.stringify(label) + ':\n' + block.resource.text);
        } else if (block?.type === 'image' && typeof block.data === 'string' &&
            /^image\/(png|jpeg|webp|gif)$/.test(block.mimeType)) {
          imageBytes += block.data.length;
          if (images.length >= 4 || imageBytes > 320_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(block.data))
            throw invalid('Images must use base64 and fit the 320,000-character combined transfer limit');
          images.push({ data: block.data, mimeType: block.mimeType });
        } else if (block?.type === 'resource_link' && typeof block.uri === 'string' && this.runtime.reference) {
          const ref = await this.runtime.reference(session.projectId, block.uri, 'file');
          if (typeof ref?.virtual !== 'string' || !ref.virtual.startsWith('/')) throw failed('Invalid file reference receipt');
          parts.push('Referenced project file (use OneCode read tools): ' + JSON.stringify(ref.virtual));
        } else throw invalid('Use text, embedded text resources, approved local file links, or PNG, JPEG, WebP and GIF images');
      }
      const text = parts.join('\n').trim() || (images.length ? 'See the attached image(s).' : '');
      if (!text || text.length > 64000) throw invalid('Prompt must contain 1 to 64000 characters');
      if (session.runtimeId) {
        const detail = await this.runtime.session(session.runtimeId);
        if (detail?.session?.id !== session.runtimeId || detail.session.projectId !== session.projectId ||
            !detail.session.conversationId || detail.session.activeTurnId || !detail.live ||
            detail.live.activeTurnId || detail.live.stopPending || detail.live.blocked)
          throw failed('Desktop session changed or is busy');
      }
      if (task.cancelRequested) return this.promptResult({ stopReason: 'cancelled' }, acceptedId);
      if (this.closed) throw failed('ACP connection closed');
      const expectedId = session.runtimeId ?? task.id;
      task.dispatched = true;
      // Never replay an uncertain POST. Reconcile only its original durable input ID.
      try {
        const response = await this.runtime.send({ id: task.id, acpSessionId: expectedId, text,
          provider: session.provider, projectId: session.projectId,
          model: session.model, reasoningEffort: session.reasoningEffort, ...(images.length ? { images } : {}) });
        if (response?.input?.id !== task.id || response.input.sessionId !== expectedId)
          throw failed('Unexpected input receipt');
      } catch (error) {
        if (error?.definitive) { task.dispatched = false; throw error; }
      }
      outcome = await this.follow(session, task, expectedId);
      return this.promptResult(outcome, acceptedId);
    } catch (error) {
      if (task.dispatched && outcome?.stopReason !== 'cancelled') session.blocked = true;
      if (acceptedId) { acceptedFailure = error; return { messageId: acceptedId }; }
      throw error;
    } finally {
      task.permission?.controller.abort();
      signal?.removeEventListener('abort', abort);
      session.active = null;
      if (acceptedId) this.update(session, { sessionUpdate: 'state_update', state: 'idle',
        stopReason: outcome?.stopReason ?? 'error', ...(acceptedFailure ? { error: {
          code: acceptedFailure instanceof RpcError ? acceptedFailure.code : -32603, message: acceptedFailure instanceof RpcError || acceptedFailure?.name === 'RuntimeError' ?
            acceptedFailure.message : 'OneCode could not complete the provider turn'
        } } : {}) });
      done();
      session.held[0]?.wake();
    }
  }
  async waitForTurn(session, signal) {
    if (session.held.length >= 4) throw failed('Too many held prompts in this session');
    if (signal?.aborted) throw new RpcError(-32800, 'Request cancelled');
    let waiter, released = false;
    try {
      await new Promise((resolve, reject) => {
        waiter = { wake: resolve, abort: () => reject(new RpcError(-32800, 'Request cancelled')) };
        session.held.push(waiter);
        signal?.addEventListener('abort', waiter.abort, { once: true });
      });
      released = true;
    } finally {
      signal?.removeEventListener('abort', waiter.abort);
      const wasFirst = session.held[0] === waiter;
      session.held.splice(session.held.indexOf(waiter), 1);
      if (!released && wasFirst && !session.active) session.held[0]?.wake();
    }
  }
  promptResult(outcome, acceptedId) {
    if (this.protocol === 1) return outcome;
    if (acceptedId) return { messageId: acceptedId };
    if (outcome.stopReason === 'cancelled') throw new RpcError(-32800, 'Request cancelled');
    throw failed('OneCode did not confirm insertion of the prompt');
  }
  offerPermission(session, task, expectedId, card) {
    if (task.permission?.id === card?.id) return;
    const wasWaiting = Boolean(task.permission);
    task.permission?.controller.abort();
    task.permission = null;
    if (!card || task.cancelRequested || !this.requestClient || !this.runtime.permission || !task.turnId) {
      if (this.protocol === 2 && wasWaiting && !task.cancelRequested)
        this.update(session, { sessionUpdate: 'state_update', state: 'running' });
      return;
    }
    if (this.protocol === 2) this.update(session, { sessionUpdate: 'state_update', state: 'requires_action' });
    const controller = new AbortController();
    const turnId = task.turnId;
    task.permission = { id: card.id, controller };
    const title = 'Provider tool approval';
    const toolCall = { toolCallId: 'provider-approval:' + card.id, title, kind: 'other', status: 'pending',
      content: [{ type: 'content', content: { type: 'text', text: card.lines.join('\n') } }] };
    const options = [{ optionId: 'deny', name: 'Deny', kind: 'reject_once' }];
    if (card.allow) options.unshift({ optionId: 'allow', name: 'Allow once', kind: 'allow_once' });
    const request = { sessionId: session.id, options, ...(this.protocol === 1 ? { toolCall } :
      { title, description: card.lines.join('\n'), subject: { type: 'tool_call', toolCall } }) };
    void this.requestClient('session/request_permission', request, controller.signal).then(result => {
      const choice = result?.outcome?.optionId;
      if (!controller.signal.aborted && !task.cancelRequested && task.permission?.controller === controller &&
          result?.outcome?.outcome === 'selected' && options.some(option => option.optionId === choice))
        return this.runtime.permission(expectedId, turnId, card.id, choice);
    }).catch(() => { /* The exact native card remains available in OneCode. */ });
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
        if (this.protocol === 1 && answer.acpAppendOnly && answer.position < position && !answer.message.truncated)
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
      if (task.cancelRequested && page.cancelledBeforeInsertion === true) {
        if (!session.runtimeId && page.reusableAfterCancel) session.runtimeId = expectedId;
        if (!session.runtimeId) session.openingId = randomUUID();
        return { stopReason: 'cancelled' };
      }
      if (row.delivery === 'not_sent') {
        if (task.cancelRequested && row.state === 'cancelled') return { stopReason: 'cancelled' };
        throw failed('OneCode did not deliver the prompt; review Desktop');
      }
      // While the exact native or API claim is live, an authorized Send has
      // not earned a receipt yet. Keep polling that ID until it settles.
      if (row.delivery === 'unconfirmed' && row.state !== 'browser' && row.state !== 'tool')
        throw failed('Delivery unconfirmed; inspect the original task in Desktop');
      if (row.delivery === 'sent' && page.turnId && typeof row.messageId === 'string' && row.messageId) {
        task.accept(row.messageId);
        if (!session.runtimeId) {
          session.runtimeId = expectedId;
          this.publishOptions(session);
        }
      }
      if (page.turnId) {
        if (task.turnId && task.turnId !== page.turnId) throw failed('Turn ownership changed');
        task.turnId = page.turnId;
      }
      this.offerPermission(session, task, expectedId, task.cancelRequested ? null : page.permission);
      if (task.cancelRequested && (page.canCancel === true || row.delivery === 'pending') && !task.cancelAttempted) {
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
          if (this.protocol === 1 && !event.message.text.startsWith(emitted.get(event.messageId) ?? ''))
            throw failed('OneCode revised previously streamed text; inspect the canonical Desktop transcript');
          answerChars += event.message.text.length - (answers.get(event.messageId)?.message.text.length ?? 0);
          if (answerChars > 4 * 1024 * 1024 || answers.size >= 4096 && !answers.has(event.messageId))
            throw failed('OneCode response exceeded the preview projection budget');
          answers.set(event.messageId, event);
          if (this.protocol === 2 && (this.replaceBrowserText || event.acpAppendOnly) && typeof event.streamText === 'string') {
            const text = event.final ? event.message.text : event.streamText;
            if (text !== (emitted.get(event.messageId) ?? '')) {
              this.update(session, { sessionUpdate: 'agent_message', messageId: event.messageId,
                content: [{ type: 'text', text }] });
              emitted.set(event.messageId, text);
            }
          } else if (event.acpAppendOnly && typeof event.streamText === 'string') {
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
            if (!answer.message.text) continue;
            if (this.protocol === 1) emitAnswer(answer, answer.message.text);
            else if (emitted.get(answer.messageId) !== answer.message.text)
              this.update(session, { sessionUpdate: 'agent_message', messageId: answer.messageId,
                content: [{ type: 'text', text: answer.message.text }] });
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
