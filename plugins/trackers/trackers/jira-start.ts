// Старт сессии по задаче Jira (FR-11008): «Начать» у строки списка. Прежний путь ai-cyborg: `startJira` в интерфейсе (открытая сессия - переключиться, репозиторий единственный - создать, иначе спросить)
// и `session:create { jira: { key } }` в главном процессе (промпт только из ключа). Здесь это одна команда: `trackers.jira.start(projectId, key, repo?)`.
// Привязка - метка сессии `cyborg.sessions` в памяти (FR-1015): вид `task`, ключ `jira:<KEY>` (как `sessionKey` в task-flow.ts ai-cyborg), чужой ключ не пересекается с задачами GitHub и GitLab.

import type { Remote } from '@cyborg-harness/contracts';
import type { SessionsV12 } from '@cyborg-plugins/contracts';
import { decideStart, findSession, StartGuard, toBinding } from './binding.ts';
import { jiraPrompt } from './jira-prompt.ts';
import type { JiraService } from './jira-service.ts';
import { KEY_RE } from './jira-cli.ts';

export type JiraStartResult =
  | { readonly sessionId: string; readonly reused: boolean }
  /** Репозиториев в проекте несколько и выбран не один: человек выбирает и повторяет команду с `repo`. */
  | { readonly repos: readonly string[] }
  | { readonly error: string };

export interface JiraStartDeps {
  readonly service: JiraService;
  readonly sessions: () => Remote<SessionsV12> | undefined;
  /** Репозитории проекта (`cyborg.projects`); проекта нет - пусто. */
  readonly repos: (projectId: string) => Promise<readonly string[]>;
  /** Шаблон промпта `jira.start`; нет - встроенный. */
  readonly template?: () => string | undefined | Promise<string | undefined>;
  /** Общий замок двойного старта, когда сборка зависимостей идёт на каждый вызов. */
  readonly guard?: StartGuard;
}

/** Ключ метки сессии для задачи Jira. */
export const jiraBindingKey = (key: string): string => `jira:${key}`;

export function createJiraStart(deps: JiraStartDeps): (projectId: unknown, key: unknown, repo?: unknown) => Promise<JiraStartResult> {
  const guard = deps.guard ?? new StartGuard();
  return async (projectId, key, repo) => {
    if (typeof projectId !== 'string') throw new Error('Некорректные аргументы jira-start');
    if (typeof key !== 'string' || !KEY_RE.test(key)) return { error: 'Некорректный ключ задачи' };
    if (repo !== undefined && typeof repo !== 'string') throw new Error('Некорректные аргументы jira-start');
    const issue = deps.service.issueOf(projectId, key);
    if (!issue) return { error: 'Задачи нет в списке проекта: обновите список' };
    const sessions = deps.sessions();
    if (typeof sessions?.create !== 'function') return { error: 'Сессий нет: поставщик cyborg.sessions не подключён или старше 1.2' };

    const projectRepos = await deps.repos(projectId);
    if (projectRepos.length === 0) return { error: 'В проекте нет репозиториев' };
    const bindingKey = jiraBindingKey(key);
    const existing = await findSession(sessions, 'task', projectId, bindingKey);
    const decision = repo === undefined ? decideStart(existing !== null, projectRepos, projectRepos) : projectRepos.includes(repo) ? decideStart(existing !== null, [repo], projectRepos) : { action: 'none' as const };
    if (decision.action === 'none') return { error: repo === undefined ? 'В проекте нет репозиториев' : 'Репозиторий не входит в проект' };
    if (decision.action === 'switch' && existing !== null) {
      await sessions.reveal(existing);
      return { sessionId: existing, reused: true };
    }
    if (decision.action === 'menu') return { repos: decision.repos };
    if (decision.action !== 'create') return { error: 'Не удалось выбрать репозиторий' };

    // Повторный вызов до ответа `create` не заводит вторую сессию.
    if (!guard.begin(projectId, bindingKey)) return { error: 'Сессия по этой задаче уже открывается' };
    try {
      const handle = await sessions.create({
        cwd: decision.repo,
        addDirs: projectRepos.filter((r) => r !== decision.repo),
        prompt: jiraPrompt(key, await deps.template?.()),
        // Статуса в метке нет: вкладка называется «CC<N> · KEY название».
        labels: { task: toBinding(projectId, { key: bindingKey, title: `${key} ${issue.summary}`.trim() }) },
      });
      return { sessionId: handle.sessionId, reused: false };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    } finally {
      guard.end(projectId, bindingKey);
    }
  };
}
