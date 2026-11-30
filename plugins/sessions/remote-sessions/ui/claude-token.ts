import type { Disposable, UiContext } from '@cyborg-harness/contracts';
import { cy, el } from './dom.ts';

// Окно «Вход Claude на хостах» (src/renderer/app.ts ai-cyborg, `menu:claude-token`): токен `claude setup-token`, которым удалённые агенты входят в Claude без `claude auth login` на хосте.
// Токен хранится в хранилище секретов ядра (главная часть, `remote-sessions.claude-token.*`); вид его не запоминает: поле очищается после сохранения, в `ctx.state` и журнал токен не попадает.

interface Status {
  set: boolean;
  stored: 'secrets' | null;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Состояние токена словами для окна. */
export function statusText(status: Status): string {
  return status.set ? 'Токен задан и хранится в хранилище секретов Cyborg: в файлах плагина, настройках и журнале его нет.' : 'Токен не задан: агент работает, только если на хосте выполнен claude auth login.';
}

export function mount(root: HTMLElement, ctx: UiContext): Disposable {
  let disposed = false;
  const sheet = el('link', { rel: 'stylesheet', href: new URL('./dialogs.css', import.meta.url).href });
  const intro = el('p', {
    className: 'hint',
    textContent:
      'Удалённые агенты входят в Claude этим токеном, и claude auth login на хосте не нужен. Токен выдаёт claude setup-token на этой машине. Cyborg передаёт его агенту в окружении процесса при запуске и пробуждении сессии; на диск хоста токен не пишется.',
  });
  const status = el('p', { id: 'status', className: 'hint' });
  const value = cy('cy-field', { id: 'token', value: '' });
  value.setAttribute('label', 'Новый токен');
  value.setAttribute('type', 'password');
  value.setAttribute('autocomplete', 'off');
  const problem = el('p', { id: 'error', className: 'problem', hidden: true });
  problem.setAttribute('role', 'alert');
  const clear = cy('cy-button', { id: 'clear', textContent: 'Удалить токен' });
  const close = cy('cy-button', { id: 'close', textContent: 'Закрыть' });
  const save = cy('cy-button', { id: 'save', textContent: 'Сохранить' });
  save.setAttribute('variant', 'primary');
  const actions = el('div', { className: 'row' });
  actions.append(clear, el('span', { className: 'spacer' }), close, save);
  const page = el('div', { className: 'dialog' });
  page.append(intro, status, value, problem, actions);
  root.append(sheet, page);

  const showError = (text: string): void => {
    problem.textContent = text;
    problem.hidden = text === '';
  };
  const show = (state: Status): void => {
    status.textContent = statusText(state);
    clear.disabled = !state.set;
  };

  save.addEventListener('click', () => {
    void (async () => {
      try {
        const state = (await ctx.commands.run('remote-sessions.claude-token.set', value.value)) as Status;
        value.value = '';
        showError('');
        show(state);
        await ctx.modal?.close(state).catch(() => undefined);
      } catch (e) {
        showError(messageOf(e));
      }
    })();
  });
  clear.addEventListener('click', () => {
    void (async () => {
      try {
        show((await ctx.commands.run('remote-sessions.claude-token.clear')) as Status);
        showError('');
      } catch (e) {
        showError(messageOf(e));
      }
    })();
  });
  close.addEventListener('click', () => void ctx.modal?.close().catch(() => undefined));

  void (async () => {
    try {
      const state = (await ctx.commands.run('remote-sessions.claude-token.status')) as Status;
      if (!disposed) show(state);
    } catch (e) {
      if (!disposed) showError(messageOf(e));
    }
  })();

  return {
    dispose: () => {
      disposed = true;
      value.value = '';
      root.replaceChildren();
    },
  };
}
