// Ядро на тест-ките с настоящими `claude-extensions` и `projects`; `claude` - подставной из fixtures за обёрткой, которая пишет каталог и аргументы каждого запуска
// и, как Claude Code, при `plugin install|uninstall --scope ...` пишет файл настроек своей области. Оболочка входа - подставная. Домашний каталог - копия fixtures/claude-home.

import assert from 'node:assert/strict';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { UiContext } from '@cyborg-harness/contracts';
import { memoryStore, startKernel, type InlinePlugin, type StartKernelOptions, type TestKernel } from '@cyborg-harness/testing';
import { claudeHome, MARKET, toolbox } from '@cyborg-plugins/fixtures';
import type { OpenData } from '../protocol.ts';

export const PLUGIN_DIR = path.resolve(import.meta.dirname, '..');
const PLUGINS = path.resolve(PLUGIN_DIR, '..', '..');
const PROJECTS_DIR = path.join(PLUGINS, 'code', 'projects');

export interface Call {
  readonly cwd: string;
  readonly args: string;
}

export interface RigOptions {
  readonly os?: Partial<StartKernelOptions['os'] & object>;
  readonly extra?: readonly InlinePlugin[];
  /** Хосты своих хабов, разрешённые человеком (слой пользователя `config`). */
  readonly hubHosts?: readonly string[];
  /** Проект не заведён и не выбран. */
  readonly noProject?: boolean;
}

export interface Rig extends AsyncDisposable {
  readonly kernel: TestKernel;
  readonly home: string;
  /** Репозиторий выбранного проекта. */
  readonly repo: string;
  /** Все запуски claude по порядку. */
  calls(): Call[];
  /** Команда своего плагина, как её зовёт вид. */
  run(command: string, ...args: unknown[]): Promise<unknown>;
  /** Файл настроек области репозитория или пользователя, если его записал claude. */
  settings(scope: 'user' | 'project' | 'local'): string | null;
}

const WRAPPER = (log: string, real: string): string => `#!/bin/sh
printf '%s\\t%s\\n' "$PWD" "$*" >> '${log}'
if [ "$1" = plugin ] && { [ "$2" = install ] || [ "$2" = uninstall ]; }; then
  case "$5" in
    user) file="$HOME/.claude/settings.json";;
    project) file="$PWD/.claude/settings.json";;
    local) file="$PWD/.claude/settings.local.json";;
  esac
  mkdir -p "$(dirname "$file")"; printf '{"enabledPlugins":{"%s":true}}\\n' "$3" > "$file"
fi
exec '${real}' "$@"
`;

export async function rig(options: RigOptions = {}): Promise<Rig> {
  const claude = claudeHome();
  const home = realpathSync(claude.dir);
  // `claude-home` фикстур - это содержимое ~/.claude и файл ~/.claude.json: раскладываем по местам.
  mkdirSync(path.join(home, '.claude'), { recursive: true });
  cpSync(path.join(home, 'skills'), path.join(home, '.claude', 'skills'), { recursive: true });
  // Клон магазина лежит там, где его держит Claude Code.
  const market = path.join(home, '.claude', 'plugins', 'marketplaces', 'smoke-market');
  cpSync(MARKET, market, { recursive: true });
  const box = toolbox({ env: { FAKE_MARKET: market } });
  const aux = mkdtempSync(path.join(tmpdir(), 'cyborg-ext-aux-'));
  const log = path.join(aux, 'claude.log');
  writeFileSync(log, '');
  mkdirSync(path.join(aux, 'bin'));
  writeFileSync(path.join(aux, 'bin', 'claude'), WRAPPER(log, path.join(box.bin, 'claude')));
  chmodSync(path.join(aux, 'bin', 'claude'), 0o755);
  const repo = realpathSync(mkdtempSync(path.join(tmpdir(), 'cyborg-ext-repo-')));
  writeFileSync(path.join(repo, '.mcp.json'), JSON.stringify({ mcpServers: { shared: { command: '/bin/srv', args: ['SECRET'] } } }));

  const kernel = await startKernel({
    config: memoryStore(options.hubHosts ? { user: { 'claude-extensions': { $version: 1, hubHosts: [...options.hubHosts] } } } : {}).store,
    state: memoryStore().store,
    plugins: [PLUGIN_DIR, PROJECTS_DIR, ...(options.extra ?? [])],
    os: { home, env: { PATH: [path.join(aux, 'bin'), box.bin, process.env.PATH ?? ''].join(path.delimiter), HOME: home, SHELL: path.join(box.bin, 'shell') }, ...options.os },
    load: { bundled: ['claude-extensions', 'projects', ...(options.extra ?? []).map((p) => (p.manifest as { id: string }).id)] },
  });
  await kernel.waitForJournal({ kind: 'activated', pluginId: 'claude-extensions' });
  await kernel.waitForJournal({ kind: 'activated', pluginId: 'projects' });
  if (!options.noProject) await kernel.run('projects.save', { projects: [{ id: 'p1', name: 'Проект', description: '', repos: [repo] }], lastProjectId: 'p1' });
  await kernel.refreshMenus();

  return {
    kernel,
    home,
    repo,
    calls: () =>
      readFileSync(log, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const tab = line.indexOf('\t');
          return { cwd: line.slice(0, tab), args: line.slice(tab + 1) };
        }),
    run: (command, ...args) => kernel.runOwn('claude-extensions', command, ...args),
    settings(scope) {
      const file = scope === 'user' ? path.join(home, '.claude', 'settings.json') : path.join(repo, '.claude', scope === 'project' ? 'settings.json' : 'settings.local.json');
      return existsSync(file) ? readFileSync(file, 'utf8') : null;
    },
    async [Symbol.asyncDispose]() {
      await kernel[Symbol.asyncDispose]();
      box[Symbol.dispose]();
      claude[Symbol.dispose]();
      rmSync(aux, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    },
  };
}

export interface Opened {
  readonly done: Promise<unknown>;
  readonly data: OpenData;
  readonly ctx: UiContext;
  readonly commands: { name: string; args: unknown[] }[];
  readonly saved: unknown[];
  readonly heights: number[];
  readonly widths: (number | undefined)[];
}

/** Открывает окно пунктом меню и собирает `UiContext` вида поверх настоящего ядра. */
export async function openWindow(t: Rig, item: string, state: unknown = undefined): Promise<Opened> {
  const done = t.kernel.runMenuItem('claude-extensions', item);
  const end = Date.now() + 8000;
  while (!t.kernel.window.modal) {
    assert.ok(Date.now() < end, 'окно не открылось');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const data = t.kernel.modalFor('claude-extensions', 'extensions')?.data as OpenData;
  const commands: Opened['commands'] = [];
  const saved: unknown[] = [];
  const heights: number[] = [];
  const widths: (number | undefined)[] = [];
  const ctx = {
    pluginId: 'claude-extensions',
    view: 'extensions',
    commands: {
      run: (command: string, ...args: unknown[]) => {
        commands.push({ name: command, args });
        return t.run(command, ...args);
      },
    },
    state: { value: state, set: async (value: unknown) => void saved.push(value) },
    modal: {
      data,
      resize: async (size: { height: number; width?: number }) => void (heights.push(size.height), widths.push(size.width)),
      close: async () => void t.kernel.closeModal('claude-extensions', 'extensions', undefined),
    },
  } as unknown as UiContext;
  return { done, data, ctx, commands, saved, heights, widths };
}
