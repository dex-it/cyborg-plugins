// S09 «Поиск файла и текста»: «Найти файл…» подсвечивает часть имени без учёта регистра и открывает файл, «Найти в файлах…» находит строку и открывает её.

import { mount as mountSearch } from '../../plugins/code/search/ui/search.ts';
import { press, textOf, type, until } from '../player/dom.ts';
import type { Scenario } from '../player/play.ts';
import type { Mounted, World } from '../player/world.ts';

async function open(w: World, item: string): Promise<{ view: Mounted; query: HTMLElement; part(id: string): HTMLElement; done: Promise<unknown> }> {
  const done = w.menu('search', item);
  await until('окно поиска', () => w.kernel.window.modal?.view === 'search');
  const view = w.mount('search', 'search', mountSearch);
  const part = (id: string): HTMLElement => view.root.querySelector<HTMLElement>(`#${id}`) as HTMLElement;
  return { view, query: part('query'), part, done };
}

const scenario: Scenario = {
  async play(w) {
    await w.statusButton();
    const files = await open(w, 'files');
    await until('список файлов', () => /^Файлов/.test(textOf(files.part('status'))));
    type(files.query, 'A.T');
    const mark = await until('совпадение подсвечено', () => files.part('results').querySelector('mark')?.textContent);
    press(files.query, 'Enter');
    await until('окно закрыто', () => w.kernel.window.modal === undefined);
    await files.done;
    files.view.dispose();
    const opened = (): string[] => w.kernel.documents.map((d) => JSON.stringify(d)).filter((d) => d.includes('a.txt'));
    await until('файл открыт', () => opened().length > 0);

    const text = await open(w, 'text');
    type(text.query, 'changed');
    await until('строка найдена', () => textOf(text.part('status')).includes('Найдено 1'));
    const result = textOf(text.part('results'));
    press(text.query, 'Enter');
    await until('окно закрыто', () => w.kernel.window.modal === undefined);
    await text.done;
    text.view.dispose();
    await w.settle();
    return { ...(await w.observe()), views: { результат: result }, подсветка: mark, 'открыт a.txt': opened().length > 0 };
  },
};

export default scenario;
