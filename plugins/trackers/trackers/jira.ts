import type { TrackersEnv } from './env.ts';
import { messageOf } from './env.ts';
import { jiraCommands } from './jira-commands.ts';
import { StartGuard } from './binding.ts';
import { createJiraStart } from './jira-start.ts';
import { buttonOf } from './prompts.ts';
import type { JiraService } from './jira-service.ts';

// Часть плагина «Jira» (M-15): шесть каналов `jira:*` ai-cyborg как команды `jira.*`. Разбор вывода jira-cli, аргументы и отказы - `jira-cli.ts`, запросы и защита учётной записи - `jira-service.ts`,
// аргументы команд - `jira-commands.ts`. Только чтение (FR-11010); токен и конфиг jira-cli плагин не читает: `jira` берёт их сам (NFR-1001).

export { JIRA_CHANNELS } from './jira-commands.ts';

/** Старт сессии по задаче Jira (в ai-cyborg - `session:create { jira }`). */
export const JIRA_START = 'trackers.jira.start';

const NO_BRANCHES = { local: [], remote: [] };

export function activateJira(env: TrackersEnv, service: JiraService): void {
  const { ctx } = env;
  const commands = jiraCommands({
    service,
    projectRepos: async () => ((await env.projects()?.list()) ?? []).flatMap((p) => p.repos),
    branches: async (repo) => {
      const git = env.git();
      if (typeof git?.branches !== 'function') return { local: [], remote: [] };
      try {
        const { local, remote } = await git.branches(repo);
        return { local: [...local], remote: [...remote] };
      } catch (error) {
        ctx.log(`ветки репозитория для подсказок Jira не прочитаны: ${messageOf(error)}`, 'warn');
        return { ...NO_BRANCHES };
      }
    },
    openExternal: async (url) => {
      const open = ctx.os.shell?.openExternal;
      if (typeof open !== 'function') throw new Error('открытие адреса в браузере недоступно в этой среде');
      await open(url);
    },
  });
  const guard = new StartGuard();
  const repos = async (projectId: string): Promise<readonly string[]> => ((await env.projects()?.list()) ?? []).find((p) => p.id === projectId)?.repos ?? [];
  // Второй аргумент - ключ задачи или `{ key, button }` у своей кнопки запуска.
  env.reg(JIRA_START, (projectId, target, repo) => {
    const button = buttonOf(target);
    const key = button === undefined ? target : (target as { key?: unknown }).key;
    const template = () => (button === undefined ? env.template('jira.start') : env.own('jira', button));
    return createJiraStart({ service, sessions: env.sessions, repos, template, guard })(projectId, key, repo);
  });
  for (const [name, handler] of Object.entries(commands)) env.reg(name, handler as (...args: unknown[]) => unknown);
}
