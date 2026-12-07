// Сценарий S6 ai-cyborg «Старт сессии по задаче» на настоящем ядре: настоящие `trackers`, `projects`, `git`, `sessions`, `agent-claude-code` и `session-isolation`, подставный `gh` из `fixtures/`,
// терминал - `fakePty()` тест-кита (процессов claude нет: проверяются аргументы запуска). Эталон - test/parity/S06-start-by-task.json: список -> «Начать» -> одна вкладка, в аргументы claude
// попадают ссылка и команда gh, а не название и автор; метки сессии - в памяти sessions.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { PluginContext, Remote } from '@cyborg-harness/contracts';
import type { SessionsV12 } from '@cyborg-plugins/contracts';
import { memoryStore, startKernel, type InlinePlugin } from '@cyborg-harness/testing';
import { claudeHome, toolbox } from '@cyborg-plugins/fixtures';
import { claudeArgs } from '../../../sessions/sessions/test/kit.ts';
import { bindingKey } from '../binding.ts';
import { GIT_DIR, PLUGIN_DIR, PROJECTS_DIR, repo, until } from './kit.ts';

const PLUGINS = path.resolve(PLUGIN_DIR, '..', '..');
const SESSIONS_DIR = path.join(PLUGINS, 'sessions', 'sessions');
const AGENT_DIR = path.join(PLUGINS, 'agents', 'agent-claude-code');
const ISOLATION_DIR = path.join(PLUGINS, 'sessions', 'session-isolation');

interface Outcome {
  action: string;
  sessionId?: string;
  repo?: string;
  repos?: string[];
  reason?: string;
}

async function world(repos: { dir: string }[], ghItems = 3, extra: InlinePlugin[] = []) {
  const box = toolbox({ gh: { items: ghItems } });
  const claude = claudeHome();
  const data = mkdtempSync(path.join(tmpdir(), 'cyborg-trackers-data-'));
  let sessions: Remote<SessionsV12> | undefined;
  const probe: InlinePlugin = {
    manifest: { id: 'probe', version: '1.0.0', engines: { cyborg: '^1' }, requires: { 'cyborg.sessions': '^1' } },
    module: {
      activate(ctx: PluginContext) {
        sessions = ctx.contracts.get('cyborg.sessions', 1) as Remote<SessionsV12> | undefined;
        return undefined;
      },
    },
  };
  const kernel = await startKernel({
    config: memoryStore().store,
    state: memoryStore().store,
    plugins: [AGENT_DIR, ISOLATION_DIR, SESSIONS_DIR, PROJECTS_DIR, GIT_DIR, PLUGIN_DIR, probe, ...extra],
    os: { home: claude.dir, dataDir: data, env: { PATH: box.env.PATH ?? '', HOME: claude.dir, SHELL: path.join(box.bin, 'shell') } },
    load: { bundled: ['trackers', 'projects', 'git', 'sessions', 'agent-claude-code', 'session-isolation'] },
  });
  for (const id of ['trackers', 'projects', 'git', 'sessions', 'probe']) await kernel.waitForJournal({ kind: 'activated', pluginId: id });
  await kernel.run('projects.save', {
    projects: [{ id: 'p1', name: 'p1', description: '', repos: repos.map((r) => r.dir) }],
    lastProjectId: 'p1',
    settings: { p1: { trackers: { github: true, gitlab: false } } },
  });
  const own = (command: string, ...args: unknown[]): Promise<unknown> => kernel.runOwn('trackers', command, ...args);
  return {
    kernel,
    box,
    sessions: (): Remote<SessionsV12> => {
      assert.ok(sessions, 'cyborg.sessions не получен');
      return sessions;
    },
    own,
    async list(assigned = true) {
      return (await own('trackers.tasks.list', 'p1', assigned, [], false)) as { tasks: { key: string; number: number }[]; selection: number };
    },
    start: (n: number, repoDir?: string) => own('trackers.tasks.start', 'p1', { kind: 'github', host: 'github.com', path: 'acme/demo', number: n }, ...(repoDir === undefined ? [] : [repoDir])) as Promise<Outcome>,
    bound: () => own('trackers.tasks.bound', 'p1') as Promise<string[]>,
    async [Symbol.asyncDispose]() {
      await kernel[Symbol.asyncDispose]();
      box[Symbol.dispose]();
      claude[Symbol.dispose]();
      rmSync(data, { recursive: true, force: true });
    },
  };
}

describe('S6: старт сессии по задаче', () => {
  it('FR-12013: своя кнопка запуска у задачи - сессия со своим первым сообщением и меткой задачи', async () => {
    using r = repo({ remote: 'git@github.com:acme/demo.git' });
    const launch: InlinePlugin = {
      manifest: { id: 'own-launch', version: '1.0.0', engines: { cyborg: '^1' }, provides: { 'cyborg.launch-buttons': '1.0' } },
      module: {
        activate: (c: PluginContext) =>
          void c.contracts.provide('cyborg.launch-buttons', '1.0', {
            state: async () => ({ buttons: { mr: [], task: [{ label: 'Объясни', title: '' }], jira: [] }, hints: {} }),
            template: async () => 'Объясни {task_url} ({status_command})',
            onChange: () => ({ dispose: () => undefined }),
          }),
      },
    };
    await using w = await world([r], 3, [launch]);
    await w.list(true);
    const out = (await w.own('trackers.tasks.start', 'p1', { kind: 'github', host: 'github.com', path: 'acme/demo', number: 3, button: 'Объясни' })) as Outcome;
    assert.equal(out.action, 'created');
    const proc = w.kernel.pty.procs[0];
    assert.ok(proc);
    assert.ok(claudeArgs(proc).includes('Объясни https://github.com/acme/demo/issues/3 (gh issue edit)'), claudeArgs(proc).join('\n'));
    assert.equal((await w.sessions().labels(out.sessionId ?? ''))?.task?.url, 'https://github.com/acme/demo/issues/3');
  });

  it('список -> «Начать»: одна сессия в репозитории задачи, claude получает ссылку и команду gh без названия и автора; метки сессии - заголовок, статус и ссылка', async () => {
    using r = repo({ remote: 'git@github.com:acme/demo.git' });
    await using w = await world([r]);
    const listed = await w.list(true);
    assert.deepEqual(listed.tasks.map((t) => t.number), [1, 2, 3]);
    const out = await w.start(3);
    assert.deepEqual([out.action, out.repo], ['created', r.dir]);
    assert.equal(w.kernel.pty.procs.length, 1, 'одна вкладка');
    const proc = w.kernel.pty.procs[0];
    assert.ok(proc);
    const args = claudeArgs(proc).join('\n');
    assert.ok(args.includes('Ознакомься с задачей https://github.com/acme/demo/issues/3. Когда приступишь к работе, смени её статус в трекере (gh issue edit), чтобы было видно, что задача в работе.'), args);
    assert.ok(!args.includes('Задача 3') && !args.includes('fake-user'), 'название и автор в аргументы не попали');
    assert.equal(proc.options.cwd, r.dir);
    const labels = await w.sessions().labels(out.sessionId ?? '');
    assert.deepEqual(labels?.task, { key: bindingKey('p1', 'github:github.com/acme/demo#3'), title: '#3 Задача 3', status: 'открыта', url: 'https://github.com/acme/demo/issues/3' });
    assert.deepEqual(await w.bound(), ['github:github.com/acme/demo#3']);
  });

  it('FR-1013: повторное «Начать» переключает на открытую сессию и вторую не запускает; после выхода сессии кнопка снова создаёт', async () => {
    using r = repo({ remote: 'git@github.com:acme/demo.git' });
    await using w = await world([r]);
    await w.list();
    const first = await w.start(2);
    assert.equal(first.action, 'created');
    const again = await w.start(2);
    assert.deepEqual([again.action, again.sessionId], ['switch', first.sessionId]);
    assert.equal(w.kernel.pty.procs.length, 1);
    w.kernel.pty.procs[0]?.exit(0);
    await until('привязка снята выходом', async () => (await w.bound()).length === 0);
    assert.equal((await w.start(2)).action, 'created');
    assert.equal(w.kernel.pty.procs.length, 2);
  });

  it('FR-1011: два репозитория проекта, remote у одного - сессия в нём, второй репозиторий в --add-dir; задача не из списка - отказ, процесса нет', async () => {
    using a = repo({ remote: 'git@github.com:acme/demo.git' });
    using b = repo({ remote: 'git@github.com:acme/other.git' });
    await using w = await world([a, b]);
    await assert.rejects(() => w.start(1), /не было в списках/);
    await w.list();
    const out = await w.start(1);
    assert.deepEqual([out.action, out.repo], ['created', a.dir]);
    const proc = w.kernel.pty.procs[0];
    assert.ok(proc);
    assert.ok(proc.args.includes('--add-dir') && proc.args.includes(b.dir), proc.args.join(' '));
  });

  it('FR-1014: задача сессии вышла из списка и закрыта - её статус и название берутся одиночным запросом и попадают в заголовок вкладки', async () => {
    using r = repo({ remote: 'git@github.com:acme/demo.git' });
    await using w = await world([r], 3);
    await w.list();
    const out = await w.start(3);
    // gh теперь отдаёт в списке одну открытую задачу #1, а задачу #3 - закрытой, под новым названием.
    const issue = (n: number, state: string, title: string): string =>
      `{"number":${n},"title":"${title}","state":"${state}","html_url":"u","created_at":"2026-10-01T10:00:00Z","updated_at":"2026-10-25T10:00:00Z","user":"u","assignees":[],"labels":[]}`;
    writeFileSync(
      path.join(w.box.bin, 'gh'),
      `#!/bin/sh\nfor arg in "$@"; do last=$arg; done\ncase "$last" in\n  .login) echo fake-user;;\n  repos/*/issues\\?*) echo '${issue(1, 'open', 'Первая')}';;\n  repos/*/issues/3) echo '${issue(3, 'closed', 'Новое название')}';;\n  *) exit 1;;\nesac\n`,
      { mode: 0o755 },
    );
    const res = (await w.own('trackers.tasks.list', 'p1', false, [], false)) as { tasks: { number: number }[]; tracked: { number: number; state: string }[] };
    assert.deepEqual(res.tasks.map((t) => t.number), [1]);
    assert.deepEqual(res.tracked.map((t) => [t.number, t.state]), [[3, 'closed']], 'tracked взят из адреса метки сессии');
    await until('заголовок вкладки обновлён', async () => (await w.sessions().labels(out.sessionId ?? ''))?.task?.status === 'закрыта');
    assert.deepEqual((await w.sessions().labels(out.sessionId ?? ''))?.task, {
      key: bindingKey('p1', 'github:github.com/acme/demo#3'),
      title: '#3 Новое название',
      status: 'закрыта',
      url: 'https://github.com/acme/demo/issues/3',
    });
  });
});
