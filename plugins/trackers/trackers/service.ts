import { firstLine, parseGlabStatus, type AuthState, type CliRunner, type HostAuth, type TrackersStatus } from './cli.ts';
import { classifyRemote, sourceKey, type ProjectsState, type Source, type TrackedProject, type TrackerSettings } from './refs.ts';

// Источники и проверка входа (src/main/trackers.ts ai-cyborg, класс TrackersService): remote репозиториев проекта, признанные трекерами, и общий для задач и MR кэш входа (FR-1002, FR-1019, ADR-0009).

export interface TrackerDeps {
  run: CliRunner;
  remotes: (repo: string) => Promise<readonly string[]>;
  projects: () => ProjectsState | Promise<ProjectsState>;
}

export interface SourceResult {
  kind: Source['kind'];
  host: string;
  path: string;
  error?: string;
  note?: string;
}

function hostDownReason(host: string, auth: AuthState): string {
  if (auth.state === 'logged-out') return `вход в ${host} не выполнен: glab auth login --hostname ${host}`;
  if (auth.state === 'error') return `проверка входа в ${host} не удалась: ${auth.message}`;
  return `вход в ${host} не подтверждён`;
}

export interface ResolvedSources {
  project: TrackedProject | undefined;
  enabled: TrackerSettings;
  sources: Map<string, Source>;
  blocked: Map<string, SourceResult>;
  /** Отказы, не привязанные к репозиторию (glab не установлен или не залогинен). */
  preErrors: SourceResult[];
  gitlabUsers: Map<string, string>;
  /** Логин gh; проверка входа общая с кэшем сервиса. */
  loginOf: () => Promise<string | { error: string }>;
  /**
   * Выборка шла по прежнему результату проверки входа: после новой проверки отдаёт источники, перестроенные
   * по ней, если хосты с входом, пользователи или состояние gh изменились, иначе null.
   */
  revise: () => Promise<ResolvedSources | null>;
}

/** Кэш проверки входа: промис в полёте общий, сброс отсекает его результат от кэша, прежний результат переживает сброс. */
class AuthCache<T> {
  private p: Promise<T> | undefined;
  private done = false;
  private last: T | undefined;
  private readonly check: () => Promise<T>;

  constructor(check: () => Promise<T>) {
    this.check = check;
  }

  reset(): void {
    this.p = undefined;
    this.done = false;
  }

  /** `prior` - результат прежней проверки, пока текущая не завершилась; без него выборка ждёт `current`. */
  get(): { current: Promise<T>; prior?: T } {
    if (!this.p) {
      const p: Promise<T> = this.check().then((v) => {
        if (this.p === p) {
          this.last = v;
          this.done = true;
        }
        return v;
      });
      this.p = p;
    }
    return { current: this.p, ...(this.done || this.last === undefined ? {} : { prior: this.last }) };
  }
}

type GitlabAuth = AuthState | { hosts: HostAuth[] };

/** Что в результате проверки входа меняет выборку: хосты с входом и их пользователи, состояние остальных; текст ошибки не в счёт. */
const authKey = (a: AuthState | { hosts: HostAuth[] }): string =>
  'hosts' in a
    ? JSON.stringify(a.hosts.map((h) => [h.host, h.auth.state, h.auth.state === 'logged-in' ? h.auth.user : '']))
    : JSON.stringify([a.state, a.state === 'logged-in' ? a.user : '']);

const sameAuth = (a: AuthState | { hosts: HostAuth[] }, b: AuthState | { hosts: HostAuth[] } | undefined): boolean => b !== undefined && authKey(a) === authKey(b);

export class TrackersService {
  private readonly gitlabCache = new AuthCache<GitlabAuth>(() => this.gitlabAuth());
  private readonly githubCache = new AuthCache<AuthState>(() => this.githubAuth());

  readonly deps: TrackerDeps;

  constructor(deps: TrackerDeps) {
    this.deps = deps;
  }

  /** Следующая выборка проверит вход заново; проверка, начатая до сброса, в кэш не попадает. */
  resetAuth(): void {
    this.gitlabCache.reset();
    this.githubCache.reset();
  }

  /** Проверка входа при старте: один раз, результат ложится в кэш выборок (без опроса по таймеру). */
  async warmAuth(): Promise<void> {
    const all = (await this.deps.projects()).projects;
    const enabled = { github: all.some((p) => p.trackers.github), gitlab: all.some((p) => p.trackers.gitlab) };
    const pending: Promise<unknown>[] = [];
    if (enabled.gitlab) pending.push(this.gitlabCache.get().current);
    if (enabled.github) pending.push(this.githubCache.get().current);
    await Promise.all(pending);
  }

  /** Состояние входа для раздела проекта: проверка заново, кэш выборок не трогает (FR-1009). */
  async status(): Promise<TrackersStatus> {
    const [github, gitlab] = await Promise.all([this.githubAuth(), this.gitlabAuth()]);
    return { github, gitlab: 'state' in gitlab ? gitlab : { state: 'hosts', hosts: gitlab.hosts } };
  }

  private async githubAuth(): Promise<AuthState> {
    const res = await this.deps.run('gh', ['api', '--hostname', 'github.com', 'user', '--jq', '.login']);
    if (res.missing) return { state: 'missing' };
    if (res.failure === 'timeout') return { state: 'error', message: 'трекер не ответил за 120 с' };
    if (res.code === 0) return { state: 'logged-in', user: res.stdout.trim() };
    if (res.code === 4) return { state: 'logged-out' };
    return { state: 'error', message: firstLine(res.stderr) || `gh завершился с кодом ${res.code}` };
  }

  private async gitlabAuth(): Promise<GitlabAuth> {
    const res = await this.deps.run('glab', ['auth', 'status']);
    if (res.missing) return { state: 'missing' };
    if (res.failure === 'timeout') return { state: 'error', message: 'glab не ответил за 120 с' };
    const hosts = parseGlabStatus(`${res.stdout}\n${res.stderr}`);
    return hosts.length ? { hosts } : { state: 'logged-out' };
  }

  /** Источники проекта: remote его репозиториев, признанные трекерами; общий разбор для задач и MR. */
  async resolveSources(projectId: string, recheck = false): Promise<ResolvedSources> {
    if (recheck) this.resetAuth();
    const project = (await this.deps.projects()).projects.find((p) => p.id === projectId);
    const enabled = project?.trackers ?? { github: false, gitlab: false };
    const resolved: ResolvedSources = {
      project,
      enabled,
      sources: new Map(),
      blocked: new Map(),
      preErrors: [],
      gitlabUsers: new Map(),
      loginOf: () => Promise.resolve({ error: 'gh не залогинен' }),
      revise: () => Promise.resolve(null),
    };
    if (!project || (!enabled.github && !enabled.gitlab)) return resolved;

    const { gitlabUsers, sources, blocked } = resolved;
    // Хосты glab, на которых вход не подтверждён: remote такого хоста - источник с причиной, а не отсутствие remote.
    const gitlabDown = new Map<string, string>();
    const gl = enabled.gitlab ? this.gitlabCache.get() : null;
    // Вход и remote читаются параллельно: они не зависят друг от друга. После сброса кэша идём по прежнему результату входа.
    const [status, remotes] = await Promise.all([
      gl ? Promise.resolve(gl.prior ?? gl.current) : Promise.resolve(null),
      Promise.all(project.repos.map(async (repo) => ({ repo, urls: await this.deps.remotes(repo) }))),
    ]);
    if (status) {
      if ('hosts' in status) {
        for (const { host, auth } of status.hosts) {
          if (auth.state === 'logged-in') gitlabUsers.set(host, auth.user);
          else gitlabDown.set(host, hostDownReason(host, auth));
        }
      } else {
        resolved.preErrors.push({ kind: 'gitlab', host: '', path: '', error: status.state === 'missing' ? 'glab не установлен' : 'вход glab не выполнен' });
      }
    }

    const knownHosts = new Set([...gitlabUsers.keys(), ...gitlabDown.keys()]);
    for (const { repo, urls } of remotes) {
      for (const url of urls) {
        const found = classifyRemote(url, knownHosts);
        if (!found || !enabled[found.kind]) continue;
        const key = sourceKey(found);
        if (found.kind === 'gitlab' && !gitlabUsers.has(found.host)) {
          const down = gitlabDown.get(found.host);
          blocked.set(key, { kind: found.kind, host: found.host, path: found.path, ...(down !== undefined && { error: down }) });
          continue;
        }
        const source = sources.get(key) ?? { ...found, repos: [] };
        if (!source.repos.includes(repo)) source.repos.push(repo);
        sources.set(key, source);
      }
    }

    let gh: { current: Promise<AuthState>; prior?: AuthState } | undefined;
    resolved.loginOf = () => {
      gh ??= this.githubCache.get();
      return Promise.resolve(gh.prior ?? gh.current).then((a) =>
        a.state === 'logged-in' ? a.user : { error: a.state === 'logged-out' ? 'gh не залогинен' : a.state === 'missing' ? 'gh не установлен' : a.state === 'error' ? a.message : '' },
      );
    };
    resolved.revise = async () => {
      const [glNext, ghNext] = await Promise.all([gl?.prior !== undefined ? gl.current : undefined, gh?.prior !== undefined ? gh.current : undefined]);
      const changed = (gl?.prior !== undefined && glNext !== undefined && !sameAuth(gl.prior, glNext)) || (gh?.prior !== undefined && ghNext !== undefined && !sameAuth(gh.prior, ghNext));
      return changed ? this.resolveSources(projectId) : null;
    };
    return resolved;
  }

  /** Выборка по источникам; шла по прежнему результату входа и новая проверка его изменила - выполняется заново по ней. */
  async fetchRevised<T>(projectId: string, recheck: boolean, run: (r: ResolvedSources) => Promise<T>, discard?: (out: T) => void): Promise<T> {
    const first = await this.resolveSources(projectId, recheck);
    const out = await run(first);
    const next = await first.revise();
    if (!next) return out;
    discard?.(out);
    return run(next);
  }
}
