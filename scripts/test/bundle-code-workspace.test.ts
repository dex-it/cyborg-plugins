// Дымовой тест поставки бандла code-workspace (B-02): настоящие плагины репозитория -> настоящая сборка бандла (cyborg-plugin delivery) ->
// ядро на настоящих процессах-хостах поднимает поставку, и каждый из девяти плагинов (с agent-sessions) получает `activated`, дерево и просмотр отвечают на фикстурном репозитории. Подставные только программы, терминал и репозиторий-фикстура
// (`fakePty`, память секретов): живого claude и Electron здесь нет. Нужен `npm run harness:link`; без него тест пропускается.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, it } from 'node:test';
import { fixtureRepo, toolbox } from '@cyborg-plugins/fixtures';
import { buildBundle } from '../lib/build-bundle.ts';
import { checkClosure, resolveBundle } from '../lib/bundles.ts';
import { checkRepo } from '../lib/check-all.ts';
import { findCyborgPlugin } from '../lib/harness.ts';
import { REPO_ROOT } from '../lib/util.ts';
import type { Problem } from '../lib/util.ts';

const load = async <T>(spec: string): Promise<T | undefined> => import(spec).then((m: T) => m).catch(() => undefined);
interface Kernel {
  active: string[];
  journal: { kind: string; pluginId?: string }[];
  run(command: string, ...args: unknown[]): Promise<unknown>;
  unload(): Promise<void>;
}
interface Core {
  load(options: Record<string, unknown>): Promise<Kernel>;
  forkHosts(options?: Record<string, unknown>): unknown;
  PLUGIN_API_VERSION: string;
  SectionStore: { open(store: unknown, layers: string[]): Promise<unknown> };
}
interface Delivery {
  readDelivery(root: string): Promise<unknown>;
  verifyDelivery(root: string, manifest: unknown): Promise<string[]>;
}
interface Testing {
  fakePty(): unknown;
  memorySecrets(): unknown;
  memoryStore(): { store: unknown };
}

const core = await load<Core>('@cyborg-harness/core');
const delivery = await load<Delivery>('@cyborg-harness/core/delivery');
const testing = await load<Testing>('@cyborg-harness/testing');
const cli = ((): string | undefined => {
  try {
    return findCyborgPlugin();
  } catch {
    return undefined;
  }
})();
const skip = (!core || !delivery || !testing || !cli) && 'нет ядра: npm run harness:link';

const OWN = ['files', 'viewer', 'git', 'search'];
const BASE = ['projects', 'agent-claude-code', 'sessions', 'session-isolation', 'session-notifications'];
const MEMBERS = [...BASE, ...OWN];

/** Версии DOMPurify, вошедшие в собранный плагин: по заголовку лицензии и по присвоению `DOMPurify.version`. */
const purifierVersions = (dir: string): string[] => {
  const found = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && /\.m?js$/.test(e.name))
    .flatMap((e) => [...readFileSync(path.join(e.parentPath, e.name), 'utf8').matchAll(/(?:@license DOMPurify |DOMPurify\.version\s*=\s*["'])(\d+\.\d+\.\d+)/g)].map((m) => m[1] ?? ''));
  return [...new Set(found)];
};

describe('бандл code-workspace: состав и полнота', () => {
  const { catalog, bundles } = checkRepo(REPO_ROOT);
  const bundle = bundles.bundles.find((b) => b.id === 'code-workspace');

  it('бандл есть, версия 1.0.0, расширяет agent-sessions, свои плагины - files, viewer, git, search', () => {
    assert.ok(bundle, 'нет bundles/code-workspace.json');
    assert.equal(bundle.version, '1.0.0');
    assert.deepEqual(bundle.extends, ['agent-sessions']);
    assert.deepEqual([...bundle.plugins].sort(), [...OWN].sort());
    const resolved: Problem[] = [];
    assert.deepEqual([...resolveBundle('code-workspace', bundles.bundles, resolved)].sort(), [...MEMBERS].sort());
    assert.deepEqual(resolved, []);
  });

  it('бандл и все плагины готовы, бандл не в planned.json', () => {
    const ready = new Set(catalog.plugins.map((p) => p.id));
    for (const id of MEMBERS) assert.ok(ready.has(id), `${id} не готов`);
    assert.ok(!bundles.planned.some((p) => p.id === 'code-workspace'));
  });

  it('набор полон: у cyborg.git, cyborg.tree-decoration и cyborg.editor есть поставщики внутри бандла; без projects проверка падает', () => {
    const provides = (id: string): string[] => Object.keys(catalog.plugins.find((p) => p.id === id)?.manifest.provides ?? {});
    const inside = new Set(MEMBERS.flatMap(provides));
    for (const contract of ['cyborg.git', 'cyborg.tree-decoration', 'cyborg.editor', 'cyborg.projects']) assert.ok(inside.has(contract), `нет поставщика ${contract}`);
    const whole: Problem[] = [];
    checkClosure('code-workspace', 'bundles/code-workspace.json', MEMBERS, catalog, whole);
    assert.deepEqual(whole, []);
    // search требует cyborg.projects: без поставщика обязательного контракта набор неполон.
    const problems: Problem[] = [];
    checkClosure('code-workspace', 'bundles/code-workspace.json', MEMBERS.filter((id) => id !== 'projects'), catalog, problems);
    assert.ok(problems.length > 0, 'без projects проверка должна падать');
  });
});

describe('бандл code-workspace: сборка и поставка на настоящем ядре', { skip }, () => {
  it('собирается с архивом, ядро поднимает все девять плагинов, дерево с отметками git и просмотр отвечают на фикстурном репозитории', { timeout: 240_000 }, async () => {
    using box = toolbox();
    using repo = fixtureRepo({ files: { 'README.md': '# Фикстура\n', 'src/a.txt': 'строка a\n' }, dirty: true });
    const dir0 = realpathSync(repo.dir);
    const out = mkdtempSync(path.join(tmpdir(), 'code-workspace-'));
    try {
      const built = buildBundle(REPO_ROOT, 'code-workspace', { out, pack: true });
      assert.deepEqual(built.problems, []);
      assert.ok(built.result?.archive && existsSync(built.result.archive), 'нет архива');
      const dir = path.join(out, 'code-workspace');
      const info = JSON.parse(readFileSync(path.join(dir, 'bundle.json'), 'utf8')) as { version: string; enabled: string[] };
      assert.equal(info.version, '1.0.0');
      assert.deepEqual([...info.enabled].sort(), [...MEMBERS].sort());
      const config = JSON.parse(readFileSync(path.join(dir, 'config.json'), 'utf8')) as { plugins: { enabled: string[] } };
      assert.deepEqual(config.plugins.enabled, info.enabled);

      const root = path.join(dir, 'delivery');
      const { readDelivery, verifyDelivery } = delivery as Delivery;
      assert.deepEqual(await verifyDelivery(root, await readDelivery(root)), []);
      // Своя копия санитайзера monaco заменяется перед сборкой: в бандле viewer только версия из зависимостей репозитория.
      const purifier = JSON.parse(readFileSync(path.join(REPO_ROOT, 'node_modules/dompurify/package.json'), 'utf8')) as { version: string };
      assert.deepEqual(purifierVersions(path.join(root, 'viewer')), [purifier.version]);

      const manifests = MEMBERS.map((id) => JSON.parse(readFileSync(path.join(root, id, 'manifest.json'), 'utf8')) as { id: string });
      const sandbox = path.join(out, 'sandbox');
      mkdirSync(sandbox, { recursive: true });
      const { load: coreLoad, forkHosts, PLUGIN_API_VERSION, SectionStore } = core as Core;
      const kit = testing as Testing;
      const kernel = await coreLoad({
        apiVersion: PLUGIN_API_VERSION,
        enabled: config.plugins.enabled,
        manifests,
        schema: (manifest: { id: string }, file: string) => JSON.parse(readFileSync(path.join(root, manifest.id, file), 'utf8')) as unknown,
        config: await SectionStore.open(kit.memoryStore().store, ['user', 'workspace']),
        state: await SectionStore.open(kit.memoryStore().store, ['workspace']),
        entry: (m: { id: string }) => pathToFileURL(path.join(root, m.id, 'index.mjs')).href,
        spawnHost: forkHosts({ silent: true }),
        bundled: MEMBERS,
        reservedPrefixes: ['cyborg.'],
        os: { dataDir: path.join(sandbox, 'data'), tempDir: path.join(sandbox, 'temp'), home: sandbox, env: { PATH: box.env.PATH ?? '', HOME: sandbox }, pty: kit.fakePty(), secrets: kit.memorySecrets() },
        watchdog: { interval: 200, timeout: 5000, strikes: 3 },
      });
      try {
        assert.deepEqual(kernel.active.toSorted(), [...MEMBERS].sort(), JSON.stringify(kernel.journal.filter((e) => e.kind !== 'activated')));
        for (const id of MEMBERS) assert.ok(kernel.journal.some((e) => e.kind === 'activated' && e.pluginId === id), `нет activated для ${id}`);
        assert.deepEqual(kernel.journal.filter((e) => e.kind === 'rejected' || e.kind === 'failed').map((e) => `${e.kind}:${e.pluginId}`), []);

        // Дерево: проект с фикстурным репозиторием -> корень, ветка и отметки git у изменённого и нового файлов.
        await kernel.run('projects.save', { projects: [{ id: 'p1', name: 'Фикстура', description: '', repos: [dir0] }], lastProjectId: 'p1' });
        const view = (await kernel.run('files.view', '', true)) as { hint: string | null; roots: { path: string; branch: string | null; changes: number; nodes: Record<string, [string, string, string | null, boolean][]> }[] };
        assert.equal(view.hint, null);
        assert.equal(view.roots.length, 1);
        const [tree] = view.roots;
        assert.equal(tree?.path, dir0);
        assert.equal(tree?.branch, 'main');
        const marks = Object.fromEntries((tree?.nodes[dir0] ?? []).map((e) => [e[0], e[2]]));
        assert.equal(marks['README.md'], 'modified');
        assert.equal(marks['untracked.txt'], 'untracked');
        assert.equal(marks['src'], null);
        assert.ok((tree?.changes ?? 0) >= 2);

        // Просмотр: файл из дерева открывается во вкладке, текст читается.
        const file = path.join(dir0, 'src', 'a.txt');
        await kernel.run('files.open', file);
        const tabs = JSON.stringify(await kernel.run('viewer.tabs'));
        assert.ok(tabs.includes('a.txt'), `вкладки просмотра: ${tabs}`);
        assert.deepEqual(await kernel.run('viewer.read', file), { content: 'строка a\n' });
      } finally {
        await kernel.unload();
      }
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});
