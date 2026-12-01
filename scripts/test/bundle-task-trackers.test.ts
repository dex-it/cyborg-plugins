// Дымовой тест поставки бандла task-trackers (B-03): настоящие плагины репозитория -> настоящая сборка бандла (cyborg-plugin delivery) ->
// ядро на настоящих процессах-хостах поднимает поставку, каждый из десяти плагинов (с code-workspace) получает `activated`, а виды трекеров отвечают:
// задачи, MR и PR, «Статус» (карточка и индикатор), Jira, вход gh и glab. Подставные только программы `gh`, `glab`, `jira`, терминал и репозиторий-фикстура с remote
// (`fakePty`, память секретов): живых трекеров, сети, живого claude и Electron здесь нет. Нужен `npm run harness:link`; без него тест пропускается.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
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
  runOwn(pluginId: string, command: string, ...args: unknown[]): Promise<unknown>;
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

const OWN = ['trackers'];
const BASE = ['projects', 'agent-claude-code', 'sessions', 'session-isolation', 'session-notifications', 'files', 'viewer', 'git', 'search'];
const MEMBERS = [...BASE, ...OWN];
const REMOTE = 'git@github.com:acme/demo.git';

interface TrackersView {
  readonly module: string;
  readonly area?: string;
}
interface CardState {
  indicator: { visible: boolean; level: string; count: number };
  card: { project: string; loading: boolean; pending: boolean; sections: { title: string }[] };
}

describe('бандл task-trackers: состав и полнота', () => {
  const { catalog, bundles } = checkRepo(REPO_ROOT);
  const bundle = bundles.bundles.find((b) => b.id === 'task-trackers');

  it('бандл есть, версия 1.0.0, расширяет code-workspace, свой плагин - trackers', () => {
    assert.ok(bundle, 'нет bundles/task-trackers.json');
    assert.equal(bundle.version, '1.0.0');
    assert.deepEqual(bundle.extends, ['code-workspace']);
    assert.deepEqual(bundle.plugins, OWN);
    const resolved: Problem[] = [];
    assert.deepEqual([...resolveBundle('task-trackers', bundles.bundles, resolved)].sort(), [...MEMBERS].sort());
    assert.deepEqual(resolved, []);
  });

  it('бандл и все плагины готовы, бандл не в planned.json, а запланированный ai-cyborg расширяет его', () => {
    const ready = new Set(catalog.plugins.map((p) => p.id));
    for (const id of MEMBERS) assert.ok(ready.has(id), `${id} не готов`);
    assert.ok(!bundles.planned.some((p) => p.id === 'task-trackers'));
    assert.deepEqual(bundles.planned.find((p) => p.id === 'ai-cyborg')?.extends, ['task-trackers']);
  });

  it('набор полон: у cyborg.projects и cyborg.git есть поставщики внутри бандла; без projects или git проверка падает', () => {
    const provides = (id: string): string[] => Object.keys(catalog.plugins.find((p) => p.id === id)?.manifest.provides ?? {});
    const inside = new Set(MEMBERS.flatMap(provides));
    for (const contract of ['cyborg.projects', 'cyborg.git', 'cyborg.sessions', 'cyborg.project-settings']) assert.ok(inside.has(contract), `нет поставщика ${contract}`);
    const whole: Problem[] = [];
    checkClosure('task-trackers', 'bundles/task-trackers.json', MEMBERS, catalog, whole);
    assert.deepEqual(whole, []);
    // trackers требует cyborg.projects и cyborg.git: без их поставщиков набор неполон.
    for (const missing of ['projects', 'git']) {
      const problems: Problem[] = [];
      checkClosure('task-trackers', 'bundles/task-trackers.json', MEMBERS.filter((id) => id !== missing), catalog, problems);
      assert.ok(problems.length > 0, `без ${missing} проверка должна падать`);
    }
  });
});

describe('бандл task-trackers: сборка и поставка на настоящем ядре', { skip }, () => {
  it('собирается с архивом, ядро поднимает все десять плагинов, виды трекеров отвечают на подставных gh, glab и jira', { timeout: 240_000 }, async () => {
    using box = toolbox({ gh: { items: 4 }, glab: { items: 2 } });
    using repo = fixtureRepo({ files: { 'README.md': '# Фикстура\n' }, remote: REMOTE });
    const dir0 = realpathSync(repo.dir);
    const out = mkdtempSync(path.join(tmpdir(), 'task-trackers-'));
    try {
      const built = buildBundle(REPO_ROOT, 'task-trackers', { out, pack: true });
      assert.deepEqual(built.problems, []);
      assert.ok(built.result?.archive && existsSync(built.result.archive), 'нет архива');
      const dir = path.join(out, 'task-trackers');
      const info = JSON.parse(readFileSync(path.join(dir, 'bundle.json'), 'utf8')) as { version: string; enabled: string[] };
      assert.equal(info.version, '1.0.0');
      assert.deepEqual([...info.enabled].sort(), [...MEMBERS].sort());
      const config = JSON.parse(readFileSync(path.join(dir, 'config.json'), 'utf8')) as { plugins: { enabled: string[] } };
      assert.deepEqual(config.plugins.enabled, info.enabled);

      const root = path.join(dir, 'delivery');
      const { readDelivery, verifyDelivery } = delivery as Delivery;
      assert.deepEqual(await verifyDelivery(root, await readDelivery(root)), []);

      // Виды трекеров лежат в поставке: у каждого объявленного вида есть собранный модуль.
      const trackers = JSON.parse(readFileSync(path.join(root, 'trackers', 'manifest.json'), 'utf8')) as { ui?: { views?: Record<string, TrackersView> } };
      const views = Object.entries(trackers.ui?.views ?? {});
      assert.deepEqual(views.map(([id]) => id).sort(), ['mrs', 'status', 'status-card', 'tasks']);
      for (const [id, view] of views) assert.ok(existsSync(path.join(root, 'trackers', view.module)), `в поставке нет модуля вида ${id}: ${view.module}`);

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

        // Проект с репозиторием, у которого remote на GitHub: источники GitHub и Jira (проект SMK) включены.
        await kernel.run('projects.save', {
          projects: [{ id: 'p1', name: 'Smoke', description: '', repos: [dir0] }],
          lastProjectId: 'p1',
          settings: { p1: { trackers: { github: true, gitlab: false, jira: true, jiraProjects: ['SMK'] } } },
        });
        const own = (command: string, ...args: unknown[]): Promise<unknown> => kernel.runOwn('trackers', command, ...args);

        // Вход: gh вошёл под подставным пользователем, подставной glab и jira тоже отвечают.
        const status = (await own('trackers.status')) as { github: { state: string; user?: string }; gitlab: { state: string } };
        assert.equal(status.github.state, 'logged-in', JSON.stringify(status));
        assert.equal(status.gitlab.state, 'hosts', JSON.stringify(status));
        assert.equal(status.github.user, 'fake-user');
        const jira = (await own('trackers.jira.status')) as { state: string };
        assert.equal(jira.state, 'ready', JSON.stringify(jira));

        // Вид «Задачи»: открытые задачи GitHub по remote репозитория через подставной gh.
        const tasks = (await own('trackers.tasks.list', 'p1', false, [], false)) as { tasks: { key: string; title: string }[]; sources: { kind: string; path: string; error?: string }[]; error?: string };
        assert.deepEqual(tasks.sources.map((s) => `${s.kind}:${s.path}`), ['github:acme/demo'], JSON.stringify(tasks));
        assert.ok(tasks.tasks.length > 0 && !tasks.error, JSON.stringify(tasks));

        // Вид «MR и PR»: список открытых PR с GitHub через подставной gh.
        const mrs = (await kernel.run('trackers.mrs.list', 'p1', 'all', [], false)) as { mrs: { title: string; kind: string }[]; sources: { kind: string; path: string }[] };
        assert.deepEqual(mrs.sources.map((s) => `${s.kind}:${s.path}`), ['github:acme/demo']);
        assert.ok(mrs.mrs.length > 0 && mrs.mrs.every((m) => m.kind === 'github'), JSON.stringify(mrs));

        // Jira: задачи на мне по проекту SMK.
        const issues = (await own('trackers.jira.list', 'p1', false)) as { issues: { key: string }[] };
        assert.ok(issues.issues.some((i) => i.key.startsWith('SMK-')), JSON.stringify(issues));

        // «Статус»: кнопка и карточка читают общую выборку - в карточке Jira и MR проекта.
        let card: CardState | undefined;
        for (let i = 0; i < 400 && !card; i++) {
          const s = (await own('trackers.status.card')) as CardState;
          if (!s.card.loading && !s.card.pending && s.card.sections.length > 0) card = s;
          else await new Promise((r) => setTimeout(r, 25));
        }
        assert.ok(card, 'карточка «Статус» не загрузилась');
        assert.equal(card.indicator.visible, true);
        assert.equal(card.card.project, 'Smoke');
        const titles = card.card.sections.map((s) => s.title).join(' | ');
        assert.match(titles, /Jira/);
        assert.match(titles, /Мои MR\/PR/);
        assert.match(titles, /ждут моего ревью/i);

        // Чтения не прошли мимо подставных программ и не вызвали живых: все вызовы - в журналах набора.
        assert.ok(box.log('gh').length > 0 && box.log('jira').length > 0);
        assert.deepEqual(kernel.journal.filter((e) => e.kind === 'failed' || e.kind === 'rejected').map((e) => `${e.kind}:${e.pluginId}`), []);
      } finally {
        await kernel.unload();
      }
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});
