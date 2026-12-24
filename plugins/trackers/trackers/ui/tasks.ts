import { NO_LAUNCH, readLaunch } from './launch.ts';
import type { Disposable, UiContext } from '@cyborg-harness/contracts';
import type { TaskRef } from '../refs.ts';
import type { TasksProject } from '../tasks.ts';
import type { TaskDetailsResult } from '../tasks-details.ts';
import type { Task, TasksResult } from '../tasks-list.ts';
import { refreshOnPanelEvent, SNAPSHOT_TICK_MS, type PanelEvent } from '../tasks-model.ts';
import { statePrefs } from './prefs.ts';
import { scrollMemory, SHOW_AGAIN_MS } from './scroll-memory.ts';
import { TasksView, type TasksApi, type TasksViewHost, type ViewProject } from './tasks-view.ts';

// Вид «Задачи»: монтирование. Данные - у главной части (`tasks.*`), проект - её же ответом `tasks.project`; о смене проекта главная часть сообщает виду сообщением канала.
// Скрытая область не отмонтируется: загруженный снимок по устареванию обновляется и в ней, пока окно приложения видно (`document.hidden`).

/** Сообщения главной части виду. */
type Message = { readonly type: 'project' } | { readonly type: 'sessions' } | { readonly type: 'launch' } | { readonly type: 'reveal'; readonly projectId: string; readonly key: string };

/** Ответ `trackers.tasks.start`. */
type Outcome =
  | { readonly action: 'switch' | 'created' }
  | { readonly action: 'menu'; readonly repos: readonly string[] }
  | { readonly action: 'none'; readonly reason: string }
  | { readonly action: 'busy' };

const basename = (path: string): string => path.split('/').filter(Boolean).at(-1) ?? path;

/** Подписи репозиториев в меню: имя каталога, а при совпадении имён - путь целиком. */
export function repoLabels(repos: readonly string[]): string[] {
  const names = repos.map(basename);
  return repos.map((repo, i) => (names.filter((n) => n === names[i]).length > 1 ? repo : (names[i] ?? repo)));
}

export function commandApi(ctx: Pick<UiContext, 'commands'>): TasksApi {
  const run = ctx.commands.run;
  return {
    list: (projectId, assigned, tracked, recheck) => run('trackers.tasks.list', projectId, assigned, tracked, recheck) as Promise<TasksResult>,
    details: (selection, ref) => run('trackers.tasks.details', selection, ref) as Promise<TaskDetailsResult>,
    open: (ref: TaskRef) => run('trackers.tasks.open', ref) as Promise<{ error?: string }>,
  };
}

export function mount(root: HTMLElement, ctx: UiContext): Disposable {
  const sheet = document.createElement('link');
  sheet.rel = 'stylesheet';
  sheet.href = new URL('./tasks.css', import.meta.url).href;
  let current: TasksProject = { project: null, hint: ['Загрузка…'] };
  /** Ключи задач, по которым есть живая сессия. */
  let live = new Set<string>();
  // `view` объявлен ниже: кнопки зовут его только после монтирования.
  const host: TasksViewHost = {
    project: (): ViewProject | null => current.project,
    projectHint: () => current.hint,
    // Задачи живых сессий проекта добавляет главная часть (она знает метки сессий).
    trackedRefs: () => [],
    applyStatuses: () => undefined,
    sessionOf: (key) => (live.has(key) ? { exited: false } : undefined),
    startTask: (task, anchor, button) => void start(task, anchor, undefined, button),
    launch: () => launch,
  };
  let launch = NO_LAUNCH;
  const view = new TasksView(host, commandApi(ctx), statePrefs(ctx));
  root.append(sheet, view.element);
  const scroll = scrollMemory(view.list, () => ctx.visible);
  let disposed = false;
  let revealTimer: ReturnType<typeof setTimeout> | undefined;

  const loadLive = async (): Promise<void> => {
    const id = current.project?.id;
    let keys: string[] = [];
    if (id !== undefined) {
      try {
        keys = (await ctx.commands.run('trackers.tasks.bound', id)) as string[];
      } catch {
        keys = [];
      }
    }
    if (disposed || current.project?.id !== id) return;
    live = new Set(keys);
    view.repaint();
  };

  /** «Начать»: главная часть решает (переключить, создать, спросить репозиторий), вид показывает меню и отказы. */
  async function start(task: Task, anchor: HTMLElement, repo?: string, button?: string): Promise<void> {
    const project = current.project;
    if (!project) return;
    try {
      const outcome = (await ctx.commands.run('trackers.tasks.start', project.id, { kind: task.kind, host: task.host, path: task.path, number: task.number, ...(button !== undefined && { button }) }, ...(repo === undefined ? [] : [repo]))) as Outcome;
      if (outcome.action === 'menu') {
        const box = typeof anchor.getBoundingClientRect === 'function' ? anchor.getBoundingClientRect() : undefined;
        const items = repoLabels(outcome.repos).map((label, i) => ({ id: String(i), label }));
        const answer = await ctx.dialogs.show({ kind: 'menu', items, at: { x: Math.round(box?.left ?? 16), y: Math.round(box?.bottom ?? 40) } });
        const chosen = answer === undefined ? undefined : outcome.repos[Number(answer)];
        if (chosen !== undefined) await start(task, anchor, chosen, button);
        return;
      }
      if (outcome.action === 'none') view.report(task.key, `Сессия не начата: ${outcome.reason}.`);
      await loadLive();
    } catch (error) {
      view.report(task.key, `Сессия не начата: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const loadLaunch = async (): Promise<void> => {
    const next = await readLaunch((command) => ctx.commands.run(command));
    // Набор не изменился - список не перерисовывается: фон не должен сбивать фокус и выделение.
    if (disposed || JSON.stringify(next) === JSON.stringify(launch)) return;
    launch = next;
    view.repaint();
  };

  const panelEvent = (event: PanelEvent): void => {
    if (disposed) return;
    void refreshOnPanelEvent((force, trigger) => view.refresh(force, trigger), event, view.loadedAt());
  };

  /** Проект выбран другой или изменился: прежний снимок неверен. */
  const loadProject = async (): Promise<void> => {
    let next: TasksProject;
    try {
      next = (await ctx.commands.run('trackers.tasks.project')) as TasksProject;
    } catch (error) {
      next = { project: null, hint: [error instanceof Error ? error.message : String(error)] };
    }
    if (disposed) return;
    const changed = next.project?.id !== current.project?.id || next.project?.repos.join('\n') !== current.project?.repos.join('\n');
    current = next;
    if (changed) {
      live = new Set();
      view.onProjectChanged();
      view.mark(null);
      scroll.forget();
    } else view.repaint();
    void loadLive();
    if (changed && ctx.visible) panelEvent('project');
  };

  const subscriptions: Disposable[] = [
    ctx.channel.onMessage((message) => {
      const msg = message as Message | null;
      if (msg?.type === 'project') void loadProject();
      else if (msg?.type === 'sessions') void loadLive();
      else if (msg?.type === 'launch') void loadLaunch();
      else if (msg?.type === 'reveal' && msg.projectId === current.project?.id) {
        // Просьба показать строку важнее прежнего положения прокрутки.
        scroll.forget();
        view.reveal(msg.key);
        // Область могла быть скрыта вкладкой колонки, когда пришло сообщение: просьба окну и сообщение виду идут разными путями, и прокрутка скрытой строки ничего не делает.
        clearTimeout(revealTimer);
        revealTimer = setTimeout(() => {
          if (!disposed && msg.projectId === current.project?.id) view.reveal(msg.key);
        }, SHOW_AGAIN_MS);
      }
    }),
    ctx.onVisibilityChange((visible) => {
      if (!visible) return;
      panelEvent('open');
      scroll.restore();
    }),
  ];
  const timer = setInterval(() => {
    if (!document.hidden) view.tick();
  }, SNAPSHOT_TICK_MS);
  void loadLaunch();
  void loadProject().then(() => {
    if (ctx.visible) panelEvent('open');
  });
  return {
    dispose() {
      disposed = true;
      clearInterval(timer);
      clearTimeout(revealTimer);
      for (const s of subscriptions) s.dispose();
    },
  };
}
