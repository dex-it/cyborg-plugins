// Главная часть действий дерева на настоящем ядре: набор без плагина кнопок и от поставщика `cyborg.tree-actions`, контекст строки без строки от окна
// (регресс ai-cyborg#131), доставка текста агенту, встроенные действия и границы «Удалить» (перенос `allowed-paths.test.ts`, `trashTarget`).

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { PluginContext } from '@cyborg-harness/contracts';
import type { TreeRowRequest } from '@cyborg-plugins/contracts';
import type { InlinePlugin } from '@cyborg-harness/testing';
import { BUILTIN_ITEMS, type TreeActionItem } from '../actions.ts';
import type { Inspection } from '../actions-host.ts';
import { fakeSessions, files, GIT_ENV, repo, rig, until } from './kit.ts';

function plugin(id: string, contract: string, version: `${number}.${number}`, impl: object): InlinePlugin {
  return {
    manifest: { id, version: '1.0.0', engines: { cyborg: '^1' }, provides: { [contract]: version } },
    module: {
      activate(ctx: PluginContext) {
        ctx.contracts.provide(contract as never, version, impl as never);
        return undefined;
      },
    },
  };
}

const OWN: TreeActionItem = { label: 'Объясни', kind: 'agent', applies: 'any', gesture: 'alt+left' };

function buttons(outcome: () => unknown) {
  const asked: TreeRowRequest[] = [];
  const ran: [TreeRowRequest, string][] = [];
  return {
    asked,
    ran,
    plugin: plugin('fake-buttons', 'cyborg.tree-actions', '1.0', {
      items: async () => [...BUILTIN_ITEMS, OWN],
      reasons: async (row: TreeRowRequest) => (asked.push(row), {}),
      run: async (row: TreeRowRequest, label: string) => (ran.push([row, label]), outcome()),
      onChange: () => ({ dispose: () => undefined }),
    }),
  };
}

function sessions() {
  const created: unknown[] = [];
  return {
    created,
    plugin: plugin('fake-sessions', 'cyborg.sessions', '1.2', {
      onChange: () => ({ dispose: () => undefined }),
      uses: async () => false,
      reveal: async () => undefined,
      paste: async () => undefined,
      create: async (request: unknown) => (created.push(request), { sessionId: 's1', title: 'CC' }),
    }),
  };
}

describe('действия дерева в главной части', () => {
  it('без плагина кнопок в дереве - встроенный набор; свои действия отвечают отказом', async () => {
    using r = repo();
    files(r.dir, { 'a.txt': 'a' });
    await using t = await rig();
    await t.setProject([r.dir]);
    const view = await t.view();
    assert.deepEqual(view.actions, BUILTIN_ITEMS);
    const row = { root: r.dir, rel: 'a.txt', kind: 'file' };
    assert.deepEqual(await t.run('files.inspect', row), { reasons: {}, runnable: false } satisfies Inspection);
    assert.equal(await t.run('files.action', row, 'Объясни'), 'свои действия недоступны: нет плагина кнопок');
  });

  it('регресс ai-cyborg#131: поставщик получает строку вместе с областью - у корня и у файла; набор поставщика виден в дереве', async () => {
    using r = repo();
    files(r.dir, { 'src/a.txt': 'a' });
    const own = buttons(() => ({ done: true }));
    await using t = await rig({ extra: [own.plugin] });
    await t.setProject([r.dir]);
    await until('набор поставщика', async () => (await t.view()).actions.some((a) => a.label === 'Объясни'));
    await t.run('files.inspect', { root: r.dir, rel: '.', kind: 'root' });
    await t.run('files.inspect', { root: r.dir, rel: 'src/a.txt', kind: 'file' });
    assert.deepEqual(own.asked, [
      { projectId: 'p1', root: r.dir, rel: '.', kind: 'root' },
      { projectId: 'p1', root: r.dir, rel: 'src/a.txt', kind: 'file' },
    ]);
    assert.equal(await t.run('files.action', { root: r.dir, rel: 'src/a.txt', kind: 'file' }, 'Объясни'), null);
    assert.equal(own.ran[0]?.[1], 'Объясни');
  });

  it('дерево проекта без сессии: текст агенту открывает новую сессию в корне строки; без Enter - отказ', async () => {
    using r = repo();
    using other = repo();
    let submit = true;
    const own = buttons(() => ({ agent: { text: 'сделай', submit } }));
    const s = sessions();
    await using t = await rig({ extra: [own.plugin, s.plugin] });
    await t.setProject([r.dir, other.dir]);
    await t.view();
    const row = { root: r.dir, rel: '.', kind: 'root' };
    assert.equal(await t.run('files.action', row, 'Объясни'), null);
    assert.deepEqual(s.created, [{ cwd: r.dir, addDirs: [other.dir], prompt: 'сделай' }]);
    submit = false;
    assert.equal(await t.run('files.action', row, 'Объясни'), 'вставка без Enter: нужна открытая сессия');
    assert.equal(s.created.length, 1);
  });

  it('замечание поставщика доходит до человека после вставки', async () => {
    using r = repo();
    const own = buttons(() => ({ agent: { text: '!make', submit: false, note: 'почему без Enter' } }));
    const pasted: unknown[] = [];
    const s = plugin('fake-sessions', 'cyborg.sessions', '1.2', {
      onChange: (listener: (event: unknown) => void) => {
        setTimeout(() => listener({ sessionId: 's1', title: 'CC', change: { type: 'cwd', cwd: r.dir } }));
        return { dispose: () => undefined };
      },
      uses: async () => true,
      reveal: async () => undefined,
      paste: async (...args: unknown[]) => void pasted.push(args),
    });
    await using t = await rig({ extra: [own.plugin, s] });
    await t.setProject([r.dir]);
    await until('дерево сессии', async () => (await t.view('session:s1')).actions.length > 0 && (await t.view('session:s1')).scope === 'session:s1');
    assert.equal(await t.run('files.action', { root: r.dir, rel: '.', kind: 'root' }, 'Объясни'), 'почему без Enter');
    assert.deepEqual(pasted, [['s1', '!make', { submit: false }]]);
  });

  it('«Запустить в терминале» идёт запуском с запоминаемым согласием (runFileTrusted); у поставщика 1.0 без него - runFile', async () => {
    for (const trusted of [true, false]) {
      using r = repo();
      files(r.dir, { 'a.sh': 'echo a' });
      const calls: [string, string][] = [];
      const terminal = plugin('fake-terminal', 'cyborg.terminal', trusted ? '1.1' : '1.0', {
        runnable: async () => true,
        runFile: async (file: string) => void calls.push(['runFile', file]),
        ...(trusted && { runFileTrusted: async (file: string) => void calls.push(['runFileTrusted', file]) }),
      });
      await using t = await rig({ extra: [terminal] });
      await t.setProject([r.dir]);
      await t.view();
      await t.run('files.run-file', path.join(r.dir, 'a.sh'));
      assert.deepEqual(calls, [[trusted ? 'runFileTrusted' : 'runFile', path.join(r.dir, 'a.sh')]]);
    }
  });

  it('строка и пути вне корней дерева отклоняются', async () => {
    using r = repo();
    files(r.dir, { 'a.txt': 'a' });
    await using t = await rig();
    await t.setProject([r.dir]);
    await t.view();
    await assert.rejects(t.run('files.inspect', { root: '/etc', rel: 'hosts', kind: 'file' }), /вне корней/);
    await assert.rejects(t.run('files.inspect', { root: r.dir, rel: '../x', kind: 'file' }));
    for (const command of ['files.paste', 'files.open-system', 'files.trash']) {
      await assert.rejects(t.run(command, '/etc/hosts'), /вне корней/, command);
    }
  });

  it('«Удалить»: путь уходит в корзину ядра; на ядре без неё (старше rc.13) - отказ, файл на месте; корень, .git, отсутствующее и путь через ссылку наружу - отказ', async () => {
    using r = repo();
    files(r.dir, { 'src/a.txt': 'a', 'b.txt': 'b' });
    const outside = mkdtempSync(path.join(tmpdir(), 'cyborg-out-'));
    try {
      writeFileSync(path.join(outside, 'f'), 'x');
      symlinkSync(outside, path.join(r.dir, 'link'));
      mkdirSync(path.join(r.dir, '.git'), { recursive: true });
      const trashed: string[] = [];
      const shell = { openPath: async () => undefined, openExternal: async () => undefined, trashItem: async (file: string) => void trashed.push(file) };
      await using t = await rig({ os: { shell } });
      await t.setProject([r.dir]);
      await t.view();
      await assert.rejects(t.run('files.trash', r.dir), /Корень проекта или сессии не удаляется/);
      await assert.rejects(t.run('files.trash', path.join(r.dir, '.git')), /\.git/);
      await assert.rejects(t.run('files.trash', path.join(r.dir, 'nope')), /Файл не найден/);
      await assert.rejects(t.run('files.trash', path.join(r.dir, 'link', 'f')));
      assert.equal(existsSync(path.join(outside, 'f')), true);
      const target = path.join(r.dir, 'b.txt');
      const failure = await t.run('files.trash', target).then(() => null, (error: unknown) => String(error));
      if (failure === null) assert.deepEqual(trashed, [target]);
      else {
        assert.match(failure, /корзина недоступна/);
        assert.equal(existsSync(target), true);
      }
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('«Удалить» не уносит репозиторий другого проекта и каталог живой сессии внутри дерева, ни сами, ни вместе с каталогом выше', async () => {
    using r = repo();
    files(r.dir, { 'libs/other/a.txt': 'a', 'listed/one/a.txt': 'a', 'real/two/a.txt': 'a', 'spare/a.txt': 'a' });
    // Корень сессии по событиям - корень git её каталога, поэтому это вложенный репозиторий.
    files(r.dir, { 'moved/three/a.txt': 'a' });
    execFileSync('git', ['init', '-q', path.join(r.dir, 'moved', 'three')], { env: GIT_ENV });
    symlinkSync(path.join(r.dir, 'real'), path.join(r.dir, 'alias'));
    const s = fakeSessions('1.4');
    s.tabs = [
      { id: 's1', title: 'CC-1', cwd: path.join(r.dir, 'listed', 'one') },
      { id: 's2', title: 'CC-2', cwd: path.join(r.dir, 'alias', 'two') },
    ];
    const trashed: string[] = [];
    const shell = { openPath: async () => undefined, openExternal: async () => undefined, trashItem: async (file: string) => void trashed.push(file) };
    await using t = await rig({ sessions: s, os: { shell } });
    const project = (id: string, dir: string) => ({ id, name: id, description: '', repos: [dir] });
    await t.run('projects.save', { projects: [project('p1', r.dir), project('p2', path.join(r.dir, 'libs', 'other'))], lastProjectId: 'p1' });
    await t.view();
    s.emit('s3', { type: 'cwd', cwd: path.join(r.dir, 'moved', 'three') });
    await until('сессия по событию', async () => (await t.view()).scopes.some((scope) => scope.id === 'session:s3'));
    for (const kept of ['libs/other', 'listed/one', 'real/two', 'moved/three']) {
      await assert.rejects(t.run('files.trash', path.join(r.dir, kept)), /Корень проекта или сессии не удаляется/, kept);
      await assert.rejects(t.run('files.trash', path.join(r.dir, path.dirname(kept))), /Внутри есть корень проекта или сессии/, kept);
    }
    assert.deepEqual(trashed, []);
    const free = path.join(r.dir, 'spare');
    await t.run('files.trash', free);
    await t.run('files.trash', path.join(r.dir, 'listed', 'one', 'a.txt'));
    assert.deepEqual(trashed, [free, path.join(r.dir, 'listed', 'one', 'a.txt')]);
  });
});
