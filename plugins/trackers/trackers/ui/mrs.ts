import { NO_LAUNCH, ownButtons, readLaunch } from './launch.ts';
import type { Disposable, UiContext, UiModule } from '@cyborg-harness/contracts';
import { keepSnapshotOnError, RefreshGate, sameSnapshot, SNAPSHOT_TICK_MS, snapshotStale, wireRefresh, type RefreshTrigger, type Timers } from '../flow.ts';
import type { Mr, MrFilter, MrListResult } from '../mrs-model.ts';
import { refreshMrs } from '../mrs-refresh.ts';
import type { MrStartReply } from '../mrs.ts';
import {
  keepKnownDetails,
  MR_FILTER_OPTIONS,
  MR_SORT_OPTIONS,
  MrMetaSlots,
  mrActionLabel,
  mrActionVisible,
  mrEmptyView,
  mrIntent,
  mrMeta,
  mrNumber,
} from '../mrs-view-model.ts';
import { fetchFailed, sortByKey, sourceLabel, type SortKey } from '../tasks-model.ts';
import { readChoice, statePrefs } from './prefs.ts';
import { scrollMemory, SHOW_AGAIN_MS } from './scroll-memory.ts';

// Вид «MR и PR» (src/renderer/mrs.ts ai-cyborg, FR-2006 - FR-2012): строки MR с пайплайном и апрувами, фильтр «я», сортировка, «Ревью» либо «Доработать» и «К сессии», пустые состояния.
// Данные и действия - у главной части (`trackers.mrs.*`): вид рисует и просит. Список приходит сразу, детали - вторым вызовом (в строке «…» до них); фоновое обновление не затирает известное.
// Возврат в вид выбирает заново, только если снимка нет или он старше пяти минут; загруженный снимок по устареванию обновляется и в скрытой области, пока окно приложения видно.

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
};

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

interface BoundRef {
  sessionId: string;
  key: string;
}

export interface MrsDeps {
  readonly now?: () => number;
  readonly timers?: Timers & { every(fn: () => void, ms: number): unknown };
}

const FILTERS = MR_FILTER_OPTIONS.map((o) => o.key);
const SORTS = MR_SORT_OPTIONS.map((o) => o.key);
/** Ключи настроек вида - как в ai-cyborg. */
const FILTER_KEY = 'cyborg.mrs.filter';
const SORT_KEY = 'cyborg.mrs.sort';

export function mountMrs(root: HTMLElement, ctx: UiContext, deps: MrsDeps = {}): Disposable {
  const now = deps.now ?? Date.now;
  const run = (command: string, ...args: unknown[]): Promise<unknown> => ctx.commands.run(command, ...args);
  const prefs = statePrefs(ctx);
  const filter = el('select') as HTMLSelectElement;
  const sort = el('select') as HTMLSelectElement;
  const reload = el('button', '', 'Обновить') as HTMLButtonElement;
  const body = el('div', 'tasks-body');
  const sheet = el('link') as HTMLLinkElement;
  sheet.rel = 'stylesheet';
  sheet.href = new URL('./mrs.css', import.meta.url).href;
  for (const [select, options] of [[filter, MR_FILTER_OPTIONS], [sort, MR_SORT_OPTIONS]] as const) {
    for (const option of options) {
      const node = el('option', '', option.label) as HTMLOptionElement;
      node.value = option.key;
      select.append(node);
    }
  }
  filter.value = readChoice(prefs, FILTER_KEY, FILTERS, 'all');
  let sortKey: SortKey = readChoice(prefs, SORT_KEY, SORTS, 'updated');
  sort.value = sortKey;
  const filterLabel = el('label', 'tasks-filter');
  filterLabel.append(document.createTextNode('Показать '), filter);
  const sortLabel = el('label', 'tasks-filter');
  sortLabel.append(document.createTextNode('Сортировка '), sort);
  const header = el('header', 'tasks-header');
  header.append(el('h2', '', 'MR/PR'), filterLabel, sortLabel, el('span', 'spacer'), reload);
  root.append(sheet, header, body);
  const scroll = scrollMemory(body, () => ctx.visible);

  const gate = new RefreshGate();
  const metas = new MrMetaSlots();
  let project: { id: string; repos: readonly string[] } | null = null;
  let result: MrListResult | null = null;
  let snapshotAt: number | null = null;
  /** Фоновая выборка не удалась, а прежний снимок остался: повтор не раньше TTL. */
  let failedAt: number | null = null;
  /** Ключи MR, чьи пайплайн и апрувы ещё не пришли: в строке «…». */
  let pending = new Set<string>();
  /** MR с открытой сессией проекта: «К сессии» вместо «Ревью». */
  let bound = new Map<string, string>();
  let marked: string | null = null;
  /** Строка, к которой вернулись из сессии, ещё не показана: прокрутить, когда появится. */
  let wanted: string | null = null;
  let disposed = false;

  const syncReload = (): void => {
    reload.disabled = gate.loading;
    reload.textContent = gate.loading ? 'Обновление…' : 'Обновить';
    reload.title = snapshotAt === null ? '' : `Снимок от ${new Date(snapshotAt).toLocaleTimeString('ru')}`;
  };

  let launch = NO_LAUNCH;

  async function loadBound(): Promise<void> {
    if (!project) return;
    try {
      const list = (await run('trackers.mrs.bound', project.id)) as BoundRef[];
      bound = new Map(list.map((b) => [b.key, b.sessionId]));
    } catch {
      // без привязок работают «Ревью» и «Доработать», «К сессии» нет
    }
  }

  /** Прежняя выборка неверна: другой проект, другие репозитории или источники. */
  function reset(): void {
    gate.cancel();
    result = null;
    snapshotAt = null;
    failedAt = null;
    pending.clear();
    bound = new Map();
    scroll.forget();
  }

  async function readProject(): Promise<void> {
    const projects = await ctx.contracts.get('cyborg.projects', 1);
    const selected = await projects?.selected();
    const next = selected ? { id: selected.id, repos: selected.repos } : null;
    if ((next?.id ?? null) !== (project?.id ?? null) || next?.repos.join('\n') !== project?.repos.join('\n')) reset();
    project = next;
  }

  async function openInBrowser(mr: Mr, main: HTMLElement): Promise<void> {
    const res = (await run('trackers.mrs.open', { kind: mr.kind, host: mr.host, path: mr.path, number: mr.number })) as { error?: string };
    main.querySelector('.tasks-error')?.remove();
    if (res.error) main.append(el('div', 'tasks-error', `Браузер не открылся: ${res.error}`));
  }

  /** «Ревью» и «Доработать»: репозиторий выбирает главная часть; из нескольких - меню ядра, затем тот же вызов с выбором. */
  async function start(mr: Mr, anchor: HTMLElement, host: HTMLElement, button?: string): Promise<void> {
    if (!project) return;
    marked = mr.key;
    host.querySelector('.tasks-error')?.remove();
    const show = (text: string): void => void host.append(el('div', 'tasks-error', text));
    try {
      const args = [project.id, { mr: { kind: mr.kind, host: mr.host, path: mr.path, number: mr.number }, intent: mrIntent(mr), ...(button !== undefined && { button }) }];
      let reply = (await run('trackers.mrs.start', ...args)) as MrStartReply;
      if ('action' in reply && reply.action === 'menu') {
        const rect = anchor.getBoundingClientRect();
        const choice = await ctx.dialogs.show({ kind: 'menu', items: reply.repos.map((repo) => ({ id: repo, label: repo })), at: { x: rect.left, y: rect.bottom } });
        if (choice === undefined) return;
        reply = (await run('trackers.mrs.start', ...args, choice)) as MrStartReply;
      }
      if ('error' in reply) show(reply.error);
      else if (reply.action === 'none') show('Репозитория этого MR нет в проекте');
      else if (reply.action === 'menu') show('Репозиторий не выбран');
      else {
        await loadBound();
        render();
      }
    } catch (error) {
      show(messageOf(error));
    }
  }

  function row(mr: Mr): HTMLElement {
    const open = bound.has(mr.key);
    const node = el('div', `task-row${marked === mr.key ? ' returned' : ''}`);
    node.dataset.key = mr.key;
    const main = el('div', 'task-main');
    const title = el('div', 'task-title');
    const number = el('button', 'task-number', mrNumber(mr.kind, mr.number));
    number.title = 'Открыть в браузере';
    number.addEventListener('click', () => void openInBrowser(mr, main));
    title.append(number, el('span', '', ` ${mr.title}`));
    title.title = mr.title;
    const meta = metas.register(mr.key, el('div', 'task-meta', mrMeta(mr, pending.has(mr.key))));
    meta.title = `${sourceLabel(mr)}\n${mr.url}`;
    main.append(title, meta);
    const actions = el('div', 'task-actions');
    if (open || mrActionVisible(mr)) {
      const button = el('button', '', open ? 'К сессии' : mrActionLabel(mr));
      button.dataset.action = 'start';
      button.addEventListener('click', () => void start(mr, button, main));
      const hint = launch.hints[`mr.${mrIntent(mr)}`];
      if (!open && hint) button.title = hint;
      actions.append(button);
    }
    if (!open) actions.append(...ownButtons(launch, 'mr', (label, button) => void start(mr, button, main, label)));
    node.append(main, actions);
    return node;
  }

  function render(): void {
    syncReload();
    if (!project) {
      body.replaceChildren(el('p', 'tasks-note', 'Проекта нет.'));
      return;
    }
    if (!project.repos.length) {
      body.replaceChildren(el('p', 'tasks-note', 'В проекте нет репозиториев.'));
      return;
    }
    if (!result) {
      body.replaceChildren(el('p', 'tasks-note', 'Загрузка…'));
      return;
    }
    if (result.error) {
      body.replaceChildren(el('p', 'tasks-note', result.error));
      return;
    }
    metas.clear();
    const nodes: HTMLElement[] = [];
    for (const source of result.sources) if (source.error) nodes.push(el('p', 'tasks-error', `${sourceLabel(source)}: ${source.error}`));
    switch (mrEmptyView(result)) {
      case 'disabled':
        nodes.push(el('p', 'tasks-note', 'Источники проекта не включены.'));
        break;
      case 'no-remotes':
        nodes.push(el('p', 'tasks-note', 'У репозиториев проекта нет remote GitHub или GitLab, на который залогинен glab.'));
        break;
      case 'no-mrs':
        nodes.push(el('p', 'tasks-note', filter.value === 'all' ? 'Открытых MR нет' : 'Открытых MR по фильтру нет'));
        break;
      default:
        for (const mr of sortByKey(result.mrs, sortKey)) nodes.push(row(mr));
    }
    body.replaceChildren(...nodes);
    const returned = nodes.find((n) => wanted !== null && n.dataset.key === wanted);
    if (returned) {
      wanted = null;
      showRow(returned);
    }
  }

  let showTimer: ReturnType<typeof setTimeout> | undefined;
  /** Область могла быть ещё скрыта, когда пришла просьба: прокрутка к строке повторяется, когда окно выбрало вкладку. */
  function showRow(node: HTMLElement): void {
    node.scrollIntoView?.({ block: 'center' });
    clearTimeout(showTimer);
    showTimer = setTimeout(() => node.scrollIntoView?.({ block: 'center' }), SHOW_AGAIN_MS);
  }

  async function refresh(force = false, trigger: RefreshTrigger = 'open'): Promise<void> {
    if (disposed) return;
    if (trigger === 'timer' && !snapshotStale(failedAt, now())) return;
    // Смена проекта сбрасывает снимок и прежнюю выборку до начала новой, а не посреди неё.
    try {
      await readProject();
    } catch (error) {
      body.replaceChildren(el('p', 'tasks-note', messageOf(error)));
      return;
    }
    // Свежий снимок при возврате в вид остаётся как есть; сессии за это время могли открыться и закрыться.
    if (trigger === 'tab' && !snapshotStale(snapshotAt, now())) {
      const before = [...bound.keys()].join('\n');
      await loadBound();
      if (!disposed && [...bound.keys()].join('\n') !== before) render();
      return;
    }
    const token = gate.begin(force);
    if (token === null) return;
    // Фон, открытие и «Обновить» держат прежний снимок до ответа; фильтр и проект - другой вопрос.
    if (trigger === 'filter' || trigger === 'project') {
      result = null;
      snapshotAt = null;
      pending.clear();
    }
    if (!project || !project.repos.length) {
      gate.cancel();
      render();
      return;
    }
    // Снимок на экране не перерисовывается: фон не должен сбивать фокус и выделение текста, меняется только кнопка.
    if (result) syncReload();
    else render();
    const current = project;
    let held = false;
    const keep = trigger !== 'filter' && trigger !== 'project';
    await refreshMrs(
      { listMrs: (projectId, f, _tracked, recheck) => run('trackers.mrs.list', projectId, f, [], recheck) as Promise<MrListResult>, mrDetails: (id) => run('trackers.mrs.details', id, current.id) as Promise<never> },
      gate,
      token,
      { projectId: current.id, filter: filter.value as MrFilter, tracked: [], trigger },
      {
        listed: (list, awaiting) => {
          const failed = fetchFailed(list);
          if (keepSnapshotOnError(trigger, !!result && !fetchFailed(result), failed)) {
            failedAt = now();
            syncReload();
            return;
          }
          failedAt = null;
          snapshotAt = failed ? null : now();
          void loadBound().then(() => {
            if (!disposed && result === list) render();
          });
          // Снимок на экране не меняется на строки с «…»: список ляжет вместе с деталями.
          if (keep && result && list.detailsId !== null) {
            held = true;
            syncReload();
            return;
          }
          result = list;
          pending = awaiting;
          render();
        },
        detailed: (done) => {
          const old = result;
          const before = new Map(old?.mrs.map((m) => [m.key, mrActionVisible(m)]));
          const shown = trigger === 'timer' ? keepKnownDetails(done, old) : done;
          const same = trigger === 'timer' && !!old && sameSnapshot(old, shown);
          result = shown;
          pending.clear();
          // Признак замечаний GitHub приходит с деталями: строки строятся заново, только если от него зависит кнопка.
          if (same) syncReload();
          else if (held || shown.mrs.some((m) => before.get(m.key) !== mrActionVisible(m))) render();
          else {
            metas.fill(shown);
            syncReload();
          }
        },
      },
    );
  }

  const loadLaunch = async (): Promise<void> => {
    const next = await readLaunch((command) => run(command));
    if (disposed || JSON.stringify(next) === JSON.stringify(launch)) return;
    launch = next;
    render();
  };
  filter.addEventListener('change', () => prefs.write(FILTER_KEY, filter.value));
  sort.addEventListener('change', () => {
    sortKey = sort.value as SortKey;
    prefs.write(SORT_KEY, sortKey);
    render();
  });
  wireRefresh({ filter, reload }, (force, trigger) => refresh(force, trigger), deps.timers);
  // Устаревший снимок обновляется сам, пока вид открыт; «Обновить» и смена проекта - человеком.
  const ticker = (deps.timers?.every ?? ((fn: () => void, ms: number) => setInterval(fn, ms)))(() => {
    if (!document.hidden && snapshotAt !== null && snapshotStale(snapshotAt, now())) void refresh(false, 'timer');
  }, SNAPSHOT_TICK_MS);
  const visible = ctx.onVisibilityChange((shown) => {
    if (!shown) return;
    scroll.restore();
    void refresh(false, 'tab');
  });
  /** Главная часть сообщила о смене проекта или его источников: снимок выбирается заново - сразу в показанном виде, иначе при показе. */
  async function projectChanged(sourcesOf: unknown): Promise<void> {
    if (sourcesOf !== undefined && sourcesOf === project?.id) reset();
    try {
      await readProject();
    } catch {
      return; // ошибку покажет следующая выборка
    }
    if (disposed || snapshotAt !== null) return;
    if (ctx.visible) await refresh(true, 'project');
    else render();
  }
  // Свои кнопки запуска изменились; возврат из сессии (FR-1031): метка на строку своего проекта.
  const messages = ctx.channel?.onMessage((message) => {
    const msg = message as { type?: unknown; projectId?: unknown; key?: unknown; sourcesOf?: unknown } | null;
    if (msg?.type === 'launch') return void loadLaunch();
    if (msg?.type === 'project') return void projectChanged(msg.sourcesOf);
    if (msg?.type !== 'reveal' || msg.projectId !== project?.id || typeof msg.key !== 'string') return;
    marked = wanted = msg.key;
    scroll.forget();
    render();
  });
  syncReload();
  render();
  void refresh(false, 'open');
  void loadLaunch();
  return {
    dispose: () => {
      disposed = true;
      clearTimeout(showTimer);
      gate.cancel();
      visible.dispose();
      messages?.dispose();
      if (deps.timers) deps.timers.clear(ticker);
      else clearInterval(ticker as ReturnType<typeof setInterval>);
      root.replaceChildren();
    },
  };
}

export function mount(root: HTMLElement, ctx: UiContext): Disposable {
  return mountMrs(root, ctx);
}

mount satisfies UiModule<HTMLElement>['mount'];
