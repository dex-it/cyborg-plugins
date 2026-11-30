// Сценарий S9 (test/parity/S09-search.json ai-cyborg): меню «Поиск» -> «Найти файл…», часть имени «A.T» без учёта регистра, совпадение подсвечено, Enter открывает файл;
// «Найти в файлах…», запрос «changed», в подписи «Найдено 1». Шаги те же, что в записи: меню, ожидание, ввод, ожидание, клавиша, ожидание. Ядро, search, git, projects настоящие, просмотр - заглушка, DOM подменён.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FakeElement, until, withDocument } from './dom.ts';
import { asRoot, openSearch, repo, rig } from './kit.ts';

describe('S9: поиск файла и текста', () => {
  it('«Найти файл…» -> «A.T» -> подсветка «a.t» -> Enter открывает a.txt; «Найти в файлах…» -> «changed» -> «Найдено 1»', async () => {
    using r = repo({ files: { 'a.txt': 'alpha\nbeta changed\n', 'b.md': 'plain\n' } });
    await using t = await rig({ repos: [r.dir] });
    const { mount } = await import('../ui/search.ts');
    await withDocument(async () => {
      // шаг 1: меню «Найти файл…»
      const files = await openSearch(t, 'files');
      assert.equal(t.kernel.window.modal?.view, 'search', 'окно поиска открыто');
      const root = new FakeElement('div');
      root.mounted = true;
      const view = mount(asRoot(root), files.ctx);
      // шаг 2: ввод «A.T» в поле
      const field = root.find('query');
      await until(() => /^Файлов/.test(root.find('status').textContent), 'список загружен');
      field.value = 'A.T';
      field.fire('input');
      // шаг 3: совпадение подсвечено
      const mark = await until(() => root.find('results').findAll((e) => e.tagName === 'MARK')[0], 'совпадение подсвечено');
      assert.equal(mark.textContent, 'a.t');
      // шаг 4: Enter, файл открыт, окно закрыто
      field.fire('keydown', { key: 'Enter' });
      await files.done;
      assert.equal(t.kernel.window.modal, undefined);
      assert.deepEqual(t.viewer.opened, [{ path: `${r.dir}/a.txt` }]);
      view.dispose();

      // шаг 5: меню «Найти в файлах…», окно на «Текст»
      const text = await openSearch(t, 'text');
      assert.equal(text.data.mode, 'text');
      const root2 = new FakeElement('div');
      root2.mounted = true;
      const view2 = mount(asRoot(root2), text.ctx);
      const field2 = root2.find('query');
      field2.value = 'changed';
      field2.fire('input');
      await until(() => root2.find('status').textContent.includes('Найдено 1'), 'строка найдена');
      assert.match(root2.find('results').text, /beta changed/);
      assert.match(root2.find('results').text, /a\.txt:2/);
      view2.dispose();
      t.kernel.closeModal('search', 'search', undefined);
      await text.done;
    });
    t.clean();
  });
});
