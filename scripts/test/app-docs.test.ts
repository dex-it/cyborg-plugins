// FR-6001 и FR-6002: README и сайт называют возможности и клавиши приложения на бандле ai-cyborg. Клавиши сверяются с манифестами и кодом плагинов.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, it } from 'node:test';
import { resolveBundle } from '../lib/bundles.ts';
import { checkRepo } from '../lib/check-all.ts';
import { REPO_ROOT } from '../lib/util.ts';

const read = (rel: string): string => readFileSync(path.join(REPO_ROOT, rel), 'utf8');
/** Модуль плагина; путь не литералом: типы вида (DOM) в проверку типов скриптов не идут. */
const load = async <T>(rel: string): Promise<T> => (await import(pathToFileURL(path.join(REPO_ROOT, rel)).href)) as T;

/** Текст раздела README: от заголовка до следующего заголовка того же уровня. */
const section = (title: string): string => read('README.md').split(`\n## ${title}\n`)[1]?.split('\n## ')[0] ?? '';
const rows = (text: string): string[] => text.split('\n').filter((line) => line.startsWith('| ') && !line.startsWith('| Действие'));
const keyRows = (): Map<string, readonly [string, string]> =>
  new Map(rows(section('Клавиши')).map((line) => {
    const [, action = '', linux = '', mac = ''] = line.split('|').map((cell) => cell.trim());
    return [action, [linux, mac] as const];
  }));

const { catalog, bundles } = checkRepo(REPO_ROOT);
const delivered = resolveBundle('ai-cyborg', bundles.bundles, []).map((id) => catalog.plugins.find((p) => p.id === id));
interface Declared {
  readonly keybindings?: readonly { key: string }[];
  readonly contributes?: { readonly menus?: readonly { accelerator?: string }[] };
}
const declared = delivered.flatMap((plugin) => {
  assert.ok(plugin);
  const manifest = JSON.parse(read(`plugins/${plugin.category}/${plugin.id}/manifest.json`)) as Declared;
  return [...(manifest.keybindings ?? []).map((k) => k.key), ...(manifest.contributes?.menus ?? []).flatMap((m) => m.accelerator ?? [])];
});

describe('README и сайт о приложении (FR-6001, FR-6002)', () => {
  it('в README есть «Возможности» и «Клавиши» со ссылками из навигации, на сайте - те же страницы в боковом меню', () => {
    for (const anchor of ['#возможности', '#клавиши']) assert.ok(read('README.md').includes(`href="${anchor}"`), anchor);
    assert.ok(rows(section('Возможности')).length > 10);
    for (const page of ['features', 'hotkeys']) {
      assert.ok(existsSync(path.join(REPO_ROOT, 'docs', 'guide', `${page}.md`)), page);
      assert.ok(read('site/astro.config.mjs').includes(`items: ['${page}']`), `страницы ${page} нет в боковом меню`);
    }
  });

  it('таблицы на сайте повторяют README', () => {
    assert.deepEqual(rows(read('docs/guide/hotkeys.md')), rows(section('Клавиши')));
    const names = (text: string): string[] => rows(text).flatMap((line) => /\[\*\*(.+?)\*\*\]/.exec(line)?.[1] ?? []);
    assert.deepEqual(names(read('docs/guide/features.md')), names(section('Возможности')));
  });

  it('каждая возможность ведёт на карточку плагина из бандла ai-cyborg', () => {
    const paths = new Set(delivered.map((p) => `${p?.category ?? ''}/${p?.id ?? ''}`));
    for (const line of rows(section('Возможности')).filter((l) => l.includes('**'))) {
      const links = [...line.matchAll(/\/catalog\/([a-z-]+\/[a-z-]+)\//g)].map((m) => m[1] ?? '');
      assert.ok(links.length > 0, line);
      for (const link of links) assert.ok(paths.has(link), `${link} не входит в бандл`);
    }
  });

  it('каждое сочетание манифестов бандла названо, и лишних сочетаний с Ctrl+Shift в таблице нет', () => {
    const shown = [...keyRows().values()];
    const has = (column: 0 | 1, key: string): boolean => shown.some((pair) => pair[column].includes(`\`${key}\``));
    assert.ok(declared.length >= 7, 'манифесты бандла не прочитаны');
    for (const key of declared) {
      assert.ok(has(0, key.replace('CmdOrCtrl', 'Ctrl')), `Linux: нет ${key}`);
      assert.ok(has(1, key.replace('CmdOrCtrl', 'Cmd')), `macOS: нет ${key}`);
    }
    // Ctrl+Shift+C и Ctrl+Shift+V - не из манифестов, их разбирает сам вид терминала (проверка ниже).
    const known = new Set([...declared.map((k) => k.replace('CmdOrCtrl', 'Ctrl')), 'Ctrl+Shift+C', 'Ctrl+Shift+V']);
    for (const [linux] of shown) for (const [, key = ''] of linux.matchAll(/`(Ctrl\+Shift\+\w)`/g)) assert.ok(known.has(key), `${key} нет ни в одном манифесте бандла`);
  });

  it('клавиши видов совпадают с кодом: терминал, меню и жест строки дерева, вопрос по выделенному', async () => {
    const keys = keyRows();
    const { keyAction, NEWLINE_INPUT } = await load<{ keyAction(e: object, mac: boolean): object; NEWLINE_INPUT: string }>('plugins/sessions/sessions/ui/term-keys.ts');
    const press = (key: string, code: string, ctrlKey: boolean) => ({ type: 'keydown', key, code, ctrlKey, shiftKey: true, altKey: false, metaKey: false });
    assert.deepEqual(keyAction(press('C', 'KeyC', true), false), { pass: false, copy: true });
    assert.deepEqual(keyAction(press('V', 'KeyV', true), false), { pass: false, paste: true });
    assert.deepEqual(keyAction(press('Enter', 'Enter', false), false), { pass: false, input: NEWLINE_INPUT });
    assert.equal(keys.get('Новая строка в запросе')?.[0], '`Shift+Enter`');

    const { isMenuKey } = await load<{ isMenuKey(e: object): boolean }>('plugins/code/files/ui/tree-actions.ts');
    assert.equal(isMenuKey(press('F10', 'F10', false)), true);
    assert.match(keys.get('Меню строки дерева')?.[0] ?? '', /`Shift\+F10`/);

    const { BUILTIN_TREE } = await load<{ BUILTIN_TREE: { label: string; gesture?: string }[] }>('plugins/workbench/command-buttons/actions.ts');
    assert.equal(BUILTIN_TREE.find((a) => a.label === 'Копировать путь')?.gesture, 'shift+right');
    assert.equal(keys.get('Копировать путь строки дерева')?.[0], '`Shift+правый клик`');

    const { ShiftTap } = await load<{ ShiftTap: new () => { key(e: object, at: number, selected: boolean): boolean } }>('plugins/sessions/sessions/ui/shift-tap.ts');
    const tap = new ShiftTap();
    const shift = { key: 'Shift', ctrlKey: false, altKey: false, metaKey: false };
    tap.key({ ...shift, type: 'keydown' }, 0, true);
    assert.equal(tap.key({ ...shift, type: 'keyup' }, 100, true), true);
    assert.equal(keys.get('Вопрос по выделенному в терминале')?.[0], '`Shift`');
  });
});
