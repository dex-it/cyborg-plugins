// Общее для тестов плагина trackers: ядро на тест-ките с настоящими `trackers`, `projects` и `git` (поставщики `cyborg.projects` и `cyborg.git` - не подделки),
// подставными `gh` и `glab` из `@cyborg-plugins/fixtures` и репозиториями `fixtureRepo()` с remote. Секреты и сеть не используются.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { memoryStore, startKernel, type InlinePlugin, type MemoryStore, type StartKernelOptions, type TestKernel } from '@cyborg-harness/testing';
import { fixtureRepo, toolbox, type FixtureRepo, type Toolbox, type ToolboxOptions } from '@cyborg-plugins/fixtures';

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

/** Жив ли процесс. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export interface Repo extends Disposable {
  readonly dir: string;
  git(...args: string[]): string;
}

/** Репозиторий из `fixtureRepo()` с настоящим путём (на macOS `tmpdir()` - ссылка, а git называет корень физическим путём). Адрес `remote` - origin (без сети). */
export function repo(options: Parameters<typeof fixtureRepo>[0] = {}): Repo {
  const inner: FixtureRepo = fixtureRepo(options);
  return { dir: realpathSync(inner.dir), git: (...args) => inner.git(...args), [Symbol.dispose]: () => inner[Symbol.dispose]() };
}

export interface ProjectSpec {
  readonly id: string;
  readonly name?: string;
  readonly repos: readonly string[];
  /** Источники проекта; без поля - оба выключены. */
  readonly trackers?: { github: boolean; gitlab: boolean };
}

export interface RigOptions {
  /** Каталог, стоящий в PATH раньше подставных программ (для скриптов-обёрток тестов). */
  readonly pathFirst?: string;
  readonly projects?: readonly ProjectSpec[];
  /** Слой воркспейса, уже лежавший в файле до запуска: так плагин видит проекты и источники с самого начала, как после перезапуска приложения. */
  readonly saved?: readonly ProjectSpec[];
  readonly select?: string;
  readonly tools?: ToolboxOptions;
  readonly os?: StartKernelOptions['os'];
  readonly extra?: readonly (string | InlinePlugin)[];
  /** Окружение процесса ядра поверх PATH и HOME: проверка, что секреты окружения плагин не передаёт программам. */
  readonly env?: Record<string, string>;
  /** Приложение отвечает на `ctx.views.reveal` отказом: так выглядит просьба, которую окно не приняло. */
  readonly revealFails?: boolean;
}

export interface Rig extends AsyncDisposable {
  readonly kernel: TestKernel;
  readonly box: Toolbox;
  readonly config: MemoryStore;
  readonly state: MemoryStore;
  readonly logs: string[];
  /** Что ядро передало окну и виду, в порядке событий: `reveal:<плагин>/<вид>` (`ctx.views.reveal`) и `message:<плагин>/<вид>` (`ctx.views.channel(...).post`). */
  readonly shown: string[];
  /** Журнал ядра без отказов и сбоев (иначе падает). */
  clean(): void;
  run(command: string, ...args: unknown[]): Promise<unknown>;
  own(command: string, ...args: unknown[]): Promise<unknown>;
  /** Сохраняет проекты через `projects.save` (так же, как это делает форма свойств): секция `trackers` у проекта идёт в `settings`. */
  save(projects: readonly ProjectSpec[], select?: string | null): Promise<unknown>;
  status(): Promise<TrackersStatusReply>;
  stats(): Promise<{ limit: number; running: number; queued: number; peak: number }>;
}

export interface TrackersStatusReply {
  github: { state: string; user?: string; message?: string };
  gitlab: { state: string; hosts?: { host: string; auth: { state: string; user?: string; message?: string } }[]; message?: string };
}

export async function rig(options: RigOptions = {}): Promise<Rig> {
  const box = toolbox(options.tools ?? { gh: true, glab: true });
  const config = memoryStore(
    options.saved
      ? {
          workspace: {
            projects: { $version: 1, items: options.saved.map((p) => ({ id: p.id, name: p.name ?? p.id, description: '', repos: [...p.repos] })) },
            trackers: { $version: 1, byProject: Object.fromEntries(options.saved.flatMap((p) => (p.trackers && (p.trackers.github || p.trackers.gitlab) ? [[p.id, p.trackers]] : []))) },
          },
        }
      : {},
  );
  const state = memoryStore();
  const logs: string[] = [];
  const shown: string[] = [];
  const kernel = await startKernel({
    config: config.store,
    state: state.store,
    plugins: [PLUGIN_DIR, PROJECTS_DIR, GIT_DIR, ...(options.extra ?? [])],
    os: { env: { PATH: [...(options.pathFirst === undefined ? [] : [options.pathFirst]), box.env.PATH ?? ''].join(path.delimiter), HOME: box.root, ...options.env }, ...options.os },
    // Настоящие `sessions` и агент, если тест их берёт, - тоже плагины поставки: им открыты члены `bundledOnly`.
    load: { bundled: ['trackers', 'projects', 'git', 'sessions', 'agent-claude-code'], onLog: (pluginId, message) => void (pluginId === 'trackers' && logs.push(message)),
      onViewReveal: (pluginId, view) => {
        if (options.revealFails) throw new Error('окно закрыто');
        shown.push(`reveal:${pluginId}/${view}`);
      },
      onViewMessage: (pluginId, view) => void shown.push(`message:${pluginId}/${view}`),
    },
  });
  const run = (command: string, ...args: unknown[]): Promise<unknown> => kernel.run(command, ...args);
  const own = (command: string, ...args: unknown[]): Promise<unknown> => kernel.runOwn('trackers', command, ...args);
  try {
    for (const id of ['trackers', 'projects', 'git']) await kernel.waitForJournal({ kind: 'activated', pluginId: id });
  } catch (error) {
    throw new Error(`${String(error)}\n${JSON.stringify(kernel.journal.filter((e) => e.kind !== 'activated'))}`);
  }
  const save = (projects: readonly ProjectSpec[], select: string | null = projects[0]?.id ?? null): Promise<unknown> =>
    run('projects.save', {
      projects: projects.map((p) => ({ id: p.id, name: p.name ?? p.id, description: '', repos: [...p.repos] })),
      lastProjectId: select,
      settings: Object.fromEntries(projects.flatMap((p) => (p.trackers ? [[p.id, { trackers: p.trackers }]] : []))),
    });
  if (options.projects) await save(options.projects, options.select ?? options.projects[0]?.id ?? null);
  return {
    kernel,
    box,
    config,
    state,
    logs,
    shown,
    clean() {
      // `projects` при сохранении пробует realpath ещё не выбранного каталога: отказ шлюза записан в журнал, к трекерам он не относится.
      const bad = kernel.journal.filter((e) => !(e.pluginId === 'projects' && e.kind === 'denied') && (e.kind === 'failed' || e.kind === 'invalid' || e.kind === 'rejected' || e.kind === 'denied'));
      assert.deepEqual(bad, []);
    },
    run,
    own,
    save,
    status: () => own('trackers.status') as Promise<TrackersStatusReply>,
    stats: () => own('trackers.stats') as Promise<{ limit: number; running: number; queued: number; peak: number }>,
    [Symbol.asyncDispose]: async () => {
      await kernel[Symbol.asyncDispose]();
      box[Symbol.dispose]();
    },
  };
}

/** Строки журнала вызовов подставной программы. */
export const calls = (box: Toolbox, name: 'gh' | 'glab'): string[] => box.log(name);

/** Файл рядом с набором (для скриптов-обёрток тестов). */
export function scratch(): { dir: string; file(name: string, text: string, mode?: number): string; read(name: string): string } & Disposable {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'cyborg-trackers-')));
  return {
    dir,
    file(name, text, mode = 0o644) {
      const full = path.join(dir, name);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, text, { mode });
      return full;
    },
    read: (name) => readFileSync(path.join(dir, name), 'utf8'),
    [Symbol.dispose]: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/**
 * Каталог для PATH, где есть только названные программы (ссылки на настоящие): так «gh не установлен» не зависит от машины.
 * На раннере Linux `gh` лежит в /usr/bin, а у разработчика `glab` может стоять в любом каталоге, поэтому каталоги системы в PATH целиком не берём.
 */
export function onlyTools(dir: string, names: readonly string[]): string {
  const bin = path.join(dir, 'only-bin');
  mkdirSync(bin, { recursive: true });
  for (const name of names) {
    const found = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim();
    if (found !== '' && path.isAbsolute(found)) symlinkSync(found, path.join(bin, name));
  }
  return bin;
}
