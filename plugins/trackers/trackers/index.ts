import type { PluginContext, PluginModule, Remote } from '@cyborg-harness/contracts';
import type { GitV11, Projects, ProjectsV11, SessionsV12 } from '@cyborg-plugins/contracts';
import { createCliRunner } from './cli.ts';
import { Pool, POOL_SIZE } from './pool.ts';
import { projectSettings, readByProject, SourceSettings, type SettingsStore } from './settings.ts';
import { messageOf, type TrackersEnv } from './env.ts';
import { activateMrs } from './mrs.ts';
import { activateStatus } from './status.ts';
import { activateTasks } from './tasks.ts';
import { activateStatusPart } from './status-wire.ts';
import { activateJira } from './jira.ts';
import { activateLaunch, ownTemplate } from './launch.ts';
import type { JiraSuggestion } from './jira-cli.ts';
import { JiraService } from './jira-service.ts';
import { TrackersService } from './service.ts';
import type { ProjectsState } from './refs.ts';

// Плагин trackers: задачи, MR и «Статус» из GitHub, GitLab и Jira (ai-cyborg: фичи 01, 02, 11). Этот модуль - основа: среда для частей (env.ts), вход и источники, канал `trackers:status`, секция проекта,
// пул запросов к gh и glab. Токен трекера плагин не читает и не хранит: gh и glab берут его из своей конфигурации (NFR-1001).

export { CHANNELS } from './status.ts';

const plugin: PluginModule = {
  config: { defaults: { byProject: {} } },
  async activate(ctx: PluginContext) {
    const proc = ctx.os.process;
    if (!proc) throw new Error('нет ctx.os.process: в манифесте trackers нет права process');
    // cwd программ - свой временный каталог, вне репозиториев: glab не выводит хост из текущего каталога. Ядро каталог не создаёт.
    await ctx.os.fs.mkdir(ctx.os.paths.temp);
    const pool = new Pool(POOL_SIZE);
    const run = createCliRunner(proc.run, { cwd: ctx.os.paths.temp, pool });

    const memory: { byProject: Record<string, ReturnType<typeof readByProject>[string]> } = { byProject: {} };
    const store: SettingsStore = {
      read: () => (ctx.config ? readByProject(ctx.config.get().byProject) : memory.byProject),
      write: async (byProject) => {
        if (ctx.config) await ctx.config.set('workspace', { byProject });
        else memory.byProject = byProject;
      },
    };

    const git = (): Remote<GitV11> | undefined => ctx.contracts.get('cyborg.git', 1) as Remote<GitV11> | undefined;
    const projects = (): Remote<Projects> | undefined => ctx.contracts.get('cyborg.projects', 1);

    const service: TrackersService = new TrackersService({
      run,
      remotes: async (repo) => {
        const g = git();
        if (typeof g?.remotes !== 'function') return [];
        return g.remotes(repo).catch((error: unknown) => {
          ctx.log(`remote репозитория не прочитан: ${messageOf(error)}`, 'warn');
          return [];
        });
      },
      projects: async (): Promise<ProjectsState> => {
        const list = (await projects()?.list()) ?? [];
        return { projects: await Promise.all(list.map(async (p) => ({ id: p.id, name: p.name, repos: p.repos, trackers: await settings.of(p.id) }))) };
      },
    });
    // Источники и Jira из файла проекта перекрывают запись воркспейса; поставщик projects 1.0 файла не держит.
    const projectFile = async (projectId: string): Promise<{ trackers?: unknown; jira?: unknown }> => {
      const owner = ctx.contracts.get('cyborg.projects', 1) as Remote<ProjectsV11> | undefined;
      if (typeof owner?.projectFile !== 'function') return {};
      return owner.projectFile(projectId).catch((error: unknown) => {
        ctx.log(`файл проекта не прочитан: ${messageOf(error)}`, 'warn');
        return {};
      });
    };
    const settings: SourceSettings = new SourceSettings(store, () => service.resetAuth(), projectFile);
    const jira = new JiraService({ run, settings: (projectId) => settings.jiraOf(projectId) });
    const jiraLists = {
      projects: () => jira.projects(false),
      suggest: (repos: readonly string[]) => ctx.commands.run('trackers.jira.suggest', repos) as Promise<JiraSuggestion[]>,
    };
    ctx.subscriptions.add(ctx.contracts.provide('cyborg.project-settings', '1.2', projectSettings(settings, () => service.status(), 4000, () => jira.status(), jiraLists)));

    // Удалённый проект уносит свои источники; включённые - сброс входа (FR-1019).
    const sub = projects()?.onChange((change) => {
      if (change.type === 'removed' && change.projectId !== null) void settings.forget(change.projectId).catch((error: unknown) => ctx.log(`источники удалённого проекта не убраны: ${messageOf(error)}`, 'warn'));
    });
    // Подписка у поставщика снимается ядром при выгрузке любой из сторон; здесь только ждём ответ, чтобы не оставить отказ без обработчика.
    void sub?.catch((error: unknown) => ctx.log(`подписка на проекты не взялась: ${messageOf(error)}`, 'warn'));

    const reg = (name: string, handler: (...args: unknown[]) => unknown): void => void ctx.subscriptions.add(ctx.commands.register(name, handler));
    const env: TrackersEnv = {
      ctx,
      service,
      pool,
      run,
      settings,
      git,
      projects,
      sessions: () => ctx.contracts.get('cyborg.sessions', 1) as Remote<SessionsV12> | undefined,
      reg,
      template: async (id) => {
        const prompts = ctx.contracts.get('cyborg.prompts', 1);
        return prompts ? prompts.template(id) : undefined;
      },
      own: (place, label) => ownTemplate(env, place, label),
    };
    // Части плагина: каждая в своём файле и регистрирует свои команды.
    activateStatus(env);
    activateTasks(env);
    activateJira(env, jira);
    activateMrs(env);
    activateStatusPart(env);
    activateLaunch(env);

    // Проверка входа при старте: один раз, не дожидаясь открытия панели; повтора по таймеру нет (FR-1019).
    void service.warmAuth().catch((error: unknown) => ctx.log(`проверка входа при старте не удалась: ${messageOf(error)}`, 'warn'));
    return undefined;
  },
};

export default plugin;
