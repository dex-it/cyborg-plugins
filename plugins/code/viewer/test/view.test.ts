// Вид «Просмотр» (порты вместо Monaco, настоящее ядро, подменённый DOM): вкладки, чтение с пределами, сравнение с HEAD, переход к строке (ai-cyborg: FileViewer, revealLine), ссылки.

import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { differsFromHead } from '../ui/lib/ports.ts';
import { languageOf } from '../ui/lib/language.ts';
import { until as untilDom } from './dom.ts';
import { mounted, repo, rig, type Mounted } from './kit.ts';

const shown = (m: Mounted) => m.code.made.at(-1)?.shown;

describe('вид просмотра: вкладки и чтение', () => {
  it('без файлов - подсказка и нет панели вкладок; открытый файл появляется вкладкой и показывается без сравнения, когда HEAD совпадает', async () => {
    using r = repo();
    await using t = await rig();
    const file = r.write('a.ts', 'let a = 1;\n');
    r.git('add', '.');
    r.git('commit', '-m', 'первый');
    await t.setProject([r.dir]);
    await mounted(t, async (m) => {
      await untilDom(() => !m.root.find('empty').hidden, 'подсказка');
      assert.equal(m.root.find('bar').hidden, true);
      const doc = await m.open(file);
      await untilDom(() => shown(m), 'содержимое');
      assert.deepEqual(m.tabs.tabs, [{ id: doc, label: 'a.ts' }]);
      assert.equal(m.tabs.selected, doc);
      assert.equal(m.root.find('empty').hidden, true);
      assert.equal(m.root.find('path').textContent, file);
      assert.deepEqual(shown(m), { content: 'let a = 1;\n', head: 'let a = 1;\n' });
      assert.equal(m.code.made[0]?.options.path, file);
    });
  });

  it('изменённый против HEAD файл: редактору отдаётся и рабочая версия, и HEAD (сравнение); новый файл - без HEAD', async () => {
    using r = repo();
    await using t = await rig();
    const tracked = r.write('a.txt', 'было\n');
    r.git('add', '.');
    r.git('commit', '-m', 'первый');
    r.write('a.txt', 'стало\n');
    const fresh = r.write('new.txt', 'новый\n');
    await t.setProject([r.dir]);
    await mounted(t, async (m) => {
      await m.open(tracked);
      await untilDom(() => m.code.made[0]?.shown, 'сравнение');
      assert.deepEqual(m.code.made[0]?.shown, { content: 'стало\n', head: 'было\n' });
      await m.open(fresh);
      await untilDom(() => m.code.made[1]?.shown, 'новый файл');
      assert.deepEqual(m.code.made[1]?.shown, { content: 'новый\n', head: null });
    });
  });

  it('двоичный и огромный файл - причина на месте редактора, редактор не создаётся', async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    const bin = r.write('b.dat', Buffer.from([1, 0, 2]));
    const big = r.write('big.txt', 'x'.repeat(5 * 1024 * 1024 + 1));
    await mounted(t, async (m) => {
      await m.open(bin);
      await untilDom(() => m.root.byClass('file-error')[0], 'ошибка двоичного');
      assert.equal(m.root.byClass('file-error')[0]?.textContent, 'Двоичный файл');
      await m.open(big);
      await untilDom(() => m.root.byClass('file-error')[1], 'ошибка размера');
      assert.equal(m.root.byClass('file-error')[1]?.textContent, 'Файл больше 5 МБ');
      assert.equal(m.code.made.length, 0);
    });
  });

  it('две вкладки: показана одна, у другой скрыт слой; выбор вкладки перечитывает файл с диска (содержимое свежее при каждом показе)', async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    const a = r.write('a.txt', 'a1\n');
    const b = r.write('b.txt', 'b1\n');
    await mounted(t, async (m) => {
      const da = await m.open(a);
      await untilDom(() => m.code.made[0]?.shown, 'a');
      const db = await m.open(b);
      await untilDom(() => m.code.made[1]?.shown && m.tabs.selected === db, 'b');
      const panes = m.root.byClass('pane');
      assert.deepEqual(panes.map((p) => p.hidden), [true, false]);
      writeFileSync(a, 'a2\n');
      m.tabs.fire('cy-select', { detail: { id: da } });
      await untilDom(() => m.code.made[0]?.shows.length === 2, 'перечитано');
      assert.equal(m.code.made[0]?.shown?.content, 'a2\n');
      assert.deepEqual(m.root.byClass('pane').map((p) => p.hidden), [false, true]);
      assert.equal(m.root.find('path').textContent, a);
    });
  });

  it('файл исчез после открытия: показ вкладки даёт причину вместо старого текста, редактор снят; вернулся - редактор создан заново', async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    const a = r.write('a.txt', 'a1\n');
    const b = r.write('b.txt', 'b1\n');
    await mounted(t, async (m) => {
      const da = await m.open(a);
      await untilDom(() => m.code.made[0]?.shown, 'a');
      const db = await m.open(b);
      await untilDom(() => m.tabs.selected === db && m.code.made[1]?.shown, 'b');
      rmSync(a);
      m.tabs.fire('cy-select', { detail: { id: da } });
      await untilDom(() => m.root.byClass('file-error')[0], 'причина');
      assert.equal(m.code.made[0]?.disposed, true);
      writeFileSync(a, 'a3\n');
      m.tabs.fire('cy-select', { detail: { id: db } });
      m.tabs.fire('cy-select', { detail: { id: da } });
      await untilDom(() => m.code.made[2]?.shown, 'снова');
      assert.equal(m.code.made[2]?.shown?.content, 'a3\n');
    });
  });

  it('устаревшее чтение не затирает новое (гонка двух показов одной вкладки)', async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    const a = r.write('a.txt', 'старый\n');
    let release: (() => void) | undefined;
    let held = false;
    await mounted(
      t,
      async (m) => {
        const doc = await m.open(a);
        await untilDom(() => held, 'первое чтение придержано');
        writeFileSync(a, 'новый\n');
        // Второй показ той же вкладки: перечитывает файл и обгоняет первый.
        await m.open(a);
        await untilDom(() => m.code.made[0]?.shown?.content === 'новый\n', 'новое чтение показано');
        release?.();
        await new Promise((r2) => setTimeout(r2, 50));
        assert.equal(m.code.made[0]?.shown?.content, 'новый\n', 'старый ответ отброшен');
        assert.ok(m.code.made[0]?.shows.every((s) => s.content === 'новый\n'));
        assert.equal(m.tabs.selected, doc);
      },
      {
        hold: (command) => {
          if (command !== 'viewer.read' || held) return undefined;
          held = true;
          return new Promise<void>((resolve) => void (release = resolve));
        },
      },
    );
  });
});

describe('вид просмотра: переход к строке, ссылки, закрытие, тема', () => {
  it('переход к строке из поиска: после появления содержимого, один раз; повторное открытие того же файла на другой строке переходит снова', async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    const a = r.write('a.txt', '1\n2\n3\n4\n5\n');
    await mounted(t, async (m) => {
      await m.open(a, 4);
      await untilDom(() => m.code.made[0]?.reveals.length === 1, 'переход');
      assert.deepEqual(m.code.made[0]?.reveals, [4]);
      assert.ok((m.code.made[0]?.shows.length ?? 0) >= 1);
      await m.open(a, 2);
      await untilDom(() => m.code.made[0]?.reveals.length === 2, 'второй переход');
      assert.deepEqual(m.code.made[0]?.reveals, [4, 2]);
      assert.equal(m.code.made.length, 1, 'вкладка та же, редактор тот же');
      await m.open(a);
      await untilDom(() => (m.code.made[0]?.shows.length ?? 0) >= 3, 'без строки');
      assert.deepEqual(m.code.made[0]?.reveals, [4, 2], 'без строки никуда не переходим');
    });
  });

  it('переход идёт после показа содержимого, а не до него: первым обращением к редактору всегда show', async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    const a = r.write('a.txt', '1\n2\n');
    await mounted(t, async (m) => {
      await m.open(a, 2);
      await untilDom(() => m.code.made[0]?.reveals.length === 1, 'переход');
      assert.deepEqual(m.code.made[0]?.calls, ['show', 'reveal:2']);
    });
  });

  it('ссылка в тексте: адрес уходит команде viewer.open-url; отказ команды показан строкой ошибки вида', async () => {
    using r = repo();
    await using t = await rig({ os: { shell: { openPath: async () => undefined, openExternal: async () => undefined } } });
    await t.setProject([r.dir]);
    await mounted(t, async (m) => {
      await m.open(r.write('a.txt', 'см. https://example.org\n'));
      await untilDom(() => m.code.made[0], 'редактор');
      m.code.made[0]?.options.onLink('https://example.org/x');
      await untilDom(() => m.ui.commands.some((c) => c.name === 'viewer.open-url'), 'команда');
      assert.deepEqual(m.ui.commands.find((c) => c.name === 'viewer.open-url')?.args, ['https://example.org/x']);
      assert.equal(m.root.find('error').hidden, true);
      m.code.made[0]?.options.onLink('file:///etc/passwd');
      await untilDom(() => !m.root.find('error').hidden, 'ошибка');
      assert.match(m.root.find('error').textContent, /viewer\.open-url/);
    });
  });

  it('«Открыть в системе» просит у главной части открыть путь активной вкладки', async () => {
    using r = repo();
    const opened: string[] = [];
    await using t = await rig({ os: { shell: { openPath: async (p: string) => void opened.push(p), openExternal: async () => undefined } } });
    await t.setProject([r.dir]);
    await mounted(t, async (m) => {
      const a = r.write('a.txt');
      await m.open(a);
      await untilDom(() => m.code.made[0]?.shown, 'a');
      m.root.find('open-system').click();
      await untilDom(() => opened.length === 1, 'открыто');
      assert.deepEqual(opened, [a]);
    });
  });

  it('«Закрыть» убирает вкладку и снимает её редактор; закрытие человеком в окне - то же', async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    await mounted(t, async (m) => {
      const da = await m.open(r.write('a.txt'));
      await untilDom(() => m.code.made[0]?.shown, 'a');
      const db = await m.open(r.write('b.txt'));
      await untilDom(() => m.code.made[1]?.shown && m.tabs.selected === db, 'b');
      m.root.find('close').click();
      await untilDom(() => m.tabs.tabs.length === 1, 'закрыта');
      assert.equal(m.code.made[1]?.disposed, true);
      assert.equal(m.tabs.selected, da, 'остаётся оставшаяся вкладка');
      await t.kernel.closeDocument(da);
      await untilDom(() => m.tabs.tabs.length === 0, 'закрыта человеком');
      assert.equal(m.code.made[0]?.disposed, true);
      assert.equal(m.root.find('empty').hidden, false);
    });
  });

  it('тема окна: тёмная по токену при показе, смена темы доходит до всех редакторов; скрытие и показ вида перечитывают активный файл', async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    const a = r.write('a.txt', 'a1\n');
    await mounted(
      t,
      async (m) => {
        await m.open(a);
        await untilDom(() => m.code.made[0]?.shown, 'a');
        assert.equal(m.code.made[0]?.dark, true);
        assert.equal(m.code.made[0]?.options.fontFamily, 'Mono');
        m.ui.setTheme({ '--cy-scheme': 'light' });
        assert.equal(m.code.made[0]?.dark, false);
        writeFileSync(a, 'a2\n');
        m.ui.setVisible(false);
        await new Promise((r2) => setTimeout(r2, 30));
        assert.equal(m.code.made[0]?.shown?.content, 'a1\n', 'скрытый вид не читает');
        m.ui.setVisible(true);
        await untilDom(() => m.code.made[0]?.shown?.content === 'a2\n', 'перечитано при показе');
      },
      { tokens: { '--cy-scheme': 'dark', '--cy-font-mono': 'Mono' } },
    );
  });

  it('снятие вида снимает редакторы и слушателей: сообщения после dispose ничего не меняют', async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    await mounted(t, async (m) => {
      await m.open(r.write('a.txt'));
      await untilDom(() => m.code.made[0]?.shown, 'a');
      m.dispose();
      assert.equal(m.code.made[0]?.disposed, true);
      const before = m.ui.commands.length;
      await m.open(r.write('b.txt'));
      await new Promise((r2) => setTimeout(r2, 50));
      assert.equal(m.ui.commands.length, before, 'после снятия вид команд не шлёт');
    });
  });
});

describe('порты вида', () => {
  it('сравнение нужно, только когда HEAD есть и отличается', () => {
    assert.equal(differsFromHead('a', null), false);
    assert.equal(differsFromHead('a', 'a'), false);
    assert.equal(differsFromHead('a', 'b'), true);
    assert.equal(differsFromHead('a', ''), true, 'пустой HEAD - тоже отличие');
  });

  it('язык по имени файла: точное имя раньше расширения, регистр не важен, неизвестное - plaintext', () => {
    const languages = [
      { id: 'dockerfile', filenames: ['Dockerfile'] },
      { id: 'typescript', extensions: ['.ts', '.tsx'] },
      { id: 'markdown', extensions: ['.md'] },
      { id: 'shell', extensions: ['.sh'], filenames: ['.bashrc'] },
    ];
    assert.equal(languageOf(languages, '/r/Dockerfile'), 'dockerfile');
    assert.equal(languageOf(languages, '/r/DOCKERFILE'), 'dockerfile');
    assert.equal(languageOf(languages, '/r/src/App.TSX'), 'typescript');
    assert.equal(languageOf(languages, '/r/.bashrc'), 'shell');
    assert.equal(languageOf(languages, '/r/README'), 'plaintext');
    assert.equal(languageOf(languages, '/r/a.unknown'), 'plaintext');
    assert.equal(languageOf(languages, '/r/.md'), 'markdown');
  });
});

describe('вид просмотра: Monaco грузится по требованию', () => {
  /** Загрузчик редактора, который тест отпускает сам; `calls` - сколько раз вид его просил. */
  function gate() {
    let open!: () => void;
    const loaded = new Promise<void>((resolve) => (open = resolve));
    const state = { calls: 0, open, ready: () => (state.calls++, loaded) };
    return state;
  }

  it('без открытых файлов и на документе Markdown редактор не грузится; код ждёт загрузки', async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    const monaco = gate();
    await mounted(
      t,
      async (m) => {
        await untilDom(() => !m.root.find('empty').hidden, 'подсказка');
        await m.open(r.write('a.md', '# Док\n'));
        await untilDom(() => m.md.rendered[0], 'документ');
        assert.equal(monaco.calls, 0);
        await m.open(r.write('b.ts', 'let b;\n'));
        await untilDom(() => monaco.calls > 0, 'вид попросил редактор');
        assert.equal(m.code.made.length, 0, 'редактор не создаётся до загрузки');
        monaco.open();
        await untilDom(() => m.code.made[0]?.shown, 'содержимое после загрузки');
      },
      { ready: monaco.ready },
    );
  });

  it('«Править» и «Сравнение» документа Markdown ждут загрузки редактора', async () => {
    using r = repo();
    await using t = await rig();
    const file = r.write('a.md', 'было\n');
    r.git('add', '.');
    r.git('commit', '-m', 'первый');
    r.write('a.md', 'стало\n');
    await t.setProject([r.dir]);
    for (const [button, made] of [
      ['md-edit', 'text'],
      ['md-diff', 'code'],
    ] as const) {
      const monaco = gate();
      await mounted(
        t,
        async (m) => {
          await m.open(file);
          await untilDom(() => m.md.rendered[0], 'документ');
          const editors = () => (made === 'text' ? m.md.text.made.length : m.code.made.length);
          m.root.find(button).click();
          await untilDom(() => monaco.calls > 0, 'вид попросил редактор');
          assert.equal(editors(), 0, `${button}: редактор не создаётся до загрузки`);
          monaco.open();
          await untilDom(() => editors() === 1, `${button}: редактор после загрузки`);
        },
        { ready: monaco.ready },
      );
    }
  });
});
