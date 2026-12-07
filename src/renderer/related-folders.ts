import { MAX_RELATED_FOLDERS, type LocalProject, type RelatedFolderChoice } from '../shared/projects.js';
import { el, icon } from './dom.js';
import { t } from './i18n.js';

type Reply<T> = Promise<{ ok: true; data: T } | { ok: false; error: string }>;

export function showRelatedFolders(options: {
  project: LocalProject;
  choices: RelatedFolderChoice[];
  pick: () => Reply<RelatedFolderChoice | null>;
  save: (folders: string[]) => Reply<LocalProject>;
  saved: (project: LocalProject) => void;
}): void {
  if (document.getElementById('relatedFoldersDialog')) return;
  const dialog = document.createElement('dialog');
  dialog.id = 'relatedFoldersDialog';
  dialog.className = 'plugin-dialog related-folders-dialog';
  dialog.setAttribute('aria-labelledby', 'relatedFoldersTitle');
  dialog.setAttribute('aria-describedby', 'relatedFoldersDescription');
  const title = el('h2', '', () => t('Related folders'));
  title.id = 'relatedFoldersTitle';
  title.tabIndex = -1;
  title.autofocus = true;
  const heading = el('div', 'related-folders-heading');
  const emblem = el('span', 'related-folders-icon');
  emblem.append(icon('i-folder'));
  const headingText = el('div', 'related-folders-title');
  headingText.append(title, el('p', '', options.project.name));
  heading.append(emblem, headingText);

  const form = document.createElement('form');
  const body = el('div', 'related-folders-body');
  const description = el('p', 'related-folders-description', () => t('Choose folders to include as context for this project.'));
  description.id = 'relatedFoldersDescription';
  const list = el('div', 'related-folders-list');
  const empty = el('p', 'related-folders-empty', () => t('Add a folder to get started.'));
  const add = el('button', 'btn related-folders-add') as HTMLButtonElement;
  add.type = 'button';
  add.append(icon('i-plus'), el('span', '', () => t('Add folder')));
  const tools = el('div', 'related-folders-tools');
  tools.append(add, el('p', '', () => t('Adding a new location also approves it in Workspace.')));
  const error = el('p', 'related-folders-error');
  error.hidden = true;
  error.setAttribute('role', 'alert');
  body.append(description, list, empty, tools, error);

  const selected = new Set(options.project.relatedFolders ?? []);
  const choices = new Map<string, HTMLInputElement>();
  const count = el('span', 'related-folders-count');
  count.setAttribute('aria-live', 'polite');
  const cancel = el('button', 'btn', () => t('Cancel')) as HTMLButtonElement;
  const save = el('button', 'btn btn-solid', () => t('Save')) as HTMLButtonElement;
  cancel.type = 'button'; save.type = 'submit';
  const actions = el('div', 'related-folders-actions');
  actions.append(cancel, save);
  const footer = el('footer', 'related-folders-footer');
  footer.append(count, actions);
  form.append(body, footer);
  dialog.append(heading, form);

  let busy = false;
  const update = () => {
    const full = selected.size >= MAX_RELATED_FOLDERS;
    add.disabled = busy || full;
    cancel.disabled = save.disabled = busy;
    list.hidden = choices.size === 0;
    empty.hidden = choices.size > 0;
    for (const [path, checkbox] of choices) {
      checkbox.checked = selected.has(path);
      checkbox.disabled = busy || (full && !checkbox.checked);
    }
    count.textContent = t('{0} of {1} selected', [String(selected.size), String(MAX_RELATED_FOLDERS)]);
  };
  const insert = ({ path, virtual }: RelatedFolderChoice) => {
    const existing = choices.get(path);
    if (existing) return existing;
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.addEventListener('change', () => {
      if (input.checked) selected.add(path); else selected.delete(path);
      update();
    });
    const row = el('label', 'related-folder-choice');
    const details = el('span', 'related-folder-details');
    const location = el('span', 'related-folder-path', path);
    location.title = path;
    details.append(el('strong', '', virtual ?? (() => t('Unavailable folder'))), location);
    row.append(input, icon('i-folder'), details);
    choices.set(path, input);
    list.append(row);
    return input;
  };
  const report = (message: string) => {
    error.textContent = message ? t(message) : '';
    error.hidden = !message;
  };
  for (const choice of options.choices) insert(choice);
  update();

  add.onclick = async () => {
    if (add.disabled) return;
    busy = true; report(''); update();
    let focus: HTMLElement = add;
    try {
      const result = await options.pick();
      if (!result.ok) report(result.error);
      else if (result.data) {
        selected.add(result.data.path);
        focus = insert(result.data);
      }
    } catch { report('Could not add the folder.'); }
    finally {
      busy = false; update();
      if (dialog.open) focus.focus();
    }
  };
  cancel.onclick = () => { if (!busy) dialog.close(); };
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (busy) return;
    busy = true; report(''); update();
    try {
      const result = await options.save([...selected]);
      if (!result.ok) report(result.error);
      else { options.saved(result.data); dialog.close(); }
    } catch { report('Could not save related folders.'); }
    finally { busy = false; update(); }
  });
  dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();
}
