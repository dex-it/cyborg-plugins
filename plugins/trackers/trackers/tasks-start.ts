import type { Remote } from '@cyborg-harness/contracts';
import type { SessionBinding, SessionsV12 } from '@cyborg-plugins/contracts';
import { bindingKey, bindSession, boundKeys, decideStart, findSession, objectKey, StartGuard, statusText, toBinding } from './binding.ts';
import { taskPrompt, DEFAULT_PROMPTS } from './prompts.ts';
import { taskKey, validateRef, type TaskRef } from './refs.ts';
import { MAX_TRACKED, type Task, type TasksResult } from './tasks-list.ts';

// Старт сессии по задаче и связь списка с сессиями (ai-cyborg: app.ts - startTask, newSession, applyStatuses, trackedRefs; task-flow.ts - TaskSessionRegistry, StartGuard, decideStart).
// Реестр сессий в памяти окна заменён метками сессии у `sessions` (`cyborg.sessions` 1.2, FR-1015): объект трекера - ключ метки, живая сессия находится через `find`.

type Sessions = Remote<SessionsV12> | undefined;

/** Задача глазами старта: то, что нужно для названия вкладки, промпта и выбора репозитория. */
export type KnownTask = Pick<Task, 'kind' | 'host' | 'path' | 'number' | 'key' | 'title' | 'state' | 'workflow' | 'url' | 'repos'>;

/** Задачи последних выборок: «Начать» принимает только то, что плагин сам отдал в списке (FR-1017), и берёт из него репозитории remote. */
export class TaskIndex {
  private readonly tasks = new Map<string, KnownTask>();

  remember(projectId: string, result: Pick<TasksResult, 'tasks' | 'tracked'>): void {
    for (const t of [...result.tasks, ...result.tracked]) this.tasks.set(bindingKey(projectId, t.key), t);
  }

  get(projectId: string, key: string): KnownTask | undefined {
    return this.tasks.get(bindingKey(projectId, key));
  }
}

/** Заголовок вкладки по задаче: «#N название» (FR-1014), чужой текст в одну строку. */
export const bindingOf = (projectId: string, task: Pick<KnownTask, 'key' | 'number' | 'title' | 'state' | 'workflow' | 'url'>): SessionBinding =>
  toBinding(projectId, { key: task.key, title: `#${task.number} ${task.title}`.replace(/\s+/g, ' ').trim(), status: statusText(task), url: task.url });

/** Ссылка на задачу из адреса, который `trackers` сам положил в метку (`taskUrl`): так задача сессии находится и после выхода из списка. */
export function refFromUrl(url: string | undefined): TaskRef | null {
  if (url === undefined) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  const gitlab = /^\/(.+)\/-\/issues\/(\d+)$/.exec(parsed.pathname);
  if (gitlab) return validateRef({ kind: 'gitlab', host: parsed.hostname, path: gitlab[1], number: Number(gitlab[2]) });
  const github = /^\/([^/]+\/[^/]+)\/issues\/(\d+)$/.exec(parsed.pathname);
  return github ? validateRef({ kind: 'github', host: parsed.hostname, path: github[1], number: Number(github[2]) }) : null;
}

export interface BoundTask {
  readonly sessionId: string;
  readonly binding: SessionBinding;
  /** Ключ задачи без проекта (`taskKey`). */
  readonly key: string;
}

/** Живые сессии проекта, начатые из задач; поставщик без `list`, `labels` (старше 1.4) - пусто. */
export async function boundTasks(sessions: Sessions, projectId: string): Promise<BoundTask[]> {
  if (typeof sessions?.list !== 'function' || typeof sessions.labels !== 'function') return [];
  const out: BoundTask[] = [];
  for (const info of await sessions.list()) {
    const binding = (await sessions.labels(info.id))?.task;
    const parsed = binding === undefined ? null : objectKey(binding.key);
    if (binding !== undefined && parsed !== null && parsed.projectId === projectId) out.push({ sessionId: info.id, binding, key: parsed.key });
  }
  return out;
}

/** Ссылки на задачи сессий проекта (`tracked` выборки, FR-1014): закрытая задача не теряет статус в заголовке вкладки. */
export async function trackedOf(sessions: Sessions, projectId: string): Promise<TaskRef[]> {
  const refs = new Map<string, TaskRef>();
  for (const { binding } of await boundTasks(sessions, projectId)) {
    const ref = refFromUrl(binding.url);
    if (ref) refs.set(taskKey(ref), ref);
  }
  return [...refs.values()].slice(0, MAX_TRACKED);
}

/** После выборки заголовок и статус вкладок следуют за задачей (прежний `applyStatuses`): задача из ответа заменяет метку, репозитории и ключ прежние. */
export async function applyStatuses(sessions: Sessions, projectId: string, result: Pick<TasksResult, 'tasks' | 'tracked'>): Promise<void> {
  for (const bound of await boundTasks(sessions, projectId)) {
    const fresh = result.tasks.find((t) => t.key === bound.key) ?? result.tracked.find((t) => t.key === bound.key);
    if (!fresh) continue;
    const next = bindingOf(projectId, fresh);
    if (next.title === bound.binding.title && next.status === bound.binding.status && next.url === bound.binding.url) continue;
    await bindSession(sessions, bound.sessionId, 'task', projectId, { key: fresh.key, title: next.title, ...(next.status !== undefined && { status: next.status }), ...(next.url !== undefined && { url: next.url }) });
  }
}

/** Ключи задач проекта, по которым есть живая сессия: кнопка в строке - «К сессии». */
export async function liveKeys(sessions: Sessions, projectId: string): Promise<string[]> {
  const keys: string[] = [];
  for (const key of await boundKeys(sessions, 'task', projectId)) if ((await findSession(sessions, 'task', projectId, key)) !== null) keys.push(key);
  return keys;
}

export type StartOutcome =
  | { readonly action: 'switch'; readonly sessionId: string }
  | { readonly action: 'created'; readonly sessionId: string; readonly repo: string }
  | { readonly action: 'menu'; readonly repos: readonly string[] }
  | { readonly action: 'none'; readonly reason: string }
  | { readonly action: 'busy' };

export interface StartDeps {
  sessions(): Sessions;
  /** Проект по идентификатору: репозитории - рабочие каталоги сессий. */
  project(id: string): Promise<{ readonly id: string; readonly repos: readonly string[] } | undefined>;
  readonly index: TaskIndex;
  readonly guard: StartGuard;
  /** Шаблон первого сообщения; пользовательские фразы поверх встроенных - M-17. */
  template?(): string | undefined | Promise<string | undefined>;
}

/**
 * «Начать» (FR-1011, FR-1013): открытая сессия проекта по задаче - переключить на неё; иначе новая сессия в репозитории, remote которого дал задачу
 * (несколько - спросить, `repo` - ответ), остальные репозитории проекта - дополнительные каталоги. Первое сообщение собирается из проверенной ссылки (FR-1012).
 */
export async function startTask(deps: StartDeps, projectId: string, rawRef: unknown, repo?: string): Promise<StartOutcome> {
  const ref = validateRef(rawRef);
  if (!ref) throw new Error('Некорректные аргументы trackers.tasks.start');
  const sessions = deps.sessions();
  if (typeof sessions?.create !== 'function' || typeof sessions.find !== 'function' || typeof sessions.setLabels !== 'function') {
    throw new Error('сессии недоступны: нужен плагин sessions с cyborg.sessions 1.2');
  }
  const project = await deps.project(projectId);
  if (!project) throw new Error('Проект не найден');
  const key = taskKey(ref);
  const task = deps.index.get(projectId, key);
  if (!task) throw new Error('задачи не было в списках этого запуска: нажмите «Обновить»');
  if (!deps.guard.begin(projectId, key)) return { action: 'busy' };
  try {
    const existing = await findSession(sessions, 'task', projectId, key);
    const decision = decideStart(existing !== null, task.repos, project.repos);
    if (decision.action === 'switch' && existing !== null) {
      await sessions.reveal(existing);
      return { action: 'switch', sessionId: existing };
    }
    if (decision.action === 'none') return { action: 'none', reason: 'у задачи нет репозитория этого проекта: её remote не входит в репозитории проекта' };
    let target: string;
    if (decision.action === 'create') target = decision.repo;
    else if (decision.action === 'menu') {
      if (repo === undefined) return { action: 'menu', repos: decision.repos };
      if (!decision.repos.includes(repo)) throw new Error('репозиторий не из тех, что дали задачу');
      target = repo;
    } else return { action: 'none', reason: 'сессия не начата' };
    const opened = await sessions.create({
      cwd: target,
      addDirs: project.repos.filter((r) => r !== target),
      prompt: taskPrompt(ref, (await deps.template?.()) ?? DEFAULT_PROMPTS['task.start'].text),
      labels: { task: bindingOf(projectId, task) },
    });
    return { action: 'created', sessionId: opened.sessionId, repo: target };
  } finally {
    deps.guard.end(projectId, key);
  }
}
