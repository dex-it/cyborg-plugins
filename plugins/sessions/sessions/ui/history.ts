import type { Disposable, UiContext, UiModule } from '@cyborg-harness/contracts';
import { cy, el } from './dom.ts';
import { ago } from './ago.ts';
import { clickSelection, sessionsCount } from './selection.ts';
import { asMenuItem, bindList, rove } from './list-keys.ts';
import { basename, historyMatch, historyOrder } from './history-model.ts';

// Вид «Сессии проекта» (FR-8001..8005): прошлые сессии репозиториев выбранного проекта - продолжить щелчком, выделить (Ctrl или Cmd + щелчок, Shift + щелчок, флажок),
// удалить одну (×, Delete) или несколько разом. Список собирает главная часть из истории агентов (`sessions.history.list`), удаляет агент (`history.delete`).
// Звезда (или `*` на записи) кладёт сессию в избранное: группа «Избранное» вверху (`sessions.history.favorite`). Поле «Поиск сессии» отбирает по заголовку,
// имени репозитория и хосту; скрытые отбором записи не выделяются и в диапазон не входят.
// Подтверждения и отказы - слой диалогов ядра, а не confirm и alert окна ai-cyborg. Управление с клавиатуры - list-keys.ts.

interface HistoryRow {
  readonly id: string;
  readonly repo: string;
  readonly agent: string;
  readonly title: string;
  readonly updated: number;
  readonly host?: string;
  readonly favorite?: boolean;
  readonly child?: boolean;
}
interface DeleteResult {
  readonly deleted: readonly string[];
  readonly failed: readonly { readonly id: string; readonly reason: string }[];
}

const keyOf = (row: HistoryRow): string => `${row.agent}\0${row.repo}\0${row.id}`;
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
/** Класс записи, прошедшей отбор: только такие участвуют в переборе клавишами, выделении и «Все». */
const SHOWN = '.history-shown';

export interface HistoryDeps {
  /** Клавиша команд нажата со щелчком: Cmd на macOS, Ctrl вне него. */
  readonly commandKey?: (event: { ctrlKey: boolean; metaKey: boolean }) => boolean;
  readonly now?: () => number;
}

export function mountHistory(root: HTMLElement, ctx: UiContext, deps: HistoryDeps = {}): Disposable {
  const commandKey = deps.commandKey ?? ((event) => (/Mac/i.test(navigator.platform) ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey));
  const now = deps.now ?? Date.now;
  const run = (command: string, ...args: unknown[]): Promise<unknown> => ctx.commands.run(command, ...args);
  const ask = (title: string, message: string, confirm?: string): Promise<boolean> =>
    ctx.dialogs
      .show({ kind: 'ask', title, message, buttons: confirm ? [{ id: 'yes', label: confirm }, { id: 'no', label: 'Отмена' }] : [{ id: 'ok', label: 'Закрыть' }] })
      .then((answer) => answer === 'yes' || answer === 'ok');

  const note = el('p', { id: 'note', textContent: 'Загрузка…' });
  const lost = el('p', { id: 'unreachable' });
  lost.hidden = true;
  const count = el('span', { id: 'count' });
  const selectAll = cy('cy-button', { id: 'select-all', textContent: 'Все' });
  const removeSelected = cy('cy-button', { id: 'remove-selected', textContent: 'Удалить' });
  removeSelected.setAttribute('variant', 'danger');
  const cancel = cy('cy-button', { id: 'cancel', textContent: 'Отмена' });
  const selectionBar = el('div', { id: 'selection' });
  selectionBar.hidden = true;
  selectionBar.append(count, selectAll, removeSelected, cancel);
  const reload = cy('cy-button', { id: 'reload', textContent: 'Обновить' });
  const list = el('div', { id: 'history' });
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', 'Прошлые сессии');
  list.setAttribute('aria-multiselectable', 'true');
  bindList(list, SHOWN);
  const filter = el('input', { type: 'search', id: 'filter', placeholder: 'Поиск сессии', spellcheck: false });
  filter.setAttribute('aria-label', 'Поиск по заголовку, репозиторию и хосту');
  const empty = el('p', { id: 'nothing', textContent: 'Ничего не найдено' });
  const favTitle = el('div', { id: 'favorites', className: 'history-group', textContent: 'Избранное' });
  const restTitle = el('div', { id: 'others', className: 'history-group', textContent: 'Остальные' });
  const sheet = el('link', { rel: 'stylesheet', href: new URL('./ui.css', import.meta.url).href });
  root.append(sheet, reload, filter, selectionBar, note, lost, list, empty);

  let project: { id: string; name: string; repos: readonly string[] } | null = null;
  let rows: HistoryRow[] = [];
  const items = new Map<string, { row: HistoryRow; item: HTMLElement; check: HTMLElement & { checked?: boolean } }>();
  let selected = new Set<string>();
  let anchor: string | null = null;
  let disposed = false;

  const sync = (): void => {
    selectionBar.hidden = selected.size === 0;
    count.textContent = `Выбрано: ${String(selected.size)}`;
    for (const [key, { item, check }] of items) {
      const on = selected.has(key);
      item.setAttribute('aria-selected', String(on));
      item.setAttribute('data-selected', String(on));
      check.checked = on;
    }
  };
  const shownKeys = (): string[] => [...items].filter(([, { item }]) => !item.hidden).map(([key]) => key);
  const pick = (key: string, mode: 'toggle' | 'range'): void => {
    selected = clickSelection(shownKeys(), selected, anchor, key, mode);
    anchor = key;
    sync();
  };
  const clear = (): void => {
    selected = new Set();
    anchor = null;
    sync();
  };
  const applyFilter = (): void => {
    let favorites = 0;
    let others = 0;
    for (const [key, { row, item }] of items) {
      item.hidden = !historyMatch(row, filter.value);
      item.classList.toggle('history-shown', !item.hidden);
      if (item.hidden) {
        selected.delete(key);
        item.tabIndex = -1;
      } else if (row.favorite) favorites++;
      else others++;
    }
    favTitle.hidden = !favorites;
    restTitle.hidden = !favorites || !others;
    empty.hidden = items.size === 0 || favorites + others > 0;
    sync();
    rove(list, SHOWN);
  };
  const toggleFavorite = async (row: HistoryRow): Promise<void> => {
    if (!project) return;
    const owner = project.id;
    const favorite = !row.favorite;
    try {
      await run('sessions.history.favorite', owner, row.id, favorite);
    } catch (error) {
      await ask('Отметка не сохранена', messageOf(error));
      return;
    }
    if (disposed || project?.id !== owner) return;
    rows = rows.map((r) => (r.id === row.id ? { ...r, favorite } : r));
    render();
    items.get(keyOf(row))?.item.focus();
  };

  const remove = async (targets: readonly HistoryRow[]): Promise<void> => {
    const failed: string[] = [];
    const byAgent = new Map<string, HistoryRow[]>();
    for (const row of targets) byAgent.set(`${row.agent}\0${row.repo}`, [...(byAgent.get(`${row.agent}\0${row.repo}`) ?? []), row]);
    for (const group of byAgent.values()) {
      const [first] = group;
      if (!first || !project) continue;
      try {
        const result = (await run('sessions.history.delete', project.id, first.repo, group.map((r) => r.id), first.agent)) as DeleteResult;
        for (const id of result.deleted) rows = rows.filter((r) => !(r.id === id && r.repo === first.repo && r.agent === first.agent));
        for (const f of result.failed) failed.push(`«${group.find((r) => r.id === f.id)?.title ?? f.id}»: ${f.reason}`);
      } catch (error) {
        failed.push(...group.map((r) => `«${r.title}»: ${messageOf(error)}`));
      }
    }
    selected = new Set([...selected].filter((key) => rows.some((r) => keyOf(r) === key)));
    render();
    if (failed.length) await ask('Не удалось удалить', failed.join('\n'));
  };
  const removeOne = async (row: HistoryRow): Promise<void> => {
    if (await ask('Удалить сессию', `Удалить сессию «${row.title}»? Её журнал будет стёрт, продолжить её станет нельзя.`, 'Удалить')) await remove([row]);
  };
  const removeMany = async (): Promise<void> => {
    const targets = rows.filter((r) => selected.has(keyOf(r)));
    if (!targets.length) return;
    if (await ask('Удалить сессии', `Удалить ${sessionsCount(targets.length)}? Журналы будут стёрты, продолжить эти сессии станет нельзя.`, 'Удалить')) await remove(targets);
  };
  const resume = async (row: HistoryRow): Promise<void> => {
    if (!project) return;
    try {
      await run('sessions.resume', { cwd: row.repo, addDirs: project.repos.filter((r) => r !== row.repo), resumeId: row.id, agent: row.agent });
    } catch (error) {
      await ask('Сессия не продолжена', messageOf(error));
    }
  };

  filter.addEventListener('input', applyFilter);
  filter.addEventListener('keydown', (event) => {
    const e = event as KeyboardEvent;
    if (e.key === 'Escape' && filter.value) {
      e.preventDefault();
      e.stopPropagation();
      filter.value = '';
      applyFilter();
    } else if (e.key === 'ArrowDown') {
      const first = items.get(shownKeys()[0] ?? '')?.item;
      if (!first) return;
      e.preventDefault();
      first.focus();
    }
  });
  selectAll.addEventListener('click', () => {
    selected = new Set(shownKeys());
    sync();
  });
  removeSelected.addEventListener('click', () => void removeMany());
  cancel.addEventListener('click', clear);
  reload.addEventListener('click', () => void load());

  function render(): void {
    items.clear();
    const favorites: HTMLElement[] = [];
    const others: HTMLElement[] = [];
    for (const row of historyOrder(rows)) {
      const key = keyOf(row);
      const item = asMenuItem(el('div', { className: 'menu-item history-item' }), 'option');
      item.title = `Продолжить: ${row.title}\nВыделить: Ctrl или Cmd + щелчок, диапазон: Shift + щелчок\nИзбранное: звезда или *`;
      item.classList.toggle('favorite', row.favorite === true);
      const star = el('button', { className: 'history-star', textContent: row.favorite ? '★' : '☆', title: row.favorite ? 'Убрать из избранного (*)' : 'В избранное (*)', tabIndex: -1 });
      star.setAttribute('aria-pressed', String(row.favorite === true));
      star.addEventListener('click', (event) => {
        (event as Event).stopPropagation();
        void toggleFavorite(row);
      });
      const check = el('input', { type: 'checkbox', className: 'history-check', title: 'Выделить', tabIndex: -1 });
      check.addEventListener('click', (event) => {
        (event as Event).stopPropagation();
        pick(key, (event as MouseEvent).shiftKey ? 'range' : 'toggle');
      });
      const del = el('button', { className: 'close', textContent: '×', title: 'Удалить сессию (Delete)', tabIndex: -1 });
      del.addEventListener('click', (event) => {
        (event as Event).stopPropagation();
        void removeOne(row);
      });
      const where = `${basename(row.repo)}${row.host ? ` · ${row.host}` : ''}${row.child ? ' · дочерняя' : ''} · ${ago(row.updated, now())}`;
      item.append(check, el('span', { className: 'history-title', textContent: row.title }), el('span', { className: 'repo-path', textContent: where }), star, del);
      item.addEventListener('click', (event) => {
        const e = event as MouseEvent;
        // Пока что-то выделено, щелчок продолжает выделять: продолжить сессию случайно посреди отбора нельзя.
        if (e.shiftKey) pick(key, 'range');
        else if (commandKey(e) || selected.size) pick(key, 'toggle');
        else void resume(row);
      });
      item.addEventListener('keydown', (event) => {
        const e = event as KeyboardEvent;
        if (e.target !== item) return;
        if (e.key === 'Delete') {
          e.preventDefault();
          if (selected.size) void removeMany();
          else void removeOne(row);
        } else if (e.key === '*') {
          e.preventDefault();
          void toggleFavorite(row);
        } else if (e.key === 'Escape' && selected.size) {
          e.preventDefault();
          clear();
        }
      });
      items.set(key, { row, item, check });
      (row.favorite ? favorites : others).push(item);
    }
    list.replaceChildren(...(favorites.length ? [favTitle, ...favorites, restTitle] : []), ...others);
    note.textContent = !project ? 'Нет проекта' : rows.length === 0 ? 'Прошлых сессий нет' : '';
    note.hidden = note.textContent === '';
    applyFilter();
  }

  async function load(): Promise<void> {
    try {
      const projects = await ctx.contracts.get('cyborg.projects', 1);
      const selectedProject = await projects?.selected();
      if (disposed) return;
      project = selectedProject ? { id: selectedProject.id, name: selectedProject.name, repos: selectedProject.repos } : null;
      rows = project ? ((await run('sessions.history.list', project.id)) as HistoryRow[]) : [];
      const unreachable = project ? ((await run('sessions.history.unreachable', project.id)) as readonly { host: string; reason: string }[]) : [];
      if (disposed) return;
      lost.textContent = unreachable.map(({ host, reason }) => `${host}: нет связи (${reason}), спящие сессии не показаны`).join('\n');
      lost.hidden = unreachable.length === 0;
      selected = new Set([...selected].filter((key) => rows.some((r) => keyOf(r) === key)));
      render();
    } catch (error) {
      note.textContent = messageOf(error);
      note.hidden = false;
    }
  }

  const pushed = ctx.channel.onMessage(() => void load());
  const visible = ctx.onVisibilityChange((shown) => shown && void load());
  void load();
  return {
    dispose: () => {
      disposed = true;
      pushed.dispose();
      visible.dispose();
      root.replaceChildren();
    },
  };
}

export function mount(root: HTMLElement, ctx: UiContext): Disposable {
  return mountHistory(root, ctx);
}

mount satisfies UiModule<HTMLElement>['mount'];
