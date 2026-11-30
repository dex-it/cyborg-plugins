import type { Disposable, UiContext } from '@cyborg-harness/contracts';
import type { LaunchOpen, LaunchReply } from '../dialogs.ts';
import { cy, el } from './dom.ts';

// Окно «Новая удалённая сессия» (меню запуска на хосте, FR-17001; в ai-cyborg - стрелка у кнопки «Новая сессия»): хост проекта, репозиторий, ветка. Создание сессии,
// клоны на хосте и вкладка - у главной части (`remote-sessions.launch`); вид показывает ход и отказ, окно закрывается, когда вкладка открыта и нечего сказать.
// Заметки («для github.com нет токена gh») остаются на экране: человек видит, чего агенту не хватает, и закрывает окно сам.

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function mount(root: HTMLElement, ctx: UiContext): Disposable {
  const data = ctx.modal?.data as LaunchOpen | undefined;
  const projectId = data?.projectId ?? '';
  const hosts = data?.hosts ?? [];
  const repos = data?.repos ?? [];
  let disposed = false;
  let busy = false;
  let done = false;

  const sheet = el('link', { rel: 'stylesheet', href: new URL('./dialogs.css', import.meta.url).href });
  const choose = (id: string, label: string, values: { value: string; text: string }[]): HTMLSelectElement => {
    const select = el('select', { id });
    select.setAttribute('aria-label', label);
    for (const v of values) select.append(el('option', { value: v.value, textContent: v.text }));
    return select;
  };
  const host = choose('host', 'Хост', hosts.map((h) => ({ value: h, text: h })));
  const repo = choose('repo', 'Репозиторий', repos.map((r) => ({ value: r.path, text: r.label })));
  host.value = hosts[0] ?? '';
  repo.value = repos[0]?.path ?? '';
  const branch = cy('cy-field', { id: 'branch', value: '' });
  branch.setAttribute('label', 'Ветка');
  branch.setAttribute('placeholder', 'feature/имя');
  const status = el('p', { id: 'status', className: 'hint' });
  const problem = el('p', { id: 'error', className: 'problem', hidden: true });
  problem.setAttribute('role', 'alert');
  const start = cy('cy-button', { id: 'start', textContent: 'Открыть сессию' });
  start.setAttribute('variant', 'primary');
  const close = cy('cy-button', { id: 'close', textContent: 'Закрыть' });
  const actions = el('div', { className: 'actions' });
  actions.append(close, start);
  const hint = el('p', {
    className: 'hint',
    textContent: 'Репозитории проекта клонируются на хост, claude запускается там под демоном; терминал открывается вкладкой. Закрытая вкладка или оборванная сеть сессию не убивают.',
  });
  const page = el('div', { className: 'dialog' });
  page.append(hint, host, repo, branch, status, problem, actions);
  root.append(sheet, page);

  const showError = (text: string): void => {
    problem.textContent = text;
    problem.hidden = text === '';
  };

  async function launch(): Promise<void> {
    if (busy) return;
    if (host.value === '' || repo.value === '') {
      showError('Нет хоста или репозитория: хосты задаются в свойствах проекта.');
      return;
    }
    busy = true;
    start.disabled = true;
    showError('');
    status.textContent = `Клонируются репозитории на ${host.value}…`;
    try {
      const reply = (await ctx.commands.run('remote-sessions.launch', projectId, { host: host.value, repo: repo.value, branch: branch.value.trim() })) as LaunchReply;
      if (disposed) return;
      if (reply.notes.length === 0) {
        await ctx.modal?.close(reply).catch(() => undefined);
        return;
      }
      done = true;
      status.textContent = `Сессия открыта на ${reply.host}.`;
      showError(reply.notes.join('\n'));
    } catch (e) {
      if (disposed) return;
      status.textContent = '';
      showError(messageOf(e));
    } finally {
      busy = false;
      if (!disposed) start.disabled = done;
    }
  }

  start.addEventListener('click', () => void launch());
  branch.addEventListener('keydown', (event) => {
    if ((event as KeyboardEvent).key === 'Enter') void launch();
  });
  close.addEventListener('click', () => void ctx.modal?.close().catch(() => undefined));

  return {
    dispose: () => {
      disposed = true;
      root.replaceChildren();
    },
  };
}
