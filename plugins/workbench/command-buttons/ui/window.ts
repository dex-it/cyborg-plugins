// Модальное окно «Кнопки»: разметка из index.html ai-cyborg и окно `dialog.ts`, каналы - команды плагина.

import type { Disposable, UiContext } from '@cyborg-harness/contracts';
import { initButtonsDialog, type Draft, type OpenRequest } from './dialog.ts';
import { el } from './dom.ts';

interface WindowData {
  readonly mac: boolean;
  /** С чем открыто окно: слой, кнопка или новая кнопка из предложенной. */
  readonly request: OpenRequest;
  /** Кнопки с пометкой «новая». */
  readonly fresh: readonly string[];
  readonly restore?: Draft;
}

const node = (tag: string, id: string, className = '', text = ''): HTMLElement => {
  const made = el(tag, className, text);
  if (id) made.id = id;
  if (tag === 'button') (made as HTMLButtonElement).type = 'button';
  return made;
};

const HINT =
  'Кнопки, общие для всех проектов, и кнопки проекта. Слой проекта меняет у нижней кнопки только отдельные поля: остальные берутся снизу, и правка снизу доходит сюда. ' +
  'Сочетание клавиш у верхней кнопки забирается у нижней без ошибки. Кнопки запуска сессий (MR, задачи, Jira) правятся только во всех проектах.';

function skeleton(): HTMLElement {
  const dialog = node('dialog', 'buttons-dialog');
  dialog.setAttribute('aria-labelledby', 'buttons-dialog-title');
  const form = node('form', '');
  form.setAttribute('method', 'dialog');
  form.addEventListener('submit', (event) => event.preventDefault());
  const scopes = node('div', '', 'commands-scopes');
  scopes.setAttribute('role', 'group');
  scopes.setAttribute('aria-label', 'Слой кнопок');
  scopes.append(node('button', 'buttons-layer-global', 'search-toggle', 'Все проекты'), node('button', 'buttons-layer-workspace', 'search-toggle', 'Проект'));
  const body = node('div', '', 'buttons-body');
  body.append(node('div', 'buttons-list'), node('div', 'buttons-form'));
  const problems = node('div', 'buttons-problems', 'dialog-note');
  problems.hidden = true;
  const error = node('div', 'buttons-error', 'dialog-error');
  error.setAttribute('role', 'alert');
  error.hidden = true;
  const count = node('span', 'buttons-approve-count', 'buttons-approve-count');
  count.hidden = true;
  const footer = node('footer', '');
  footer.append(count, node('span', '', 'spacer'), node('button', 'buttons-cancel', '', 'Закрыть'), node('button', 'buttons-save', 'primary', 'Сохранить'));
  form.append(node('h2', 'buttons-dialog-title', '', 'Кнопки'), scopes, node('p', '', 'hint', HINT), body, problems, error, footer);
  dialog.append(form);
  return dialog;
}

export function mountButtons(root: HTMLElement, ctx: UiContext): Disposable {
  const modal = ctx.modal;
  if (modal === undefined) throw new Error('окно «Кнопки» открывается только как модальное');
  const data = modal.data as WindowData;
  const sheet = document.createElement('link');
  sheet.rel = 'stylesheet';
  sheet.href = new URL('./buttons.css', import.meta.url).href;
  const element = skeleton() as HTMLDialogElement;
  root.append(sheet, element);

  const run = <T>(command: string, ...args: unknown[]): Promise<T> => ctx.commands.run(command, ...args) as Promise<T>;
  const fresh = new Set(data.fresh);
  const dialog = initButtonsDialog({
    mac: data.mac,
    api: {
      loadCommands: () => run('command-buttons.commands-load'),
      loadPrompts: () => run('command-buttons.prompts-load'),
      workspaceInfo: () => Promise.resolve({ file: '' }),
      saveButtons: (request) => run('command-buttons.buttons-save', request),
      confirm: (message) => run('command-buttons.confirm', message),
      actionsApproved: (texts) => run('command-buttons.actions-approved', texts),
    },
    saved: () => undefined,
    rendered: () => report(),
    isFresh: (key) => fresh.has(key),
    seen: (key) => {
      if (fresh.delete(key)) void run('command-buttons.seen', key).catch(() => undefined);
    },
  });

  // Главная часть знает о несохранённой правке: крестик шапки окна и закрытие приложения переспрашивают по ней.
  let told = 'null';
  const report = (): void => {
    queueMicrotask(() => {
      if (!element.open) return;
      const draft = dialog.draft();
      const text = JSON.stringify(draft);
      if (text === told) return;
      told = text;
      void run('command-buttons.unsaved', draft).catch(() => undefined);
    });
  };
  for (const type of ['input', 'change', 'click', 'drop', 'keyup', 'focusout'] as const) element.addEventListener(type, report);
  let disposed = false;
  element.addEventListener('close', () => {
    if (disposed) return;
    // Окно закрыл человек, ответив на вопрос, или записал: правки, о которой стоило бы переспросить, нет.
    void run('command-buttons.unsaved', null)
      .then(() => modal.close(null))
      .catch(() => undefined);
  });
  void dialog
    .open({ ...data.request, ...(data.restore && { restore: data.restore }) })
    .then(report)
    .catch((error: unknown) => {
      root.append(el('p', 'dialog-error', error instanceof Error ? error.message : String(error)));
    });
  // Файлы поменялись снаружи: перечитывает по возвращении фокуса и по сообщению о записи сессии.
  const focused = (): void => void dialog.refresh().catch(() => undefined);
  window.addEventListener('focus', focused);
  const listening = ctx.channel.onMessage((message) => {
    const changed = message as { type?: unknown; fresh?: readonly string[] };
    if (changed.type !== 'changed') return;
    for (const key of changed.fresh ?? []) fresh.add(key);
    focused();
  });

  return {
    dispose() {
      disposed = true;
      window.removeEventListener('focus', focused);
      void listening.dispose();
      root.replaceChildren();
    },
  };
}
