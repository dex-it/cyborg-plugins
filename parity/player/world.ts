// Мир одного сценария: репозиторий-проба (тот же, что строил `scripts/parity.mjs` ai-cyborg), подставные программы из fixtures/, настоящее ядро на процессах-хостах
// с поставкой плагинов, виды плагинов в jsdom поверх этого ядра и всё, что приложение получает наружу: уведомления, открытие ссылок, заголовок окна.
// Наблюдение (`observe`) - на уровне контрактов и строк видов: события `cyborg.sessions`, запуски агента, ввод и вывод терминала, вызовы внешних программ.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { DialogSpec, Disposable as Sub, SessionEvent, UiContext, UiTerminal } from '@cyborg-harness/contracts';
import { forkHosts, load, PLUGIN_API_VERSION, SectionStore, type Kernel, type ShownDialog } from '@cyborg-harness/core';
import { memorySecrets, memoryStore, type MemoryStore } from '@cyborg-harness/testing';
import { fixturePath, MARKET, toolbox, type Toolbox } from '@cyborg-plugins/fixtures';
import type { TermFacade, TermFactory, TermHooks } from '../../plugins/sessions/sessions/ui/term-facade.ts';
import type { Delivery } from './delivery.ts';
import { openDom, sleep, until, type Dom } from './dom.ts';
import { pipePty, type PipePty, type Spawned } from './pty.ts';

const PROBE_DIR = path.join(import.meta.dirname, 'probe');
export const APP_TITLE = 'Cyborg v.<версия>';

export interface WorldOptions {
  /** gh вошёл и отвечает тремя задачами и MR; без этого вход не выполнен (как мир записей ai-cyborg без `gh: "data"`). */
  readonly gh?: boolean;
  /** Имя воркспейса в заголовке окна. */
  readonly workspace?: string;
  /** Хосты SSH проекта p1; репозиторий проекта получает `origin` - локальный «сервер», чтобы хост мог его клонировать. */
  readonly ssh?: { readonly hosts: readonly string[]; readonly autopickup?: boolean };
  /** Программы перед подставными в PATH приложения: имя -> текст скрипта. */
  readonly programs?: Readonly<Record<string, string>>;
  /** Общий набор кнопок-команд, заведённый человеком до запуска (`commands.json` плагина `command-buttons`). */
  readonly buttons?: readonly object[];
  /** Домашний каталог Claude Code, как у мира записей ai-cyborg: личный скилл, сервер MCP, клон магазина `smoke-market`, поиск по теме GitHub отключён. */
  readonly claudeHome?: boolean;
}

/** Вызов команды своего плагина из вида: то, что у ai-cyborg шло каналом IPC от окна. */
export interface ViewCall {
  readonly plugin: string;
  readonly command: string;
  readonly args: readonly unknown[];
  result?: unknown;
}

/** Терминал вида `sessions`: xterm в Node не живёт, всё остальное в виде настоящее. */
export class Term implements TermFacade {
  readonly hooks: TermHooks;
  readonly writes: string[] = [];
  disposed = false;
  constructor(hooks: TermHooks) {
    this.hooks = hooks;
  }
  open(): void {}
  write(data: string, done?: () => void): void {
    this.writes.push(data);
    if (done) queueMicrotask(done);
  }
  paste(text: string): void {
    this.hooks.input(text);
  }
  reset(): void {}
  focus(): void {}
  tracksMouse(): boolean {
    return false;
  }
  /** Выделения мышью в записях нет. */
  selection(): string {
    return '';
  }
  fit(): void {}
  resize(): void {}
  setFontSize(): void {}
  setTheme(): void {}
  size(): { cols: number; rows: number } {
    return { cols: 120, rows: 32 };
  }
  dispose(): void {
    this.disposed = true;
  }
  /** Всё, что дошло до экрана, без цветов и \r. */
  get text(): string {
    return plain(this.writes.join(''));
  }
}

// eslint-disable-next-line no-control-regex
export const plain = (text: string): string => text.replace(/\r/g, '').replace(/\x1b\[[0-9;?]*[A-Za-z~]/g, '');

export interface ProjectsSeed {
  projects: { id: string; name: string; description: string; repos: string[] }[];
  lastProjectId: string;
  settings?: Record<string, unknown>;
}

export interface Mounted {
  readonly root: HTMLElement;
  readonly ctx: UiContext;
  dispose(): void;
}

export type Mount = (root: HTMLElement, ctx: UiContext) => Sub | undefined;

export interface ClaudeLaunch {
  resume: string | null;
  start: string | null;
  addDirs: string[];
  /** В системном промпте дословный фрагмент изоляции ai-cyborg. */
  isolation: boolean;
  /** В системном промпте фрагмент кнопок следующих шагов: здесь его даёт `next-actions` и зовёт инструмент вместо комментария в ответе (D-00, п. 4). */
  suggest: boolean;
}

const ISOLATION_HEAD = 'В этих репозиториях параллельно работают другие сессии.';
const SUGGEST_HEAD = 'Если после ответа человеку понятны 1-2 следующих шага, последним действием хода вызови инструмент suggest_actions';

/** Разбор аргументов claude после `--settings` (`plugins/agents/agent-claude-code/args.ts`); ключи делегирования (`--mcp-config=`, `--plugin-dir=`) появились после записей и не сравниваются. */
export function claudeLaunch(args: readonly string[]): ClaudeLaunch {
  const launch: ClaudeLaunch = { resume: null, start: null, addDirs: [], isolation: false, suggest: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    if (arg === '--resume') launch.resume = args[++i] ?? null;
    else if (arg === '--append-system-prompt') {
      const prompt = args[++i] ?? '';
      launch.isolation = prompt.includes(ISOLATION_HEAD);
      launch.suggest = prompt.includes(SUGGEST_HEAD);
    } else if (arg === '--add-dir') {
      launch.addDirs = args.slice(i + 1);
      break;
    } else if (!arg.startsWith('--')) launch.start = arg;
  }
  return launch;
}

const isClaude = (proc: Spawned): boolean => proc.args[0] === '-lc' && proc.args[2] === 'cyborg';

export interface Observation {
  claude: Record<string, ClaudeLaunch>;
  input: Record<string, string>;
  events: Record<string, Record<string, string[]>>;
  output: Record<string, string[]>;
  hooks: Record<string, unknown[]>;
  /** `plugin` - вызовы `claude plugin ...`; поля нет, если их не было. */
  cli: { gh: string[]; jira: string[]; plugin?: string[] };
  opened: string[];
  notifications: string[];
  /** Отказы ядра: сбой, отклонённый плагин, вызов вне прав. */
  journal: string[];
}

export class World {
  readonly base: string;
  readonly repo: string;
  readonly worktree: string;
  /** «Сервер» git, из которого клонирует SSH-хост. */
  readonly server: string;
  readonly home: string;
  readonly userdata: string;
  readonly box: Toolbox;
  readonly dom: Dom;
  /** Домашний каталог «SSH-хоста»: короткий путь, чтобы сокет демона уместился в предел unix-сокета. */
  readonly sshHome: string;
  readonly opened: string[] = [];
  readonly notifications: string[] = [];
  readonly terms: Term[] = [];
  readonly viewCalls: ViewCall[] = [];
  /** Клон магазина подставного `claude plugin ...` там, где его держит Claude Code; без `claudeHome` - каталог фикстур. */
  private readonly market: string;
  /** Что тащат из вида в вид (`ctx.drag`). */
  dragged: { from: string; path: string } | null = null;
  pty: PipePty = pipePty();
  kernel!: Kernel;
  focused = true;
  /** Вызовы программ, сделанные подготовкой проектов, в наблюдение не входят: номера строк журнала. */
  private readonly prepared = { gh: new Set<number>(), jira: new Set<number>() };

  private readonly delivery: Delivery;
  private readonly options: WorldOptions;
  private readonly bin: string;
  /** Связка ключей ОС переживает перезапуск приложения. */
  private readonly secrets = memorySecrets();
  private config: MemoryStore;
  private state: MemoryStore;
  private readonly listeners = new Set<{ plugin: string; view: string; fn: (message: unknown) => void }>();
  private readonly mounted = new Set<Mounted>();
  private loaded = false;

  private constructor(delivery: Delivery, options: WorldOptions) {
    this.delivery = delivery;
    this.options = options;
    this.base = realpathSync(mkdtempSync(path.join(tmpdir(), 'cyborg-parity-')));
    this.repo = path.join(this.base, 'repo');
    this.worktree = path.join(this.base, 'repo-wt');
    this.server = path.join(this.base, 'server.git');
    this.home = path.join(this.base, 'home');
    this.userdata = path.join(this.base, 'userdata');
    this.bin = path.join(this.base, 'bin');
    this.sshHome = realpathSync(mkdtempSync('/tmp/cyp-'));
    for (const dir of [this.repo, this.home, this.userdata, this.bin]) mkdirSync(dir);
    this.market = options.claudeHome ? path.join(this.home, '.claude', 'plugins', 'marketplaces', 'smoke-market') : MARKET;
    this.box = toolbox({ gh: options.gh ? { items: 3 } : false, env: { FAKE_SSH_HOME: this.sshHome, FAKE_MARKET: this.market } });
    this.dom = openDom();
    this.config = memoryStore(options.ssh ? { workspace: { 'remote-sessions': { hosts: { p1: [...options.ssh.hosts] }, autopickup: options.ssh.autopickup ?? false } } } : {});
    this.state = memoryStore();
  }

  static async create(delivery: Delivery, options: WorldOptions = {}): Promise<World> {
    const world = new World(delivery, options);
    try {
      world.makeRepo();
      world.makePrograms();
      world.makeUserFiles();
      await world.seed(world.defaultProjects(), world.options.workspace ?? 'workspace');
      return world;
    } catch (error) {
      await world.dispose();
      throw error;
    }
  }

  git(cwd: string, ...args: string[]): string {
    const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
    return execFileSync('git', ['-c', 'user.name=parity', '-c', 'user.email=parity@example.com', '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-C', cwd, ...args], { env, encoding: 'utf8', stdio: 'pipe' });
  }

  /** Репозиторий мира записей ai-cyborg: remote GitHub, изменённый a.txt, worktree и ветка с ключом Jira. Для SSH `origin` - локальный «сервер». */
  private makeRepo(): void {
    this.git(this.repo, 'init', '-q', '-b', 'main');
    writeFileSync(path.join(this.repo, 'a.txt'), 'hello\n');
    this.git(this.repo, 'add', 'a.txt');
    this.git(this.repo, 'commit', '-q', '-m', 'init');
    if (this.options.ssh) {
      this.git(this.base, 'clone', '-q', '--bare', this.repo, this.server);
      this.git(this.repo, 'remote', 'add', 'origin', this.server);
    } else this.git(this.repo, 'remote', 'add', 'origin', 'https://github.com/acme/demo.git');
    writeFileSync(path.join(this.repo, 'a.txt'), 'hello\nchanged\n');
    this.git(this.repo, 'worktree', 'add', '-q', '-b', 'parity-wt', this.worktree);
    this.git(this.repo, 'branch', 'smk-5-feature');
  }

  private makePrograms(): void {
    const programs: Record<string, string> = { ...this.options.programs };
    if (this.options.ssh) {
      // Хост обязан быть Linux, а прогон идёт и на macOS: `uname` и `script` из util-linux подставные (как в тестах remote-sessions).
      programs.uname = '#!/bin/sh\necho Linux\n';
      programs.script = [
        '#!/bin/sh',
        'while [ $# -gt 0 ]; do case "$1" in',
        `  -*c*) shift; exec node -e 'const c = require("child_process").spawn("sh", ["-c", process.argv[1]], { stdio: ["pipe", "inherit", 1] }); c.stdin.on("error", () => {}); process.stdin.on("data", (d) => c.stdin.write(String(d).replace(/\\r/g, "\\n"))); c.on("exit", (code) => process.exit(code ?? 1))' "$1";;`,
        '  *) shift;;',
        'esac; done',
        '',
      ].join('\n');
    }
    for (const [name, text] of Object.entries(programs)) {
      writeFileSync(path.join(this.bin, name), text);
      chmodSync(path.join(this.bin, name), 0o755);
    }
  }

  /** Что у человека уже лежит на диске к запуску приложения. */
  private makeUserFiles(): void {
    const data = (plugin: string, file: string, value: unknown): void => {
      mkdirSync(path.join(this.userdata, plugin), { recursive: true });
      writeFileSync(path.join(this.userdata, plugin, file), JSON.stringify(value));
    };
    if (this.options.buttons) data('command-buttons', 'commands.json', this.options.buttons);
    if (!this.options.claudeHome) return;
    cpSync(fixturePath('claude-home', 'skills'), path.join(this.home, '.claude', 'skills'), { recursive: true });
    copyFileSync(fixturePath('claude-home', '.claude.json'), path.join(this.home, '.claude.json'));
    cpSync(MARKET, this.market, { recursive: true });
    data('claude-extensions', 'hubs.json', { custom: [], disabled: ['github-topic'] });
  }

  /** Каталог программ мира: сюда подставные программы пишут свои следы. */
  program(name: string): string {
    return path.join(this.bin, name);
  }

  /** Запуск приложения: ядро, плагины поставки, потребитель событий. Повторный вызов после `stop` - новый запуск того же воркспейса. */
  async start(workspace = this.options.workspace ?? 'workspace'): Promise<void> {
    assert.ok(!this.loaded, 'приложение уже запущено');
    const probe = JSON.parse(readFileSync(path.join(PROBE_DIR, 'manifest.json'), 'utf8')) as { id: string };
    const ids = [...this.delivery.ids, probe.id];
    const root = this.delivery.root;
    const dirOf = (id: string): string => (id === probe.id ? PROBE_DIR : path.join(root, id));
    this.pty = pipePty();
    this.kernel = await load({
      apiVersion: PLUGIN_API_VERSION,
      enabled: ids,
      manifests: [...this.delivery.manifests, probe],
      schema: (manifest, file) => JSON.parse(readFileSync(path.join(dirOf(manifest.id), file), 'utf8')) as unknown,
      config: await SectionStore.open(this.config.store, ['user', 'workspace']),
      state: await SectionStore.open(this.state.store, ['workspace']),
      entry: (m) => pathToFileURL(path.join(dirOf(m.id), 'index.mjs')).href,
      spawnHost: forkHosts({ silent: true }),
      bundled: ids,
      reservedPrefixes: ['cyborg.'],
      windowTitle: { workspace, app: APP_TITLE },
      windowFocused: () => this.focused,
      watchdog: { interval: 200, timeout: 5000, strikes: 3 },
      onViewMessage: (plugin, view, message) => {
        for (const l of [...this.listeners]) if (l.plugin === plugin && l.view === view) l.fn(message);
      },
      os: {
        dataDir: this.userdata,
        tempDir: path.join(this.base, 'temp'),
        home: this.home,
        env: { PATH: `${this.bin}${path.delimiter}${this.box.env.PATH ?? ''}`, HOME: this.home, SHELL: path.join(this.box.bin, 'shell'), DISPLAY: ':0' },
        pty: this.pty,
        secrets: this.secrets,
        notify: (title, body) => {
          this.notifications.push(`show «${title}» «${body ?? ''}»`);
          return { close: () => void this.notifications.push('close') };
        },
        shell: {
          openPath: async (target) => void this.opened.push(`path ${target}`),
          openExternal: async (url) => void this.opened.push(`url ${url}`),
        },
        clipboard: { readText: () => '', writeText: () => undefined },
        // Выбор каталога человеком: им репозиторий подтверждается как корень (ядро не берёт корни из одного файла воркспейса).
        dialog: { open: async () => [this.repo] },
      },
    });
    this.loaded = true;
    assert.deepEqual([...this.kernel.active].sort(), [...ids].sort(), JSON.stringify(this.kernel.journal.filter((e) => e.kind !== 'activated')));
  }

  /** Проекты мира записей: Smoke с GitHub и Jira, Bare без источников. */
  private defaultProjects(): ProjectsSeed {
    return {
      projects: [
        { id: 'p1', name: 'Smoke', description: '', repos: [this.repo] },
        { id: 'p2', name: 'Bare', description: '', repos: [this.repo] },
      ],
      lastProjectId: 'p1',
      settings: { p1: { trackers: { github: true, gitlab: false, jira: true, jiraProjects: [] } }, p2: { trackers: { github: false, gitlab: false } } },
    };
  }

  /** Проекты заданы до запуска приложения, как в мире записей: первый запуск их сохраняет, сценарий идёт на втором. */
  private async seed(projects: ProjectsSeed, workspace: string): Promise<void> {
    const from = { gh: this.box.log('gh').length, jira: this.box.log('jira').length };
    await this.start(workspace);
    await this.kernel.run('projects.pick-dir');
    await this.kernel.run('projects.save', projects);
    await this.settle(0);
    await this.stop();
    for (const program of ['gh', 'jira'] as const) for (let i = from[program]; i < this.box.log(program).length; i++) this.prepared[program].add(i);
    await this.start(workspace);
  }

  /** Другой воркспейс в том же приложении: свои настройки, состояние и проекты. */
  async openWorkspace(workspace: string, projects: ProjectsSeed): Promise<void> {
    await this.stop();
    this.config = memoryStore();
    this.state = memoryStore();
    await this.seed(projects, workspace);
  }

  /** Убивает процесс-хост плагина, как его падение. */
  crashHost(pluginId: string): void {
    const host = this.kernel.hostOf(pluginId);
    assert.ok(host, `у ${pluginId} нет хоста`);
    const line = execFileSync('ps', ['-ax', '-o', 'pid=,ppid=,command='], { encoding: 'utf8' })
      .split('\n')
      .map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l))
      .find((m) => m && Number(m[2]) === process.pid && m[3]?.split(' ').includes(host));
    assert.ok(line, `не нашли процесс хоста ${host}`);
    process.kill(Number(line[1]), 'SIGKILL');
  }

  /** Пункт меню по названию. */
  async menu(pluginId: string, item: string): Promise<unknown> {
    await this.kernel.refreshMenus();
    return this.kernel.runMenuItem(pluginId, item);
  }

  /** Выход из приложения: виды сняты, плагины выгружены; «хост» SSH и файлы мира остаются. */
  async stop(): Promise<void> {
    if (!this.loaded) return;
    for (const view of [...this.mounted]) view.dispose();
    this.loaded = false;
    await this.kernel.unload();
    await this.pty.drain();
  }

  // ---------- виды ----------

  /** `UiContext` вида поверх настоящего ядра: команды, контракты, диалоги, окно, терминал - те же пути, что у фрейма окна. */
  context(pluginId: string, view: string): { ctx: UiContext; dispose(): void } {
    const subs: Sub[] = [];
    const kernel = (): Kernel => this.kernel;
    const modal = kernel().modalFor(pluginId, view);
    const contracts = (name: string, major: number): Promise<unknown> =>
      Promise.resolve(
        new Proxy({}, { get: (_, member) => (typeof member === 'string' && member !== 'then' ? (...args: unknown[]) => kernel().callAs(pluginId, name, major, member, args) : undefined) }),
      );
    const world = this;
    const ctx = {
      pluginId,
      view,
      commands: {
        run: async (command: string, ...args: unknown[]) => {
          const call: ViewCall = { plugin: pluginId, command, args };
          this.viewCalls.push(call);
          call.result = await kernel().runOwn(pluginId, command, ...args);
          return call.result;
        },
      },
      contracts: { get: contracts },
      theme: { tokens: {}, onChange: () => ({ dispose() {} }) },
      visible: true,
      onVisibilityChange: () => ({ dispose() {} }),
      logs: async () => [],
      onLog: () => ({ dispose() {} }),
      terminal: { open: (ticket: string) => this.openTerminal(pluginId, ticket, subs) },
      state: {
        get value() {
          return kernel().viewState(pluginId, view);
        },
        set: (value: unknown) => kernel().setViewState(pluginId, view, value),
      },
      dialogs: { show: (spec: DialogSpec) => kernel().showDialog(pluginId, view, spec) },
      modal: modal && { data: modal.data, resize: async () => undefined, close: async (result?: unknown) => kernel().closeModal(pluginId, view, result) },
      channel: {
        post: (message: unknown) => kernel().viewPost(pluginId, view, message),
        onMessage(fn: (message: unknown) => void) {
          const entry = { plugin: pluginId, view, fn };
          world.listeners.add(entry);
          const sub = { dispose: () => void world.listeners.delete(entry) };
          subs.push(sub);
          return sub;
        },
      },
      keys: { register: () => ({ dispose() {} }) },
      drag: {
        start: (target: string) => void (world.dragged = { from: pluginId, path: target }),
        drop: async () => world.dragged,
      },
    } as unknown as UiContext;
    return {
      ctx,
      dispose: () => {
        for (const s of subs) s.dispose();
      },
    };
  }

  private async openTerminal(pluginId: string, ticket: string, subs: Sub[]): Promise<UiTerminal> {
    const channel = new MessageChannel();
    const view = await this.kernel.openTerminal(pluginId, ticket, { hostEnd: channel.port1, closed: () => undefined } as never);
    const data = new Set<(chunk: string) => void>();
    const exits = new Set<(exit: unknown) => void>();
    const waiting = new Map<number, { resolve(): void; reject(error: Error): void }>();
    let seq = 0;
    channel.port2.onmessage = (event: MessageEvent<{ data?: string; exit?: unknown; id?: number; error?: string }>) => {
      const m = event.data;
      if (typeof m.data === 'string') for (const l of data) l(m.data);
      if (m.exit) for (const l of exits) l(m.exit);
      if (typeof m.id === 'number') {
        const w = waiting.get(m.id);
        waiting.delete(m.id);
        if (m.error !== undefined) w?.reject(new Error(m.error));
        else w?.resolve();
      }
    };
    const call = (op: string, payload: object): Promise<void> =>
      new Promise((resolve, reject) => {
        waiting.set(++seq, { resolve, reject });
        channel.port2.postMessage({ id: seq, op, ...payload });
      });
    let open = true;
    const close = (): void => {
      if (!open) return;
      open = false;
      channel.port2.close();
      view.close();
    };
    subs.push({ dispose: close });
    return {
      ...view,
      onData: (l: (chunk: string) => void) => (data.add(l), { dispose: () => void data.delete(l) }),
      onExit: (l: (exit: unknown) => void) => (exits.add(l), { dispose: () => void exits.delete(l) }),
      write: (chunk: string) => call('write', { data: chunk }),
      resize: (cols: number, rows: number) => call('resize', { cols, rows }),
      close,
    } as unknown as UiTerminal;
  }

  mount(pluginId: string, view: string, mount: Mount): Mounted {
    const root = this.dom.root();
    const { ctx, dispose } = this.context(pluginId, view);
    const sub = mount(root, ctx);
    const mounted: Mounted = {
      root,
      ctx,
      dispose: () => {
        if (!this.mounted.delete(mounted)) return;
        sub?.dispose();
        dispose();
        root.remove();
      },
    };
    this.mounted.add(mounted);
    return mounted;
  }

  /** Фабрика терминала вида `sessions`: созданные терминалы лежат в `terms`. */
  readonly makeTerm: TermFactory = (hooks) => {
    const term = new Term(hooks);
    this.terms.push(term);
    return term;
  };

  async sessionsView(): Promise<Mounted> {
    const { mountSessions } = await import('../../plugins/sessions/sessions/ui/session-view.ts');
    return this.mount('sessions', 'main', (root, ctx) => mountSessions(root, ctx, { makeTerm: this.makeTerm, focused: () => true, commandKey: (e) => e.metaKey }));
  }

  /** Кнопка «Статус» стоит в окне всегда: с неё начинаются опросы трекеров при запуске. */
  async statusButton(): Promise<Mounted> {
    const { mount } = await import('../../plugins/trackers/trackers/ui/status.ts');
    return this.mount('trackers', 'status', mount);
  }

  /** Живой (не снятый) терминал по порядку открытия. */
  term(index = 0): Term {
    const term = this.terms.filter((t) => !t.disposed)[index];
    assert.ok(term, `нет терминала ${index + 1}`);
    return term;
  }

  async ready(index = 0): Promise<Term> {
    return until(`«fake-claude ready» в терминале ${index + 1}`, () => {
      const term = this.terms.filter((t) => !t.disposed)[index];
      return term?.text.includes('fake-claude ready') ? term : undefined;
    });
  }

  /** Нажатие сочетания окна: команда плагина-владельца. */
  async key(key: string): Promise<void> {
    const normal = (value: string): string => value.toLowerCase().replace(/cmdorctrl|cmd|meta|ctrl/g, 'mod').split('+').sort().join('+');
    const binding = this.kernel.keybindings.find((b) => normal(b.key) === normal(key));
    assert.ok(binding, `нет сочетания ${key}: ${this.kernel.keybindings.map((b) => b.key).join(', ')}`);
    await this.kernel.runOwn(binding.pluginId, binding.command);
  }

  async dialog(title?: string): Promise<ShownDialog> {
    return until(`диалог ${title ?? ''}`, () => {
      const d = this.kernel.window.dialog;
      return d && (title === undefined || (d.spec as { title?: string }).title === title) ? d : undefined;
    });
  }

  async answer(dialog: ShownDialog, choice: string | undefined): Promise<void> {
    this.kernel.answerDialog(dialog.id, choice);
    await until('диалог закрыт', () => this.kernel.window.dialog?.id !== dialog.id);
  }

  setFocus(focused: boolean): void {
    this.focused = focused;
    this.kernel.emit({ kind: 'focus', focused });
  }

  async sessionEvents(): Promise<SessionEvent[]> {
    return (await this.kernel.run('parity-probe.events')) as SessionEvent[];
  }

  /** Ждёт, пока «Статус» соберёт опросы, начатые видами, и события дойдут до потребителей. */
  async settle(ms = 600): Promise<void> {
    await this.kernel.idle();
    await until('опросы «Статуса» закончены', async () => {
      const state = (await this.kernel.runOwn('trackers', 'trackers.status.card')) as { card: { loading: boolean; pending: boolean } };
      return !state.card.loading && !state.card.pending;
    });
    await sleep(ms);
  }

  // ---------- наблюдение ----------

  /** Пути прогона заменяются именами: запись не зависит от машины. */
  normalize<T>(value: T): T {
    const names: [string, string][] = (
      [
        [this.market, '<fixtures>/market'],
        [this.worktree, '<worktree>'],
        [this.repo, '<repo>'],
        [this.server, '<server>'],
        [this.userdata, '<userdata>'],
        [this.home, '<home>'],
        [this.base, '<base>'],
        [this.sshHome, '<host>'],
        [this.box.bin, '<fixtures>'],
      ] as [string, string][]
    ).sort((a, b) => b[0].length - a[0].length);
    const text = (s: string): string => names.reduce((out, [from, to]) => out.replaceAll(from, to), s);
    const walk = (v: unknown): unknown => {
      if (typeof v === 'string') return text(v);
      if (Array.isArray(v)) return v.map(walk);
      if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [text(k), walk(x)]));
      return v;
    };
    return walk(value) as T;
  }

  /** Всё общее для сценариев; части, которых в записи сценария нет, он убирает сам. */
  async observe(): Promise<Observation> {
    const observed: Observation = { claude: {}, input: {}, events: {}, output: {}, hooks: {}, cli: { gh: [], jira: [] }, opened: this.opened, notifications: this.notifications, journal: [] };
    this.pty.procs.forEach((proc, i) => {
      const id = `CC${i + 1}`;
      if (proc.writes.length > 0) observed.input[id] = proc.writes.join('');
      if (!isClaude(proc)) return;
      observed.claude[id] = claudeLaunch(proc.args.slice(3));
      const settings = proc.env.CYBORG_SETTINGS ?? '';
      const output = proc.output.replace(`ARGS: ${['--settings', settings, ...proc.args.slice(3)].join(' ')}\n`, 'ARGS: <аргументы claude>\n');
      observed.output[id] = plain(output).replace(/\n$/, '').split('\n');
      const events = proc.env.CYBORG_EVENTS;
      if (events && existsSync(events)) observed.hooks[id] = readFileSync(events, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as unknown);
    });
    // Номер сессии записи - порядок открытия: события о сессии появляются вслед за её запуском.
    const order: string[] = [];
    for (const event of await this.sessionEvents()) {
      if (!order.includes(event.sessionId)) order.push(event.sessionId);
      const id = `CC${order.indexOf(event.sessionId) + 1}`;
      const change = event.change as { type: string; tool?: string; cwd?: string; reason?: string; code?: number };
      const line = change.type === 'cwd' ? (change.cwd ?? '') : change.type === 'waiting' ? (change.reason ?? '') : change.type === 'exit' ? 'exit' : ['activity', change.tool].filter(Boolean).join(' ');
      ((observed.events[id] ??= {})[change.type] ??= []).push(line);
    }
    // Вызовы программ идут пулом: порядок между ними не значим, сверяется набор.
    const calls = (program: 'gh' | 'jira'): string[] => this.box.log(program).filter((_, i) => !this.prepared[program].has(i)).sort();
    const plugin = this.box.log('claudePlugin').sort();
    observed.cli = { gh: calls('gh'), jira: calls('jira'), ...(plugin.length > 0 && { plugin }) };
    observed.journal = this.kernel.journal
      .filter((e) => ['failed', 'invalid', 'rejected', 'denied', 'unhandled-rejection'].includes(e.kind))
      // `projects` спрашивает физический путь репозитория до того, как объявил его корнем: отказ шлюза здесь часть его работы (projects/index.ts, `canonical`).
      .filter((e) => !(e.kind === 'denied' && e.pluginId === 'projects' && e.method === 'fs.realpath'))
      .map((e) => [e.pluginId, e.kind, (e as { method?: string }).method].filter(Boolean).join(' '));
    // Порядок отказов зависит от гонки хостов, а повторы - от числа перерисовок: сверяется набор.
    observed.journal = [...new Set(observed.journal)].sort();
    return this.normalize(observed);
  }

  /** Убирает демон и процессы сессий «хоста»: демон переживает ssh, поэтому конец сценария добивает его сам. */
  private killHost(): void {
    const kill = (pid: number): void => {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // уже завершён
      }
    };
    const sessions = path.join(this.sshHome, '.cyborg', 'sessions');
    for (const sid of existsSync(sessions) ? readdirSync(sessions) : []) {
      try {
        const meta = JSON.parse(readFileSync(path.join(sessions, sid, 'meta.json'), 'utf8')) as { pgid?: number };
        if (meta.pgid) kill(-meta.pgid);
      } catch {
        // записи нет
      }
    }
    const lock = path.join(this.sshHome, '.cyborg', 'run', 'agentd.lock');
    if (existsSync(lock)) {
      const pid = Number(readFileSync(lock, 'utf8'));
      if (pid > 1) kill(pid);
    }
  }

  async dispose(): Promise<void> {
    try {
      await this.stop();
    } finally {
      this.killHost();
      this.dom[Symbol.dispose]();
      this.box[Symbol.dispose]();
      const options = { recursive: true, force: true, maxRetries: 10, retryDelay: 100 };
      rmSync(this.sshHome, options);
      rmSync(this.base, options);
    }
  }
}
