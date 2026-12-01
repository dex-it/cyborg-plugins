// Шесть каналов `jira:*` ai-cyborg как команды плагина (FR-11005, FR-11006, FR-11011, FR-11012). Проверка аргументов - как у `ipcMain.handle('jira:*')` в main.ts ai-cyborg:
// неверный тип - исключение, остальное решает JiraService. Только чтение (FR-11010): ни одной записи в Jira, токен и конфиг jira-cli плагин не читает.

import { suggestBranches, type JiraDetailsResult, type JiraListResult, type JiraProjectsResult, type JiraStatus, type JiraSuggestion } from './jira-cli.ts';
import type { JiraService } from './jira-service.ts';

/** Каналы ai-cyborg и команды плагина; проверяется тестом. */
export const JIRA_CHANNELS = {
  'jira:status': 'trackers.jira-status',
  'jira:list': 'trackers.jira-list',
  'jira:projects': 'trackers.jira-projects',
  'jira:suggest': 'trackers.jira-suggest',
  'jira:details': 'trackers.jira-details',
  'jira:open': 'trackers.jira-open',
} as const;

/** Что командам нужно от плагина кроме сервиса. */
export interface JiraCommandDeps {
  readonly service: JiraService;
  /** Репозитории сохранённых проектов: ветки читаются только у них (как `git:branches`). */
  readonly projectRepos: () => Promise<readonly string[]>;
  /** Ветки репозитория через `cyborg.git`: локальные и только удалённые; нет `cyborg.git` или отказ - пустые. */
  readonly branches: (repo: string) => Promise<{ local: string[]; remote: string[] }>;
  /** Открыть адрес в браузере человека (`ctx.os.shell.openExternal`, схемы `http:` и `https:` в праве `shell`); нет члена в этой среде - исключение. */
  readonly openExternal: (url: string) => Promise<void>;
}

export interface JiraCommands {
  'trackers.jira-status': () => Promise<JiraStatus>;
  'trackers.jira-list': (projectId: unknown, recheck: unknown) => Promise<JiraListResult>;
  'trackers.jira-projects': (recheck: unknown) => Promise<JiraProjectsResult>;
  'trackers.jira-suggest': (repos: unknown) => Promise<JiraSuggestion[]>;
  'trackers.jira-details': (projectId: unknown, key: unknown) => Promise<JiraDetailsResult>;
  'trackers.jira-open': (projectId: unknown, key: unknown) => Promise<{ error?: string }>;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function jiraCommands(deps: JiraCommandDeps): JiraCommands {
  const { service } = deps;
  return {
    'trackers.jira-status': () => service.status(),
    'trackers.jira-list': (projectId, recheck) => {
      if (typeof projectId !== 'string' || typeof recheck !== 'boolean') throw new Error('Некорректные аргументы jira:list');
      return service.list(projectId, recheck);
    },
    'trackers.jira-projects': (recheck) => {
      if (typeof recheck !== 'boolean') throw new Error('Некорректные аргументы jira:projects');
      return service.projects(recheck);
    },
    'trackers.jira-suggest': async (repos) => {
      if (!Array.isArray(repos)) throw new Error('Некорректные аргументы jira:suggest');
      const saved = new Set(await deps.projectRepos());
      return service.suggest(await suggestBranches(repos as unknown[], (repo): repo is string => typeof repo === 'string' && saved.has(repo), deps.branches));
    },
    'trackers.jira-details': (projectId, key) => {
      if (typeof projectId !== 'string') throw new Error('Некорректные аргументы jira:details');
      return service.details(projectId, key);
    },
    'trackers.jira-open': async (projectId, key) => {
      if (typeof projectId !== 'string') throw new Error('Некорректные аргументы jira:open');
      const res = await service.url(projectId, key);
      if ('error' in res) return { error: res.error };
      try {
        await deps.openExternal(res.url);
        return {};
      } catch (error) {
        return { error: messageOf(error) || 'браузер не открылся' };
      }
    },
  };
}
