import { calendarCron, scheduleCadence, type ChatSchedule, type ScheduleFrequency } from '../shared/chat-schedules.js';
import { el } from './dom.js';
import { currentLanguage, t } from './i18n.js';
import { CHAT_PROVIDERS, chatProviderLabel, chatProviderForStoredConversation, type ChatProvider } from '../shared/chat-provider.js';
import { EFFORT_NAMES, type ChatModelCatalog, type ChatModelOption } from '../shared/chat-models.js';
import type { ReasoningEffort, SessionSummary } from '../shared/session.js';
import type { SessionListCursor } from '../preload/index.js';
import type { LocalProject } from '../shared/projects.js';

const control = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const input = (id: string) => control<HTMLInputElement>(id);
const select = (id: string) => control<HTMLSelectElement>(id);
const button = (id: string) => control<HTMLButtonElement>(id);
const option = (value: string, label: string) => {
  const node = document.createElement('option');
  node.textContent = label;
  node.value = value;
  return node;
};

function setOptions(control: HTMLSelectElement, options: HTMLOptionElement[], preferred = control.value): void {
  control.replaceChildren(...options);
  if (options.some(row => row.value === preferred)) control.value = preferred;
}

export function initChatSchedules(): void {
  const host = document.getElementById('chatSchedules');
  const dialog = control<HTMLDialogElement>('cronJobDialog');
  if (!host || !dialog) return;
  const refreshButton = button('refreshChatSchedules'), add = button('addCronJob'), create = button('saveCronJob');
  const close = button('closeCronJob'), more = button('cronMoreChats'), reloadModels = button('cronRefreshModels');
  const sourceKind = select('cronSourceKind'), project = select('cronProject'), chat = select('cronSourceChat');
  const provider = select('cronProvider'), model = select('cronModel'), effort = select('cronEffort');
  const frequency = select('cronFrequency'), time = input('cronTime'), weekday = select('cronWeekday');
  const monthDay = input('cronMonthDay'), minute = input('cronMinute'), name = input('cronName');
  const form = control<HTMLFormElement>('cronJobForm'), message = control<HTMLTextAreaElement>('cronMessage');
  const sourceStatus = control('cronSourceStatus'), modelStatus = control('cronModelStatus');
  const formError = control('cronFormError'), listStatus = control('cronListStatus'), actionStatus = control('cronActionStatus');
  const deleteDialog = control<HTMLDialogElement>('deleteCronDialog');
  const deleteButton = button('confirmDeleteCron');
  let draftKey = crypto.randomUUID(), saving = false;
  let projects: LocalProject[] = [], sessions: SessionSummary[] = [];
  let chatCursor: SessionListCursor | null = null, sourceRevision = 0, loadingSources = false;
  let models: ChatModelOption[] = [], modelRevision = 0;
  let listRevision = 0, signature = '', mutating = false, deleteId: string | null = null;

  const setStatus = (node: HTMLElement, text: string) => {
    node.textContent = text;
    node.hidden = !text;
  };
  const isChat = () => sourceKind.value === 'chat';
  const modelKey = (row: ChatModelOption) => JSON.stringify([row.id, row.nativeSurface]);
  const pickedModel = () => models.find(row => modelKey(row) === model.value);
  const cron = () => calendarCron(frequency.value as ScheduleFrequency, time.value, Number(weekday.value),
    monthDay.valueAsNumber, minute.valueAsNumber);

  const updateSubmit = () => {
    create.disabled = saving || !pickedModel() || !(isChat() ? chat.value : project.value);
  };
  const paintCadence = () => {
    control('cronWeekdayField').hidden = frequency.value !== 'weekly';
    control('cronMonthDayField').hidden = frequency.value !== 'monthly';
    monthDay.disabled = frequency.value !== 'monthly';
    control('cronTimeField').hidden = time.disabled = frequency.value === 'hourly';
    control('cronMinuteField').hidden = minute.disabled = frequency.value !== 'hourly';
    try {
      setStatus(control('cronPreview'), scheduleCadence({ cron: cron() }, currentLanguage()) + ' · This computer’s local time');
    } catch (error) {
      setStatus(control('cronPreview'), (error as Error).message);
    }
  };

  const paintEfforts = (preferred = effort.value) => {
    const selected = pickedModel();
    setOptions(effort, [option('', 'Model default'), ...(selected?.efforts ?? [])
      .map(level => option(level, selected?.effortLabels?.[level] ?? EFFORT_NAMES[level] ?? level))], preferred);
    effort.disabled = !selected?.efforts.length;
    updateSubmit();
  };
  const paintModels = (catalog: ChatModelCatalog | null, preferred?: string) => {
    models = catalog?.state === 'ready' ? catalog.models : [];
    setOptions(model, [option('', models.length ? 'Choose a model' : 'No models available'), ...models
      .map(row => option(modelKey(row), row.label + (row.nativeSurface === 'work' ? ' · Work' : '')))], preferred);
    setStatus(modelStatus, models.length ? '' : catalog?.state === 'pending' ? 'Checking for models…'
      : 'Refresh models or enable this provider in Settings.');
    paintEfforts();
  };
  const loadModels = async (discover = false) => {
    const revision = ++modelRevision, selected = provider.value as ChatProvider, previous = model.value;
    reloadModels.disabled = true;
    setStatus(modelStatus, 'Checking for models…');
    try {
      const result = await (discover ? window.api.requestChatModels(selected) : window.api.getChatModels(selected));
      if (revision !== modelRevision) return;
      paintModels(result.ok ? result.data : null, previous);
      if (!result.ok) setStatus(modelStatus, result.error);
    } finally {
      if (revision === modelRevision) reloadModels.disabled = false;
    }
  };

  const paintChats = (preferred: string) => {
    setOptions(chat, [option('', 'Choose a source chat'), ...sessions.map(row => {
      const group = projects.find(item => item.id === row.projectId)?.name;
      const origin = chatProviderForStoredConversation(row.conversationId)!;
      return option(row.id, [row.title || 'Untitled chat', group, chatProviderLabel(origin)].filter(Boolean).join(' · '));
    })], preferred);
    more.hidden = !chatCursor;
    more.disabled = loadingSources;
    updateSubmit();
  };
  const loadChats = async (append = false) => {
    const revision = ++sourceRevision, previous = chat.value, projectId = project.value;
    if (!append) {
      chatCursor = null;
      sessions = [];
      paintChats('');
    }
    if (!isChat()) {
      loadingSources = false;
      setStatus(sourceStatus, projects.length ? '' : 'No projects are available. Create a project or choose an existing chat.');
      return;
    }
    loadingSources = more.disabled = true;
    setStatus(sourceStatus, 'Loading chats…');
    try {
      const result = await window.api.listSessions({ limit: 60, ...(projectId ? { projectId } : {}),
        ...(chatCursor ? { cursor: chatCursor } : {}) });
      if (revision !== sourceRevision) return;
      if (!result.ok) {
        setStatus(sourceStatus, result.error);
        return;
      }
      const visible = result.data.sessions.filter(row => chatProviderForStoredConversation(row.conversationId) &&
        row.origin?.kind !== 'worker' && row.origin?.kind !== 'helper');
      const seen = new Set(sessions.map(row => row.id));
      sessions.push(...visible.filter(row => !seen.has(row.id)));
      chatCursor = result.data.nextCursor ?? null;
      paintChats(previous || result.data.activeId || '');
      setStatus(sourceStatus, sessions.length ? '' : chatCursor ? 'No eligible chats on this page. Load older chats to continue.'
        : 'No eligible chats found. Choose another project or use Project as the source.');
    } finally {
      if (revision === sourceRevision) loadingSources = more.disabled = false;
    }
  };
  const paintSources = () => {
    control('cronChatField').hidden = !isChat();
    control('cronProjectLabel').textContent = isChat() ? 'Filter by project' : 'Project';
    project.required = !isChat();
    chat.required = isChat();
    const projectOptions = projects.map(row => option(row.id, row.name));
    setOptions(project, [option('', isChat() ? 'All chats' : 'Choose a project'), ...projectOptions]);
    void loadChats();
    updateSubmit();
  };

  const refresh = async () => {
    const revision = ++listRevision;
    const reply = await window.api.listSchedules();
    if (revision !== listRevision) return;
    if (!reply.ok || !Array.isArray(reply.data)) {
      setStatus(listStatus, reply.ok ? 'Could not load scheduled jobs.' : reply.error);
      return;
    }
    setStatus(listStatus, '');
    paintJobs(reply.data);
  };
  const changeJob = async (job: ChatSchedule) => {
    if (mutating) return;
    mutating = true;
    setStatus(actionStatus, '');
    try {
      const reply = await (job.enabled ? window.api.cancelSchedule(job.id) : window.api.resumeSchedule(job.id));
      await refresh();
      if (!reply.ok) setStatus(actionStatus, reply.error);
    } finally { mutating = false; }
  };
  const paintJobs = (rows: ChatSchedule[]) => {
    const next = JSON.stringify(rows);
    if (next === signature) return;
    signature = next;
    const expanded = new Set(Array.from(host.querySelectorAll<HTMLDetailsElement>('details[open]'), row => row.dataset.job));
    host.replaceChildren();
    const calendar = rows.filter(job => job.cron);
    const intervals = rows.filter(job => !job.cron);
    if (!calendar.length) {
      const empty = el('div', 'cron-empty');
      empty.append(el('strong', '', () => t('No cron jobs yet')), el('p', '', 'Use Add cron job to schedule your first message.'));
      host.append(empty);
    }
    for (const job of [...calendar, ...intervals]) {
      if (job === intervals[0]) host.append(el('h2', 'cron-list-heading', 'Scheduled checks'));
      const card = el('article', 'cron-job'), heading = el('div', 'cron-job-heading'), actions = el('div', 'cron-actions');
      const summary = el('div', 'cron-job-summary');
      summary.append(el('h3', '', job.title), el('p', '', [scheduleCadence(job, currentLanguage()),
        chatProviderLabel(job.runProvider ?? job.provider), job.model].filter(Boolean).join(' · ')));
      const status = job.enabled ? 'Next run · ' + new Date(job.nextRunAt).toLocaleString() : 'Paused';
      summary.append(el('p', 'cron-hint', status));
      const pause = el('button', 'btn', job.enabled ? 'Pause' : 'Resume') as HTMLButtonElement;
      pause.type = 'button';
      pause.onclick = async () => { pause.disabled = true; try { await changeJob(job); } finally { pause.disabled = false; } };
      const remove = el('button', 'btn', 'Delete') as HTMLButtonElement;
      remove.type = 'button';
      remove.onclick = () => {
        if (mutating) return;
        deleteId = job.id;
        control('deleteCronDescription').textContent = 'Delete “' + job.title + '” and stop future runs? Chats already created will remain.';
        deleteDialog.showModal();
      };
      const latest = job.runs.at(-1);
      actions.append(pause, remove);
      heading.append(summary, actions);
      card.append(heading);
      if (job.lastError) card.append(el('p', 'cron-status', job.lastError));
      const details = document.createElement('details');
      details.dataset.job = job.id;
      details.open = expanded.has(job.id);
      details.append(el('summary', '', 'Message and run details'), el('p', 'cron-job-message', job.message));
      if (job.reasoningEffort) details.append(el('p', 'cron-hint', 'Reasoning effort · ' + EFFORT_NAMES[job.reasoningEffort]));
      if (latest) details.append(el('p', 'cron-hint', 'Last scheduled message · ' + (latest.detail || latest.state)));
      card.append(details);
      host.append(card);
    }
  };

  provider.replaceChildren(...CHAT_PROVIDERS.map(id => option(id, chatProviderLabel(id))));
  provider.onchange = () => { models = []; model.replaceChildren(); paintEfforts(''); void loadModels(); };
  model.onchange = () => paintEfforts('');
  reloadModels.onclick = () => { void loadModels(true); };
  const unsubscribe = window.api.onChatModelsChanged(catalog => {
    if (dialog.open && catalog.provider === provider.value) paintModels(catalog);
  });
  sourceKind.onchange = paintSources;
  project.onchange = () => { if (isChat()) void loadChats(); else updateSubmit(); };
  chat.onchange = updateSubmit;
  more.onclick = () => { if (chatCursor && !loadingSources) void loadChats(true); };
  for (const field of [frequency, time, weekday, monthDay, minute]) field.addEventListener('input', paintCadence);
  add.onclick = async () => {
    dialog.showModal();
    name.focus();
    setStatus(formError, '');
    setStatus(sourceStatus, 'Loading projects…');
    paintCadence();
    updateSubmit();
    void loadModels();
    const reply = await window.api.listProjects();
    if (!dialog.open) return;
    if (reply.ok) {
      projects = reply.data.filter(row => !row.ungrouped).sort((a, b) => a.name.localeCompare(b.name));
      if (!projects.length) sourceKind.value = 'chat';
      paintSources();
    } else {
      setStatus(sourceStatus, reply.error);
    }
  };
  close.onclick = () => { if (!saving) dialog.close(); };
  dialog.addEventListener('cancel', event => { if (saving) event.preventDefault(); });
  form.onsubmit = async event => {
    event.preventDefault();
    const selected = pickedModel();
    if (saving || !selected || !(isChat() ? chat.value : project.value)) return;
    saving = close.disabled = true;
    updateSubmit();
    setStatus(formError, '');
    try {
      const result = await window.api.createCronJob({ key: draftKey,
        ...(isChat() ? { sourceSessionId: chat.value } : { sourceProjectId: project.value }),
        title: name.value, message: message.value, cron: cron(), runProvider: provider.value as ChatProvider,
        model: selected.id, reasoningEffort: (effort.value || null) as ReasoningEffort | null,
        ...(selected.nativeSurface ? { modelSurface: selected.nativeSurface } : {}) });
      if (!result.ok) { setStatus(formError, result.error); return; }
      draftKey = crypto.randomUUID();
      name.value = message.value = '';
      dialog.close();
      add.focus();
      await refresh();
    } catch (error) { setStatus(formError, (error as Error).message); }
    finally { saving = close.disabled = false; updateSubmit(); }
  };
  button('keepCronJob').onclick = () => deleteDialog.close();
  deleteButton.onclick = async () => {
    if (!deleteId || mutating) return;
    const id = deleteId;
    deleteDialog.close();
    mutating = true;
    setStatus(actionStatus, '');
    try {
      const result = await window.api.deleteSchedule(id);
      await refresh();
      if (!result.ok) setStatus(actionStatus, result.error);
      add.focus();
    } finally { mutating = false; }
  };
  refreshButton.onclick = () => { void refresh(); };
  const timer = window.setInterval(() => {
    if (!document.hidden && host.offsetParent !== null && !mutating) void refresh();
  }, 5000);
  window.addEventListener('unload', () => { window.clearInterval(timer); unsubscribe(); }, { once: true });
  void refresh();
}
