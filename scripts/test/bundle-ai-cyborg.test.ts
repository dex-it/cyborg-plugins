// Дымовой тест поставки бандла ai-cyborg (B-04): настоящие плагины репозитория -> настоящая сборка бандла (cyborg-plugin delivery) ->
// ядро на настоящих процессах-хостах поднимает всю поставку, каждый плагин получает `activated`, в журнале нет отказов, а там, где
// один контракт дают несколько плагинов (`consumes`), потребитель получает всех. Подставные только программы, терминал и репозиторий-фикстура
// (`fakePty`, память секретов): живых claude, трекеров, ssh и Electron здесь нет; окно приложения проверяет задача `window-smoke` в CI.
// Нужен `npm run harness:link`; без него тест пропускается.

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
  fakePty(): { procs: { args: string[]; options: { env?: Record<string, string | undefined> } }[] };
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

const OWN = ['remote-sessions', 'project-passport', 'next-actions', 'claude-extensions', 'command-buttons', 'managed-env'];
const BASE = ['projects', 'agent-claude-code', 'sessions', 'session-isolation', 'session-notifications', 'files', 'viewer', 'git', 'search', 'trackers'];
const MEMBERS = [...BASE, ...OWN];
// Записи, с которыми плагин не работает или работает не так, как заявлен; тот же список у дымовой проверки окна приложения.
const BAD_KINDS = new Set(['invalid', 'rejected', 'failed', 'not-found', 'skipped', 'switched-off', 'host-down', 'host-abandoned', 'integrity-failed', 'delivery-failed']);

describe('бандл ai-cyborg: состав, полнота и однозначность', () => {
  const { catalog, bundles } = checkRepo(REPO_ROOT);
  const bundle = bundles.bundles.find((b) => b.id === 'ai-cyborg');

  it('бандл есть, версия 1.0.0, расширяет task-trackers, всего шестнадцать плагинов', () => {
    assert.ok(bundle, 'нет bundles/ai-cyborg.json');
    assert.equal(bundle.version, '1.0.0');
    assert.deepEqual(bundle.extends, ['task-trackers']);
    assert.deepEqual([...bundle.plugins].sort(), [...OWN].sort());
    const resolved: Problem[] = [];
    const ids = resolveBundle('ai-cyborg', bundles.bundles, resolved);
    assert.deepEqual(resolved, []);
    assert.equal(ids.length, 16);
    assert.deepEqual([...ids].sort(), [...MEMBERS].sort());
  });

  it('все плагины готовы, бандл не в planned.json, плагинов стенда (agent-shell, pin-lock, trackers-http) в нём нет', () => {
    const ready = new Set(catalog.plugins.map((p) => p.id));
    for (const id of MEMBERS) assert.ok(ready.has(id), `${id} не готов`);
    assert.ok(!bundles.planned.some((p) => p.id === 'ai-cyborg'));
    for (const id of ['agent-shell', 'pin-lock', 'trackers-http']) assert.ok(!MEMBERS.includes(id), `${id} вне эпика (решение 2)`);
  });

  it('набор полон и однозначен; без поставщика любого обязательного контракта проверка падает', () => {
    const whole: Problem[] = [];
    checkClosure('ai-cyborg', 'bundles/ai-cyborg.json', MEMBERS, catalog, whole);
    assert.deepEqual(whole, []);
    for (const missing of ['projects', 'git', 'sessions']) {
      const problems: Problem[] = [];
      checkClosure('ai-cyborg', 'bundles/ai-cyborg.json', MEMBERS.filter((id) => id !== missing), catalog, problems);
      assert.ok(problems.length > 0, `без ${missing} проверка должна падать`);
    }
  });
});

describe('бандл ai-cyborg: сборка и поставка на настоящем ядре', { skip }, () => {
  it('собирается с архивом, ядро поднимает все шестнадцать плагинов без отказов, общие контракты собраны у всех поставщиков', { timeout: 240_000 }, async () => {
    using box = toolbox();
    using repo = fixtureRepo({ files: { 'README.md': '# Фикстура\n' } });
    const dir0 = realpathSync(repo.dir);
    const out = mkdtempSync(path.join(tmpdir(), 'ai-cyborg-bundle-'));
    try {
      const built = buildBundle(REPO_ROOT, 'ai-cyborg', { out, pack: true });
      assert.deepEqual(built.problems, []);
      assert.ok(built.result?.archive && existsSync(built.result.archive), 'нет архива');
      const dir = path.join(out, 'ai-cyborg');
      const info = JSON.parse(readFileSync(path.join(dir, 'bundle.json'), 'utf8')) as { version: string; enabled: string[] };
      assert.equal(info.version, '1.0.0');
      assert.deepEqual([...info.enabled].sort(), [...MEMBERS].sort());
      const config = JSON.parse(readFileSync(path.join(dir, 'config.json'), 'utf8')) as { plugins: { enabled: string[] } };
      assert.deepEqual(config.plugins.enabled, info.enabled);

      const root = path.join(dir, 'delivery');
      const { readDelivery, verifyDelivery } = delivery as Delivery;
      assert.deepEqual(await verifyDelivery(root, await readDelivery(root)), []);

      const manifests = MEMBERS.map((id) => JSON.parse(readFileSync(path.join(root, id, 'manifest.json'), 'utf8')) as { id: string });
      const sandbox = path.join(out, 'sandbox');
      mkdirSync(sandbox, { recursive: true });
      const { load: coreLoad, forkHosts, PLUGIN_API_VERSION, SectionStore } = core as Core;
      const kit = testing as Testing;
      const pty = kit.fakePty();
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
        os: { dataDir: path.join(sandbox, 'data'), tempDir: path.join(sandbox, 'temp'), home: sandbox, env: { PATH: box.env.PATH ?? '', HOME: sandbox }, pty, secrets: kit.memorySecrets() },
        watchdog: { interval: 200, timeout: 5000, strikes: 3 },
      });
      const refusals = (): string[] => kernel.journal.filter((e) => BAD_KINDS.has(e.kind) || e.kind === 'key-conflict').map((e) => JSON.stringify(e));
      try {
        assert.deepEqual(kernel.active.toSorted(), [...MEMBERS].sort(), JSON.stringify(kernel.journal.filter((e) => e.kind !== 'activated')));
        for (const id of MEMBERS) assert.ok(kernel.journal.some((e) => e.kind === 'activated' && e.pluginId === id), `нет activated для ${id}`);
        assert.deepEqual(refusals(), []);

        await kernel.run('projects.save', { projects: [{ id: 'p1', name: 'Фикстура', description: '', repos: [dir0] }], lastProjectId: 'p1' });

        // cyborg.agent: локальный claude и сессии на хостах - два поставщика, `sessions` видит обоих.
        const agents = (await kernel.run('sessions.agents')) as { pluginId: string }[];
        assert.deepEqual(agents.map((a) => a.pluginId).sort(), ['agent-claude-code', 'remote-sessions']);

        // cyborg.project-settings: «Свойства проекта» собирают секции трекеров и удалённых хостов.
        const form = (await kernel.run('projects.form', 'p1')) as { sections: unknown[] };
        const sections = JSON.stringify(form.sections);
        assert.match(sections, /Источники задач/);
        assert.match(sections, /Удалённые хосты/);

        // Сессия: cyborg.session-prompt (изоляция и подсказки шагов), cyborg.agent-tool (свои инструменты и next-actions) и cyborg.session-bar (кнопки).
        const { sessionId } = (await kernel.run('sessions.create', { cwd: dir0 })) as { sessionId: string };
        const proc = pty.procs.at(-1);
        assert.ok(proc, 'терминал не запускался');
        const prompt = proc.args[proc.args.indexOf('--append-system-prompt') + 1] ?? '';
        assert.match(prompt, /worktree/);
        assert.match(prompt, /suggest_actions/);

        const mcpFile = proc.args.find((a) => a.startsWith('--mcp-config='))?.slice('--mcp-config='.length);
        assert.ok(mcpFile, `нет --mcp-config: ${proc.args.join(' ')}`);
        const mcp = (JSON.parse(readFileSync(mcpFile, 'utf8')) as { mcpServers: Record<string, { url: string }> }).mcpServers;
        const [server] = Object.values(mcp);
        assert.ok(server);
        const answer = await fetch(server.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${proc.options.env?.CYBORG_MCP_TOKEN ?? ''}` },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        });
        assert.equal(answer.status, 200);
        const tools = ((await answer.json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
        assert.ok(tools.includes('suggest_actions'), `нет инструмента next-actions: ${tools.join(', ')}`);
        assert.equal(new Set(tools).size, tools.length, `имена инструментов повторяются: ${tools.join(', ')}`);

        const bar = (await kernel.run('sessions.bar', sessionId)) as { items: { source: string }[] };
        assert.ok(bar.items.some((i) => i.source === 'command-buttons'), `полоса кнопок: ${JSON.stringify(bar)}`);

        assert.deepEqual(refusals(), []);
      } finally {
        await kernel.unload();
      }
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});
