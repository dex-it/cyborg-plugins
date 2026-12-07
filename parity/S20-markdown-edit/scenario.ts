// S20 «Правка Markdown» (FR-16001..FR-16006): документ вместо исходника, правка и сохранение, конфликт с диском, закрытие вкладки с несохранённой правкой.
// Рендер и санитайзер настоящие; редакторы Monaco подменены портами вида.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { markdownRenderer } from '../../plugins/code/viewer/ui/lib/markdown.ts';
import { mountViewer } from '../../plugins/code/viewer/ui/lib/viewer-view.ts';
import { click, one, textOf, until } from '../player/dom.ts';
import type { Scenario } from '../player/play.ts';
import { codeStub, sanitizer, textStub, type TextStub } from '../player/editors.ts';

const scenario: Scenario = {
  async play(w) {
    const file = path.join(w.repo, 'docs', 'a.md');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, '# План\n\nТекст <script>alert(1)</script>\n');
    const editors: TextStub[] = [];
    const view = w.mount('viewer', 'main', (root, ctx) =>
      mountViewer(root, ctx, codeStub, { render: markdownRenderer(sanitizer(w.dom.window), document), edit: textStub(editors) }),
    );
    await w.kernel.run('viewer.open', { path: file });
    const doc = await until('документ', () => view.root.querySelector('.md-view'));
    const shown = { заголовок: textOf(doc.querySelector('h1')), 'скриптов в документе': doc.querySelectorAll('script').length };
    const disk = (): string => readFileSync(file, 'utf8');
    const button = (id: string): void => click(one(view.root, `#${id}`));

    button('md-edit');
    const editor = await until('редактор исходника', () => editors.at(-1));
    editor.type('первая правка\n');
    button('md-save');
    await until('сохранено', () => disk() === 'первая правка\n');

    editor.type('моя правка\n');
    writeFileSync(file, 'сессия дописала\n');
    button('md-save');
    let ask = await w.dialog('Файл «a.md» изменён на диске');
    const conflict = (ask.spec as unknown as { buttons: { id: string }[] }).buttons.map((b) => b.id);
    await w.answer(ask, 'cancel');
    const kept = disk();
    button('md-save');
    await w.answer(await w.dialog('Файл «a.md» изменён на диске'), 'overwrite');
    await until('перезаписано', () => disk() === 'моя правка\n');

    editor.type('несохранённое\n');
    await until('ядро знает о несохранённом', () => w.kernel.unsaved.length > 0);
    button('close');
    ask = await w.dialog('В «a.md» несохранённая правка');
    const closing = (ask.spec as unknown as { buttons: { id: string }[] }).buttons.map((b) => b.id);
    await w.answer(ask, 'discard');
    await until('вкладка закрыта', () => view.root.querySelector('.md-view') === null && w.kernel.unsaved.length === 0);

    return { документ: shown, 'кнопки конфликта': conflict, 'после отмены на диске': kept, 'кнопки закрытия': closing, 'на диске в конце': disk() };
  },
};

export default scenario;
