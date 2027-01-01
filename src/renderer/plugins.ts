import { providerText } from './provider-text.js';
import { ui, t } from './i18n.js';
import type { AppState } from '../shared/types.js';
import type { PluginSnapshot, PluginView, PluginCatalogEntry, PluginSource, PluginInstallRequest } from '../shared/plugins.js';
import { $, disclosureChevron, el, run, toast } from './dom.js';
import { DEFAULT_CHAT_PROVIDER, chatProviderConnectionsUrl, type ChatProvider } from '../shared/chat-provider.js';

let snapshot: PluginSnapshot = { plugins: [], catalog: [], schemaRevision: 0 };
let epoch = 0;
let appState: AppState | null = null;
const artwork = import.meta.glob('./plugin-icons/*.svg', { eager: true, query: '?url', import: 'default' }) as Record<string, string>;
function button(label: string | (() => string), action: () => void | Promise<void>, primary = false): HTMLButtonElement {
  const node = el('button', `btn${primary ? ' btn-solid' : ''}`, label) as HTMLButtonElement;
  node.type = 'button';
  node.addEventListener('click', async () => {
    if (node.disabled) return;
    node.disabled = true;
    try { await action(); } catch (error) { toast(error instanceof Error ? error.message : t('Plugin operation failed')); }
    finally { node.disabled = false; }
  });
  return node;
}
interface Installation {
  key: string;
  name: string;
  state: 'installing' | 'success' | 'error';
  detail?: string;
  plugin?: PluginView;
}
let installation: Installation | undefined;
const installLabels = new WeakMap<HTMLButtonElement, () => string>();
function paintInstallation(): void {
  const state = installation;
  for (const node of document.querySelectorAll<HTMLButtonElement>('[data-plugin-install]')) {
    node.disabled = state?.state === 'installing';
    node.setAttribute('aria-busy', String(state?.state === 'installing' && state.key === node.dataset.pluginInstall));
    ui(node, 'textContent', () => state?.state === 'installing' && state.key === node.dataset.pluginInstall
      ? t('Installing…') : installLabels.get(node)!());
  }
  const message = () => !state ? '' : state.state === 'installing' ? t('Installing {0}…', [state.name])
    : state.state === 'error' ? t('Could not install {0}. {1}', [state.name, state.detail ?? t('Plugin operation failed')])
    : state.plugin?.status === 'needs-auth' ? t('{0} installed. Sign in to finish connecting.', [state.name])
    : state.plugin?.status === 'error' ? t('{0} installed, but could not connect. Open the plugin for details.', [state.name])
    : state.plugin?.status === 'ready' && state.plugin.tools.length ? t('{0} installed and ready.', [state.name])
    : t('{0} installed. Check its connection in the plugin details.', [state.name]);
  for (const region of document.querySelectorAll<HTMLElement>('[data-plugin-install-status]')) {
    region.hidden = !state;
    region.dataset.state = state?.state ?? '';
    region.replaceChildren();
    if (!state) continue;
    if (state.state === 'installing') {
      const progress = document.createElement('progress');
      ui(progress, 'aria-label', () => t('Installing {0}', [state.name]));
      region.append(progress);
    }
    region.append(el('span', '', message));
    if (state.state !== 'installing' && region.id === 'pluginsInstallStatus') region.append(button(() => t('Dismiss'), () => {
      installation = undefined; paintInstallation();
    }));
  }
}
function installButton(label: () => string, key: string, action: () => Promise<void>): HTMLButtonElement {
  const node = button(label, action, true);
  node.dataset.pluginInstall = key; installLabels.set(node, label);
  node.disabled = installation?.state === 'installing';
  return node;
}
function installationStatus(body: HTMLElement): void {
  const region = el('div', 'plugin-install-status');
  region.dataset.pluginInstallStatus = ''; region.setAttribute('role', 'status'); region.setAttribute('aria-live', 'polite');
  body.append(region);
}
async function installPlugin(key: string, name: string, request: PluginInstallRequest): Promise<boolean> {
  // The existing manager serializes installations. Keep one visible UI operation
  // through dialog closure/reopening instead of enqueuing a second install.
  if (installation?.state === 'installing') return false;
  const before = new Set(snapshot.plugins.map(plugin => plugin.id));
  const ownEpoch = ++epoch;
  const own: Installation = { key, name, state: 'installing' };
  installation = own; paintInstallation();
  try {
    const reply = await window.api.pluginsInstall(request);
    if (!reply.ok) throw new Error(t(reply.error));
    own.plugin = reply.data.plugins.find(plugin => !before.has(plugin.id));
    if (ownEpoch === epoch) snapshot = reply.data;
    else await refreshPlugins();
    own.name = own.plugin?.name ?? name;
    own.state = 'success';
    renderInstalled();
    toast(own.plugin?.status === 'needs-auth' ? t('{0} installed. Sign in to finish connecting.', [own.name]) : t('{0} installed.', [own.name]));
    return true;
  } catch (error) {
    own.state = 'error'; own.detail = error instanceof Error ? error.message : t('Plugin operation failed');
    return false;
  } finally { paintInstallation(); }
}
/**
 * A disclosure headline with the app's chevron, the only sign it opens once the native marker is
 * hidden. The words sit in their own span, so a language change rewrites them without the chevron.
 */
function disclosureSummary(label: () => string): HTMLElement {
  const summary = el('summary');
  summary.append(disclosureChevron('details-chevron'), el('span', '', label));
  return summary;
}
function art(id: string): HTMLElement {
  const img = document.createElement('img'); img.className = 'plugin-icon'; img.alt = '';
  img.src = artwork[`./plugin-icons/${id}.svg`] ?? artwork['./plugin-icons/custom.svg']!; return img;
}
function field(parent: HTMLElement, label: string | (() => string), value = '', secret = false, hint: string | (() => string) = ''): HTMLInputElement {
  const wrap = el('label', 'plugin-field'); const input = document.createElement('input');
  input.type = secret ? 'password' : 'text'; input.value = value;
  if (secret) { input.autocomplete = 'new-password'; input.spellcheck = false; }
  wrap.append(el('span', '', label), input); if (hint) wrap.append(el('small', 'muted', hint)); parent.append(wrap); return input;
}
function dialog(title: string | (() => string)): { box: HTMLDialogElement; body: HTMLElement } {
  document.querySelector('#pluginDialog')?.remove();
  const box = document.createElement('dialog'); box.id = 'pluginDialog'; box.className = 'plugin-dialog';
  const head = el('div', 'plugin-dialog-head'); const heading = el('h2', '', title); heading.id = 'pluginDialogTitle';
  box.setAttribute('aria-labelledby', heading.id); head.append(heading, button(() => t("Close"), () => box.close()));
  const body = el('div', 'plugin-dialog-body'); box.append(head, body);
  box.addEventListener('close', () => box.remove()); document.body.append(box); box.showModal(); return { box, body };
}
async function mutate(work: ReturnType<typeof window.api.pluginsSnapshot>, notify = true): Promise<boolean> {
  const own = ++epoch; const result = await run(work);
  if (!result) return false;
  if (own === epoch) { snapshot = result; renderInstalled(); }
  if (notify) toast(t("Plugin settings saved. Discover the current tools through {0} in {1}.", [pluginsConnectorName(), providerName()]));
  return true;
}
/** This computer's Plugins connector name, which carries its suffix when one is set. */
function pluginsConnectorName(): string {
  return appState?.status.surfaces.find(item => item.id === 'core')?.connectorName ?? 'OneCode Core';
}
function provider(): ChatProvider { return appState?.config.ui?.chatProvider ?? DEFAULT_CHAT_PROVIDER; }
function providerName(): string { return t("the provider"); }
function providerPluginsUrl(): string {
  return chatProviderConnectionsUrl(provider());
}
export async function refreshPlugins(): Promise<void> { await mutate(window.api.pluginsSnapshot(), false); }
export function applyPluginsState(next: AppState): void {
  appState = next;
  const surface = next.status.surfaces.find((item) => item.id === 'core');
  const status = $('pluginsConnectionStatus');
  const contacted = surface?.state === 'live' && !!surface.lastRequestAt;
  const configured = surface?.state === 'live';
  $('pluginsSetupTitle').closest<HTMLElement>('.plugin-connection')!.hidden = configured;
  $('pluginsSetupTitle').closest('.plugin-connection')!.classList.toggle('is-configured', configured);
  const selectedProvider = providerName();
  ui($('pluginsSetupTitle'), 'textContent', () => t('OneCode connection'));
  ui($('pluginsSetupHint'), 'textContent', () => configured
    ? t('Your enabled integrations are available through {0}. No additional provider connector is needed.', [pluginsConnectorName()])
    : t("Add {0} to {1} once, so it can use your installed plugins.", [pluginsConnectorName(), selectedProvider]));
  ui($('pluginsSetupLink'), 'textContent', () => t('OneCode connection'));
  ui($('pluginsRefreshName'), 'textContent', pluginsConnectorName);
  ui($('pluginsProviderName'), 'textContent', () => selectedProvider);
  ui($('pluginsOpenGemini'), 'textContent', () => t("Open {0} plugins", [selectedProvider]));
  $('pluginsOpenGemini').hidden = configured;
  $('pluginsSetupLink').classList.toggle('btn-solid', !configured);
  ui(status, 'textContent', () => surface?.state === 'live'
    ? contacted ? t("Connected to {0}", [selectedProvider]) : t("Plugin online · waiting for {0}", [selectedProvider])
    : configured ? t("OneCode Plugins offline") : t("Setup required · connect your plugins"));
  status.dataset.live = String(surface?.state === 'live');
  ui(status, 'title', () => t(surface?.detail ?? ''));
  const setupStatus = document.getElementById('pluginSetupStatus');
  if (setupStatus) ui(setupStatus, 'textContent', () => surface?.state === 'live'
    ? t("{0} tools available · {1}", [surface.tools.length, surface.lastRequestAt ? t("Connected to {0}", [selectedProvider]) : t("Ready to add in {0}", [selectedProvider])])
    : surface?.state === 'error' ? t(surface.detail) : t("Save your connection below to make enabled plugins available in {0}.", [selectedProvider]));
}
function showConnection(): void {
  if (!appState) { toast(t('Connection settings are still loading.')); return; }
  const { config, status } = appState;
  const surface = status.surfaces.find(item => item.id === 'core');
  const { body } = dialog(() => t('OneCode connection'));
  body.append(el('p', '', () => t('Use the same OneCode connector as files and terminal. Enabled integrations are discovered through its plugins tool.')));
  const copy = (label: string, value: string) => {
    const input = field(body, label, value); input.readOnly = true;
    const row = el('div', 'plugin-setup-copy'); input.replaceWith(row);
    row.append(input, button(() => t('Copy'), async () => { await run(window.api.writeClipboard(value)); }));
  };
  copy(t('Name'), pluginsConnectorName());
  const url = surface?.publicUrl ?? (config.tunnel.kind === 'manual' ? surface?.localUrl : null);
  if (url) copy(t('MCP server URL'), url);
  body.append(el('p', 'hint', () => t('If OneCode is already connected in your provider, no additional connector is needed. Use Setup for connection settings.')));
  body.append(button(() => t('Open provider plugins'), async () => { await run(window.api.openLink(providerPluginsUrl())); }));
}
function renderInstalled(): void {
  const list = $('pluginsInstalled');
  list.replaceChildren(); ui($('pluginsCount'), 'textContent', () => t("{0} installed", [snapshot.plugins.length]));
  const query = $<HTMLInputElement>('pluginsSearch').value.trim().toLowerCase();
  const matches = (name: string, description = '') => `${name} ${description}`.toLowerCase().includes(query);
  if (!snapshot.plugins.length) {
    const empty = el('div', 'plugin-empty'); empty.append(art('custom'), el('h2', '', () => t("A little more possibility")), el('p', 'muted', () => t("Add a plugin below to bring memory, creative tools and browser automation into your chats.")), button(() => t("Add your first plugin"), showCatalog, true)); list.append(empty);
  }
  for (const plugin of snapshot.plugins) {
    const recipe = snapshot.catalog.find(entry => entry.id === plugin.catalogId);
    const description = recipe ? t(recipe.description) : (plugin.source.kind === 'remote' ? t("Your connected MCP server.") : t("Your local MCP integration."));
    if (!matches(plugin.name, description)) continue;
    const card = el('article', 'plugin-card');
    const open = button('', () => showPlugin(plugin)); open.className = 'plugin-entry';
    const title = el('div', 'plugin-card-title');
    title.append(el('h2', '', plugin.name));
    ui(open, 'aria-label', () => t("Open {0}", [plugin.name]));
    const status = () => plugin.status === 'error' ? t("Needs attention") : plugin.status === 'needs-auth' ? t("Sign in needed") : plugin.status === 'authenticating' ? t("Signing in…") : plugin.status === 'ready' && plugin.tools.length ? t("Ready") : plugin.status === 'ready' ? t("Connected · no tools") : plugin.status === 'connecting' ? t("Connecting…") : plugin.status === 'disabled' ? t("Disabled") : t("Check connection");
    const count = plugin.tools.filter(tool => tool.enabled).length;
    const foot = el('div', 'plugin-card-foot');
    foot.append(el('span', `pill${plugin.status === 'ready' && plugin.tools.length ? ' is-live' : plugin.status === 'error' ? ' is-error' : ''}`, status));
    if (plugin.error) foot.append(el('span', 'plugin-card-error', plugin.error));
    foot.append(el('span', 'plugin-tool-count', () => t(count === 1 ? '{0} tool enabled' : '{0} tools enabled', [count])));
    title.append(foot); open.append(art(recipe?.icon ?? plugin.catalogId ?? 'custom'), title);
    const menu = document.createElement('details'); menu.className = 'plugin-menu';
    const summary = el('summary', '', '•••'); ui(summary, 'aria-label', () => t("Actions for {0}", [plugin.name]));
    const actions = el('div', 'plugin-menu-actions');
    actions.append(button(() => plugin.enabled ? t("Disable") : t("Enable"), async () => { await mutate(window.api.pluginsSetEnabled(plugin.id, !plugin.enabled)); }), button(() => t("Configure"), () => showConfigure(plugin)), button(() => t("Restart"), async () => { await mutate(window.api.pluginsRestart(plugin.id)); }), button(() => t("Update"), async () => { await mutate(window.api.pluginsUpdate(plugin.id)); }));
    const uninstall = button(() => t("Uninstall"), () => showUninstall(plugin)); uninstall.classList.add('plugin-destructive'); actions.append(uninstall);
    menu.append(summary, actions); card.append(open, menu);
    list.append(card);
  }
  if (snapshot.plugins.length && !list.children.length) list.append(el('p', 'plugin-no-results muted', () => t("No installed plugins match your search.")));
  renderCatalog($('pluginsExplore'), query);
  paintInstallation();
  const catalog = document.querySelector<HTMLElement>('#pluginDialog [data-plugin-catalog]');
  if (catalog) renderCatalog(catalog);
  // Keep an open detail view on the same plugin after a tool or status change.
  const detail = document.querySelector<HTMLElement>('#pluginDialog [data-plugin-detail]');
  if (detail) { const current = snapshot.plugins.find(plugin => plugin.id === detail.dataset.pluginDetail); if (current) renderPluginTools(detail, current); }
}
/** Installation identity, not enabled state or a user-edited display name, owns catalog membership. */
function availableRecipes(): PluginCatalogEntry[] {
  return snapshot.catalog.filter(recipe => !snapshot.plugins.some(plugin =>
    plugin.catalogId === recipe.id || (plugin.source.kind === recipe.source.kind && (
      ((recipe.source.kind === 'npm' || recipe.source.kind === 'python') && plugin.source.package === recipe.source.package) ||
      (recipe.source.kind === 'remote' && plugin.source.url === recipe.source.url)
    ))
  ));
}
function renderCatalog(parent: HTMLElement, query = ''): void {
  parent.replaceChildren();
  for (const recipe of availableRecipes().filter(entry => `${entry.name} ${entry.description} ${t(entry.description)}`.toLowerCase().includes(query))) {
    const card = button('', () => showRecipe(recipe)); card.className = 'plugin-catalog-card';
    const text = el('span', 'plugin-card-title'); text.append(el('h3', '', recipe.name), el('p', 'muted', () => t(recipe.description)));
    card.append(art(recipe.icon), text); parent.append(card);
  }
  if (!parent.children.length) parent.append(el('p', 'plugin-no-results muted', () => query
    ? t("No matching plugins available to add.") : t("All catalog plugins are installed. You can also add your own MCP server.")));
}
function renderPluginTools(parent: HTMLElement, plugin: PluginView): void {
    const published = plugin.tools.filter(tool => tool.published).length;
    const publication = plugin.tools.some(tool => tool.published !== undefined) ? providerText(" · {0} available in Gemini", [published]) : '';
    parent.replaceChildren();
    if (plugin.status === 'needs-auth' || plugin.status === 'authenticating') {
      const auth = el('div', 'plugin-auth');
      auth.append(el('p', '', () => plugin.status === 'authenticating' ? t("Finish signing in through your browser.") : t("Sign in to {0} to connect your account.", [plugin.name])));
      auth.append(plugin.status === 'authenticating'
        ? button(() => t("Cancel sign-in"), async () => { await mutate(window.api.pluginsCancelAuthentication(plugin.id), false); })
        : button(() => t("Sign in"), async () => { await mutate(window.api.pluginsAuthenticate(plugin.id), false); }, true));
      parent.append(auth);
    }
    parent.append(el('h3', '', () => t("Tools")), el('p', 'plugin-tools-summary', () => providerText("{0}/{1} enabled{2} · This plugin only · Refresh Gemini after changes", [plugin.tools.filter(tool => tool.enabled).length, plugin.tools.length, publication])));
    if (plugin.error) parent.append(el('p', 'plugin-error', plugin.error));
    const tools = el('div', 'plugin-tools');
    for (const tool of plugin.tools) {
      const row = el('label', 'plugin-tool'); const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.checked = tool.enabled; checkbox.disabled = !plugin.enabled;
      checkbox.addEventListener('change', async () => { checkbox.disabled = true; if (!await mutate(window.api.pluginsSetToolEnabled(plugin.id, tool.name, checkbox.checked))) { checkbox.checked = tool.enabled; checkbox.disabled = !plugin.enabled; } });
      const text = el('span'); text.append(el('b', '', tool.name), el('small', 'muted', tool.description || tool.exposedName));
      if (tool.enabled && tool.published === false) text.append(el('small', 'muted', () => tool.exposureError ?? providerText("Not available in Gemini. Check this plugin’s connection.")));
      row.append(checkbox, text); tools.append(row);
    }
    parent.append(tools);
}
function showPlugin(plugin: PluginView): void {
  const recipe = snapshot.catalog.find(entry => entry.id === plugin.catalogId);
  const { body } = dialog(plugin.name);
  const hero = el('div', 'plugin-detail-hero');
  const intro = el('div', 'plugin-detail-intro');
  const configure = button(() => t("Configure Plugin"), () => showConfigure(plugin), true); configure.classList.add('plugin-configure');
  intro.append(el('p', '', () => recipe ? t(recipe.description) : t("Your own MCP server, available in your conversations.")), configure);
  hero.append(art(recipe?.icon ?? plugin.catalogId ?? 'custom'), intro); body.append(hero);
  if (recipe?.instructions.length) {
    const setup = el('section', 'plugin-setup'); setup.append(el('h3', '', () => t('Finish setup')));
    if (recipe.id === 'blender') {
      const saved = el('p', 'hint'); saved.setAttribute('role', 'status');
      const download = button(() => t('Download Blender add-on'), async () => {
        ui(download, 'textContent', () => t('Saving add-on…'));
        try {
          const file = await run(window.api.pluginsExportCompanion(plugin.id));
          if (file) ui(saved, 'textContent', () => t('Add-on saved to {0}. Install this file in Blender, then follow the steps below.', [file]));
        } finally { ui(download, 'textContent', () => t('Download Blender add-on')); }
      }, true);
      setup.append(download, saved);
    }
    const steps = el('ol', 'plugin-steps');
    for (const step of recipe.instructions) steps.append(el('li', '', () => t(step)));
    setup.append(steps, button(() => t('Check connection'), async () => { await mutate(window.api.pluginsRestart(plugin.id), false); }));
    body.append(setup);
  }
  const tools = el('section', 'plugin-detail-tools'); tools.dataset.pluginDetail = plugin.id; renderPluginTools(tools, plugin); body.append(tools);
  const about = document.createElement('details'); about.className = 'plugin-about'; about.append(disclosureSummary(() => t("About this plugin")));
  about.append(el('p', 'plugin-source', plugin.source.url ?? plugin.source.package ?? plugin.source.command ?? plugin.source.kind), el('p', 'muted', () => `${plugin.version || t("Custom version")} · ${plugin.license || t("License not supplied")}`), el('p', '', () => t("Runs while installed and enabled, including after reopening the app. Disable or uninstall it to stop its connection. Restart reconnects and refreshes its tools.")));
  if (plugin.homepage ?? recipe?.homepage) about.append(button(() => t("Open upstream project"), async () => { await run(window.api.openLink((plugin.homepage ?? recipe!.homepage)!)); }));
  body.append(about);
}
function showUninstall(plugin: PluginView): void {
  const { box, body } = dialog(() => t("Uninstall {0}?", [plugin.name]));
  body.append(el('p', '', () => t("This stops its connection and deletes the installation, its OneCode-managed local data and stored credentials. Back up any plugin data you need first. External application data is not removed.")), button(() => t("Uninstall plugin"), async () => { if (await mutate(window.api.pluginsUninstall(plugin.id))) box.close(); }, true));
}
function showConfigure(plugin: PluginView): void {
  const { box, body } = dialog(() => t("Configure {0}", [plugin.name])); const config = new Map<string, HTMLInputElement>(); const secrets = new Map<string, HTMLInputElement>();
  const name = field(body, () => t("Display name"), plugin.name);
  for (const item of plugin.fields ?? snapshot.catalog.find((entry) => entry.id === plugin.catalogId)?.fields ?? [])
    (item.secret ? secrets : config).set(item.key, field(body, item.label, item.secret ? '' : plugin.config[item.key] ?? '', item.secret, () => item.secret ? t("Leave empty to keep the saved credential.") : item.placeholder ?? ''));
  for (const [key, value] of Object.entries(plugin.config)) if (!config.has(key)) config.set(key, field(body, key, value));
  for (const key of plugin.credentialKeys) if (!secrets.has(key)) secrets.set(key, field(body, key, '', true, () => t("Leave empty to keep the saved credential.")));
  const removeExaKey = plugin.catalogId === 'exa' && plugin.credentialKeys.includes('x-api-key') ? document.createElement('input') : null;
  if (removeExaKey) {
    removeExaKey.type = 'checkbox';
    const label = el('label', 'setting');
    label.append(el('span', 'setting-text', () => t('Remove the API key and use keyless Exa')), removeExaKey);
    body.append(label);
  }
  const source = field(body, () => t("Server configuration (JSON)"), JSON.stringify(plugin.source), false, () => t("Keep credentials in the secure fields, not in command arguments or URLs."));
  const extraConfig = field(body, () => t("Additional configuration (JSON object)"), '{}', false, () => t("Non-secret settings and environment variables only."));
  const extraKey = field(body, () => t("Additional credential name (optional)"), '', false, () => t("Environment variable for local servers; header name for remote servers.")); const extraValue = field(body, () => t("Additional credential value"), '', true);
  const longestCall = field(body, () => t("Longest call (seconds)"), String(plugin.longestCallSeconds ?? 120), false, () => t("1–1800 seconds per call; default 120. Changing only this limit does not restart the plugin."));
  longestCall.type = 'number'; longestCall.min = '1'; longestCall.max = '1800'; longestCall.step = '1';
  body.append(button(() => t("Save"), async () => {
    const longestCallSeconds = Number(longestCall.value);
    if (!longestCall.value.trim() || !Number.isInteger(longestCallSeconds) || longestCallSeconds < 1 || longestCallSeconds > 1800) {
      longestCall.focus(); throw new Error(t("Enter a whole number from 1 to 1800 seconds."));
    }
    const credentials = Object.fromEntries([...secrets].filter(([, input]) => input.value).map(([key, input]) => [key, input.value]));
    if (extraKey.value.trim() && extraValue.value) credentials[extraKey.value.trim()] = extraValue.value;
    if (removeExaKey?.checked) credentials['x-api-key'] = '';
    const additions: unknown = JSON.parse(extraConfig.value);
    if (!additions || typeof additions !== 'object' || Array.isArray(additions) || !Object.values(additions).every((value) => typeof value === 'string')) throw new Error(t("Additional configuration must be an object of string values."));
    const configuredSource = JSON.parse(source.value) as PluginSource;
    const configuredValues = { ...Object.fromEntries([...config].map(([key, input]) => [key, input.value])), ...additions as Record<string,string> };
    const sourceChanged = JSON.stringify(configuredSource) !== JSON.stringify(plugin.source);
    const otherChanges = name.value !== plugin.name || sourceChanged || Object.keys(credentials).length > 0 ||
      Object.entries(configuredValues).some(([key, value]) => value !== (plugin.config[key] ?? '') ||
        (Object.hasOwn(additions, key) && !Object.hasOwn(plugin.config, key)));
    const limitOnly = longestCallSeconds !== (plugin.longestCallSeconds ?? 120) && !otherChanges;
    if (await mutate(window.api.pluginsConfigure(plugin.id, limitOnly ? { longestCallSeconds } : { name: name.value,
      ...(sourceChanged ? { source: configuredSource } : {}),
      config: configuredValues, credentials, longestCallSeconds }), !limitOnly)) box.close();
  }, true));
}
function showCatalog(): void {
  const { body } = dialog(() => t("Add a plugin")); body.append(el('p', 'muted', () => providerText("Independent integrations through your OneCode connector. Review each integration’s access and setup before installing.")));
  const grid = el('div', 'plugin-catalog'); grid.dataset.pluginCatalog = ''; renderCatalog(grid);
  body.append(grid, el('h3', '', () => t("Bring your own server"))); const custom = el('div', 'plugin-actions');
  custom.append(button(() => t("Import MCPB bundle"), async () => { const path = await run(window.api.pluginsImportBundle()); if (path) showCustom('mcpb', path); }), button(() => t("npm / Python / executable"), () => showCustom('npm')), button(() => t("Remote MCP URL"), () => showCustom('remote')), button(() => t("GitHub repository"), () => showCustom('github')));
  body.append(custom, el('p', 'hint', () => t("Local plugins run as your OS user and do not inherit OneCode approved-folder restrictions. Install only code you trust.")));
}
function showRecipe(recipe: PluginCatalogEntry): void {
  const { box, body } = dialog(() => t("Set up {0}", [recipe.name])); const header = el('div', 'plugin-card-head'); header.append(art(recipe.icon), el('p', '', () => t(recipe.description))); body.append(header);
  const actions = el('div', 'plugin-actions'); body.append(actions);
  if (recipe.tools?.length) {
    const tools = el('ul', 'plugin-tool-preview'); for (const name of recipe.tools) tools.append(el('li', '', () => t(name)));
    body.append(el('h3', 'plugin-preview-title', () => t("Tool preview")), tools);
  }
  const setup = document.createElement('details'); setup.className = 'plugin-about'; setup.append(disclosureSummary(() => t("Setup requirements")));
  const steps = el('ol', 'plugin-steps'); for (const step of recipe.instructions) steps.append(el('li', '', () => t(step))); setup.append(steps, button(() => t("Open project & setup guide"), async () => { await run(window.api.openLink(recipe.homepage)); })); body.append(setup);
  const values = new Map<string, HTMLInputElement>();
  for (const item of recipe.fields) { const input = field(body, item.label, '', item.secret, item.placeholder); input.required = !!item.required; values.set(item.key, input); }
  const remote = recipe.source.kind === 'remote';
  body.append(el('p', 'hint', () => remote
    ? recipe.source.auth === 'oauth'
      ? t("{0}. Connect your account through the provider. Its plan and usage limits apply.", [recipe.license])
      : t("{0}. The provider’s usage limits apply.", [recipe.license])
    : t("License: {0}. Installation downloads and runs third-party code as your OS user. “Ready” requires a successful connection and tool discovery.", [recipe.license])));
  installationStatus(body);
  actions.append(installButton(() => remote ? t("Add connection") : t("Install and connect"), recipe.id, async () => {
    for (const item of recipe.fields) if (item.required && !values.get(item.key)!.value.trim()) { values.get(item.key)!.focus(); throw new Error(t("{0} is required.", [item.label])); }
    const config: Record<string,string> = {}; const credentials: Record<string,string> = {};
    for (const item of recipe.fields) {
      const value = values.get(item.key)!.value;
      if (!item.secret || value) (item.secret ? credentials : config)[item.key] = value;
    }
    if (await installPlugin(recipe.id, recipe.name, { catalogId: recipe.id, config, credentials })) {
      box.close();
      const installed = snapshot.plugins.find(plugin => plugin.catalogId === recipe.id); if (installed) showPlugin(installed);
    }
  }), button(() => t("Back to plugins"), showCatalog));
  paintInstallation();
}
function showCustom(kind: PluginSource['kind'], path = ''): void {
  const { box, body } = dialog(() => t("Connect your MCP server")); const name = field(body, () => t("Display name"), t("My MCP server"));
  const label = el('label', 'plugin-field'); label.append(el('span', '', () => t("Server type"))); const select = document.createElement('select');
  for (const [value, text] of [['npm',t("npm package")],['python',t("Python package (uv)")],['command',t("Custom executable")],['remote',t("Remote Streamable HTTP")],['github',t("GitHub repository")],['mcpb',t("MCPB bundle")]]) { const option = document.createElement('option'); option.value = value!; option.textContent = text!; select.append(option); }
  select.value = kind; label.append(select); body.append(label);
  const location = field(body, () => t("Package, executable, URL or bundle path"), path); const version = field(body, () => t("Version (npm / Python)"), '', false, () => t("Pin a published version for reproducible installation."));
  const args = field(body, () => t("Arguments (JSON array)"), '[]', false, () => t("Example: [\"--port\", \"9876\"]. Passed directly, without a shell."));
  // Remote servers can sign in through the provider instead of a static header; the backend
  // already supports `auth: "oauth"`, so only the choice was missing here.
  const authLabel = el('label', 'plugin-field'); authLabel.append(el('span', '', () => t("Authentication"))); const auth = document.createElement('select');
  for (const [value, text] of [['', t("None or a static credential")], ['oauth', t("OAuth (sign in through the provider)")]]) { const option = document.createElement('option'); option.value = value!; option.textContent = text!; auth.append(option); }
  authLabel.append(auth); body.append(authLabel);
  const key = field(body, () => t("Credential name (optional)"), '', false, () => t("An environment variable for local servers, or an HTTP header such as Authorization.")); const credential = field(body, () => t("Credential value"), '', true);
  const oauth = () => select.value === 'remote' && auth.value === 'oauth';
  const sync = () => { authLabel.hidden = select.value !== 'remote'; key.parentElement!.hidden = credential.parentElement!.hidden = oauth(); };
  select.addEventListener('change', sync); auth.addEventListener('change', sync); sync();
  body.append(el('p', 'hint', () => t("Remote servers must support MCP Streamable HTTP. GitHub links require a known recipe or supported manifest. Local servers run outside the OneCode folder sandbox.")), installButton(() => t("Install and connect"), 'custom', async () => {
    const selected = select.value as PluginSource['kind']; const value = location.value.trim(); if (!value) throw new Error(t("Enter the server location first."));
    const parsed: unknown = JSON.parse(args.value); if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string')) throw new Error(t("Arguments must be a JSON array of strings."));
    const source: PluginSource = { kind: selected, args: parsed };
    if (selected === 'remote' || selected === 'github') source.url = value; else if (selected === 'mcpb') source.path = value; else if (selected === 'command') source.command = value; else { source.package = value; if (version.value.trim()) source.version = version.value.trim(); }
    const signIn = oauth(); if (signIn) source.auth = 'oauth';
    const before = new Set(snapshot.plugins.map(plugin => plugin.id));
    if (await installPlugin('custom', name.value, { name: name.value, source, credentials: !signIn && key.value.trim() && credential.value ? { [key.value.trim()]: credential.value } : {} })) {
      box.close();
      // Like a catalog OAuth recipe: land on the new plugin, where its Sign in button is.
      const installed = signIn ? snapshot.plugins.find(plugin => !before.has(plugin.id)) : undefined; if (installed) showPlugin(installed);
    }
  }));
  installationStatus(body); paintInstallation();
}
export function initPlugins(): void {
  $('pluginsAdd').addEventListener('click', showCatalog); $('pluginsRefresh').addEventListener('click', () => void refreshPlugins());
  $('pluginsSearch').addEventListener('input', renderInstalled);
  $('pluginsSetupLink').addEventListener('click', showConnection);
  $('pluginsOpenGemini').addEventListener('click', async () => { await run(window.api.openLink(providerPluginsUrl())); });
  $('pluginsLegalOpen').addEventListener('click', async () => { await run(window.api.openLegalNotices()); });
  window.api.onPluginsChanged(() => { void refreshPlugins(); }); void refreshPlugins();
}
