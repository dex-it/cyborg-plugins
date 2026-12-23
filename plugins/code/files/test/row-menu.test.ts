// Меню строки дерева в виде: черта между группами пунктов (D-68 ai-cyborg) - не пункт, в обход стрелками не входит.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BUILTIN_ITEMS, menuEntries } from '../actions.ts';
import { rowMenu } from '../ui/row-menu.ts';
import { FakeElement, withDocument } from './dom.ts';

describe('меню строки дерева в виде', () => {
  it('группы разделены чертой role="separator"; пунктом меню она не является', async () => {
    await withDocument(async () => {
      const menu = rowMenu();
      const row = new FakeElement('div') as unknown as HTMLElement;
      const chosen = menu.open(menuEntries(BUILTIN_ITEMS, { kind: 'file', name: 'a.ts' }, {}, true, false), row);
      const element = menu.element as unknown as FakeElement;
      assert.deepEqual(
        element.children.map((c) => c.getAttribute('role')),
        ['menuitem', 'menuitem', 'menuitem', 'separator', 'menuitem', 'menuitem', 'menuitem'],
      );
      assert.equal(element.querySelectorAll('.menu-item').length, 6);
      menu.close();
      assert.equal(await chosen, null);
    });
  });
});
