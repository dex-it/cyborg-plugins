import type { PluginContext, PluginModule, Remote, SessionInfo, Sessions, Subscription } from '@cyborg-harness/contracts';
import type { GitV12, RemoteSessionsControl } from '@cyborg-plugins/contracts';
import { validateSearchRequest } from './args.ts';
import { walkFiles, MAX_LIST_FILES } from './files.ts';
import { locate, matchLines } from './lines.ts';
import { compileMatcher, matchFiles, type FileEntry } from './model.ts';
import { lineHit, MAX_HITS, queryProblem, type LineHit, type SearchOptions, type SearchReply, type SearchRequest } from './pattern.ts';
import { MODES, type FilesReply, type LinesReply, type LoadReply, type Mode, type OpenData, type ReopenMessage, type RootInfo, type Choice } from './protocol.ts';
import { SearchRunner } from './runner.ts';

// Поиск файла по имени, строки в содержимом и среди изменений (фича 13 ai-cyborg). Файлы и строки ищет git через контракт `cyborg.git` 1.2 (`files`, `grep`, `changes`):
// плагин права на программу не просит (решение M-12, README). Окно поиска - модальный вид; сочетания и пункты меню объявлены в манифесте и идут через единый реестр ядра.

/** Каналы ai-cyborg и команды плагина; проверяется тестом. */
export const CHANNELS = { 'fs:files': 'search.files', 'search:text': 'search.text', 'search:changes': 'search.changes', 'menu:search': 'search.open-*' } as const;

const MAX_UNTRACKED_BYTES = 1024 * 1024;
const MAX_DIFF_LINE = 1_000;
const TITLES: Record<Mode, string> = { files: 'Поиск файла', text: 'Поиск в файлах', changes: 'Поиск в изменениях' };
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const NEED_GIT = 'Поиск по содержимому недоступен: нужен плагин git с cyborg.git 1.2';

const plugin: PluginModule = {
  activate(ctx: PluginContext) {
    const { fs } = ctx.os;
    const runner = new SearchRunner();
    const stats = { files: 0, grep: 0, changes: 0, walks: 0, opened: 0 };

    /** Окно, которое видит человек: билет отсекает ответы закрытого или переоткрытого окна. */
    let ticket = 0;
    let session: {
      readonly ticket: number;
      readonly roots: readonly RootInfo[];
      readonly remotes: ReadonlyMap<string, string>;
      entries: FileEntry[] | null;
      truncated: boolean;
      loading: Promise<LoadReply> | null;
    } | null = null;
    let lastQuery = '';
    let opening = false;

    const git = (): Remote<GitV12> | undefined => ctx.contracts.get('cyborg.git', 1) as Remote<GitV12> | undefined;
    const hosts = (): Remote<RemoteSessionsControl> => {
      const found = ctx.contracts.all('cyborg.remote-sessions', 1)[0]?.impl;
      if (!found) throw new Error('нет плагина remote-sessions');
      return found;
    };

    const sessionsOf = (): Remote<Sessions> | undefined => ctx.contracts.get('cyborg.sessions', 1) as Remote<Sessions> | undefined;

    /** Рабочий каталог сессий по событиям: `list` называет только каталог запуска, а сессия могла уйти в worktree. */
    const cwds = new Map<string, string>();
    let watched: Promise<Subscription | undefined> | undefined;
    function followCwd(): void {
      const sessions = sessionsOf();
      if (sessions === undefined) watched = undefined;
      else if (watched === undefined && typeof sessions.onChange === 'function') {
        watched = Promise.resolve(
          sessions.onChange((event) => {
            if (event.change.type === 'cwd') cwds.set(event.sessionId, event.change.cwd);
          }),
        ).catch((error: unknown) => {
          ctx.log(`cyborg.sessions.onChange: ${messageOf(error)}`, 'warn');
          return undefined;
        });
      }
    }

    /**
     * Корни дерева активной локальной сессии (FR-13002): свой корень (репозиторий или worktree рабочего каталога) первым, затем остальные репозитории проекта.
     * Репозиторий запуска нужен, только когда корень вне репозиториев: им считается занятый сессией (`uses`), как у дерева `files`.
     */
    async function localRoots(sessions: Remote<Sessions>, tab: SessionInfo): Promise<RootInfo[]> {
      const projects = ctx.contracts.get('cyborg.projects', 1);
      const cwd = cwds.get(tab.id) ?? tab.cwd;
      if (typeof projects?.roots !== 'function' || cwd === '') return [];
      const g = git();
      const root = (typeof g?.root === 'function' ? await g.root(cwd).catch(() => null) : null) ?? cwd;
      const repos = (await projects.list()).flatMap((p) => p.repos);
      let repo = repos.find((r) => root === r || root.startsWith(`${r}/`));
      if (repo === undefined && typeof sessions.uses === 'function') {
        for (const r of repos) {
          if (!(await sessions.uses(r).catch(() => false))) continue;
          repo = r;
          break;
        }
      }
      return (await projects.roots({ repo: repo ?? root, root })).map(({ path, label }) => ({ path, label }));
    }

    /**
     * Корни активной вкладки (`cyborg.sessions` 1.4: `active`, `list`): у удалённой (`SessionInfo.remote`, FR-17006) - её клоны на хосте, поиск идёт через `cyborg.remote-sessions`
     * (пути хоста шлюзу и `cyborg.git` закрыты); у локальной - корни её дерева. Вкладки нет - `null`, корни проекта.
     */
    async function activeRoots(): Promise<{
      roots: RootInfo[];
      remotes: Map<string, string>;
    } | null> {
      const sessions = sessionsOf();
      if (typeof sessions?.list !== 'function' || typeof sessions.active !== 'function') return null;
      const active = await sessions.active();
      const tab = active === null ? undefined : (await sessions.list()).find((i) => i.id === active);
      if (tab === undefined) return null;
      if (tab.remote === undefined) {
        const roots = await localRoots(sessions, tab);
        return roots.length === 0 ? null : { roots, remotes: new Map() };
      }
      if (tab.remote.roots.length === 0) return null;
      const remotes = new Map(tab.remote.roots.map((root) => [root, tab.remote?.resumeId ?? ''] as const));
      return {
        roots: tab.remote.roots.map((path) => ({
          path,
          label: path.slice(path.lastIndexOf('/') + 1) || path,
        })),
        remotes,
      };
    }

    async function rootsOf(): Promise<RootInfo[]> {
      const projects = ctx.contracts.get('cyborg.projects', 1);
      const selected = typeof projects?.selected === 'function' ? await projects.selected() : null;
      return (selected?.repos ?? []).map((path) => ({ path, label: path.slice(path.lastIndexOf('/') + 1) || path }));
    }

    function current(id: unknown): NonNullable<typeof session> | null {
      return session !== null && typeof id === 'number' && session.ticket === id ? session : null;
    }
    const rootAt = (s: NonNullable<typeof session>, path: string): RootInfo | undefined => s.roots.find((r) => r.path === path);

    const remoteOf = (s: { readonly remotes: ReadonlyMap<string, string> }, root: string): string | undefined => s.remotes.get(root);

    async function listRoot(root: string, resumeId?: string): Promise<{ files: string[]; truncated: boolean }> {
      stats.files++;
      const g = git();
      let files: string[] | null = null;
      if (resumeId !== undefined) {
        const far = await hosts().fs(resumeId, 'files', root);
        files = Array.isArray(far) ? far.filter((f): f is string => typeof f === 'string') : [];
      } else if (typeof g?.files === 'function') files = await g.files(root).catch(() => null);
      if (files === null) {
        stats.walks++;
        files = await walkFiles(fs, root);
      }
      return files.length > MAX_LIST_FILES ? { files: files.slice(0, MAX_LIST_FILES), truncated: true } : { files, truncated: false };
    }

    function load(s: NonNullable<typeof session>): Promise<LoadReply> {
      s.loading ??= (async () => {
        const lists = await Promise.all(
          s.roots.map((r) =>
            listRoot(r.path, s.remotes.get(r.path)).catch(() => ({
              files: [] as string[],
              truncated: false,
            })),
          ),
        );
        s.entries = lists.flatMap((l, root) => l.files.map((rel) => ({ root, rel })));
        s.truncated = lists.some((l) => l.truncated);
        return { count: s.entries.length, truncated: s.truncated };
      })();
      return s.loading;
    }

    const emptyReply: SearchReply = { hits: [], truncated: false };

    /** Поиск по содержимому: `git grep` через контракт, подсветка по запросу. */
    /** Поиск в клоне на хосте: совпадения (и подсветку) считает демон теми же командами, что у локальной сессии; сюда приходят готовые строки. */
    async function searchRemote(resumeId: string, mode: 'text' | 'changes', request: SearchRequest, signal: AbortSignal): Promise<SearchReply> {
      if (mode === 'text') stats.grep++;
      else stats.changes++;
      const reply = (await hosts().search(resumeId, mode, { root: request.root, query: request.query, options: request.options })) as SearchReply & {
        cancelled?: true;
      };
      if (signal.aborted) return emptyReply;
      const hits: LineHit[] = reply.hits.map((h) => lineHit(h.rel, h.line, h.text, h.range, h.sign));
      return {
        hits,
        truncated: reply.truncated,
        ...(reply.cancelled && { cancelled: true as const }),
        ...(reply.error !== undefined && { error: reply.error }),
      };
    }

    async function searchText(request: SearchRequest, signal: AbortSignal, resumeId?: string): Promise<SearchReply> {
      if (resumeId !== undefined) return searchRemote(resumeId, 'text', request, signal);
      const g = git();
      if (typeof g?.grep !== 'function') return { ...emptyReply, error: NEED_GIT };
      stats.grep++;
      const { query, options } = request;
      const reply = await g.grep(request.root, { query, ...options }, signal);
      const hits: LineHit[] = reply.hits.map((hit) => lineHit(hit.rel, hit.line, hit.text, locate(hit.text, request)));
      return { hits, truncated: reply.truncated, ...(reply.error !== undefined && { error: reply.error }) };
    }

    /** Строки новых файлов: все добавленные; двоичные, большие, ссылки и не обычные файлы пропускаются (как в ai-cyborg). */
    async function untrackedLines(root: string, files: readonly string[], signal: AbortSignal): Promise<{ rel: string; line: number; sign: '+'; text: string }[]> {
      const lines: { rel: string; line: number; sign: '+'; text: string }[] = [];
      const dirs = new Map<string, Promise<Set<string>>>();
      /** Имена ссылок каталога: `stat` ссылку раскрывает, а ai-cyborg ссылок не читал. */
      const links = (dir: string): Promise<Set<string>> => {
        let known = dirs.get(dir);
        if (known === undefined) {
          known = fs.list(dir).then((entries) => new Set(entries.filter((e) => e.kind === 'link').map((e) => e.name)), () => new Set<string>());
          dirs.set(dir, known);
        }
        return known;
      };
      for (const rel of files) {
        if (signal.aborted) break;
        const file = `${root}/${rel}`;
        try {
          const cut = rel.lastIndexOf('/');
          if ((await links(cut < 0 ? root : `${root}/${rel.slice(0, cut)}`)).has(rel.slice(cut + 1))) continue;
          const stat = await fs.stat(file);
          if (stat.kind !== 'file' || stat.size > MAX_UNTRACKED_BYTES) continue;
          if (stat.size > 0 && (await fs.readSlice(file, 0, Math.min(8000, Math.max(4, stat.size)))).text.includes('\0')) continue;
          const content = await fs.readText(file);
          content.split('\n').forEach((text, index, all) => {
            if (index === all.length - 1 && !text) return;
            lines.push({ rel, line: index + 1, sign: '+', text });
          });
        } catch {
          // файл исчез между списком и чтением
        }
      }
      return lines;
    }

    /** Поиск по строкам `+` и `-` изменений рабочего дерева против HEAD (то, что показывает просмотр файла) и по новым файлам. */
    async function searchChanges(request: SearchRequest, signal: AbortSignal, resumeId?: string): Promise<SearchReply> {
      if (resumeId !== undefined) return searchRemote(resumeId, 'changes', request, signal);
      const g = git();
      if (typeof g?.changes !== 'function') return { ...emptyReply, error: NEED_GIT };
      stats.changes++;
      const changes = await g.changes(request.root, signal);
      if (changes.error !== undefined) return { ...emptyReply, error: changes.error };
      const lines = [...changes.lines, ...(await untrackedLines(request.root, changes.untracked, signal))];
      if (signal.aborted) return emptyReply;
      const texts = lines.map((l) => (l.text.length > MAX_DIFF_LINE ? l.text.slice(0, MAX_DIFF_LINE) : l.text));
      const { ranges, error } = matchLines(texts, request, MAX_HITS);
      if (error) return { ...emptyReply, error };
      const hits: LineHit[] = [];
      let total = 0;
      lines.forEach((entry, i) => {
        const range = ranges[i];
        if (!range) return;
        total++;
        if (hits.length < MAX_HITS) hits.push(lineHit(entry.rel, entry.line, texts[i] ?? '', range, entry.sign));
      });
      return { hits, truncated: total > MAX_HITS || changes.truncated };
    }

    const STALE: LinesReply = { hits: [], truncated: false, stale: true };

    async function lines(kind: 'text' | 'changes', id: unknown, raw: unknown): Promise<LinesReply> {
      const s = current(id);
      if (s === null) return STALE;
      const request = validateSearchRequest(raw);
      if (request === null) throw new Error('Некорректные аргументы поиска');
      if (rootAt(s, request.root) === undefined) throw new Error('Корень поиска вне корней окна');
      lastQuery = request.query;
      const work = kind === 'text' ? searchText : searchChanges;
      // Новый запрос того же вида и корня отменяет прежний и его процесс git: отменённый отвечает `cancelled`.
      const reply = await runner
        .run<SearchReply>(`${kind}:${request.root}`, (signal) => work(request, signal, remoteOf(s, request.root)), emptyReply)
        .catch((error: unknown): SearchReply => ({
          ...emptyReply,
          error: messageOf(error),
        }));
      return reply.cancelled || current(id) !== null ? reply : STALE;
    }

    ctx.commands.register('search.load', (id) => {
      const s = current(id);
      return s === null ? ({ stale: true, count: 0, truncated: false } satisfies LoadReply) : load(s);
    });
    ctx.commands.register('search.files', (id, query, options): FilesReply => {
      const s = current(id);
      if (s === null) return { stale: true, hits: [], total: 0, count: 0 };
      if (typeof query !== 'string' || typeof options !== 'object' || options === null) throw new Error('Некорректные аргументы поиска');
      const opts = options as SearchOptions;
      if (typeof opts.regex !== 'boolean' || typeof opts.caseSensitive !== 'boolean' || typeof opts.wholeWord !== 'boolean') throw new Error('Некорректные аргументы поиска');
      if (s.entries === null) return { loading: true, hits: [], total: 0, count: 0 };
      const count = s.entries.length;
      lastQuery = query;
      const trimmed = query.trim();
      if (!trimmed) return { hits: [], total: 0, count };
      const problem = queryProblem(trimmed, opts);
      const matcher = problem ? null : compileMatcher(trimmed, opts);
      if (problem || !matcher || !matcher.ok) return { hits: [], total: 0, count, error: problem ?? (matcher && !matcher.ok ? matcher.error : '') };
      const { hits, total } = matchFiles(s.entries, matcher, MAX_HITS);
      return { hits, total, count };
    });
    ctx.commands.register('search.text', (id, request) => lines('text', id, request));
    ctx.commands.register('search.changes', (id, request) => lines('changes', id, request));
    ctx.commands.register('search.stats', () => ({ ...stats, ticket, open: session !== null }));

    const channel = ctx.views.channel('search');

    async function open(mode: Mode): Promise<void> {
      if (opening) {
        // Окно уже открыто: оно берёт вид пункта, ставит фокус в поле и выделяет набранное.
        const message: ReopenMessage = { type: 'reopen', mode };
        await channel.post(message).catch(() => undefined);
        return;
      }
      opening = true;
      const tab = await activeRoots().catch((error: unknown) => {
        ctx.log(`cyborg.sessions: ${messageOf(error)}`, 'warn');
        return null;
      });
      const roots = tab?.roots ?? (await rootsOf().catch(() => []));
      const mine = ++ticket;
      session = {
        ticket: mine,
        roots,
        remotes: tab?.remotes ?? new Map<string, string>(),
        entries: null,
        truncated: false,
        loading: null,
      };
      stats.opened++;
      const data: OpenData = { ticket: mine, mode, roots, query: lastQuery };
      try {
        const choice = (await ctx.views.modal('search', {
          title: TITLES[mode],
          data,
          size: { width: 720, height: 520 },
        })) as Choice | undefined;
        if (choice !== undefined && typeof choice.path === 'string') await openFile(choice, session?.ticket === mine ? session.remotes : new Map());
      } catch (error) {
        ctx.log(`окно поиска: ${messageOf(error)}`, 'warn');
      } finally {
        // Окно закрыто: ответы его запросов не нужны, процессы git идущих запросов завершаются.
        if (session?.ticket === mine) session = null;
        runner.abortAll();
        opening = false;
      }
    }

    /** Открытие файла - дело просмотра (`viewer`, M-10): команда `viewer.open` открыта плагинам, строка передаётся полем `line`. */
    async function openFile(choice: Choice, remotes: ReadonlyMap<string, string>): Promise<void> {
      try {
        const line = choice.line !== undefined ? { line: choice.line } : {};
        // Файл клона на хосте открывает `viewer.open-remote` (путь хоста шлюзу закрыт, сессию называет окно поиска).
        const root = [...remotes.keys()].find((r) => choice.path === r || choice.path.startsWith(`${r.replace(/\/+$/, '')}/`));
        if (root !== undefined)
          await ctx.commands.run('viewer.open-remote', {
            path: choice.path,
            resumeId: remotes.get(root),
            ...line,
          });
        else await ctx.commands.run('viewer.open', { path: choice.path, ...line });
      } catch (error) {
        ctx.log(`файл не открыт: ${messageOf(error)}`, 'warn');
      }
    }

    for (const mode of MODES) ctx.commands.register(`search.open-${mode}`, () => open(mode));
    followCwd();
    ctx.subscriptions.add(ctx.contracts.onChange('cyborg.sessions', followCwd), { dispose: () => void watched?.then((s) => s?.dispose()) });
    return undefined;
  },
};

export default plugin;
