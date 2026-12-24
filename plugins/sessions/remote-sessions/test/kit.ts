import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Agent, PluginContext, Provider, Remote } from '@cyborg-harness/contracts';
import { memorySecrets, memoryStore, startKernel, type FakePty, type InlinePlugin, type MemoryStore, type StartKernelOptions, type TestKernel } from '@cyborg-harness/testing';
import { fixtureRepo, toolbox, type FixtureRepo, type Toolbox } from '@cyborg-plugins/fixtures';
import { ASSETS } from '../assets.generated.ts';
import { bundleOf, type AgentdBundle } from '../install.ts';
import { TOKEN_KEY } from '../token.ts';

export const PLUGIN_DIR = path.resolve(import.meta.dirname, '..');
export const SESSIONS_DIR = path.resolve(PLUGIN_DIR, '..', 'sessions');
export const AGENT_DIR = path.resolve(PLUGIN_DIR, '..', '..', 'agents', 'agent-claude-code');
export const manifest = JSON.parse(readFileSync(path.join(PLUGIN_DIR, 'manifest.json'), 'utf8')) as {
  permissions: { launch: { program: string; args: string[] }[]; process: { program: string; args: string[]; env?: string[] }[] };
  commands: Record<string, { args?: string[]; callers?: string }>;
};

/** Токен claude setup-token годной формы: с ним вход claude на подставном хосте не нужен (подставной claude на `auth status` не отвечает JSON). */
export const CLAUDE_TOKEN = 'sk-ant-oat01-' + 'a'.repeat(30);

/** Ждёт условие опросом: события приходят от ОС, а не от вызова. */
export async function until(what: string, cond: () => boolean | Promise<boolean>, timeout = 10_000): Promise<void> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail(`не дождались: ${what}`);
}

export const bundle = (): Promise<AgentdBundle> => bundleOf(ASSETS['agentd/agentd.js'] ?? '', ASSETS['agentd/client.js'] ?? '');

export interface RigOptions {
  /** Хосты проекта `p1` (алиасы). */
  hosts?: string[];
  /** Задать токен Claude до первого вызова: хост проходит проверку входа (по умолчанию да). */
  token?: boolean;
  /** Хост, который отказывает «Permission denied». */
  sshFail?: string;
  /** Нужны ли репозитории проекта: настоящие git-репозитории, origin второго указывает на первый. */
  repos?: boolean;
  env?: Record<string, string>;
  /** Переменные подставных программ («хоста»): попадают в fake.env рядом с ними (`FAKE_CLAUDE_FAIL` и другие). */
  toolboxEnv?: Record<string, string>;
  extraPlugins?: InlinePlugin[];
  /** Плагины поставки (id): им открыты члены `bundledOnly` и пространство `cyborg.*`; не задано - ядро поставку не различает. */
  bundled?: string[];
  /** У окна выбран проект `p1` (`cyborg.projects.selected`, `hasSelected`): пункты меню плагина доступны. */
  selected?: boolean;
  /** Домашний каталог «хоста» уже есть (оставлен прежним запуском): плагин подхватывает его сессии. Не удаляется при выходе: его убирает тот, кто его создал. */
  sshHome?: string;
  /** Не убирать «хост» при выходе: демон и сессии остаются для следующего запуска (`sshHome`). */
  keepHost?: boolean;
  /** Состояние плагина прежнего запуска (`Rig.state`): тот же экземпляр Cyborg, демон узнаёт «своё» окно. */
  reuseState?: MemoryStore;
  /** Репозитории прежнего запуска (`Rig.repos`): те же проект и клоны; освобождает их тот запуск, который их не оставлял (`keepHost`). */
  reuseRepos?: { work: FixtureRepo; server: FixtureRepo };
  /** Значения конфига плагина поверх хостов; `autopickup` в тестах выключен (подхват при запуске гонит `ssh` в фоне, а тесты считают вызовы), включает его тот, кому он нужен. */
  settings?: Record<string, unknown>;
  /** Рядом настоящие `sessions` и `agent-claude-code` (локальная сессия-руководитель и сервер MCP): сценарии туннеля и инструментов. */
  withSessions?: boolean;
  /** Сообщения главной части видам плагина `remote-sessions` (`ctx.views.channel(view).post`). */
  onView?: (view: string, message: unknown) => void;
  /** Поверх среды ядра: например `notify`, чтобы увидеть уведомления. */
  os?: StartKernelOptions['os'];
}

export interface Rig extends AsyncDisposable {
  readonly kernel: TestKernel;
  readonly box: Toolbox;
  /** Домашний каталог «SSH-хоста»: короткий путь, чтобы сокет демона влез в предел unix-сокета. */
  readonly sshHome: string;
  /** Каталог подставных `uname` и `script`: нужен демону, пока жив оставленный «хост» (`keepHost`). */
  readonly shim: string;
  readonly agent: Remote<Agent>;
  readonly consumer: PluginContext;
  readonly config: MemoryStore;
  /** Поддельный pty ядра: сессии `sessions` запускаются в нём. */
  readonly pty: FakePty;
  /** Сообщения плагина `remote-sessions` в журнал (`ctx.log`). */
  readonly logs: string[];
  readonly state: MemoryStore;
  /** Репозитории проекта: `origin` указывает на `server`. */
  readonly repos: { work: FixtureRepo; server: FixtureRepo } | undefined;
  /** Команда плагина от имени другого плагина (команды с `callers: "plugins"`) либо от человека. */
  call(name: string, ...args: unknown[]): Promise<unknown>;
  /** Каталог `.cyborg` на хосте. */
  cyborg(...parts: string[]): string;
  /** Журнал вызовов `ssh` (аргументы без stdin). */
  sshLog(): string[];
}

/** Убирает демон и процессы сессий на подставном хосте: демон переживает ssh, поэтому конец теста добивает его сам. */
export function killHost(sshHome: string): void {
  const kill = (pid: number, signal: NodeJS.Signals): void => {
    try {
      process.kill(pid, signal);
    } catch {
      // уже завершён
    }
  };
  const sessions = path.join(sshHome, '.cyborg', 'sessions');
  try {
    for (const sid of readdirSync(sessions)) {
      try {
        const meta = JSON.parse(readFileSync(path.join(sessions, sid, 'meta.json'), 'utf8')) as { pgid?: number };
        if (meta.pgid) kill(-meta.pgid, 'SIGKILL');
      } catch {
        // записи нет
      }
    }
  } catch {
    // сессий нет
  }
  try {
    const pid = Number(readFileSync(path.join(sshHome, '.cyborg', 'run', 'agentd.lock'), 'utf8'));
    if (pid > 1) kill(pid, 'SIGKILL');
  } catch {
    // демон не запускался
  }
}

/**
 * Настоящий плагин на ядре теста: подставной `ssh` из фикстур исполняет команды локально («хост» - каталог `sshHome`), демон - настоящий собранный `agentd.js`.
 * `uname` подставной: хост обязан быть Linux, а тест идёт и на macOS. Потребитель `probe` называет те же права `pty`, что плагин в `launch`.
 */
export async function rig(options: RigOptions = {}): Promise<Rig> {
  const sshHome = options.sshHome ?? mkdtempSync('/tmp/cyh-');
  const shim = mkdtempSync('/tmp/cyu-');
  writeFileSync(path.join(shim, 'uname'), '#!/bin/sh\necho Linux\n');
  // Подставной `script` из util-linux (`script -qfec <команда> /dev/null`): на macOS у script другие ключи, а демон зовёт его как на Linux.
  writeFileSync(
    path.join(shim, 'script'),
    [
      '#!/bin/sh',
      '# Как pty: перевод строки из Enter (\\r) становится \\n, иначе построчное чтение подставного claude его не увидит (node, а не tr: tr на macOS буферизует вывод).',
      'while [ $# -gt 0 ]; do case "$1" in',
      // Выход команды - выход подставного script: конвейер `node | sh` ждал бы конца stdin и после падения claude не завершался.
      `  -*c*) shift; exec node -e 'const c = require("child_process").spawn("sh", ["-c", process.argv[1]], { stdio: ["pipe", "inherit", 1] }); c.stdin.on("error", () => {}); process.stdin.on("data", (d) => c.stdin.write(String(d).replace(/\\r/g, "\\n"))); c.on("exit", (code) => process.exit(code ?? 1))' "$1";;`,
      '  *) shift;;',
      'esac; done',
      '',
    ].join('\n'),
  );
  for (const name of ['uname', 'script']) chmodSync(path.join(shim, name), 0o755);
  const box = toolbox({ env: { FAKE_SSH_HOME: sshHome, ...options.toolboxEnv }, ...(options.sshFail !== undefined && { sshFail: options.sshFail }) });
  mkdirSync(sshHome, { recursive: true });
  const repos = options.reuseRepos ?? (options.repos ? { server: fixtureRepo(), work: undefined as unknown as FixtureRepo } : undefined);
  if (repos && !options.reuseRepos) repos.work = fixtureRepo({ remote: repos.server.dir });

  const hosts = options.hosts ?? ['dev1'];
  const config = memoryStore({ workspace: { 'remote-sessions': { hosts: { p1: hosts }, autopickup: false, ...options.settings } } });
  const state = options.reuseState ?? memoryStore();
  const repoPaths = repos ? [repos.work.dir] : ['/r/a', '/r/b'];

  // Подставной поставщик cyborg.projects (настоящий - плагин projects) и задатчик корней: `process.run` с `cwd` идёт только в области workspace.
  const projects: InlinePlugin = {
    manifest: { id: 'fake-projects', version: '1.0.0', engines: { cyborg: '^1' }, provides: { 'cyborg.projects': '1.0' }, permissions: { 'security.roots': true } },
    module: {
      async activate(ctx) {
        ctx.contracts.provide('cyborg.projects', '1.0', {
          list: async () => [{ id: 'p1', name: 'Проект', description: '', repos: repoPaths }],
          selected: async () => (options.selected ? { id: 'p1', name: 'Проект', description: '', repos: repoPaths } : null),
          hasSelected: async () => options.selected === true,
          roots: async () => [],
          onChange: () => ({ dispose() {} }),
        });
        if (repos) await ctx.os.security?.setRoots(repoPaths);
        return undefined;
      },
    },
  };
  let consumer: PluginContext | undefined;
  const probe: InlinePlugin = {
    manifest: {
      id: 'probe',
      version: '1.0.0',
      engines: { cyborg: '^1' },
      consumes: { 'cyborg.agent': '^1' },
      permissions: { pty: manifest.permissions.launch, 'fs.read': ['workspace'] },
    },
    module: {
      activate(ctx) {
        consumer = ctx;
      },
    },
  };
  const PATH = `${shim}${path.delimiter}${box.env.PATH ?? ''}`;
  const cleanup = (): void => {
    // Оставленный «хост»: подставные программы (claude) нужны его демону, их набор убирает тот, кто оставил хост.
    if (!options.keepHost) {
      killHost(sshHome);
      box[Symbol.dispose]();
      repos?.work[Symbol.dispose]();
      repos?.server[Symbol.dispose]();
      // Демон и процессы сессий добиты SIGKILL, но могут дописать файл в момент удаления.
      rmSync(sshHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
    if (!options.keepHost) rmSync(shim, { recursive: true, force: true });
  };
  const logs: string[] = [];
  // Связка ключей ОС переживает перезапуск приложения: токен лежит в ней до активации. Положенный только после старта ядра он опаздывал к подхвату из `activate`,
  // и тот, не повторяясь, отказывал «claude на хосте не залогинен».
  const secrets = memorySecrets();
  if (options.token !== false) secrets.map.set(`remote-sessions/${TOKEN_KEY}`, CLAUDE_TOKEN);
  const kernel = await startKernel({
    plugins: [PLUGIN_DIR, projects, probe, ...(options.withSessions ? [SESSIONS_DIR, AGENT_DIR] : []), ...(options.extraPlugins ?? [])],
    config: config.store,
    state: state.store,
    load: {
      ...(options.bundled && { bundled: options.bundled, reservedPrefixes: ['cyborg.'] }),
      onLog: (pluginId, message) => void (pluginId === 'remote-sessions' && logs.push(message)),
      ...(options.onView && { onViewMessage: (pluginId: string, view: string, message: unknown) => void (pluginId === 'remote-sessions' && options.onView?.(view, message)) }),
    },
    os: { env: { PATH, HOME: process.env.HOME ?? sshHome, SHELL: path.join(box.bin, 'shell'), ...options.env }, secrets, ...options.os },
  }).catch((error: unknown) => {
    cleanup();
    throw error;
  });
  let entry: Provider<Remote<Agent>> | undefined;
  try {
    const failed = kernel.journal.filter((e) => e.kind === 'failed' || e.kind === 'invalid' || e.kind === 'rejected');
    assert.deepEqual(failed, [], 'плагины не активированы');
    assert.ok(consumer, 'потребитель не активирован');
    entry = consumer.contracts.all('cyborg.agent', 1).find((x) => x.pluginId === 'remote-sessions');
    assert.ok(entry, 'remote-sessions не отдаёт cyborg.agent');
  } catch (error) {
    await kernel[Symbol.asyncDispose]();
    cleanup();
    throw error;
  }
  const ctx = consumer as PluginContext;
  const call = async (name: string, ...args: unknown[]): Promise<unknown> => (manifest.commands[name]?.callers === 'plugins' ? ctx.commands.run(name, ...args) : kernel.run(name, ...args));
  if (options.token !== false) await call('remote-sessions.claude-token.set', CLAUDE_TOKEN);
  return {
    kernel,
    box,
    sshHome,
    shim,
    agent: entry.impl,
    consumer: ctx,
    pty: kernel.pty,
    logs,
    config,
    state,
    repos,
    call,
    cyborg: (...parts) => path.join(sshHome, '.cyborg', ...parts),
    sshLog: () => box.log('ssh'),
    [Symbol.asyncDispose]: async () => {
      if (!options.keepHost) killHost(sshHome);
      await kernel[Symbol.asyncDispose]();
      cleanup();
    },
  };
}
