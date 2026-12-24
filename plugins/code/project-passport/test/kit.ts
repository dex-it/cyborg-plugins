// Фикстура тестов паспорта (ai-cyborg: `fixture` из test/passport.test.ts): настоящие git-репозитории, настоящее ядро с `projects` и `project-passport`.
// Чтение и запись идут через шлюз ядра; `fs` берётся у плагина-наблюдателя с теми же правами на репозитории проекта, что и у паспорта.

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { PluginContext } from '@cyborg-harness/contracts';
import { memoryStore, startKernel, type InlinePlugin, type TestKernel } from '@cyborg-harness/testing';
import type { PassportFs } from '../files.ts';
import type { PassportView } from '../model.ts';

export const HOME = path.resolve(import.meta.dirname, '..');
export const PROJECTS = path.resolve(HOME, '..', 'projects');

// docs/a.md есть в каждом репозитории фикстуры; путь - от каталога паспорта.
export const DOC = '[Док](../../docs/a.md)';

export interface Fixture extends AsyncDisposable {
  readonly base: string;
  readonly dirs: string[];
  readonly kernel: TestKernel;
  readonly fs: PassportFs;
  view(): Promise<PassportView>;
  act(action: Record<string, unknown>): Promise<PassportView>;
  passportDir(repo: string): string;
  put(repo: string, name: string, text: string): void;
  /** Что изменилось в репозитории по git. */
  porcelain(repo: string): string;
}

export interface FixtureOptions {
  readonly repos?: number;
  /** Плагин паспорта не ставится: так выглядит приложение без него. */
  readonly without?: boolean;
  readonly onModal?: () => void;
}

export async function fixture(options: FixtureOptions = {}): Promise<Fixture> {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'cyborg-passport-')));
  const dirs: string[] = [];
  for (let i = 0; i < (options.repos ?? 1); i++) {
    const dir = path.join(base, `repo${i}`);
    mkdirSync(path.join(dir, 'docs'), { recursive: true });
    writeFileSync(path.join(dir, 'docs', 'a.md'), 'one\ntwo\nthree\n');
    execFileSync('git', ['init', '-q', '-b', 'main', dir]);
    execFileSync('git', ['-C', dir, 'add', '.']);
    execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init']);
    dirs.push(dir);
  }
  let fs: PassportFs | undefined;
  // Права наблюдателя - права паспорта из его манифеста: служба в тестах читает тем же, чем читает плагин.
  const { permissions } = JSON.parse(readFileSync(path.join(HOME, 'manifest.json'), 'utf8')) as { permissions: Record<string, string[]> };
  const spy: InlinePlugin = {
    manifest: { id: 'spy', version: '1.0.0', engines: { cyborg: '^1' }, permissions },
    module: {
      activate(ctx: PluginContext) {
        fs = ctx.os.fs;
        return undefined;
      },
    },
  };
  // Корни из слоя пользователя ядро принимает без выбора в диалоге: так человек подтвердил их раньше.
  const config = memoryStore({ user: { projects: { $version: 1, items: [{ id: 'p', name: 'P', description: '', repos: dirs }] } } });
  const ids = ['projects', ...(options.without ? [] : ['project-passport'])];
  const kernel = await startKernel({
    plugins: [PROJECTS, ...(options.without ? [] : [HOME]), spy],
    config: config.store,
    state: memoryStore().store,
    load: { reservedPrefixes: ['cyborg.'], bundled: ids },
  });
  for (const id of [...ids, 'spy']) await kernel.waitForJournal({ kind: 'activated', pluginId: id });
  const passportDir = (repo: string): string => path.join(repo, '.cyborg', 'passport');
  return {
    base,
    dirs,
    kernel,
    fs: fs as unknown as PassportFs,
    view: async () => (await kernel.run('project-passport.view', 'p')) as PassportView,
    act: async (action) => (await kernel.run('project-passport.act', 'p', action)) as PassportView,
    passportDir,
    put(repo, name, text) {
      mkdirSync(passportDir(repo), { recursive: true });
      writeFileSync(path.join(passportDir(repo), name), text);
    },
    porcelain: (repo) => execFileSync('git', ['-C', repo, 'status', '--porcelain', '-uall'], { encoding: 'utf8' }),
    [Symbol.asyncDispose]: async () => {
      await kernel[Symbol.asyncDispose]();
      rmSync(base, { recursive: true, force: true });
    },
  };
}
