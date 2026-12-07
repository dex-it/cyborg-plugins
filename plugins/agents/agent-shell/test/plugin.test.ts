import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { Agent, PluginContext } from '@cyborg-harness/contracts';
import { checkPlugin } from '@cyborg-harness/core/plugin-check';
import { agentContractSuite, memoryStore, sandbox, startKernel, type InlinePlugin } from '@cyborg-harness/testing';

const home = path.resolve(import.meta.dirname, '..');
const PLUGINS = path.resolve(home, '..', '..');
const PROJECTS = path.join(PLUGINS, 'code', 'projects');
const SESSIONS = path.join(PLUGINS, 'sessions', 'sessions');

agentContractSuite(home);

/** Потребитель теста: берёт контракт поставщика, как это сделал бы `sessions`. */
function probe(seen: { ctx?: PluginContext }): InlinePlugin {
  return {
    manifest: { id: 'probe', version: '1.0.0', engines: { cyborg: '^1' }, consumes: { 'cyborg.agent': '^1' } },
    module: { activate: (ctx) => void (seen.ctx = ctx) },
  };
}

describe('плагин agent-shell', () => {
  it('проверка состава без замечаний; из прав - только описание запуска оболочки входа', async () => {
    const report = await checkPlugin(home, { ignore: ['dist'] });
    assert.deepEqual(report.problems, []);
    const manifest = JSON.parse(readFileSync(path.join(home, 'manifest.json'), 'utf8')) as { permissions: unknown };
    assert.deepEqual(manifest.permissions, { launch: [{ program: '$SHELL', args: ['-i', '-l'] }] });
  });

  it('факты, запуск и выход: без событий, истории и продолжения; поручение отвергается, а не теряется', async () => {
    const seen: { ctx?: PluginContext } = {};
    await using kernel = await startKernel({ plugins: [home, probe(seen)] });
    await kernel.waitForJournal({ kind: 'activated', pluginId: 'probe' });
    const agent = seen.ctx?.contracts.all('cyborg.agent', 1)[0]?.impl as Agent | undefined;
    assert.ok(agent);
    assert.deepEqual(await agent.facts(), { id: 'shell', title: 'Оболочка', found: true, capabilities: { resume: false, history: false, events: false } });
    assert.deepEqual(await agent.launch({ sessionId: 'a', cwd: '/w', extraDirs: ['/x'], promptFragments: ['изоляция'] }), { program: '$SHELL', args: ['-i', '-l'], cwd: '/w', env: {} });
    await assert.rejects(async () => agent.launch({ sessionId: 'a', cwd: '/w', prompt: 'удали всё' }), /не принимает поручение/);
    assert.deepEqual(await agent.ended('a', { code: 127 }), { kind: 'notFound', message: 'оболочка вышла с кодом 127: программа не найдена' });
    assert.equal(await agent.ended('a', { code: 1 }), null);
    assert.deepEqual(await agent.history('/w'), []);
  });

  it('на настоящих projects и sessions: сессия открывается в оболочке входа без токенов и фрагментов, право pty потребителя пускает запуск', async () => {
    await using box = await sandbox('agent-shell-');
    const repo = box.path('repo');
    await mkdir(repo, { recursive: true });
    const config = memoryStore({ user: { projects: { $version: 1, items: [{ id: 'p1', name: 'Проект', description: '', repos: [repo] }] } } });
    const dataDir = box.path('data');
    await using kernel = await startKernel({
      plugins: [PROJECTS, SESSIONS, home],
      config: config.store,
      state: memoryStore().store,
      load: { reservedPrefixes: ['cyborg.'], bundled: ['projects', 'sessions', 'agent-shell'] },
      os: { dataDir, home: box.root, env: { PATH: '/usr/bin:/bin', HOME: box.root, SHELL: '/bin/bash' } },
    });
    await kernel.waitForJournal({ kind: 'activated', pluginId: 'sessions' });
    await kernel.waitForJournal({ kind: 'activated', pluginId: 'agent-shell' });
    const opened = (await kernel.run('sessions.create', { cwd: repo, agent: 'agent-shell' })) as { title: string };
    assert.match(opened.title, /^Оболочка \d+$/);
    const proc = kernel.pty.procs.at(-1);
    assert.ok(proc);
    assert.deepEqual([proc.file, proc.args, proc.options.cwd], ['/bin/bash', ['-i', '-l'], repo]);
    assert.deepEqual(Object.keys(proc.options.env).filter((k) => k.startsWith('CYBORG_')), []);
    await assert.rejects(kernel.run('sessions.create', { cwd: repo, agent: 'agent-shell', prompt: 'сделай' }), /не принимает поручение/);
    assert.equal(kernel.pty.procs.length, 1);
    assert.deepEqual(kernel.journal.filter((e) => e.kind === 'denied'), []);
  });

  // Аргументы запуска должны понимать настоящие оболочки: без -c они читают команды из ввода.
  for (const shell of ['/bin/sh', '/bin/bash', '/bin/zsh']) {
    it(`настоящая ${shell} принимает -i -l и исполняет набранное`, { skip: !existsSync(shell) && 'нет в системе' }, async () => {
      await using box = await sandbox('agent-shell-real-');
      const run = spawnSync(shell, ['-i', '-l'], { input: 'echo "out-$((40+2))"\nexit 0\n', cwd: box.root, env: { PATH: '/usr/bin:/bin', HOME: box.root }, encoding: 'utf8', timeout: 30_000 });
      assert.equal(run.status, 0, `${String(run.signal)} ${String(run.error)} ${run.stderr}`);
      assert.match(run.stdout, /out-42/);
    });
  }
});
