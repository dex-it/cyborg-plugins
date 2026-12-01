import { firstLine, type CliRunner } from './cli.ts';
import { taskKey, taskUrl, validateOpenArgs, validateRef, type TaskRef } from './refs.ts';
import { enc, interpret, validateListArgs, type TasksResult } from './tasks-list.ts';

// Описание задачи и каналы задач (src/main/task-details.ts ai-cyborg): описание запрашивается только по задаче, которую главная часть сама вернула в списке; аргументы проверяются здесь,
// а не видом (FR-1017, FR-1024). Каналы `tasks:*` заменены командами `tasks.*` (CHANNELS в tasks.ts).

export type TaskDetailsResult = { description: string } | { error: string };

const SELECTIONS_KEPT = 8;

export function validateTaskDetailsArgs(selection: unknown, ref: unknown): { selection: number; ref: TaskRef } | null {
  if (typeof selection !== 'number' || !Number.isSafeInteger(selection) || selection < 1) return null;
  const valid = validateRef(ref);
  return valid ? { selection, ref: valid } : null;
}

/**
 * Описание задачи запрашивается только по задаче, которую главная часть сама вернула в списке: так токен glab
 * не уходит на хост вне источников проекта.
 */
export class TaskDetailsService {
  private seq = 0;
  private readonly selections = new Map<number, Map<string, TaskRef>>();
  // Сессия задачи живёт дольше выборки: её описание берётся по любой задаче, которую главная часть отдавала за этот запуск.
  private readonly seen = new Map<string, TaskRef>();
  private readonly run: CliRunner;

  constructor(run: CliRunner) {
    this.run = run;
  }

  remember(result: TasksResult): TasksResult {
    const id = ++this.seq;
    const refs = new Map(result.tasks.map((t): [string, TaskRef] => [t.key, { kind: t.kind, host: t.host, path: t.path, number: t.number }]));
    this.selections.set(id, refs);
    for (const [key, ref] of refs) this.seen.set(key, ref);
    while (this.selections.size > SELECTIONS_KEPT) {
      const oldest = this.selections.keys().next();
      if (oldest.done) break;
      this.selections.delete(oldest.value);
    }
    return { ...result, selection: id };
  }

  async details(selection: number, ref: TaskRef): Promise<TaskDetailsResult> {
    const stored = this.selections.get(selection)?.get(taskKey(ref));
    if (!stored) return { error: 'задача не из текущей выборки: нажмите «Обновить»' };
    return this.fetch(stored);
  }

  async sessionDetails(ref: TaskRef): Promise<TaskDetailsResult> {
    const stored = this.seen.get(taskKey(ref));
    if (!stored) return { error: 'задачи не было в списках этого запуска' };
    return this.fetch(stored);
  }

  private async fetch(stored: TaskRef): Promise<TaskDetailsResult> {
    try {
      const res =
        stored.kind === 'github'
          ? await this.run('gh', ['api', '--hostname', 'github.com', '--jq', '{body}', `repos/${stored.path}/issues/${stored.number}`])
          : await this.run('glab', ['api', '--hostname', stored.host, `projects/${enc(stored.path)}/issues/${stored.number}`]);
      const out = interpret(stored.kind, res, null);
      if (!('values' in out)) return { error: out.error ?? 'трекер не ответил' };
      const value = out.values[0] as Record<string, unknown> | undefined;
      const text = stored.kind === 'github' ? value?.body : value?.description;
      return { description: typeof text === 'string' ? text : '' };
    } catch (error) {
      return { error: firstLine((error as Error).message) };
    }
  }
}

export interface TaskHandlerDeps {
  /** Выборка; `signal` срабатывает, когда её вытеснила новая. */
  list(projectId: string, assignedToMe: boolean, tracked: TaskRef[], recheck: boolean, signal: AbortSignal): Promise<TasksResult>;
  openExternal(url: string): Promise<void>;
}

/** Обработчики команд задач: проверка аргументов и выдача номера выборки живут здесь, `tasks.ts` только регистрирует их. */
export function createTaskHandlers(deps: TaskHandlerDeps, details: TaskDetailsService) {
  // Одна выборка в полёте на плагин: новая отменяет прежнюю (её процессы останавливает ядро), ответ прежней помечается `cancelled` и вид его не рисует.
  let inflight: AbortController | undefined;
  return {
    async list(projectId: unknown, assignedToMe: unknown, tracked: unknown, recheck: unknown): Promise<TasksResult> {
      const args = validateListArgs(projectId, assignedToMe, tracked, recheck);
      if (!args) throw new Error('Некорректные аргументы trackers.tasks.list');
      inflight?.abort();
      const controller = new AbortController();
      inflight = controller;
      try {
        const result = await deps.list(args.projectId, args.assignedToMe, args.tracked, args.recheck, controller.signal);
        if (controller.signal.aborted) return { ...result, cancelled: true };
        return details.remember(result);
      } finally {
        if (inflight === controller) inflight = undefined;
      }
    },
    details(selection: unknown, ref: unknown): Promise<TaskDetailsResult> {
      const args = validateTaskDetailsArgs(selection, ref);
      if (!args) throw new Error('Некорректные аргументы trackers.tasks.details');
      return details.details(args.selection, args.ref);
    },
    sessionDetails(ref: unknown): Promise<TaskDetailsResult> {
      const valid = validateRef(ref);
      if (!valid) throw new Error('Некорректные аргументы trackers.tasks.session-details');
      return details.sessionDetails(valid);
    },
    async open(arg: unknown): Promise<{ error?: string }> {
      const ref = validateOpenArgs(arg);
      if (!ref) throw new Error('Некорректные аргументы trackers.tasks.open');
      try {
        await deps.openExternal(taskUrl(ref));
        return {};
      } catch (error) {
        return { error: firstLine((error as Error).message) || 'браузер не открылся' };
      }
    },
  };
}
