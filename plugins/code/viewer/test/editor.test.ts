// Контракт cyborg.editor (кратность one, поставщик viewer): `open` отдаёт правленый текст по «Сохранить» без проверки, `openWithValidation` не отдаёт текст, не прошедший схему.
// Окно - модальный вид `editor` (Monaco заменён портом), открывается ядром по просьбе главной части, ответ - то, что вид передал `ctx.modal.close`.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Remote } from '@cyborg-harness/contracts';
import type { Editor, EditResult } from '@cyborg-plugins/contracts';
import { mountEditor } from '../ui/lib/editor-view.ts';
import { FakeElement, until as untilDom, withDocument } from './dom.ts';
import { rig, textRig, uiRig, until, type Rig } from './kit.ts';

const editorOf = (t: Rig): Remote<Editor> => {
  const editor = t.reader.ctx().contracts.get('cyborg.editor', 1) as Remote<Editor> | undefined;
  assert.ok(editor, 'поставщик cyborg.editor есть');
  return editor;
};

/** Открывает окно редактора: вызов контракта висит, пока вид не закроет окно; тест ждёт окно и монтирует вид. */
async function withWindow(
  t: Rig,
  call: (editor: Remote<Editor>) => Promise<EditResult>,
  body: (w: { root: FakeElement; text: ReturnType<typeof textRig>; result: Promise<EditResult>; data: Record<string, unknown> }) => Promise<void>,
): Promise<void> {
  await withDocument(async () => {
    const result = call(editorOf(t));
    const modal = await until('окно редактора', () => t.kernel.modalFor('viewer', 'editor'));
    const root = new FakeElement('div');
    root.mounted = true;
    const ui = uiRig(t, { view: 'editor' });
    const text = textRig();
    const view = mountEditor(root as unknown as HTMLElement, ui.ctx, text.factory);
    try {
      await body({ root, text, result, data: modal.data as Record<string, unknown> });
    } finally {
      view?.dispose();
      ui.dispose();
      // Окно, которое тест не закрыл, не должно висеть на ядре.
      void result.catch(() => undefined);
    }
  });
}

describe('cyborg.editor: open', () => {
  it('окно получает заголовок, текст и язык; «Сохранить» возвращает правленый текст без проверки (даже негодный JSON)', async () => {
    await using t = await rig();
    await withWindow(
      t,
      (e) => e.open({ title: 'Кнопки', text: '{"a": 1}', language: 'json' }),
      async (w) => {
        assert.deepEqual(w.data, { title: 'Кнопки', text: '{"a": 1}', language: 'json', schema: null });
        const editor = w.text.made[0];
        assert.ok(editor);
        assert.equal(editor.options.text, '{"a": 1}');
        assert.equal(editor.options.language, 'json');
        editor.type('{"a": ,}');
        w.root.find('save').click();
        assert.deepEqual(await w.result, { saved: true, text: '{"a": ,}' });
      },
    );
    t.clean();
  });

  it('«Отменить» и Escape возвращают saved: false, текст не отдаётся', async () => {
    await using t = await rig();
    await withWindow(
      t,
      (e) => e.open({ title: 'Т', text: 'x' }),
      async (w) => {
        w.text.made[0]?.type('правка');
        w.root.find('cancel').click();
        assert.deepEqual(await w.result, { saved: false });
      },
    );
    await withWindow(
      t,
      (e) => e.open({ title: 'Т', text: 'x' }),
      async (w) => {
        assert.equal(t.kernel.dismissModal(), true);
        assert.deepEqual(await w.result, { saved: false });
      },
    );
    t.clean();
  });

  it('Cmd/Ctrl+S сохраняет как кнопка; язык не назван - обычный текст', async () => {
    await using t = await rig();
    await withWindow(
      t,
      (e) => e.open({ title: 'Т', text: 'x' }),
      async (w) => {
        assert.equal(w.data['language'], 'text');
        w.text.made[0]?.type('y');
        w.text.made[0]?.press();
        assert.deepEqual(await w.result, { saved: true, text: 'y' });
      },
    );
  });

  it('кривой запрос и текст больше предела сообщения ядра (64 КиБ) - отказ вызвавшему, окна нет', async () => {
    await using t = await rig();
    const editor = editorOf(t);
    await assert.rejects(async () => editor.open({ title: 1, text: 'x' } as never), /title и text/);
    await assert.rejects(async () => editor.open({ title: 'Т' } as never), /title и text/);
    await assert.rejects(async () => editor.open({ title: 'Т', text: 'я'.repeat(40_000) }));
    assert.equal(t.kernel.modalFor('viewer', 'editor'), undefined);
  });
});

describe('cyborg.editor: openWithValidation', () => {
  const schema = { type: 'object', required: ['size'], properties: { size: { type: 'integer', minimum: 8, maximum: 32 } }, additionalProperties: false };

  it('текст с нарушением схемы остаётся в редакторе: замечания маркерами и списком, окно не закрывается; после исправления сохраняется', async () => {
    await using t = await rig();
    await withWindow(
      t,
      (e) => e.openWithValidation({ title: 'Настройки', text: '{"size": 99}', language: 'json', schema }),
      async (w) => {
        const editor = w.text.made[0];
        assert.ok(editor);
        // Замечания к исходному тексту видны сразу.
        await untilDom(() => editor.problems.length === 1, 'замечание к исходному тексту');
        assert.deepEqual(editor.problems, [{ line: 1, column: 10, message: '/size: ожидается <= 32' }]);
        assert.equal(w.root.find('problems').children[0]?.textContent, '1:10 /size: ожидается <= 32');
        w.root.find('save').click();
        await new Promise((r) => setTimeout(r, 100));
        assert.ok(t.kernel.modalFor('viewer', 'editor'), 'окно не закрыто');
        editor.type('{"size": 12}');
        await untilDom(() => editor.problems.length === 0, 'замечания сняты');
        assert.equal(w.root.find('problems').children.length, 0);
        w.root.find('save').click();
        assert.deepEqual(await w.result, { saved: true, text: '{"size": 12}' });
      },
    );
    t.clean();
  });

  it('синтаксическая ошибка JSON тоже держит текст в редакторе, с позицией', async () => {
    await using t = await rig();
    await withWindow(
      t,
      (e) => e.openWithValidation({ title: 'Н', text: '{\n  "size": ,\n}', language: 'json', schema }),
      async (w) => {
        const editor = w.text.made[0];
        assert.ok(editor);
        await untilDom(() => editor.problems.length === 1, 'замечание');
        assert.equal(editor.problems[0]?.line, 2);
        w.root.find('save').click();
        await new Promise((r) => setTimeout(r, 100));
        assert.ok(t.kernel.modalFor('viewer', 'editor'));
        w.root.find('cancel').click();
        assert.deepEqual(await w.result, { saved: false });
      },
    );
  });

  it('без схемы openWithValidation отказывает; схема с ключом вне подмножества - замечание о схеме, а не пропуск', async () => {
    await using t = await rig();
    await assert.rejects(async () => editorOf(t).openWithValidation({ title: 'Т', text: '{}', language: 'json' } as never), /схема/);
    await withWindow(
      t,
      (e) => e.openWithValidation({ title: 'Т', text: '{}', language: 'json', schema: { oneOf: [] } }),
      async (w) => {
        const editor = w.text.made[0];
        assert.ok(editor);
        await untilDom(() => editor.problems.length === 1, 'замечание о схеме');
        assert.match(editor.problems[0]?.message ?? '', /ключ oneOf не поддерживается/);
        w.root.find('cancel').click();
        await w.result;
      },
    );
  });

  it('ответ проверки на устаревший текст не затирает замечания к новому', async () => {
    await using t = await rig();
    await withWindow(
      t,
      (e) => e.openWithValidation({ title: 'Н', text: '{"size": 99}', language: 'json', schema }),
      async (w) => {
        const editor = w.text.made[0];
        assert.ok(editor);
        await untilDom(() => editor.problems.length === 1, 'первое замечание');
        editor.type('{"size": 1}');
        editor.type('{"size": 12}');
        await new Promise((r) => setTimeout(r, 400));
        assert.deepEqual(editor.problems, []);
        w.root.find('cancel').click();
        await w.result;
      },
    );
  });
});
