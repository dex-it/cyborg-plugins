import { buttonOf } from './prompts.ts';
import type { TrackersEnv } from './env.ts';
import { messageOf } from './env.ts';
import { StartGuard } from './binding.ts';
import { taskKey } from './refs.ts';
import { createTaskHandlers, TaskDetailsService } from './tasks-details.ts';
import { listTasks } from './tasks-fetch.ts';
import { MAX_TRACKED } from './tasks-list.ts';
import { applyStatuses, liveKeys, startTask, TaskIndex, trackedOf, type StartOutcome } from './tasks-start.ts';

/** Каналы ai-cyborg и команды этой части; проверяется тестом. */
export const TASK_CHANNELS = {
  'tasks:list': 'trackers.tasks.list',
  'tasks:details': 'trackers.tasks.details',
  'tasks:sessionDetails': 'trackers.tasks.session-details',
  'tasks:open': 'trackers.tasks.open',
} as const;

/** Проект, с которым работает вид, и пояснение, если задач показывать не на чем (`projectHint` приложения). */
export interface TasksProject {
  readonly project: { readonly id: string; readonly name: string; readonly repos: readonly string[] } | null;
  readonly hint: readonly string[] | null;
}

/**
 * Область вида «Задачи» просит показать окно (`ctx.views.reveal`, ядро с `1.0.0-rc.9`). На старом ядре члена нет, приложение без области молча ничего не делает,
 * под замком окна ядро отказывает: возврат к строке от этого не ломается, строка подсвечивается в виде в любом случае. `true` - просьба принята.
 */
export async function showArea(ctx: TrackersEnv['ctx'], area: 'tasks' | 'mrs' = 'tasks'): Promise<boolean> {
  if (typeof ctx.views.reveal !== 'function') return false;
  try {
    await ctx.views.reveal(area);
    return true;
  } catch (error) {
    ctx.log(`область «${area === 'tasks' ? 'Задачи' : 'MR и PR'}» не показана: ${messageOf(error)}`, 'warn');
    return false;
  }
}

/** Задачи GitHub и GitLab: список, описание, открытие в браузере, старт сессии по задаче (M-13). Команды открыты видам плагина и человеку, чужим плагинам - нет; исключение - `trackers.tasks.reveal`. */
export function activateTasks(env: TrackersEnv): void {
  const { ctx, service, run, reg } = env;
  const details = new TaskDetailsService(run);
  const index = new TaskIndex();
  const guard = new StartGuard();
  const handlers = createTaskHandlers(
    {
      list: async (projectId, assignedToMe, tracked, recheck, signal) => {
        // К ссылкам вида добавляются задачи живых сессий проекта: закрытая задача не теряет статус в заголовке вкладки (FR-1014).
        const merged = new Map(tracked.map((ref) => [taskKey(ref), ref]));
        for (const ref of await trackedOf(env.sessions(), projectId).catch(() => [])) merged.set(taskKey(ref), ref);
        const result = await listTasks(service, projectId, assignedToMe, [...merged.values()].slice(0, MAX_TRACKED), recheck, signal);
        if (!signal.aborted && !result.error) {
          index.remember(projectId, result);
          await applyStatuses(env.sessions(), projectId, result).catch((error: unknown) => ctx.log(`заголовки сессий задач не обновлены: ${messageOf(error)}`, 'warn'));
        }
        return result;
      },
      openExternal: async (url) => {
        const shell = ctx.os.shell;
        if (typeof shell?.openExternal !== 'function') throw new Error('открывать ссылки в системе нельзя: нет права shell');
        await shell.openExternal(url);
      },
    },
    details,
  );
  reg('trackers.tasks.list', handlers.list);
  reg('trackers.tasks.details', handlers.details);
  reg('trackers.tasks.session-details', handlers.sessionDetails);
  reg('trackers.tasks.open', handlers.open);
  const view = ctx.views.channel('tasks');
  const poke = (message: unknown): void => void view.post(message).catch(() => undefined);
  // «Начать»: переключить на открытую сессию задачи, создать в единственном репозитории задачи либо вернуть выбор репозиториев виду (он спросит и позовёт снова с `repo`).
  reg('trackers.tasks.start', async (projectId, ref, repo): Promise<StartOutcome> => {
    const outcome = await startTask(
      {
        sessions: () => env.sessions(),
        project: async (id) => (await env.projects()?.list())?.find((p) => p.id === id),
        index,
        guard,
        template: () => {
          const button = buttonOf(ref);
          return button === undefined ? env.template('task.start') : env.own('task', button);
        },
      },
      String(projectId),
      ref,
      typeof repo === 'string' ? repo : undefined,
    );
    if (outcome.action === 'created') poke({ type: 'sessions' });
    return outcome;
  });
  // Задачи проекта с живой сессией: кнопка в строке называется «К сессии» (FR-1013).
  reg('trackers.tasks.bound', (projectId) => liveKeys(env.sessions(), String(projectId)));
  // Возврат из сессии к строке списка (FR-1031): сначала область «Задачи» (`ctx.views.reveal`), потом метка строки в виде. Открыта плагинам: кнопку «К #N в списке» ведёт `sessions`.
  reg('trackers.tasks.reveal', async (key) => {
    const text = String(key);
    const at = text.indexOf('\u0000');
    if (at < 0) return { posted: false, shown: false };
    const shown = await showArea(ctx);
    poke({ type: 'reveal', projectId: text.slice(0, at), key: text.slice(at + 1) });
    return { posted: true, shown };
  });
  // Сессии открываются, выходят и закрываются: виду пора перечитать, по каким задачам они есть.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const subSessions = env.sessions()?.onChange(() => {
    clearTimeout(timer);
    timer = setTimeout(() => poke({ type: 'sessions' }), 150);
  });
  void subSessions?.catch((error: unknown) => ctx.log(`подписка на сессии для списка задач не взялась: ${messageOf(error)}`, 'warn'));
  ctx.subscriptions.add({ dispose: () => clearTimeout(timer) });
  // Смена и правка проектов: вид перечитывает проект и, если он другой, выбирает задачи заново.
  const tell = (): void => poke({ type: 'project' });
  const subProjects = env.projects()?.onChange(tell);
  void subProjects?.catch((error: unknown) => ctx.log(`подписка на проекты для списка задач не взялась: ${messageOf(error)}`, 'warn'));
  // Выбранный проект вида: отдельного канала в ai-cyborg не было (проект жил в окне), здесь его читает вид у `projects`.
  reg('trackers.tasks.project', async (): Promise<TasksProject> => {
    try {
      const projects = env.projects();
      const [all, selected] = projects ? await Promise.all([projects.list(), projects.selected()]) : [[], null];
      if (!all.length) return { project: null, hint: ['Проектов нет.', 'Создайте проект командой «Новый проект» и добавьте в него репозитории.'] };
      if (!selected) return { project: null, hint: ['Проект не выбран.'] };
      const project = { id: selected.id, name: selected.name, repos: [...selected.repos] };
      return { project, hint: selected.repos.length ? null : ['В проекте нет репозиториев.', 'Откройте свойства проекта и добавьте репозиторий.'] };
    } catch (error) {
      ctx.log(`проект для списка задач не прочитан: ${messageOf(error)}`, 'warn');
      return { project: null, hint: ['Проекты недоступны.'] };
    }
  });
}
