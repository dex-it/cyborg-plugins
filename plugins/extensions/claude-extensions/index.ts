import type { PluginContext, PluginModule, Remote, Sessions } from '@cyborg-harness/contracts';
import type { AgentExtended, GitV11, ManagedEnvironment, SessionsV13 } from '@cyborg-plugins/contracts';
import { createActionRunner } from './extensions-act.ts';
import { AllowedPaths, createExtensionsHandlers } from './extensions-handlers.ts';
import { codeOf } from './extensions-read.ts';
import { UsageStore } from './extensions-usage.ts';
import { createBuiltins } from './builtins.ts';
import { fetchHub, HubStore } from './hubs.ts';
import { gatewayFetch } from './net.ts';
import type { ExtContext, ExtTab } from './extensions-model.ts';
import { claudePaths, createClaudeRunner, loadExtensions, probeMcp, type ClaudeRunner, type ExtensionsEnv } from './extensions.ts';
import { isInside, join } from './paths.ts';
import { DEFAULT_HEIGHT, DEFAULT_WIDTH, MAX_HEIGHT, MAX_WIDTH, MIN_HEIGHT, MIN_WIDTH, TABS, type OpenData } from './protocol.ts';

// Расширения Claude Code (фича 14 ai-cyborg): магазины, плагины, скиллы и серверы MCP. Список магазинов и плагинов даёт сам Claude Code, остальное читается из его файлов;
// плагин ничего в них не пишет: установка и удаление - вызов `claude plugin ...` по команде человека. Команды открыты только виду и человеку, не другим плагинам.
// Своё плагин держит в своих данных: список хабов (`hubs.json`) и кэш статистики вызовов (`extensions-usage.json`).

/** Каналы ai-cyborg и команды плагина; проверяется тестом. */
export const CHANNELS = {
  'extensions:load': 'claude-extensions.load',
  'extensions:probe': 'claude-extensions.probe',
  'extensions:act': 'claude-extensions.act',
  'url:open': 'claude-extensions.link',
  'extensions:usage': 'claude-extensions.usage',
  'hubs:list': 'claude-extensions.hubs-list',
  'hubs:change': 'claude-extensions.hubs-change',
  'hubs:fetch': 'claude-extensions.hubs-fetch',
  'builtins:list': 'claude-extensions.builtins',
  'builtins:set': 'claude-extensions.builtin-set',
  'menu:extensions': 'claude-extensions.open-*',
} as const;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const plugin: PluginModule = {
  state: { defaults: { height: DEFAULT_HEIGHT, width: DEFAULT_WIDTH } },
  // `hubHosts` - хосты своих хабов для права `net`: их задаёт только человек, плагин это поле не пишет.
  config: { defaults: { hubHosts: [] } },

  activate(ctx: PluginContext) {
    const { fs, paths } = ctx.os;
    /** Каталог вне репозиториев: из него `claude` видит только настройки пользователя. */
    const neutralDir = paths.data;

    /** Как его получит запуск `claude`: вместе со слоем «Окружения». */
    const configDir = async (): Promise<string | undefined> => (await ctx.os.env?.get('CLAUDE_CONFIG_DIR')) || undefined;
    /**
     * Для собственных чтений - из окружения, унаследованного при запуске приложения (D-37 ai-cyborg). `env.get` отдаёт имя со слоем: заданное
     * или снятое в «Окружении» сюда не берётся, читается ~/.claude.
     */
    const inheritedConfigDir = async (): Promise<string | undefined> => {
      const managed = ctx.contracts.get('cyborg.env', 1) as Remote<ManagedEnvironment> | undefined;
      const layer = await managed?.snapshot().catch(() => undefined);
      if (layer && !layer.starting && (Object.hasOwn(layer.set, 'CLAUDE_CONFIG_DIR') || layer.unset.includes('CLAUDE_CONFIG_DIR'))) return undefined;
      return configDir();
    };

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
      return { run: claude, fs, home: paths.home, neutralDir, ...claudePaths(paths.home, { CLAUDE_CONFIG_DIR: await inheritedConfigDir() }, process.platform) };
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

    const hubsFile = join(paths.data, 'hubs.json');
    let hubsText: string | null = null;
    let hubsDirty = false;
    const store = new HubStore({
      read: () => hubsText,
      write: (text) => {
        hubsText = text;
        hubsDirty = true;
      },
    });
    let hubsQueue: Promise<unknown> = Promise.resolve();
    /** Операции со списком хабов идут по одной: прочитать файл, изменить, записать. */
    function withHubs<T>(body: () => T): Promise<T> {
      const next = hubsQueue.then(async () => {
        hubsText = await fs.readText(hubsFile).catch((error: unknown) => {
          if (codeOf(error) === 'NotFound') return null;
          throw error;
        });
        hubsDirty = false;
        const result = body();
        if (hubsDirty && hubsText !== null) {
          await fs.mkdir(paths.data);
          await fs.writeText(hubsFile, hubsText);
        }
        return result;
      });
      hubsQueue = next.catch(() => undefined);
      return next;
    }

    let usage: UsageStore | undefined;

    // Одно действие за раз: две установки не должны писать настройки Claude Code одновременно.
    const action = createActionRunner(claude, neutralDir);
    const handlers = createExtensionsHandlers({
      allowed: new AllowedPaths(allowedRoots, (dir) => fs.realpath(dir)),
      load: async (dirs) => loadExtensions(dirs, await environment()),
      probe: (dir) => probeMcp(dir ?? neutralDir, claude),
      act: action,
      hubs: store,
      fetchHub: async (hub, force) => {
        const net = ctx.os.net;
        if (net === undefined) return { entries: [], error: 'Нет права ходить в сеть' };
        return fetchHub(hub, gatewayFetch(net), force);
      },
      usage: async () => {
        usage ??= new UsageStore(join((await environment()).configDir, 'projects'), join(paths.data, 'extensions-usage.json'), fs);
        return usage.read();
      },
    });

    ctx.commands.register('claude-extensions.load', (request) => handlers.load(request));
    ctx.commands.register('claude-extensions.last', (request) => handlers.last(request));
    ctx.commands.register('claude-extensions.probe', (dir) => handlers.probe(dir));
    ctx.commands.register('claude-extensions.act', (value) => handlers.act(value));
    const run = (command: string, ...args: unknown[]) => Promise.resolve(ctx.commands.run(command, ...args));
    // Переключатель - член контракта владельца (только плагинам поставки): `cyborg.sessions` у `sessions`, `cyborg.agent` у агента.
    const toggle = async (owner: string, name: string, enabled: boolean): Promise<unknown> => {
      const impl = (owner === 'sessions' ? ctx.contracts.get('cyborg.sessions', 1) : ctx.contracts.all('cyborg.agent', 1).find((p) => p.pluginId === owner)?.impl) as Remote<SessionsV13 | AgentExtended> | undefined;
      if (!impl?.setBuiltin) throw new Error(`${owner} не переключает встроенные плагины`);
      return impl.setBuiltin(name, enabled);
    };
    const builtins = createBuiltins(run, toggle, (message) => ctx.log(message, 'warn'));
    ctx.commands.register('claude-extensions.builtins', () => builtins.list());
    ctx.commands.register('claude-extensions.builtin-set', (name, enabled) =>
      builtins.set(name, enabled).then(
        (plugins) => ({ plugins }),
        (error: unknown) => ({ error: messageOf(error) }),
      ),
    );

    ctx.commands.register('claude-extensions.usage', () => handlers.usage());
    ctx.commands.register('claude-extensions.hubs-list', () => withHubs(() => handlers.hubList()));
    ctx.commands.register('claude-extensions.hubs-change', (op) =>
      withHubs(() => handlers.hubApply(op)).then(
        (hubs) => ({ hubs }),
        (error: unknown) => ({ error: messageOf(error) }),
      ),
    );
    ctx.commands.register('claude-extensions.hubs-fetch', async (id, force) => {
      // Сеть - вне очереди списка: медленный хаб не держит остальные.
      const hub = await withHubs(() => store.find(id));
      if (!hub) throw new Error('Такого хаба нет');
      return handlers.hubFetch(hub.id, force);
    });
    ctx.commands.register('claude-extensions.link', async (url) => {
      if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) throw new Error('Открывается только http и https');
      await ctx.os.shell?.openExternal?.(url);
    });
    const sized = (value: unknown, min: number, max: number): value is number => typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
    ctx.commands.register('claude-extensions.size', async (height, width) => {
      if (!sized(height, MIN_HEIGHT, MAX_HEIGHT) || !sized(width, MIN_WIDTH, MAX_WIDTH)) throw new Error('Некорректный размер окна');
      await ctx.state?.set('workspace', { height, width });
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
        const saved = ctx.state?.get();
        const height = typeof saved?.height === 'number' ? saved.height : DEFAULT_HEIGHT;
        const width = typeof saved?.width === 'number' ? saved.width : DEFAULT_WIDTH;
        const data: OpenData = { tab, context: found, height, width };
        await ctx.views.modal('extensions', { title: 'Расширения Claude Code', data, size: { width, height }, escape: 'view' });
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
