import { firstLine, type CliRunner } from './cli.ts';
import { sourceKey, taskKey, type Source, type TaskRef } from './refs.ts';
import type { ResolvedSources, SourceResult, TrackersService } from './service.ts';
import { enc, GH_JQ, GH_JQ_ONE, interpret, MAX_TRACKED, toTask, type Fetched, type Task, type TasksResult } from './tasks-list.ts';

// Выборка задач по источникам проекта (src/main/trackers.ts ai-cyborg: TrackersService.list, fetchList, fetchOne). Источники и общий кэш входа даёт `TrackersService`
// основной части (`fetchRevised`), здесь только запросы списка и одиночных задач к gh и glab через раннер с пулом.

/** Открытые задачи проекта по его источникам; `signal` отменяет запросы списка (проверка входа в общем кэше от него не зависит). */
export function listTasks(service: TrackersService, projectId: string, assignedToMe: boolean, tracked: readonly TaskRef[], recheck = false, signal?: AbortSignal): Promise<TasksResult> {
  return service.fetchRevised(projectId, recheck, (r) => listFrom(service.deps.run, r, assignedToMe, tracked, signal));
}

async function listFrom(run: CliRunner, resolved: ResolvedSources, assignedToMe: boolean, tracked: readonly TaskRef[], signal: AbortSignal | undefined): Promise<TasksResult> {
  const { project, enabled, sources, blocked, preErrors, gitlabUsers, loginOf } = resolved;
  const result: TasksResult = { tasks: [], sources: [...preErrors], tracked: [], enabled };
  if (!project) return { ...result, error: 'Проект не найден' };
  if (!enabled.github && !enabled.gitlab) return result;

  const fetched = await Promise.all(
    [...sources.values()].map(async (source) => {
      try {
        let assignee: string | undefined;
        if (assignedToMe) {
          if (source.kind === 'github') {
            const login = await loginOf();
            if (typeof login !== 'string') return { source, out: { error: login.error } as Fetched };
            assignee = login;
          } else assignee = gitlabUsers.get(source.host);
        }
        return { source, out: await fetchList(run, source, assignee, signal) };
      } catch (error) {
        return { source, out: { error: firstLine((error as Error).message) } as Fetched };
      }
    }),
  );

  const failed = new Set<string>();
  for (const { source, out } of fetched) {
    const info: SourceResult = { kind: source.kind, host: source.host, path: source.path };
    if ('values' in out) {
      for (const raw of out.values) {
        const task = toTask(source, raw);
        if (task) result.tasks.push(task);
      }
    } else {
      if (out.error) {
        info.error = out.error;
        failed.add(sourceKey(source));
      }
      if (out.note) info.note = out.note;
    }
    result.sources.push(info);
  }

  result.sources.push(...blocked.values());

  const have = new Set(result.tasks.map((t) => t.key));
  const wanted = new Map<string, TaskRef>();
  for (const ref of tracked.slice(0, MAX_TRACKED)) {
    const key = taskKey(ref);
    const sk = sourceKey(ref);
    if (have.has(key) || wanted.has(key) || !sources.has(sk) || failed.has(sk)) continue;
    wanted.set(key, ref);
  }
  const singles = await Promise.all(
    [...wanted.values()].map(async (ref) => {
      try {
        const source = sources.get(sourceKey(ref));
        if (!source) return null;
        const out = await fetchOne(run, source, ref.number, signal);
        return 'values' in out ? toTask(source, out.values[0]) : null;
      } catch {
        return null;
      }
    }),
  );
  result.tracked = singles.filter((t): t is Task => t !== null);
  return result;
}

async function fetchList(run: CliRunner, source: Source, assignee: string | undefined, signal: AbortSignal | undefined): Promise<Fetched> {
  if (source.kind === 'github') {
    const query = `state=open&per_page=100${assignee ? `&assignee=${enc(assignee)}` : ''}`;
    return interpret('github', await run('gh', ['api', '--hostname', 'github.com', '--paginate', '--jq', GH_JQ, `repos/${source.path}/issues?${query}`], signal));
  }
  const query = `state=opened&per_page=100&with_labels_details=true${assignee ? `&assignee_username=${enc(assignee)}` : ''}`;
  return interpret('gitlab', await run('glab', ['api', '--hostname', source.host, '--paginate', `projects/${enc(source.path)}/issues?${query}`], signal));
}

async function fetchOne(run: CliRunner, source: Source, number: number, signal: AbortSignal | undefined): Promise<Fetched> {
  if (source.kind === 'github') {
    return interpret('github', await run('gh', ['api', '--hostname', 'github.com', '--jq', GH_JQ_ONE, `repos/${source.path}/issues/${number}`], signal));
  }
  return interpret('gitlab', await run('glab', ['api', '--hostname', source.host, `projects/${enc(source.path)}/issues/${number}`], signal));
}
