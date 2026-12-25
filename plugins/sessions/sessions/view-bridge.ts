import type { HistoryEntry, PluginContext, Remote, SessionChange } from '@cyborg-harness/contracts';
import type { AgentExtended, GitV11, HistoryDeletion, SessionsV12 } from '@cyborg-plugins/contracts';
import { validateSessionId } from './args.ts';
import { registerBar } from './bar.ts';
import type { Launcher } from './launcher.ts';
import { openablePath, webUrl } from './open-link.ts';
import type { Registry } from './registry.ts';
import { SessionFavorites } from './session-favorites.ts';
import { composeTitle, inside, returnTarget, rootLabel, type EnvMark, type SessionContext, type TabInfo, type TabState } from './tab-info.ts';
import { REMOTE_AGENT } from './delegation.ts';

// Связь главной части с видами `main` («Сессии») и `history` («Сессии проекта»): команды, которые зовёт вид, и толчки по каналу.
// Вид ничего не хранит: вкладки, состояние и метки у главной части, вид перечитывает их командой `sessions.tabs`, когда пришёл толчок.
// Метки и составленные из них заголовки живут только в памяти (FR-1015, FR-2014): сюда они приходят из реестра и в документы не пишутся.

/** Сколько прошлых сессий проекта показывает список (`LIMIT` в history.ts ai-cyborg). */
export const HISTORY_LIMIT = 50;

/** Что главная часть сообщает виду `main` по каналу. Сообщение - толчок: подробности вид спрашивает командой. */
export type MainMessage =
  /** Вкладки, состояние или метки изменились. */
  | { readonly type: 'tabs' }
  /** Показать вкладку сессии (`cyborg.sessions.reveal`). */
  | { readonly type: 'reveal'; readonly doc: string }
  /** Сочетание клавиш: новая сессия. */
  | { readonly type: 'new-session' }
  /** Сочетание клавиш: размер шрифта по умолчанию. */
  | { readonly type: 'font-reset' }
  /** Размер шрифта изменил другой плагин (`sessions.font-size`). */
  | { readonly type: 'font'; readonly size: number }
  /** Кнопки полосы изменились: вид перечитает `sessions.bar`. */
  | { readonly type: 'bar' };

interface Runtime {
  state: TabState;
  reason: string | undefined;
  cwd: string | null;
}

/** Запись истории для вида «Сессии проекта». */
export interface HistoryRow {
  readonly id: string;
  /** Репозиторий проекта, в чьём каталоге (или worktree) шла сессия. */
  readonly repo: string;
  /** Плагин-агент, чья это история. */
  readonly agent: string;
  readonly title: string;
  readonly updated: number;
  /** Хост удалённой сессии, если агент его назвал. */
  readonly host?: string;
  /** Человек отметил сессию звездой: она стоит первой и не отсекается лимитом агента. */
  readonly favorite?: boolean;
  /** Разговор открыт другой сессией (open_session, spawn_agent). */
  readonly child?: boolean;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export interface Bridge {
  /** Члены контракта поверх готовых: `reveal` просит вид показать вкладку, `create` и `setLabels` толкают вид. */
  decorate(contract: SessionsV12): SessionsV12;
  /** Вкладки изменились: вид перечитает. */
  nudge(): void;
  /** Сессию открыли командой (в том числе из вида «Сессии проекта»): вкладки перечитываются, новая показывается. */
  opened(sessionId: string): void;
  /** Выбранный проект сменился: вид «Сессии» перечитывает вкладки, «Сессии проекта» - историю. */
  projectChanged(): void;
  tabs(): Promise<TabInfo[]>;
  /** Вкладку закрыл человек в окне или вид: процесс завершается, метки уходят. */
  closeTab(doc: string): Promise<void>;
}

export function createBridge(
  ctx: PluginContext,
  registry: Registry,
  launcher: Launcher,
  envMark: (sessionId: string) => EnvMark | undefined = () => undefined,
  contextOf: (sessionId: string) => SessionContext | undefined = () => undefined,
  /** Номера разговоров, открытых другой сессией: «История» помечает их «дочерняя». */
  childIds: () => Promise<ReadonlySet<string>> = async () => new Set<string>(),
): Bridge {
  const channel = ctx.views.channel('main');
  const post = (message: MainMessage): void => void channel.post(message).catch(() => undefined);
  const runtime = new Map<string, Runtime>();
  const stateOf = (sessionId: string): Runtime => {
    let r = runtime.get(sessionId);
    if (!r) runtime.set(sessionId, (r = { state: 'starting', reason: undefined, cwd: null }));
    return r;
  };
  const history = ctx.views.channel('history');
  const nudge = (): void => {
    post({ type: 'tabs' });
    void history.post({ changed: true }).catch(() => undefined);
  };

  // Состояние вкладки идёт от тех же событий, что получают остальные плагины: работает, ждёт человека, вышла, сменила каталог.
  registry.onChange(({ sessionId, change }) => {
    // Корень git спрашивается заново после смены каталога: в нём могли завести worktree.
    if (change.type === 'cwd') gitRoots.delete(change.cwd);
    const r = stateOf(sessionId);
    const before = `${r.state}|${r.reason ?? ''}|${r.cwd ?? ''}`;
    apply(r, change);
    if (before !== `${r.state}|${r.reason ?? ''}|${r.cwd ?? ''}`) nudge();
  });

  /**
   * Список задач и MR показывает плагин trackers, и его может не быть. Спрашивается пустым ключом: такой вызов ничего не открывает.
   * Узнаётся, только когда есть кому показывать кнопку.
   */
  const trackersHere = (): Promise<boolean> =>
    Promise.resolve(ctx.commands.run('trackers.tasks.reveal', '')).then(
      () => true,
      () => false,
    );

  /** Корень git каталога; git не ответил или его нет - каталог запуска, внутри которого он лежит, иначе он сам (`gitRoot(cwd) ?? cwd` ai-cyborg). */
  const gitRoots = new Map<string, Promise<string | null>>();
  async function gitRoot(cwd: string, dirs: readonly string[]): Promise<string> {
    let found = gitRoots.get(cwd);
    if (!found) {
      // `consumes`, а не `optional`: подписи не стоит поднимать плагин git раньше вкладок.
      const git = ctx.contracts.all('cyborg.git', 1)[0]?.impl as Remote<GitV11> | undefined;
      found = Promise.resolve()
        .then(() => git?.root(cwd) ?? null)
        .catch(() => null);
      if (git) gitRoots.set(cwd, found);
    }
    return (await found) ?? dirs.find((d) => inside(cwd, d)) ?? cwd;
  }

  async function tabs(): Promise<TabInfo[]> {
    const docs = await ctx.documents.list();
    const bound = registry.all().some((t) => returnTarget(registry.labels(t.sessionId) ?? {}) !== null);
    const returnable = bound && (await trackersHere());
    const projects = (await ctx.contracts.get('cyborg.projects', 1)?.list().catch(() => [])) ?? [];
    /** Подпись корня вкладки; у удалённой каталог - на хосте, локальный git о нём не знает. */
    const placeOf = async (agent: string, cwd: string | null, dirs: readonly string[], project: unknown): Promise<string | undefined> => {
      if (agent === REMOTE_AGENT || cwd === null) return undefined;
      const repos = projects.find((p) => p.id === project)?.repos ?? dirs;
      return rootLabel(dirs[0] ?? cwd, await gitRoot(cwd, dirs), repos);
    };
    /** Кто открыл вкладку (FR-21004): идущая открывшая - заголовком, ушедшая - номером с пометкой. */
    const openedBy = async (data: Record<string, unknown>): Promise<string | undefined> => {
      if (typeof data.parent !== 'string') return undefined;
      const parent = registry.get(data.parent);
      if (parent?.handle) return composeTitle(parent.title, registry.labels(parent.sessionId) ?? {}, await placeOf(parent.agent, stateOf(parent.sessionId).cwd ?? parent.dirs[0] ?? null, parent.dirs, parent.project));
      return typeof data.parentNumber === 'number' ? `CC${String(data.parentNumber)} (закрыта)` : undefined;
    };
    return Promise.all(docs.map(async (doc): Promise<TabInfo> => {
      const tab = registry.byDoc(doc.id);
      const data = typeof doc.data === 'object' && doc.data !== null ? (doc.data as Record<string, unknown>) : {};
      const opener = await openedBy(data);
      if (!tab) {
        const agent = typeof data.agent === 'string' ? data.agent : '';
        const cwd = typeof data.cwd === 'string' ? data.cwd : null;
        const addDirs = Array.isArray(data.addDirs) ? data.addDirs.filter((d): d is string => typeof d === 'string') : [];
        return {
          doc: doc.id,
          sessionId: null,
          title: composeTitle(doc.title, {}, await placeOf(agent, cwd, cwd === null ? addDirs : [cwd, ...addDirs], data.project)),
          agent,
          cwd,
          ...(typeof data.project === 'string' && { project: data.project }),
          state: 'exited',
          labels: {},
          previous: true,
          ...(opener !== undefined && { openedBy: opener }),
        };
      }
      const labels = registry.labels(tab.sessionId) ?? {};
      const r = stateOf(tab.sessionId);
      const state: TabState = tab.handle ? r.state : 'exited';
      const parent = typeof data.parent === 'string' ? registry.get(data.parent)?.doc : undefined;
      const env = envMark(tab.sessionId);
      const context = contextOf(tab.sessionId);
      const place = await placeOf(tab.agent, r.cwd ?? tab.dirs[0] ?? null, tab.dirs, tab.project);
      return {
        doc: doc.id,
        sessionId: tab.sessionId,
        ...(parent !== undefined && { parent }),
        ...(returnable && returnTarget(labels) !== null && { returnable: true }),
        title: composeTitle(tab.title, labels, place),
        agent: tab.agent,
        cwd: r.cwd ?? tab.dirs[0] ?? null,
        ...(tab.project !== undefined && { project: tab.project }),
        state,
        ...(state === 'waiting' && r.reason !== undefined && { reason: r.reason }),
        labels,
        previous: false,
        ...(env && { env }),
        ...(context && { context }),
        ...(opener !== undefined && { openedBy: opener }),
      };
    }));
  }

  async function returnTo(doc: string): Promise<void> {
    const tab = registry.byDoc(doc);
    const target = tab && returnTarget(registry.labels(tab.sessionId) ?? {});
    if (!target) throw new Error('вкладка не привязана к задаче или MR');
    await ctx.commands.run(target.tab === 'mrs' ? 'trackers.mrs.reveal' : 'trackers.tasks.reveal', target.key);
  }

  async function closeTab(doc: string): Promise<void> {
    const tab = registry.byDoc(doc);
    if (tab) {
      registry.remove(tab.sessionId);
      runtime.delete(tab.sessionId);
      await tab.handle?.kill().catch(() => undefined);
    }
    await ctx.documents.close(doc);
    nudge();
  }

  /** Показ сессии другого проекта переключает выбранный проект (session:reveal ai-cyborg): иначе её вкладки в полосе нет. */
  async function selectProjectOf(projectId: string | undefined): Promise<void> {
    if (projectId === undefined) return;
    const selected = await ctx.contracts.get('cyborg.projects', 1)?.selected().catch(() => null);
    if (selected?.id === projectId) return;
    await ctx.commands.run('projects.select', projectId).catch((error: unknown) => ctx.log(`проект ${projectId} не выбран: ${messageOf(error)}`, 'warn'));
  }

  function decorate(contract: SessionsV12): SessionsV12 {
    return {
      ...contract,
      async reveal(sessionId) {
        await contract.reveal(sessionId);
        const tab = registry.get(sessionId);
        if (!tab) return;
        await selectProjectOf(tab.project);
        post({ type: 'reveal', doc: tab.doc });
      },
      async create(request) {
        const handle = await contract.create(request);
        nudge();
        return handle;
      },
      async setLabels(sessionId, patch) {
        const labels = await contract.setLabels(sessionId, patch);
        nudge();
        return labels;
      },
    };
  }

  registerViewCommands(ctx, launcher, { tabs, closeTab, returnTo, post, childIds });
  registerBar(ctx, () => post({ type: 'bar' }));
  const opened = (sessionId: string): void => {
    nudge();
    const tab = registry.get(sessionId);
    if (tab) post({ type: 'reveal', doc: tab.doc });
  };
  // Полоса вкладок и «Сессии проекта» - по выбранному проекту: оба вида перечитывают.
  const projectChanged = (): void => nudge();
  return { decorate, nudge, opened, projectChanged, tabs, closeTab };
}

function apply(r: Runtime, change: SessionChange): void {
  switch (change.type) {
    case 'cwd':
      r.cwd = change.cwd;
      return;
    case 'activity':
      r.state = 'working';
      r.reason = undefined;
      return;
    case 'waiting':
      r.state = 'waiting';
      r.reason = change.reason;
      return;
    case 'exit':
      r.state = 'exited';
      r.reason = undefined;
      return;
  }
}

interface Hooks {
  tabs(): Promise<TabInfo[]>;
  closeTab(doc: string): Promise<void>;
  /** «К #N в списке». */
  returnTo(doc: string): Promise<void>;
  post(message: MainMessage): void;
  childIds(): Promise<ReadonlySet<string>>;
}

/** Команды видов. Открыты только человеку (вид зовёт их как пользователь), другие плагины работают через контракт. */
function registerViewCommands(ctx: PluginContext, launcher: Launcher, hooks: Hooks): void {
  ctx.commands.register('sessions.tabs', () => hooks.tabs());
  ctx.commands.register('sessions.return', (doc) => hooks.returnTo(String(doc)));
  ctx.commands.register('sessions.close-tab', (doc) => hooks.closeTab(String(doc)));
  // Сочетания клавиш ловит ядро, а не фрейм вида: команда по сочетанию толкает вид.
  ctx.commands.register('sessions.new-request', () => hooks.post({ type: 'new-session' }));
  ctx.commands.register('sessions.font-reset', () => hooks.post({ type: 'font-reset' }));

  // Пути и ссылки из вывода (FR-10012): форма проверяется здесь, исполняемое и вне областей ядро не откроет (право shell).
  ctx.commands.register('sessions.open-path', async (value) => {
    const target = openablePath(value, ctx.os.paths.home);
    if ('error' in target) throw new Error(target.error);
    if (!ctx.os.shell?.openPath) throw new Error('открывать файлы в системе нельзя: нет права shell');
    try {
      await ctx.os.shell.openPath(target.path);
    } catch (refusal) {
      if (!(await openSource(target.path))) throw refusal;
    }
  });
  /**
   * Исходник репозитория проекта ядро программой системы не открывает - он идёт во встроенный просмотр (FR-10012, FR-10013): показ ничего не запускает.
   * `false` - путь вне репозиториев, каталог или просмотра нет: остаётся отказ ядра.
   */
  async function openSource(path: string): Promise<boolean> {
    const projects = (await ctx.contracts.get('cyborg.projects', 1)?.list().catch(() => [])) ?? [];
    if (!projects.some((p) => p.repos.some((repo) => inside(path, repo)))) return false;
    return Promise.resolve(ctx.commands.run('viewer.open', { path })).then(
      () => true,
      (error: unknown) => {
        ctx.log(`просмотр ${path} не открыт: ${messageOf(error)}`, 'warn');
        return false;
      },
    );
  }
  ctx.commands.register('sessions.open-url', async (value) => {
    const url = webUrl(value);
    if (url === null) throw new Error('Открываются только ссылки http и https');
    if (!ctx.os.shell?.openExternal) throw new Error('открывать ссылки в системе нельзя: нет права shell');
    await ctx.os.shell.openExternal(url);
  });
  // Буфер обмена: у вида его нет (navigator.clipboard во фрейме закрыт), копирование и вставку просит главная часть.
  ctx.commands.register('sessions.copy', async (text) => {
    if (typeof text !== 'string' || text.length > 4 * 1024 * 1024) throw new Error('Копируется строка до 4 МиБ');
    const clipboard = ctx.os.clipboard;
    if (!clipboard?.writeText) throw new Error('буфер обмена недоступен: нет права clipboard');
    await clipboard.writeText(text);
  });
  ctx.commands.register('sessions.paste-text', async () => {
    const clipboard = ctx.os.clipboard;
    if (!clipboard?.readText) throw new Error('буфер обмена недоступен: нет права clipboard');
    return clipboard.readText();
  });

  // Сессии проекта (history:list, history:delete): проект называет вид по id, репозитории - из `cyborg.projects`; список - `cyborg.agent.history`, удаление - `deleteHistory` агента, без него - его команда.
  const reposOf = async (projectId: unknown): Promise<readonly string[]> => {
    if (typeof projectId !== 'string') throw new Error('Некорректные аргументы');
    const projects = ctx.contracts.get('cyborg.projects', 1);
    const project = (await projects?.list())?.find((p) => p.id === projectId);
    if (!project) throw new Error('Проект не найден');
    return project.repos;
  };
  const favorites = new SessionFavorites(`${ctx.os.paths.data}/session-favorites.json`, ctx.os.fs);
  ctx.commands.register('sessions.history.list', async (projectId) => {
    const repos = await reposOf(projectId);
    const marked = await favorites.of(String(projectId));
    const children = await hooks.childIds();
    // Ключ - агент и номер: удалённый агент отдаёт сессии всего проекта на запрос по любому репозиторию.
    const rows = new Map<string, HistoryRow>();
    for (const provider of launcher.agents()) {
      const add = (repo: string, entry: HistoryEntry & { readonly host?: unknown }): void => {
        const key = `${provider.pluginId}\0${entry.id}`;
        if (rows.has(key)) return;
        rows.set(key, {
          id: entry.id,
          repo: repos.includes(entry.cwd) ? entry.cwd : repo,
          agent: provider.pluginId,
          title: entry.title,
          updated: entry.updated,
          ...(typeof entry.host === 'string' && { host: entry.host }),
          ...(marked.has(entry.id) && { favorite: true }),
          ...(children.has(entry.id) && { child: true }),
        });
      };
      for (const repo of repos) {
        for (const entry of await provider.impl.history(repo).catch((error: unknown) => {
          ctx.log(`${provider.pluginId}: история ${repo} - ${messageOf(error)}`, 'warn');
          return [];
        })) {
          add(repo, entry);
        }
      }
      // Избранная старше лимита агента в `history` не попала: агент отдаёт названные записи членом `namedHistory`. Нет члена - добавить нечего.
      const older = [...marked].filter((id) => !rows.has(`${provider.pluginId}\0${id}`));
      if (older.length === 0) continue;
      const impl = provider.impl as Remote<AgentExtended>;
      for (const repo of repos) {
        for (const entry of (await impl.namedHistory?.(repo, older).catch(() => [])) ?? []) add(repo, entry);
      }
    }
    // FR-8001: предел - на весь проект, а не на репозиторий (агент отдаёт до 50 на каждый каталог); избранные в него не входят и не выпадают.
    let recent = 0;
    return [...rows.values()].sort((a, b) => b.updated - a.updated).filter((row) => row.favorite === true || recent++ < HISTORY_LIMIT);
  });
  // Хосты, не ответившие на историю, что только что собрана `sessions.history.list` (FR-17016): без них пустой список читался бы как «сессий нет».
  ctx.commands.register('sessions.history.unreachable', async (projectId) => {
    const repos = await reposOf(projectId);
    const found = new Map<string, string>();
    for (const provider of launcher.agents()) {
      const impl = provider.impl as Remote<AgentExtended>;
      if (typeof impl.historyUnreachable !== 'function') continue;
      for (const repo of repos) {
        for (const lost of await impl.historyUnreachable(repo).catch(() => [])) found.set(lost.host, lost.reason);
      }
    }
    return [...found].map(([host, reason]) => ({ host, reason }));
  });
  ctx.commands.register('sessions.history.favorite', async (projectId, id, on) => {
    await reposOf(projectId);
    if (typeof on !== 'boolean') throw new Error('Некорректная отметка сессии');
    await favorites.set(String(projectId), id, on);
  });
  ctx.commands.register('sessions.history.delete', async (projectId, repo, ids, agent) => {
    const repos = await reposOf(projectId);
    if (typeof repo !== 'string' || !repos.includes(repo) || !Array.isArray(ids) || !ids.every((id) => validateSessionId(id) !== null)) throw new Error('Некорректное удаление сессии');
    const owner = launcher.agents().find((p) => p.pluginId === agent);
    if (!owner) throw new Error(`агента ${String(agent)} нет`);
    const impl = owner.impl as Remote<AgentExtended>;
    const result = typeof impl.deleteHistory === 'function' ? await impl.deleteHistory(repo, ids) : ((await ctx.commands.run(`${owner.pluginId}.history.delete`, repo, ids)) as HistoryDeletion);
    // Отметка удалённой сессии снимается: журнала больше нет.
    for (const id of result.deleted) await favorites.set(String(projectId), id, false);
    return result;
  });
}
