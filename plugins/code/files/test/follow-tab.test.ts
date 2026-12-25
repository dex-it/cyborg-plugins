// FR-4008: дерево следует за выбранной вкладкой. Ядро, `files`, `projects`, `git` настоящие; поставщик сессий 1.4 подставной (`list`, `active`, `onActive`), вид - настоящий на подменённом DOM.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FakeElement, until, withDocument } from './dom.ts';
import { asRoot, fakeSessions, pause, repo, rig, uiRig, type Rig } from './kit.ts';

async function show(t: Rig) {
  const { mount } = await import('../ui/tree.ts');
  const root = new FakeElement('div');
  root.mounted = true;
  const view = mount(asRoot(root), uiRig(t).ctx);
  const rows = (): FakeElement[] => root.find('tree').querySelectorAll('[role="treeitem"]');
  const nameOf = (row: FakeElement | undefined): string => row?.children.find((c) => c.classList.contains('name'))?.textContent ?? '';
  await until(() => rows().length > 0, 'дерево показано');
  return {
    view,
    /** Открывает меню первого файла дерева и читает пункт вставки. */
    pasteItem: async (): Promise<string> => {
      const file = rows().find((r) => r.classList.contains('file'));
      assert.ok(file);
      const menu = root.find('row-menu');
      file.fire('contextmenu', { button: 2, shiftKey: false, ctrlKey: false, altKey: false, metaKey: false });
      await until(() => !menu.hidden, 'меню строки открыто');
      const text = menu.querySelectorAll('.menu-item').find((i) => i.textContent.startsWith('Вставить'))?.textContent ?? '';
      menu.fire('keydown', { key: 'Escape' });
      return text;
    },
    scope: (): string | undefined => root.find('scopes').selected as string | undefined,
    pick: (id: string): void => void root.find('scopes').fire('cy-select', { detail: { id } }),
    has: (name: string): boolean => rows().some((r) => nameOf(r) === name),
    first: (): string => nameOf(rows().find((r) => r.classList.contains('root'))),
  };
}

const short = (dir: string): string => dir.split('/').pop() ?? '';

describe('FR-4008: дерево следует за выбранной вкладкой', () => {
  it('сессия без единого события получает своё дерево; смена вкладки меняет дерево; событие неактивной его не меняет; без вкладок - проект', async () => {
    using a = repo({ files: { 'a.txt': 'a\n' } });
    using b = repo({ files: { 'b.txt': 'b\n' } });
    const sessions = fakeSessions('1.4');
    await using t = await rig({ sessions });
    await t.setProject([a.dir, b.dir]);
    sessions.tabs = [
      { id: 'one', title: 'CC1', cwd: a.dir },
      { id: 'two', title: 'CC2', cwd: b.dir },
    ];
    await withDocument(async () => {
      const v = await show(t);
      assert.equal(v.scope(), 'project', 'активной вкладки нет - дерево проекта');

      sessions.setActive('one');
      await until(() => v.scope() === 'session:one' && v.first() === short(a.dir), 'дерево первой вкладки до её первого события');
      sessions.setActive('two');
      await until(() => v.scope() === 'session:two' && v.first() === short(b.dir), 'дерево второй вкладки');

      sessions.emit('one', { type: 'activity' }, 'CC1');
      await pause(250);
      assert.equal(v.scope(), 'session:two', 'событие неактивной сессии показанное дерево не меняет');
      assert.equal(v.first(), short(b.dir));

      sessions.setActive(null);
      await until(() => v.scope() === 'project', 'вкладок нет - снова проект');
      v.view.dispose();
    });
  });

  it('сессия, о которой было только событие без cwd, на своей вкладке получает корень каталога запуска', async () => {
    using a = repo({ files: { 'a.txt': 'a\n' } });
    using b = repo({ files: { 'b.txt': 'b\n' } });
    const sessions = fakeSessions('1.4');
    await using t = await rig({ sessions });
    await t.setProject([a.dir, b.dir]);
    sessions.tabs = [{ id: 'two', title: 'CC2', cwd: b.dir }];
    await withDocument(async () => {
      const v = await show(t);
      sessions.emit('two', { type: 'activity' }, 'CC2');
      await until(() => v.scope() === 'project', 'событие без активной вкладки дерево не меняет');
      sessions.setActive('two');
      await until(() => v.scope() === 'session:two' && v.first() === short(b.dir), 'свой корень - репозиторий запуска');
      v.view.dispose();
    });
  });

  it('смена вкладки снимает область, выбранную человеком; вышедшая сессия держит дерево, пока активна её вкладка', async () => {
    using a = repo({ files: { 'a.txt': 'a\n' } });
    using b = repo({ files: { 'b.txt': 'b\n' } });
    const sessions = fakeSessions('1.4');
    await using t = await rig({ sessions });
    await t.setProject([a.dir, b.dir]);
    sessions.tabs = [
      { id: 'one', title: 'CC1', cwd: a.dir },
      { id: 'two', title: 'CC2', cwd: b.dir },
    ];
    sessions.setActive('one');
    await withDocument(async () => {
      const v = await show(t);
      await until(() => v.scope() === 'session:one', 'дерево активной вкладки с открытия');
      v.pick('project');
      await until(() => v.scope() === 'project' && v.has(short(b.dir)), 'человек посмотрел проект');
      sessions.setActive('two');
      await until(() => v.scope() === 'session:two', 'переход на вкладку вернул дерево к ней');
      assert.equal(await v.pasteItem(), 'Вставить путь в сессию');

      sessions.emit('two', { type: 'exit', code: 0 }, 'CC2');
      await pause(250);
      assert.equal(v.scope(), 'session:two', 'вышедшая, но открытая вкладка показывает своё дерево');
      assert.equal(await v.pasteItem(), 'Вставить путь в сессию - сессия завершена');
      sessions.tabs = [{ id: 'one', title: 'CC1', cwd: a.dir }];
      sessions.setActive('one');
      await until(() => v.scope() === 'session:one', 'перешли на живую');
      assert.deepEqual((await t.view()).scopes.map((s) => s.id), ['project', 'session:one'], 'область вышедшей ушла вместе с переходом');
      // вкладка вышедшей выбрана снова (и вышедшая, пока была неактивной): область строится заново, вставки в неё всё равно нет
      sessions.tabs = [
        { id: 'one', title: 'CC1', cwd: a.dir },
        { id: 'two', title: 'CC2', cwd: b.dir },
      ];
      sessions.setActive('two');
      await until(() => v.scope() === 'session:two' && v.has('b.txt'), 'дерево вышедшей вкладки');
      assert.equal(await v.pasteItem(), 'Вставить путь в сессию - сессия завершена');
      v.view.dispose();
    });
  });
});
