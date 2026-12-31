import { ELEVATION_STATUS_TEXT, type UserRequest, type UserRequestAnswer } from '../shared/user-requests.js';
import { el } from './dom.js';
import { t } from './i18n.js';

export function renderUserRequests(host: HTMLElement, sessionId: string | null, steps: readonly UserRequest[],
  answer: (id: string, step: string, value: UserRequestAnswer) => Promise<void>, copy: (text: string) => void): void {
  const waiting = steps.filter(step => step.state === 'open');
  const key = JSON.stringify([sessionId, waiting]);
  if (host.dataset.requests === key) return;
  host.dataset.requests = key;
  host.hidden = !sessionId || !waiting.length;
  host.replaceChildren();
  if (!sessionId || !waiting.length) return;
  for (const step of waiting) {
    const card = el('section', 'user-request');
    card.append(el('strong', '', () => t(step.elevation ? 'Windows administrator approval' : 'Step for you')), el('p', '', step.purpose));
    const elevation = step.elevation;
    if (elevation) {
      const status = el('p', '', () => t(ELEVATION_STATUS_TEXT[elevation.state]));
      status.setAttribute('role', 'status'); card.append(status);
    }
    if (step.command) {
      const command = step.command;
      card.append(el('pre', '', command));
      const button = el('button', 'btn', () => t('Copy command')) as HTMLButtonElement;
      button.type = 'button'; button.addEventListener('click', () => copy(command));
      card.append(button);
    }
    if (step.folder) card.append(el('p', '', () => t('Folder · {0}', [step.folder!])));
    if (step.constraints) card.append(el('p', '', step.constraints));
    if (step.expected?.length) {
      const expected = el('ul', '');
      for (const text of step.expected) expected.append(el('li', '', text));
      card.append(el('small', '', () => t('Expected results')), expected);
    }
    const buttons = el('div', 'user-request-actions');
    for (const status of ['done', 'skipped'] as const) {
      const button = el('button', 'btn', () => status === 'done' ? t('Mark as done') : t('Skip')) as HTMLButtonElement;
      button.type = 'button'; buttons.append(button);
      button.addEventListener('click', async () => {
        const controls = [...buttons.querySelectorAll('button')];
        controls.forEach(control => { control.disabled = true; });
        try { await answer(sessionId, step.id, status); }
        finally { controls.forEach(control => { control.disabled = false; }); }
      });
    }
    card.append(buttons); host.append(card);
  }
}
