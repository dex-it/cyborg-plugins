import type { TrackersEnv } from './env.ts';
import { messageOf } from './env.ts';
import { createTaskHandlers, TaskDetailsService } from './tasks-details.ts';
import { listTasks } from './tasks-fetch.ts';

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

/** Задачи GitHub и GitLab: список, описание, открытие в браузере (M-13, второй PR). Команды открыты видам плагина и человеку, чужим плагинам - нет. */
export function activateTasks(env: TrackersEnv): void {
  const { ctx, service, run, reg } = env;
  const details = new TaskDetailsService(run);
  const handlers = createTaskHandlers(
    {
      list: (projectId, assignedToMe, tracked, recheck, signal) => listTasks(service, projectId, assignedToMe, tracked, recheck, signal),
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
  // Смена и правка проектов: вид перечитывает проект и, если он другой, выбирает задачи заново.
  const tell = (): void => void ctx.views.channel('tasks').post({ type: 'project' }).catch(() => undefined);
  const sub = env.projects()?.onChange(tell);
  void sub?.catch((error: unknown) => ctx.log(`подписка на проекты для списка задач не взялась: ${messageOf(error)}`, 'warn'));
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
