import type { PluginContext, PluginModule, Remote } from '@cyborg-harness/contracts';
import type { GitV11, Projects } from '@cyborg-plugins/contracts';
import { createCliRunner } from './cli.ts';
import { Pool, POOL_SIZE } from './pool.ts';
import { OFF, projectSettings, readByProject, SourceSettings, type SettingsStore } from './settings.ts';
import { TrackersService } from './service.ts';
import type { ProjectsState } from './refs.ts';

// Плагин trackers: задачи, MR и «Статус» из GitHub, GitLab и Jira (ai-cyborg: фичи 01, 02, 11). Этот модуль - основа: вход и источники, канал `trackers:status`, секция проекта,
// пул запросов к gh и glab. Токен трекера плагин не читает и не хранит: gh и glab берут его из своей конфигурации (NFR-1001).

/** Каналы ai-cyborg и команды плагина; проверяется тестом. */
export const CHANNELS = { 'trackers:status': 'trackers.status' } as const;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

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
        return { projects: list.map((p) => ({ id: p.id, name: p.name, repos: p.repos, trackers: settings.of(p.id) })) };
      },
    });
    const settings: SourceSettings = new SourceSettings(store, () => service.resetAuth());
    ctx.subscriptions.add(ctx.contracts.provide('cyborg.project-settings', '1.0', projectSettings(settings, () => service.status())));

    // Удалённый проект уносит свои источники; включённые - сброс входа (FR-1019).
    const sub = projects()?.onChange((change) => {
      if (change.type === 'removed' && change.projectId !== null) void settings.forget(change.projectId).catch((error: unknown) => ctx.log(`источники удалённого проекта не убраны: ${messageOf(error)}`, 'warn'));
    });
    // Подписка у поставщика снимается ядром при выгрузке любой из сторон; здесь только ждём ответ, чтобы не оставить отказ без обработчика.
    void sub?.catch((error: unknown) => ctx.log(`подписка на проекты не взялась: ${messageOf(error)}`, 'warn'));

    ctx.commands.register('trackers.status', () => service.status());
    // Источники проекта по remote его репозиториев: для проверки и для видов, которым нужен перечень без выборки.
    ctx.commands.register('trackers.sources', async (projectId) => {
      const r = await service.resolveSources(String(projectId));
      return { enabled: r.enabled, sources: [...r.sources.values()], blocked: [...r.blocked.values()], errors: r.preErrors };
    });
    ctx.commands.register('trackers.stats', () => ({ limit: pool.limit, running: pool.running, queued: pool.queued, peak: pool.peak, off: OFF }));

    // Проверка входа при старте: один раз, не дожидаясь открытия панели; повтора по таймеру нет (FR-1019).
    void service.warmAuth().catch((error: unknown) => ctx.log(`проверка входа при старте не удалась: ${messageOf(error)}`, 'warn'));
    return undefined;
  },
};

export default plugin;
