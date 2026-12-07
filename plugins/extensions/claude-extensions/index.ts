import type { PluginContext, PluginModule, Remote, Sessions } from '@cyborg-harness/contracts';
import type { GitV11 } from '@cyborg-plugins/contracts';
import { createActionRunner } from './extensions-act.ts';
import { AllowedPaths, createExtensionsHandlers } from './extensions-handlers.ts';
import type { ExtContext, ExtTab } from './extensions-model.ts';
import { claudePaths, createClaudeRunner, loadExtensions, probeMcp, type ClaudeRunner, type ExtensionsEnv } from './extensions.ts';
import { isInside } from './paths.ts';
import { DEFAULT_HEIGHT, MAX_HEIGHT, MIN_HEIGHT, TABS, WINDOW_WIDTH, type OpenData } from './protocol.ts';

// Расширения Claude Code (фича 14 ai-cyborg): магазины, плагины, скиллы и серверы MCP. Список магазинов и плагинов даёт сам Claude Code, остальное читается из его файлов;
// плагин ничего в них не пишет: установка и удаление - вызов `claude plugin ...` по команде человека. Команды открыты только виду и человеку, не другим плагинам.

/** Каналы ai-cyborg и команды плагина; проверяется тестом. */
export const CHANNELS = {
  'extensions:load': 'claude-extensions.load',
  'extensions:probe': 'claude-extensions.probe',
  'extensions:act': 'claude-extensions.act',
  'url:open': 'claude-extensions.link',
  'menu:extensions': 'claude-extensions.open-*',
} as const;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const plugin: PluginModule = {
  state: { defaults: { height: DEFAULT_HEIGHT } },

  activate(ctx: PluginContext) {
    const { fs, paths } = ctx.os;
    /** Каталог вне репозиториев: из него `claude` видит только настройки пользователя. */
    const neutralDir = paths.data;

    const configDir = async (): Promise<string | undefined> => (await ctx.os.env?.get('CLAUDE_CONFIG_DIR')) || undefined;

    const claude: ClaudeRunner = async (args, cwd, timeoutMs) => {
      const proc = ctx.os.process;
      if (proc === undefined) return { code: null, stdout: '', stderr: 'нет права запускать claude', missing: false, timedOut: false };
      if (cwd === neutralDir) await fs.mkdir(neutralDir);
      return createClaudeRunner(proc, async () => {
        const custom = await configDir();
        return { NO_COLOR: '1', ...(custom && { CLAUDE_CONFIG_DIR: custom }) };
      })(args, cwd, timeoutMs);
    };

    async function environment(): Promise<ExtensionsEnv> {
      return { run: claude, fs, home: paths.home, neutralDir, ...claudePaths(paths.home, { CLAUDE_CONFIG_DIR: await configDir() }, process.platform) };
    }

    const projects = () => ctx.contracts.get('cyborg.projects', 1);
    const sessions = () => ctx.contracts.get('cyborg.sessions', 1) as Remote<Sessions> | undefined;

    /** Корень git каталога (worktree); git не ответил или его нет - сам каталог. */
    async function rootOf(cwd: string): Promise<string> {
      const git = ctx.contracts.get('cyborg.git', 1) as Remote<GitV11> | undefined;
      if (typeof git?.root !== 'function') return cwd;
      return (await git.root(cwd).catch(() => null)) ?? cwd;
    }

    /** Вкладки локальных сессий: у удалённой каталоги лежат на хосте и этой машине не принадлежат. */
    async function localSessions(): Promise<{ id: string; cwd: string }[]> {
      const s = sessions();
      if (typeof s?.list !== 'function') return [];
      return (await s.list()).filter((i) => i.remote === undefined).map((i) => ({ id: i.id, cwd: i.cwd }));
    }

    /** Репозитории всех проектов и каталоги живых сессий: только по ним команды читают и запускают claude. */
    async function allowedRoots(): Promise<string[]> {
      const p = projects();
      const repos = typeof p?.list === 'function' ? (await p.list()).flatMap((x) => [...x.repos]) : [];
      const live = await localSessions();
      return [...repos, ...(await Promise.all(live.map(async (s) => [s.cwd, await rootOf(s.cwd)]))).flat()];
    }

    /** Что показывает окно: репозитории выбранного проекта и активная сессия (рабочий каталог и репозиторий запуска). */
    async function context(): Promise<ExtContext> {
      const p = projects();
      const repos = typeof p?.selected === 'function' ? [...((await p.selected())?.repos ?? [])] : [];
      const s = sessions();
      const active = typeof s?.active === 'function' ? await s.active() : null;
      const tab = (await localSessions()).find((i) => i.id === active);
      if (!tab) return { repos, session: null };
      const root = await rootOf(tab.cwd);
      return { repos, session: { root, repo: repos.find((repo) => isInside(tab.cwd, repo)) ?? root } };
    }

    // Одно действие за раз: две установки не должны писать настройки Claude Code одновременно.
    const action = createActionRunner(claude, neutralDir);
    const handlers = createExtensionsHandlers({
      allowed: new AllowedPaths(allowedRoots, (dir) => fs.realpath(dir)),
      load: async (dirs) => loadExtensions(dirs, await environment()),
      probe: (dir) => probeMcp(dir ?? neutralDir, claude),
      act: action,
    });

    ctx.commands.register('claude-extensions.load', (request) => handlers.load(request));
    ctx.commands.register('claude-extensions.probe', (dir) => handlers.probe(dir));
    ctx.commands.register('claude-extensions.act', (value) => handlers.act(value));
    ctx.commands.register('claude-extensions.link', async (url) => {
      if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) throw new Error('Открывается только http и https');
      await ctx.os.shell?.openExternal?.(url);
    });
    ctx.commands.register('claude-extensions.size', async (height) => {
      if (typeof height !== 'number' || !Number.isInteger(height) || height < MIN_HEIGHT || height > MAX_HEIGHT) throw new Error('Некорректная высота окна');
      await ctx.state?.set('workspace', { height });
    });

    let opening = false;
    async function open(tab: ExtTab): Promise<void> {
      if (opening) return;
      opening = true;
      try {
        const found = await context().catch((error: unknown): ExtContext => {
          ctx.log(`проект и сессия не прочитаны: ${messageOf(error)}`, 'warn');
          return { repos: [], session: null };
        });
        const saved = ctx.state?.get().height;
        const height = typeof saved === 'number' ? saved : DEFAULT_HEIGHT;
        const data: OpenData = { tab, context: found, height };
        await ctx.views.modal('extensions', { title: 'Расширения Claude Code', data, size: { width: WINDOW_WIDTH, height }, escape: 'view' });
      } catch (error) {
        ctx.log(`окно расширений: ${messageOf(error)}`, 'warn');
      } finally {
        opening = false;
      }
    }
    for (const tab of TABS) ctx.commands.register(`claude-extensions.open-${tab}`, () => open(tab));
    return undefined;
  },
};

export default plugin;
