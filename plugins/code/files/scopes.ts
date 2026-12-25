import type { PluginContext, Remote, SessionEvent, Subscription } from '@cyborg-harness/contracts';
import type { GitV11, SessionsV12 } from '@cyborg-plugins/contracts';
import { newScopeState, type RootSpec, type ScopeState } from './live.ts';
import type { ScopeInfo } from './protocol.ts';
import type { RemoteSide } from './remote.ts';

// Области дерева: проект (репозитории проекта) и сессии. Дерево следует за выбранной вкладкой (FR-4008): поставщик `cyborg.sessions` 1.4 называет активную (`active`, `onActive`), и по умолчанию
// (auto) показана она, без активной - проект; поставщик старше её не называет, тогда по умолчанию сессия, от которой событие пришло последним. Смена вкладки снимает область, выбранную человеком.
// Сессию плагин узнаёт по событиям `cyborg.sessions.onChange` (любое событие заводит её, `cwd` ведёт корень git, `exit` убирает), а активную до первого события - по `list`; вышедшая остаётся,
// пока её вкладка активна. Корни сессии строит `cyborg.projects.roots`: свой корень первым, затем остальные репозитории проекта (FR-4004, FR-4005).

export const PROJECT = 'project';
export const SESSION_PREFIX = 'session:';
/** Область удалённой вкладки: её клоны на хосте (`cyborg.sessions` 1.4, FR-17006). */
export const REMOTE_PREFIX = 'remote:';

const basename = (path: string): string => path.replace(/\/+$/, '').split('/').pop() ?? path;
const inside = (dir: string, repo: string): boolean => dir === repo || dir.startsWith(`${repo}/`);
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

interface Track {
  readonly id: string;
  title: string;
  /** Последнее событие этой сессии: по нему выбирается область по умолчанию. */
  seq: number;
  cwd: string | undefined;
  /** Корень git текущего каталога (или сам каталог, если git его не назвал). */
  root: string | undefined;
  /** Репозиторий проекта, где сессия стартовала: единственный, который `uses` называет занятым, иначе владелец корня. */
  repo: string | undefined;
  /** Определение репозитория и корня; события одной сессии идут по очереди. */
  ready: Promise<void>;
  /** Вышла, пока её вкладка активна: уходит вместе с переходом на другую. */
  exited?: boolean;
}

export interface Resolved {
  readonly specs: readonly RootSpec[];
  /** Пояснение, когда корней нет. */
  readonly hint: string | null;
}

export interface Scopes {
  /** Подписки на проекты и сессии; снимает `dispose`. */
  start(): void;
  list(): Promise<{ readonly infos: ScopeInfo[]; readonly auto: string; readonly switched: number }>;
  rootsOf(scope: string): Promise<Resolved>;
  state(scope: string): ScopeState;
  /** Что «Удалить» не уносит: репозитории всех проектов и каталоги живых сессий. Не прочиталось - исключение. */
  keptDirs(): Promise<string[]>;
  /** Репозитории проектов (для `switchable`): обновляются при каждом `rootsOf` и перемене проектов. */
  readonly projectRepos: ReadonlySet<string>;
  dispose(): void;
}

export function createScopes(ctx: PluginContext, changed: () => void, remote: RemoteSide): Scopes {
  const tracks = new Map<string, Track>();
  const states = new Map<string, ScopeState>();
  let seq = 0;
  /** Id активной вкладки (для `exit`) и счёт её смен. */
  let activeId: string | null = null;
  let switched = 0;
  let repos = new Set<string>();
  const subs: {
    sessions: Subscription | undefined;
    projects: Subscription | undefined;
    active: Subscription | undefined;
  } = { sessions: undefined, projects: undefined, active: undefined };
  let disposed = false;

  const projects = () => ctx.contracts.get('cyborg.projects', 1);
  const git = () => ctx.contracts.get('cyborg.git', 1) as Remote<GitV11> | undefined;
  const sessions = () => ctx.contracts.get('cyborg.sessions', 1) as Remote<SessionsV12> | undefined;

  async function loadRepos(): Promise<string[]> {
    const p = projects();
    if (typeof p?.list !== 'function') return [];
    try {
      const all = await p.list();
      repos = new Set(all.flatMap((x) => x.repos));
      return [...repos];
    } catch (error) {
      ctx.log(`cyborg.projects.list: ${messageOf(error)}`, 'warn');
      return [...repos];
    }
  }

  /** Корень git каталога; git не ответил или его нет - сам каталог (как `gitRoot(cwd) ?? cwd` в ai-cyborg). */
  async function rootOfCwd(cwd: string): Promise<string> {
    const g = git();
    if (typeof g?.root !== 'function') return cwd;
    try {
      return (await g.root(cwd)) ?? cwd;
    } catch {
      return cwd;
    }
  }

  /** Репозиторий запуска: проекты, в которых `uses` называет живую сессию; если их несколько - тот, что содержит корень сессии. */
  async function startRepo(root: string | undefined): Promise<string | undefined> {
    const s = sessions();
    const all = await loadRepos();
    const owner = root === undefined ? undefined : all.filter((r) => inside(root, r)).sort((a, b) => b.length - a.length)[0];
    if (typeof s?.uses !== 'function') return owner;
    const busy: string[] = [];
    for (const r of all) {
      try {
        if (await s.uses(r)) busy.push(r);
      } catch {
        // поставщик не ответил: репозиторий считается незанятым
      }
    }
    if (busy.length === 1) return busy[0];
    if (busy.length > 1) return busy.find((r) => owner === r) ?? busy[0];
    return owner;
  }

  function trackOf(id: string, title: string): Track {
    let track = tracks.get(id);
    if (track === undefined) {
      const created: Track = { id, title, seq: ++seq, cwd: undefined, root: undefined, repo: undefined, ready: Promise.resolve() };
      track = created;
      tracks.set(id, created);
      created.ready = startRepo(undefined).then((repo) => void (created.repo ??= repo), () => undefined);
    }
    track.title = title;
    return track;
  }

  function moveTo(t: Track, cwd: string): void {
    t.cwd = cwd;
    t.ready = t.ready.then(async () => {
      const root = await rootOfCwd(cwd);
      if (tracks.get(t.id) !== t || t.cwd !== cwd) return;
      t.root = root;
      // Сессия ушла из каталога запуска в другой репозиторий проекта или в worktree, а репозиторий запуска так и не определился: им считается владелец корня.
      t.repo ??= (await loadRepos()).filter((r) => inside(root, r)).sort((a, b) => b.length - a.length)[0];
    });
  }

  const drop = (id: string): void => {
    tracks.delete(id);
    states.delete(SESSION_PREFIX + id);
  };

  function onEvent(event: SessionEvent): void {
    if (disposed) return;
    const { sessionId, change } = event;
    if (change.type === 'exit') {
      const t = tracks.get(sessionId);
      if (t !== undefined && sessionId === activeId) t.exited = true;
      else drop(sessionId);
      changed();
      return;
    }
    const t = trackOf(sessionId, event.title);
    t.seq = ++seq;
    if (change.type === 'cwd') moveTo(t, change.cwd);
    void t.ready.then(() => changed());
  }

  async function subscribe(): Promise<void> {
    if (disposed) return;
    const s = sessions();
    if (s !== undefined && subs.sessions === undefined) {
      try {
        subs.sessions = await s.onChange(onEvent);
      } catch (error) {
        ctx.log(`cyborg.sessions.onChange: ${messageOf(error)}`, 'warn');
      }
    } else if (s === undefined && subs.sessions !== undefined) {
      subs.sessions = undefined;
      subs.active = undefined;
      activeId = null;
      tracks.clear();
      changed();
    }
    if (s !== undefined && subs.active === undefined && typeof s.onActive === 'function') {
      try {
        subs.active = await s.onActive((id) => {
          activeId = id;
          switched++;
          void remote.refresh().then(() => changed());
        });
      } catch (error) {
        ctx.log(`cyborg.sessions.onActive: ${messageOf(error)}`, 'warn');
      }
    }
    const p = projects();
    if (p !== undefined && subs.projects === undefined) {
      try {
        subs.projects = await p.onChange(() => {
          void loadRepos().then(() => changed());
        });
      } catch (error) {
        ctx.log(`cyborg.projects.onChange: ${messageOf(error)}`, 'warn');
      }
    } else if (p === undefined && subs.projects !== undefined) {
      subs.projects = undefined;
      changed();
    }
  }

  const liveTracks = async (): Promise<Track[]> => {
    // Удалённая вкладка идёт областью `remote:`: её cwd - путь хоста, локальный git его не читает.
    const all = [...tracks.values()].filter((t) => !remote.tabs.some((r) => r.id === t.id));
    await Promise.all(all.map((t) => t.ready));
    return all.filter((t) => tracks.get(t.id) === t && (t.root ?? t.repo) !== undefined);
  };

  return {
    start() {
      void subscribe();
      ctx.subscriptions.add(ctx.contracts.onChange('cyborg.sessions', () => void subscribe()), ctx.contracts.onChange('cyborg.projects', () => void subscribe()));
    },
    async list() {
      await remote.refresh();
      // Активная вкладка получает своё дерево и без единого события; вышедшие уходят, как только активна не она.
      const tab = remote.current();
      if (tab !== undefined) {
        activeId = tab?.id ?? null;
        for (const t of [...tracks.values()]) if (t.exited === true && t.id !== activeId) drop(t.id);
        if (tab !== null && tab.remote === undefined) {
          const t = tracks.get(tab.id) ?? trackOf(tab.id, tab.title);
          if (t.cwd === undefined && tab.cwd !== '') moveTo(t, tab.cwd);
        }
      }
      const selected = await projects()
        ?.selected()
        .catch(() => null);
      const infos: ScopeInfo[] = [
        {
          id: PROJECT,
          label: selected?.name ?? 'Проект',
          title: 'Репозитории проекта',
        },
      ];
      const live = (await liveTracks()).sort((a, b) => a.seq - b.seq);
      for (const t of live)
        infos.push({
          id: SESSION_PREFIX + t.id,
          label: t.title,
          title: t.cwd ?? t.root ?? t.repo ?? t.title,
        });
      for (const tab of remote.tabs)
        infos.push({
          id: REMOTE_PREFIX + tab.id,
          label: tab.title,
          title: tab.roots[0] ?? tab.title,
        });
      const newest = live[live.length - 1];
      // Поставщик не называет активную - сессия последнего события; называет - она, а без неё (или без её корня) проект.
      const followed = tab === undefined ? (newest === undefined ? undefined : SESSION_PREFIX + newest.id) : tab === null ? undefined : (tab.remote === undefined ? SESSION_PREFIX : REMOTE_PREFIX) + tab.id;
      return {
        infos,
        auto: followed !== undefined && infos.some((i) => i.id === followed) ? followed : PROJECT,
        switched,
      };
    },
    async rootsOf(scope) {
      const p = projects();
      await loadRepos();
      if (scope.startsWith(REMOTE_PREFIX)) {
        await remote.refresh();
        const tab = remote.tabs.find((t) => t.id === scope.slice(REMOTE_PREFIX.length));
        if (tab === undefined) return { specs: [], hint: 'Сессия закончилась.' };
        if (tab.roots.length === 0) return { specs: [], hint: 'Клоны удалённой сессии ещё не готовы.' };
        return {
          specs: tab.roots.map((path) => ({
            path,
            label: basename(path),
            hint: 'клон на хосте',
          })),
          hint: null,
        };
      }
      if (scope !== PROJECT) {
        const t = tracks.get(scope.slice(SESSION_PREFIX.length));
        await t?.ready;
        const root = t?.root ?? t?.repo;
        if (t === undefined || root === undefined) return { specs: [], hint: 'Сессия закончилась.' };
        if (typeof p?.roots === 'function') {
          try {
            const specs = await p.roots({ repo: t.repo ?? root, root });
            if (specs.length > 0) return { specs, hint: null };
          } catch (error) {
            ctx.log(`cyborg.projects.roots: ${messageOf(error)}`, 'warn');
          }
        }
        return { specs: [{ path: root, label: basename(root), hint: 'репозиторий сессии' }], hint: null };
      }
      if (p === undefined) return { specs: [], hint: 'Проектов нет: плагин projects не подключён.' };
      let selected;
      try {
        selected = await p.selected();
      } catch (error) {
        return { specs: [], hint: `Проект не прочитан: ${messageOf(error)}` };
      }
      if (selected === null) return { specs: [], hint: 'Проект не выбран. Меню «Воркспейс» - «Новый проект»: создайте проект и добавьте в него репозитории.' };
      if (selected.repos.length === 0) return { specs: [], hint: 'В проекте нет репозиториев. Меню «Воркспейс» - «Свойства проекта»: добавьте репозиторий.' };
      return { specs: selected.repos.map((path) => ({ path, label: basename(path), hint: 'репозиторий проекта' })), hint: null };
    },
    state(scope) {
      let s = states.get(scope);
      if (s === undefined) {
        s = newScopeState();
        states.set(scope, s);
      }
      return s;
    },
    async keptDirs() {
      const p = projects();
      const s = sessions();
      const all = typeof p?.list === 'function' ? (await p.list()).flatMap((x) => x.repos) : [];
      const tabs = typeof s?.list === 'function' ? await s.list() : [];
      const live = [...tracks.values()].filter((t) => t.exited !== true && !remote.tabs.some((r) => r.id === t.id));
      await Promise.all(live.map((t) => t.ready));
      const own = tabs.filter((t) => t.remote === undefined).map((t) => t.cwd);
      return [...new Set([...all, ...own, ...live.map((t) => t.root ?? '')])].filter((dir) => dir !== '');
    },
    get projectRepos() {
      return repos;
    },
    dispose() {
      disposed = true;
      subs.sessions?.dispose();
      subs.active?.dispose();
      subs.projects?.dispose();
      tracks.clear();
    },
  };
}
