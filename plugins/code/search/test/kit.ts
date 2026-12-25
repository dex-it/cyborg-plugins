// Общее для тестов плагина search: ядро на тест-ките с настоящими `search`, `git` и `projects` (поставщик `cyborg.git` 1.2 и корни проекта - не подделки),
// заглушкой `viewer.open`, репозиториями `fixtureRepo()` и обёрткой git в PATH, которая пишет аргументы запусков и умеет задерживать `grep`.
// Вид строится на `UiContext` поверх настоящего ядра: команды - `kernel.runOwn`, закрытие окна - `kernel.closeModal`; DOM подменён (test/dom.ts).

import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { PluginContext, UiContext } from '@cyborg-harness/contracts';
import { memoryStore, startKernel, type InlinePlugin, type StartKernelOptions, type TestKernel } from '@cyborg-harness/testing';
import { fixtureRepo, toolbox, type FixtureRepo, type Toolbox } from '@cyborg-plugins/fixtures';
import type { Choice, OpenData } from '../protocol.ts';
import type { FakeElement } from './dom.ts';

export const PLUGIN_DIR = path.resolve(import.meta.dirname, '..');
const PLUGINS = path.resolve(PLUGIN_DIR, '..', '..');
export const GIT_DIR = path.join(PLUGINS, 'code', 'git');
export const PROJECTS_DIR = path.join(PLUGINS, 'code', 'projects');

export const pause = (ms = 150): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function until<T>(what: string, cond: () => T | Promise<T>, timeout = 8000): Promise<NonNullable<T>> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await cond();
    if (value) return value as NonNullable<T>;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`не дождались: ${what}`);
}

export interface Repo extends Disposable {
  readonly dir: string;
  git(...args: string[]): string;
  write(file: string, text?: string | Uint8Array): void;
}

/** Репозиторий из `fixtureRepo()` с настоящим путём (на macOS `tmpdir()` - ссылка, а git называет корень физическим путём). */
export function repo(options: Parameters<typeof fixtureRepo>[0] = {}): Repo {
  const inner: FixtureRepo = fixtureRepo(options);
  const dir = realpathSync(inner.dir);
  return {
    dir,
    git: (...args) => inner.git(...args),
    write(file, text = 'x\n') {
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      writeFileSync(path.join(dir, file), text);
    },
    [Symbol.dispose]: () => inner[Symbol.dispose](),
  };
}

/** Просмотр: заглушка `viewer.open`; запоминает запросы (путь и строка). */
export function fakeViewer(): { plugin: InlinePlugin; opened: { path: string; line?: number }[] } {
  const opened: { path: string; line?: number }[] = [];
  return {
    opened,
    plugin: {
      manifest: {
        id: 'viewer',
        version: '1.0.0',
        engines: { cyborg: '^1' },
        commands: {
          'viewer.open': {
            args: ['record'],
            callers: 'plugins',
            guard: { 'fs.read': '0.path' },
          },
          'viewer.open-remote': { args: ['record'], callers: 'plugins' },
        },
        permissions: { 'fs.read': ['workspace'] },
      },
      module: {
        activate(ctx: PluginContext) {
          ctx.commands.register('viewer.open', (request) => void opened.push(request as { path: string; line?: number }));
          ctx.commands.register('viewer.open-remote', (request) => void opened.push(request as { path: string; line?: number }));
          return undefined;
        },
      },
    },
  };
}

/** Запуск git, как его видит обёртка в PATH. */
export interface GitCall {
  readonly cwd: string;
  readonly args: string;
}

/**
 * Обёртка над git в PATH: аргументы каждого запуска - в журнал; запуск `grep` или `diff` при `slow` ждёт `sleep` с записью своего pid в `pids.log`
 * (по нему тест проверяет, что отменённый процесс завершён), остальное - настоящий git.
 */
function wrapGit(dir: string, slow: readonly string[]): { bin: string; calls(): GitCall[]; pids(): number[] } {
  const bin = path.join(dir, 'wrap-bin');
  const log = path.join(dir, 'git-runs.log');
  const pids = path.join(dir, 'pids.log');
  mkdirSync(bin, { recursive: true });
  writeFileSync(log, '');
  writeFileSync(pids, '');
  const waits = slow.map((sub) => `  *" ${sub} "*) echo $$ >> '${pids}'; exec sleep 60;;`).join('\n');
  writeFileSync(
    path.join(bin, 'git'),
    `#!/bin/sh
printf '%s\\t%s\\n' "$PWD" "$*" >> '${log}'
case " $* " in
${waits}
esac
self=$(cd "$(dirname "$0")" && pwd)
IFS=:
seen=0
for dir in $PATH; do
  [ -z "$dir" ] && continue
  if [ "$(cd "$dir" 2>/dev/null && pwd)" = "$self" ]; then seen=1; continue; fi
  [ "$seen" = 1 ] && [ -x "$dir/git" ] && exec "$dir/git" "$@"
done
exit 127
`,
  );
  chmodSync(path.join(bin, 'git'), 0o755);
  return {
    bin,
    calls: () =>
      readFileSync(log, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const tab = line.indexOf('\t');
          return { cwd: line.slice(0, tab), args: line.slice(tab + 1) };
        }),
    pids: () => readFileSync(pids, 'utf8').split('\n').filter(Boolean).map(Number),
  };
}

/** Жив ли процесс. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export interface RigOptions {
  /** Репозитории проекта (область `workspace`); проект выбирается. */
  readonly repos?: readonly string[];
  /** Подкоманды git, которые обёртка подменяет долгим `sleep` (`grep`, `diff`). */
  readonly slow?: readonly string[];
  readonly noGit?: boolean;
  readonly noViewer?: boolean;
  readonly os?: StartKernelOptions['os'];
  readonly extra?: readonly (string | InlinePlugin)[];
}

export interface Rig extends AsyncDisposable {
  readonly kernel: TestKernel;
  readonly box: Toolbox;
  /** Каталог не репозиторий внутри `workspace`. */
  readonly plain: string;
  readonly viewer: { opened: { path: string; line?: number }[] };
  readonly logs: string[];
  /** Сообщения главной части окну поиска. */
  onView(listener: (message: unknown) => void): { dispose(): void };
  calls(): GitCall[];
  pids(): number[];
  /** Журнал ядра без отказов и сбоев (иначе падает). */
  clean(): void;
  run(command: string, ...args: unknown[]): Promise<unknown>;
  /** Ответ `search.stats`. */
  stats(): Promise<Record<string, number | boolean>>;
}

export async function rig(options: RigOptions = {}): Promise<Rig> {
  const box = toolbox({});
  // Журнал обёртки лежит вне каталога набора: он - корень окна, и аргументы запусков не должны находиться поиском.
  const aux = mkdtempSync(path.join(tmpdir(), 'cyborg-search-aux-'));
  const wrapped = wrapGit(aux, options.slow ?? []);
  const plain = realpathSync(box.root);
  const viewer = fakeViewer();
  const logs: string[] = [];
  const listeners = new Set<(message: unknown) => void>();
  const kernel = await startKernel({
    config: memoryStore().store,
    state: memoryStore().store,
    plugins: [PLUGIN_DIR, PROJECTS_DIR, ...(options.noGit ? [] : [GIT_DIR]), ...(options.noViewer ? [] : [viewer.plugin]), ...(options.extra ?? [])],
    os: { env: { PATH: [wrapped.bin, box.bin, process.env.PATH ?? ''].join(path.delimiter), HOME: box.root }, ...options.os },
    load: {
      bundled: ['search', 'projects', 'git'],
      onLog: (pluginId, message) => void (pluginId === 'search' && logs.push(message)),
      onViewMessage: (pluginId, view, message) => {
        if (pluginId === 'search' && view === 'search') for (const l of [...listeners]) l(message);
      },
    },
  });
  const run = (command: string, ...args: unknown[]): Promise<unknown> => kernel.run(command, ...args);
  try {
    await kernel.waitForJournal({ kind: 'activated', pluginId: 'search' });
    await kernel.waitForJournal({ kind: 'activated', pluginId: 'projects' });
  } catch (error) {
    throw new Error(`${String(error)}\n${JSON.stringify(kernel.journal.filter((e) => e.kind !== 'activated'))}`);
  }
  const repos = [...(options.repos ?? []), plain];
  const clean = repos.map((r) => path.join(r, '.cyborg')).filter((dir) => !existsSync(dir));
  await run('projects.save', { projects: [{ id: 'p1', name: 'Проект', description: '', repos }], lastProjectId: 'p1' });
  // `projects` записывает новый проект в `.cyborg/project.json` главного репозитория (T-20); тесты поиска проверяют содержимое репозитория без этого файла.
  for (const dir of clean) rmSync(dir, { recursive: true, force: true });
  await kernel.refreshMenus();
  return {
    kernel,
    box,
    plain,
    viewer,
    logs,
    onView: (listener) => (listeners.add(listener), { dispose: () => void listeners.delete(listener) }),
    calls: wrapped.calls,
    pids: wrapped.pids,
    clean() {
      const bad = kernel.journal.filter((e) => !(e.pluginId === 'projects' && e.kind === 'denied') && (e.kind === 'failed' || e.kind === 'invalid' || e.kind === 'rejected' || e.kind === 'denied'));
      assert.deepEqual(bad, []);
    },
    run,
    stats: async () => (await kernel.runOwn('search', 'search.stats')) as Record<string, number | boolean>,
    [Symbol.asyncDispose]: async () => {
      await kernel[Symbol.asyncDispose]();
      box[Symbol.dispose]();
      rmSync(aux, { recursive: true, force: true });
    },
  };
}

// ---------- окно и вид ----------

export interface Opened {
  /** Завершается, когда окно закрыто и главная часть обработала выбор. */
  readonly done: Promise<unknown>;
  readonly data: OpenData;
  readonly ctx: UiContext;
  readonly closed: unknown[];
  readonly commands: { name: string; args: unknown[] }[];
  /** Сохранённая память вида. */
  readonly saved: unknown[];
}

/** Открывает окно поиска как это делает меню или сочетание (`runMenuItem`) и собирает `UiContext` вида поверх настоящего ядра. */
export async function openSearch(t: Rig, item: 'files' | 'text' | 'changes', state: unknown = undefined): Promise<Opened> {
  const done = t.kernel.runMenuItem('search', item);
  await until('окно поиска', () => t.kernel.window.modal);
  const data = t.kernel.modalFor('search', 'search')?.data as OpenData;
  const closed: unknown[] = [];
  const saved: unknown[] = [];
  const commands: Opened['commands'] = [];
  const ctx = {
    pluginId: 'search',
    view: 'search',
    commands: {
      run: (command: string, ...args: unknown[]) => {
        commands.push({ name: command, args });
        return t.kernel.runOwn('search', command, ...args);
      },
    },
    contracts: { get: async () => undefined },
    theme: { tokens: {}, onChange: () => ({ dispose() {} }) },
    visible: true,
    onVisibilityChange: () => ({ dispose() {} }),
    state: { value: state, set: async (value: unknown) => void saved.push(value) },
    channel: { post: async () => undefined, onMessage: (listener: (message: unknown) => void) => t.onView(listener) },
    modal: {
      data,
      resize: async () => undefined,
      close: async (value?: Choice) => {
        closed.push(value);
        t.kernel.closeModal('search', 'search', value);
      },
    },
  } as unknown as UiContext;
  return { done, data, ctx, closed, commands, saved };
}

export const asRoot = (e: FakeElement): HTMLElement => e as unknown as HTMLElement;

/** Файлы относительно base: `put(dir, { 'a/x.txt': '1' })`. */
export function put(base: string, spec: Record<string, string>): void {
  for (const [file, text] of Object.entries(spec)) {
    mkdirSync(path.dirname(path.join(base, file)), { recursive: true });
    writeFileSync(path.join(base, file), text);
  }
}
