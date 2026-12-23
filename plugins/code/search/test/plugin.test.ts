// Плагин search как целое: проверка состава ядром, права словами, меню и сочетания через единый реестр ядра без конфликтов с другими плагинами репозитория, соответствие каналов ai-cyborg командам.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { checkPlugin } from '@cyborg-harness/core/plugin-check';
import { CHANNELS } from '../index.ts';
import { PLUGIN_DIR, rig, repo } from './kit.ts';

const PLUGINS = path.resolve(PLUGIN_DIR, '..', '..');
interface Manifest {
  id: string;
  commands?: Record<string, { args?: string[]; callers?: string }>;
  keybindings?: { key: string; command: string }[];
  contributes?: { menus?: { id: string; menu: string; title: string; command: string; accelerator?: string; enabled?: unknown }[] };
  permissions?: Record<string, unknown>;
}
const manifests = (): Manifest[] =>
  readdirSync(PLUGINS, { withFileTypes: true })
    .filter((c) => c.isDirectory())
    .map((c) => c.name)
    .flatMap((category) =>
    readdirSync(path.join(PLUGINS, category), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .flatMap((e) => {
        try {
          return [JSON.parse(readFileSync(path.join(PLUGINS, category, e.name, 'manifest.json'), 'utf8')) as Manifest];
        } catch {
          return [];
        }
      }),
  );

describe('плагин search', () => {
  it('проверка состава ядром без замечаний; права названы словами: читает файлы, программ не запускает', async () => {
    const report = await checkPlugin(PLUGIN_DIR, { ignore: ['dist'], declarationPackages: ['@cyborg-plugins/contracts'] });
    assert.deepEqual(report.problems, []);
    assert.equal(report.permissions.length, 1, report.permissions.join('; '));
    assert.ok(report.permissions[0]?.startsWith('читает файлы'), report.permissions.join('; '));
    const own = manifests().find((m) => m.id === 'search');
    assert.deepEqual(Object.keys(own?.permissions ?? {}), ['fs.read'], 'права process на git у search нет: поиск идёт через cyborg.git 1.2');
  });

  it('каналы ai-cyborg заменены командами: каждая команда объявлена, команды вида закрыты чужим плагинам', () => {
    const own = manifests().find((m) => m.id === 'search') as Manifest;
    for (const command of ['search.files', 'search.text', 'search.changes']) assert.ok(own.commands?.[command], command);
    assert.deepEqual(CHANNELS, { 'fs:files': 'search.files', 'search:text': 'search.text', 'search:changes': 'search.changes', 'menu:search': 'search.open-*' });
    for (const [name, spec] of Object.entries(own.commands ?? {})) assert.notEqual(spec.callers, 'plugins', `${name} открыта плагинам`);
  });

  it('FR-13001: три пункта меню с сочетаниями Cmd/Ctrl+P, +Shift+F, +Shift+D; доступны, пока выбран проект', async () => {
    using r = repo();
    await using t = await rig({ repos: [r.dir] });
    const items = t.kernel.menus.filter((m) => m.pluginId === 'search');
    assert.deepEqual(items.map((m) => [m.id, m.title, m.accelerator, m.enabled]), [
      ['files', 'Найти файл…', 'CmdOrCtrl+P', true],
      ['text', 'Найти в файлах…', 'CmdOrCtrl+Shift+F', true],
      ['changes', 'Найти в изменениях…', 'CmdOrCtrl+Shift+D', true],
    ]);
    await t.kernel.run('projects.select', '');
    await t.kernel.refreshMenus();
    assert.deepEqual(t.kernel.menus.filter((m) => m.pluginId === 'search').map((m) => m.enabled), [false, false, false]);
  });

  it('сочетания не конфликтуют с другими плагинами репозитория: ни манифесты, ни меню не занимают те же клавиши', () => {
    const taken = new Map<string, string>();
    const clashes: string[] = [];
    for (const m of manifests()) {
      const keys = [...(m.keybindings ?? []).map((k) => k.key), ...(m.contributes?.menus ?? []).flatMap((i) => (i.accelerator ? [i.accelerator] : []))];
      for (const key of keys) {
        const owner = taken.get(key);
        if (owner !== undefined && owner !== m.id) clashes.push(`${key}: ${owner} и ${m.id}`);
        taken.set(key, m.id);
      }
    }
    assert.deepEqual(clashes, []);
    for (const key of ['CmdOrCtrl+P', 'CmdOrCtrl+Shift+F', 'CmdOrCtrl+Shift+D']) assert.equal(taken.get(key), 'search', key);
  });

  it('сочетания не повторяются и не занимают «Новую сессию» и выход', () => {
    const keys = ((manifests().find((m) => m.id === 'search') as Manifest).contributes?.menus ?? []).flatMap((i) => (i.accelerator ? [i.accelerator] : []));
    assert.equal(new Set(keys).size, keys.length);
    for (const taken of ['CmdOrCtrl+Shift+N', 'CmdOrCtrl+Q', 'CmdOrCtrl+0']) assert.ok(!keys.includes(taken), taken);
  });

  it('доступны только при проекте и вызывают переданную функцию со своим режимом', async () => {
    using r = repo();
    await using t = await rig({ repos: [r.dir] });
    const { until } = await import('./kit.ts');
    for (const mode of ['files', 'text', 'changes'] as const) {
      const enabled = () => t.kernel.menus.find((m) => m.pluginId === 'search' && m.id === mode)?.enabled;
      await t.kernel.run('projects.select', '');
      await t.kernel.refreshMenus();
      assert.equal(enabled(), false, mode);
      await t.kernel.run('projects.select', 'p1');
      await t.kernel.refreshMenus();
      assert.equal(enabled(), true, mode);
      const done = t.kernel.runMenuItem('search', mode);
      await until('окно', () => t.kernel.window.modal);
      assert.equal((t.kernel.modalFor('search', 'search')?.data as { mode: string }).mode, mode);
      t.kernel.closeModal('search', 'search', undefined);
      await done;
    }
  });

  it('в реестре ядра сочетания search активны, записи key-conflict в журнале нет', async () => {
    using r = repo();
    await using t = await rig({ repos: [r.dir] });
    assert.deepEqual(t.kernel.journal.filter((e) => e.kind === 'key-conflict'), []);
    t.clean();
  });

  it('с настоящим просмотром (viewer): выбранная строка доходит до вкладки просмотра', async () => {
    using r = repo({ files: { 'a.txt': 'x\ny\nz\n' } });
    await using t = await rig({ repos: [r.dir], noViewer: true, extra: [path.join(PLUGINS, 'code', 'viewer')] });
    const { until } = await import('./kit.ts');
    await t.kernel.waitForJournal({ kind: 'activated', pluginId: 'viewer' });
    const done = t.kernel.runMenuItem('search', 'text');
    await until('окно', () => t.kernel.window.modal);
    t.kernel.closeModal('search', 'search', { path: `${r.dir}/a.txt`, line: 3 });
    await done;
    const tabs = (await t.kernel.runOwn('viewer', 'viewer.tabs')) as { path: string; line?: number }[];
    assert.deepEqual(tabs.map((tab) => [tab.path, tab.line]), [[`${r.dir}/a.txt`, 3]]);
    t.clean();
  });

  it('открытие окна и просмотр: выбранный файл уходит командой viewer.open со строкой; нет просмотра - запись в журнал плагина, окно закрыто, сбоя нет', async () => {
    using r = repo({ files: { 'a.txt': 'x\n' } });
    await using t = await rig({ repos: [r.dir], noViewer: true });
    const done = t.kernel.runMenuItem('search', 'files');
    const { until } = await import('./kit.ts');
    await until('окно', () => t.kernel.window.modal);
    t.kernel.closeModal('search', 'search', { path: `${r.dir}/a.txt`, line: 3 });
    await done;
    assert.ok(t.logs.some((l) => l.startsWith('файл не открыт')), t.logs.join('; '));
    const second = t.kernel.runMenuItem('search', 'text');
    await until('окно снова', () => t.kernel.window.modal);
    t.kernel.closeModal('search', 'search', undefined);
    await second;
  });
});
