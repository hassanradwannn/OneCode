import type { ChatSchedule } from '../shared/chat-schedules.js';
import { el, run } from './dom.js';
import { t } from './i18n.js';
import { CHAT_PROVIDERS, chatProviderLabel, chatProviderForStoredConversation, type ChatProvider } from '../shared/chat-provider.js';
import { EFFORT_NAMES, type ChatModelOption } from '../shared/chat-models.js';
import type { ReasoningEffort } from '../shared/session.js';

export function initChatSchedules(): void {
  const host = document.getElementById('chatSchedules');
  const refreshButton = document.getElementById('refreshChatSchedules') as HTMLButtonElement | null;
  if (!host || !refreshButton) return;
  const form = document.createElement('form');
  form.className = 'settings-cron-form';
  const field = (label: string, control: HTMLElement) => {
    const wrapper = el('label', 'setting'); wrapper.append(el('span', 'setting-text', label), control); form.append(wrapper);
  };
  const option = (value: string, text: string) => {
    const node = el('option', '', text) as HTMLOptionElement;
    node.value = value;
    return node;
  };
  const source = document.createElement('select'), provider = document.createElement('select');
  const model = document.createElement('select'), effort = document.createElement('select');
  const title = document.createElement('input'), cron = document.createElement('input'), message = document.createElement('textarea');
  title.required = cron.required = message.required = source.required = model.required = true;
  title.maxLength = 160; cron.maxLength = 120; message.maxLength = 16000; message.rows = 4; cron.value = '0 9 * * *';
  provider.replaceChildren(...CHAT_PROVIDERS.map(id => option(id, chatProviderLabel(id))));
  source.append(option('', 'Choose a source chat'));
  form.append(el('h3', '', 'New cron job'), el('p', 'muted', 'Every occurrence opens a separate chat. The source chat identifies the job owner and project. Times use the host computer’s local timezone.'));
  field('Name', title); field('Owner chat / project', source); field('Schedule (five cron fields)', cron);
  field('Provider', provider); field('Model', model); field('Reasoning effort', effort); field('Message', message);
  const actions = el('div', 'settings-cron-actions');
  const reload = el('button', 'btn', 'Refresh models') as HTMLButtonElement; reload.type = 'button';
  const create = el('button', 'btn', 'Create cron job') as HTMLButtonElement; create.type = 'submit'; create.disabled = true;
  const notice = el('p', 'muted', 'Choose a provider and an available model.');
  notice.setAttribute('role', 'status');
  actions.append(reload, create); form.append(actions, notice); host.before(form);
  let choices: ChatModelOption[] = [], requestId = 0, saving = false, draftKey = crypto.randomUUID();
  const paintEfforts = () => {
    const selected = choices.find(row => row.id === model.value);
    const previous = effort.value;
    effort.replaceChildren(option('', 'Model default'), ...(selected?.efforts ?? []).map(level => option(level, selected?.effortLabels?.[level] ?? EFFORT_NAMES[level] ?? level)));
    if (Array.from(effort.options).some(row => row.value === previous)) effort.value = previous;
    effort.disabled = !selected?.efforts.length;
    create.disabled = saving || !source.value || !selected;
  };
  const loadModels = async (discover = false) => {
    const sequence = ++requestId, selectedProvider = provider.value as ChatProvider;
    const old = model.value; choices = []; model.replaceChildren(option('', 'Loading models…')); paintEfforts();
    reload.disabled = true;
    try {
      const catalog = await run(discover ? window.api.requestChatModels(selectedProvider) : window.api.getChatModels(selectedProvider));
      if (sequence !== requestId) return;
      choices = catalog?.state === 'ready' ? catalog.models : [];
      model.replaceChildren(option('', 'Choose an available model'), ...choices.map(row => option(row.id, row.label)));
      if (choices.some(row => row.id === old)) model.value = old;
      notice.textContent = choices.length ? 'Provider and model are saved per job; normal chat defaults do not change them.' : 'No verified models. Enable the provider if needed and refresh its catalog.';
      paintEfforts();
    } finally { if (sequence === requestId) reload.disabled = false; }
  };
  const loadSources = async (initial = false) => {
    const rows = await run(window.api.listSessions({ limit: 100 }));
    if (!rows) return;
    const old = source.value;
    source.replaceChildren(option('', 'Choose a source chat'), ...rows.sessions.filter(row => row.conversationId &&
      row.origin?.kind !== 'worker' && row.origin?.kind !== 'helper').map(row => option(row.id, row.title)));
    if (old && Array.from(source.options).some(row => row.value === old)) source.value = old;
    else if (rows.activeId && Array.from(source.options).some(row => row.value === rows.activeId)) {
      source.value = rows.activeId;
      const active = rows.sessions.find(row => row.id === rows.activeId);
      const id = chatProviderForStoredConversation(active?.conversationId);
      if (id && initial && requestId === 0) provider.value = id;
    }
    paintEfforts();
  };
  source.onchange = paintEfforts;
  provider.onchange = () => { model.value = ''; effort.value = ''; void loadModels(); };
  model.onchange = () => { effort.value = ''; paintEfforts(); };
  reload.onclick = () => { void loadModels(true); };
  form.onsubmit = async event => {
    event.preventDefault();
    const selected = choices.find(row => row.id === model.value);
    if (saving || !selected || !source.value) return;
    saving = true; paintEfforts();
    try {
      const result = await run(window.api.createCronJob({ key: draftKey, sourceSessionId: source.value,
        title: title.value, message: message.value, cron: cron.value, runProvider: provider.value as ChatProvider,
        model: selected.id, reasoningEffort: (effort.value || null) as ReasoningEffort | null,
        ...(selected.nativeSurface ? { modelSurface: selected.nativeSurface } : {}) }));
      if (result) {
        notice.textContent = 'Saved. Next run: ' + new Date(result.nextRunAt).toLocaleString();
        draftKey = crypto.randomUUID(); title.value = ''; message.value = ''; await refresh();
      }
    } finally { saving = false; paintEfforts(); }
  };
  let busy = false, signature = '';
  const paint = (rows: ChatSchedule[]) => {
    const next = JSON.stringify(rows); if (next === signature) return; signature = next;
    host.replaceChildren();
    if (!rows.length) { host.append(el('p', 'muted', () => t('No scheduled jobs yet. Create a cron job above or ask the agent to schedule a check.'))); return; }
    for (const schedule of rows) {
      const row = el('div', 'setting'); const text = el('span', 'setting-text');
      text.append(el('b', '', schedule.title));
      text.append(el('em', '', `${chatProviderLabel(schedule.runProvider ?? schedule.provider)} · ${schedule.cron ? 'Cron: ' + schedule.cron + ' · Fresh chat' : schedule.intervalMinutes + ' min'} · ${schedule.enabled ? new Date(schedule.nextRunAt).toLocaleString() : t('Cancelled')}`));
      if (schedule.cron) text.append(el('em', '', (schedule.model ?? 'Unspecified') + ' · ' + (schedule.reasoningEffort ? EFFORT_NAMES[schedule.reasoningEffort] : 'Model default')));
      const latest = schedule.runs.at(-1);
      if (schedule.lastError || latest?.detail) text.append(el('em', 'error', schedule.lastError || latest!.detail!));
      else if (latest) text.append(el('em', '', `${t('Last scheduled message')}: ${latest.state}`));
      text.append(el('em', '', schedule.message)); row.append(text);
      if (schedule.enabled) {
        const cancel = el('button', 'btn', () => t('Cancel schedule')) as HTMLButtonElement; cancel.type = 'button';
        cancel.onclick = async () => { cancel.disabled = true; try { await run(window.api.cancelSchedule(schedule.id)); await refresh(); } finally { cancel.disabled = false; } };
        row.append(cancel);
      }
      host.append(row);
    }
  };
  const refresh = async () => {
    if (busy) return; busy = true;
    try { const rows = await run(window.api.listSchedules()); if (Array.isArray(rows)) paint(rows); }
    finally { busy = false; }
  };
  refreshButton.onclick = () => { void refresh(); void loadSources(); };
  const timer = window.setInterval(() => { if (!document.hidden && host.offsetParent !== null) void refresh(); }, 5000);
  window.addEventListener('unload', () => window.clearInterval(timer), { once: true });
  void refresh(); void loadSources(true).then(() => { if (requestId === 0) void loadModels(); });
}
