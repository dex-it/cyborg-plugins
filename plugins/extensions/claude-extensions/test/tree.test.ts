// Клавиатура дерева окна (test/tree-keys.test.ts ai-cyborg - про дерево файлов и приезжает с `files`; здесь - то, что окну расширений нужно от тех же правил),
// фильтр и пути плагина.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { basename, dirname, isInside, join, resolve } from '../paths.ts';
import { compileMatcher, queryProblem } from '../pattern.ts';
import { ago } from '../ui/ago.ts';
import { bindTree, markItem, replaceTree, restoreIndex, treeKeyAction } from '../ui/tree.ts';
import { FakeElement, withDocument } from './dom.ts';

const rows = [
  { level: 1, expandable: true, expanded: true },
  { level: 2, expandable: true, expanded: false },
  { level: 2, expandable: false, expanded: false },
  { level: 1, expandable: true, expanded: true },
];

describe('клавиши дерева', () => {
  it('стрелки, Home и End переводят фокус и не выходят за края', () => {
    assert.deepEqual(treeKeyAction('ArrowDown', rows, 0), { kind: 'focus', index: 1 });
    assert.deepEqual(treeKeyAction('ArrowDown', rows, 3), { kind: 'none' });
    assert.deepEqual(treeKeyAction('ArrowUp', rows, 0), { kind: 'none' });
    assert.deepEqual(treeKeyAction('Home', rows, 2), { kind: 'focus', index: 0 });
    assert.deepEqual(treeKeyAction('End', rows, 0), { kind: 'focus', index: 3 });
  });

  it('вправо раскрывает или идёт к потомку, влево сворачивает или идёт к родителю', () => {
    assert.deepEqual(treeKeyAction('ArrowRight', rows, 1), { kind: 'click', index: 1 });
    assert.deepEqual(treeKeyAction('ArrowRight', rows, 0), { kind: 'focus', index: 1 });
    assert.deepEqual(treeKeyAction('ArrowRight', rows, 3), { kind: 'none' });
    assert.deepEqual(treeKeyAction('ArrowRight', rows, 2), { kind: 'none' });
    assert.deepEqual(treeKeyAction('ArrowLeft', rows, 0), { kind: 'click', index: 0 });
    assert.deepEqual(treeKeyAction('ArrowLeft', rows, 2), { kind: 'focus', index: 0 });
    assert.deepEqual(treeKeyAction('ArrowLeft', [{ level: 1, expandable: false, expanded: false }], 0), { kind: 'none' });
  });

  it('Enter и пробел нажимают строку, прочие клавиши и пустое дерево - не наши', () => {
    assert.deepEqual(treeKeyAction('Enter', rows, 2), { kind: 'click', index: 2 });
    assert.deepEqual(treeKeyAction(' ', rows, 2), { kind: 'click', index: 2 });
    assert.equal(treeKeyAction('a', rows, 2), null);
    assert.equal(treeKeyAction('Enter', rows, 9), null);
  });

  it('после перерисовки фокус возвращается на ту же строку, иначе на предка, иначе на первую', () => {
    const keys = ['m:a', 'm:b', 'm:b/p'];
    assert.equal(restoreIndex(keys, 'm:b/p'), 2);
    assert.equal(restoreIndex(keys, 'm:b/gone/deeper'), 1);
    assert.equal(restoreIndex(keys, 'other'), 0);
    assert.equal(restoreIndex(keys, null), 0);
    assert.equal(restoreIndex([], 'm:a'), -1);
  });
});

describe('фильтр', () => {
  const plain = { regex: false, caseSensitive: false };
  const regex = { regex: true, caseSensitive: false };
  const range = (query: string, text: string, options = plain) => {
    const matcher = compileMatcher(query, options);
    return matcher.ok ? matcher.match(text) : matcher.error;
  };

  it('подстрока и регулярное выражение, с регистром и без', () => {
    assert.deepEqual(range('a.b', 'XA.Bx'), { start: 1, end: 4 });
    assert.equal(range('a.b', 'axb'), null);
    assert.equal(range('Ab', 'ab', { regex: false, caseSensitive: true }), null);
    assert.deepEqual(range('a.b', 'axb', regex), { start: 0, end: 3 });
    assert.equal(range('A', 'a', { regex: true, caseSensitive: true }), null);
  });

  it('негодные запросы называют причину', () => {
    assert.equal(queryProblem(' ', regex), 'Запрос пуст');
    assert.match(queryProblem('a\nb', plain) ?? '', /перевод строки/);
    assert.match(queryProblem('a'.repeat(201), regex) ?? '', /^Выражение длиннее/);
    assert.match(queryProblem('a'.repeat(501), plain) ?? '', /^Запрос длиннее/);
    assert.equal(queryProblem('a'.repeat(300), plain), null);
    assert.match(String(range('a'.repeat(201), 'a', regex)), /длиннее/);
    assert.match(String(range('(a+)+', 'a', regex)), /квантор над группой/);
    assert.match(String(range('(', 'a', regex)), /^Выражение не разобрано/);
  });
});

describe('пути', () => {
  it('склейка, разбор «..» и «внутри каталога» на посиксовых и виндовых путях', () => {
    assert.equal(join('/a/b/', 'c', 'd'), '/a/b/c/d');
    assert.equal(join('a/../..', 'b'), '../b');
    assert.equal(join('/..'), '/');
    assert.equal(join('./'), '.');
    assert.equal(resolve('/a', '', './b'), '/a/b');
    assert.equal(basename('/a/b/'), 'b');
    assert.equal(dirname('a'), '.');
    assert.equal(dirname('/a'), '/');
    assert.ok(isInside('/a', '/'));
    assert.equal(resolve('/a/b', '../c'), '/a/c');
    assert.equal(resolve('/a/b', '/x'), '/x');
    assert.equal(dirname('/a/b/c'), '/a/b');
    assert.ok(isInside('/a/b/c', '/a/b'));
    assert.ok(isInside('/a/b', '/a/b'));
    assert.ok(!isInside('/a/bc', '/a/b'));
  });
});

describe('дерево в документе', () => {
  it('одна строка в порядке табуляции; клавиши двигают фокус и нажимают, фокус переживает перерисовку', async () => {
    await withDocument(async () => {
      const box = new FakeElement('div');
      box.mounted = true;
      const container = box as unknown as HTMLElement;
      bindTree(container);
      let clicked = 0;
      const row = (key: string, level: number, expanded: boolean | null): FakeElement => {
        const node = new FakeElement('div');
        markItem(node as unknown as HTMLElement, key, level, expanded);
        node.addEventListener('click', () => clicked++);
        return node;
      };
      const draw = () => {
        const next = [row('a', 1, true), row('a/b', 2, null)];
        replaceTree(container, next as unknown as HTMLElement[]);
        return next;
      };
      const [first, second] = draw() as [FakeElement, FakeElement];
      assert.deepEqual([first.tabIndex, second.tabIndex], [0, -1]);
      assert.equal(box.getAttribute('role'), 'tree');
      first.focus();
      first.fire('keydown', { key: 'ArrowDown' });
      assert.equal(globalThis.document.activeElement as unknown, second);
      assert.deepEqual([first.tabIndex, second.tabIndex], [-1, 0]);
      second.fire('keydown', { key: 'Enter' });
      second.fire('keydown', { key: 'x' });
      second.fire('keydown', { key: 'Enter', ctrlKey: true });
      assert.equal(clicked, 1);
      const [, again] = draw() as [FakeElement, FakeElement];
      assert.equal(globalThis.document.activeElement as unknown, again);
    });
  });
});

describe('давность последнего вызова', () => {
  it('«только что», минуты, часы, дни, старше недели - дата', () => {
    const now = Date.UTC(2026, 9, 30, 12);
    const MIN = 60_000;
    assert.deepEqual(
      [0, 5 * MIN, 3 * 60 * MIN, 2 * 24 * 60 * MIN].map((delta) => ago(now - delta, now)),
      ['только что', '5 мин', '3 ч', '2 дн'],
    );
    assert.equal(ago(now - 8 * 24 * 60 * MIN, now), new Date(now - 8 * 24 * 60 * MIN).toLocaleDateString('ru-RU'));
  });
});
