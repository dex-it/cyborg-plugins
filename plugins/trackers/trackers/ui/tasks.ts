import type { Disposable, UiContext } from '@cyborg-harness/contracts';
import type { TaskRef } from '../refs.ts';
import type { TasksProject } from '../tasks.ts';
import type { TaskDetailsResult } from '../tasks-details.ts';
import type { TasksResult } from '../tasks-list.ts';
import { refreshOnPanelEvent, SNAPSHOT_TICK_MS, type PanelEvent } from '../tasks-model.ts';
import { TasksView, type Prefs, type TasksApi, type TasksViewHost, type ViewProject } from './tasks-view.ts';

// Вид «Задачи»: монтирование. Данные - у главной части (`tasks.*`), проект - её же ответом `tasks.project`; о смене проекта главная часть сообщает виду сообщением канала.
// Скрытая область не отмонтируется: фоновая выборка идёт только по устаревшему снимку и только пока вид показан (`document.hidden` фрейма об этом не знает).

/** Сообщения главной части виду. */
type Message = { readonly type: 'project' };

/** Настройки вида в памяти воркспейса (`ctx.state`), ключи - как в ai-cyborg (`cyborg.tasks.assigned`, `cyborg.tasks.sort`, `cyborg.tasks.labels:<проект>`). */
export function statePrefs(ctx: Pick<UiContext, 'state'>): Prefs {
  const stored = ctx.state.value;
  const values: Record<string, string> = {};
  if (typeof stored === 'object' && stored !== null) {
    for (const [key, value] of Object.entries(stored)) if (typeof value === 'string') values[key] = value;
  }
  return {
    read: (key) => values[key] ?? null,
    write(key, value) {
      values[key] = value;
      void ctx.state.set({ ...values }).catch(() => undefined);
    },
  };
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
  const host: TasksViewHost = {
    project: (): ViewProject | null => current.project,
    projectHint: () => current.hint,
    trackedRefs: () => [],
    applyStatuses: () => undefined,
    sessionOf: () => undefined,
    startTask: () => undefined,
  };
  const view = new TasksView(host, commandApi(ctx), statePrefs(ctx));
  root.append(sheet, view.element);
  let disposed = false;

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
    if (changed) view.onProjectChanged();
    else view.repaint();
    if (changed && ctx.visible) panelEvent('project');
  };

  const subscriptions: Disposable[] = [
    ctx.channel.onMessage((message) => {
      if ((message as Message | null)?.type === 'project') void loadProject();
    }),
    ctx.onVisibilityChange((visible) => {
      if (visible) panelEvent('open');
    }),
  ];
  const timer = setInterval(() => {
    if (ctx.visible) view.tick();
  }, SNAPSHOT_TICK_MS);
  void loadProject().then(() => {
    if (ctx.visible) panelEvent('open');
  });
  return {
    dispose() {
      disposed = true;
      clearInterval(timer);
      for (const s of subscriptions) s.dispose();
    },
  };
}
