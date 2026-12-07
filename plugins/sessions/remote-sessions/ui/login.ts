import type { Disposable, UiContext } from '@cyborg-harness/contracts';
import { cy, el } from './dom.ts';

// Вкладка «Вход Claude» окна «Хосты» (src/renderer/app.ts ai-cyborg, `hosts-login`): токен `claude setup-token`, которым удалённые агенты входят в Claude без `claude auth login` на хосте.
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

/** Заполняет панель вкладки; кнопка «Закрыть» и стили - у окна (ui/hosts.ts). */
export function mountLogin(root: HTMLElement, ctx: UiContext): Disposable {
  let disposed = false;
  const intro = el('p', {
    className: 'hint',
    textContent:
      'Удалённые агенты входят в Claude этим токеном, и claude auth login на хосте не нужен. Токен выдаёт claude setup-token на этой машине. Cyborg передаёт его агенту в окружении процесса при запуске и пробуждении сессии; на диск хоста токен не пишется.',
  });
  const status = el('p', { id: 'token-status', className: 'hint' });
  const value = cy('cy-field', { id: 'token', value: '' });
  value.setAttribute('label', 'Новый токен');
  value.setAttribute('type', 'password');
  value.setAttribute('autocomplete', 'off');
  const problem = el('p', { id: 'token-error', className: 'problem', hidden: true });
  problem.setAttribute('role', 'alert');
  const clear = cy('cy-button', { id: 'clear', textContent: 'Удалить токен' });
  const save = cy('cy-button', { id: 'save', textContent: 'Сохранить' });
  save.setAttribute('variant', 'primary');
  const actions = el('div', { className: 'row' });
  actions.append(clear, el('span', { className: 'spacer' }), save);
  root.append(intro, status, value, problem, actions);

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
