// Окно на подставном DOM: области, «Проверить связь» только по кнопке, Escape, память вида, фильтр, высота окна.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FakeElement, until, withDocument } from './dom.ts';
import { openWindow, rig, type Opened, type Rig } from './kit.ts';

async function show(t: Rig, item: string, body: (root: FakeElement, opened: Opened) => Promise<void>, state?: unknown): Promise<void> {
  const { mount } = await import('../ui/extensions.ts');
  await withDocument(async () => {
    const opened = await openWindow(t, item, state);
    const root = new FakeElement('div');
    root.mounted = true;
    const view = mount(root as unknown as HTMLElement, opened.ctx);
    try {
      await until(() => !root.find('ext-status').textContent.startsWith('Читаю'), 'сводка прочитана');
      await body(root, opened);
    } finally {
      view.dispose();
      if (t.kernel.window.modal) t.kernel.closeModal('claude-extensions', 'extensions', undefined);
      await opened.done;
    }
  });
}

const labels = (root: FakeElement): string[] => root.byClass('ext-label').map((e) => e.textContent);
const probes = (t: Rig): number => t.calls().filter((c) => c.args === 'mcp list').length;

describe('окно расширений', () => {
  it('«Серверы MCP»: открытие и перечитывание связь не проверяют, кнопка - проверяет и показывает состояние', async () => {
    await using t = await rig();
    await show(t, 'mcp', async (root) => {
      assert.ok(labels(root).includes('smk-mcp'));
      root.find('ext-refresh').click();
      await until(() => labels(root).includes('smk-mcp'), 'перечитано');
      assert.equal(probes(t), 0);
      assert.equal(root.find('ext-probe').hidden, false);
      root.find('ext-probe').click();
      await until(() => root.find('ext-status').textContent.includes('Связь проверена'), 'проверено');
      assert.equal(probes(t), 1);
      assert.ok(labels(root).includes('claude.ai Gmail'));
      assert.ok(root.byClass('ext-badge').some((b) => b.textContent === 'подключён'));
    });
  });

  it('без сессии «Сессия» недоступна и действует «Проект»; выбор и переключатели помнятся в памяти вида', async () => {
    await using t = await rig();
    await show(
      t,
      'installed',
      async (root, opened) => {
        assert.equal(root.find('ext-view-session').disabled, true);
        assert.equal(root.find('ext-view-project').getAttribute('aria-pressed'), 'true');
        assert.equal(root.find('ext-regex').getAttribute('aria-pressed'), 'true');
        root.find('ext-case').click();
        assert.deepEqual(opened.saved.at(-1), { tab: 'installed', view: 'session', regex: true, caseSensitive: true });
        root.find('ext-view-everywhere').click();
        assert.match(root.find('ext-note').textContent, /во всех проектах и воркспейсах/);
        const filter = root.find('ext-filter');
        filter.value = '(a+)+';
        filter.fire('input');
        assert.equal(filter.getAttribute('aria-invalid'), 'true');
        assert.match(root.find('ext-status').textContent, /квантор над группой/);
      },
      { view: 'session', regex: true },
    );
  });

  it('Escape сначала закрывает форму действия, потом окно; «Подключить магазин…» проверяет адрес до запуска', async () => {
    await using t = await rig();
    await show(t, 'marketplaces', async (root) => {
      root.find('ext-add-market').click();
      const source = root.find('ext-action-source');
      source.value = 'http://x.io/m';
      root.find('ext-action-run').click();
      assert.match(root.find('ext-action-result').textContent, /только https/);
      assert.ok(!t.calls().some((c) => c.args.startsWith('plugin marketplace add')));
      source.value = 'owner/repo';
      source.fire('keydown', { key: 'Enter' });
      await until(() => root.find('ext-action-result').textContent === 'Магазин подключён', 'подключён');
      assert.ok(t.calls().some((c) => c.args === 'plugin marketplace add owner/repo --scope local --json'));
      source.fire('keydown', { key: 'Escape' });
      assert.equal(root.find('ext-action').hidden, true);
      assert.ok(t.kernel.window.modal);
      root.find('ext-filter').fire('keydown', { key: 'Escape' });
      await until(() => !t.kernel.window.modal, 'окно закрыто');
    });
  });

  it('высота меняется с клавиатуры и помнится до следующего открытия', async () => {
    await using t = await rig();
    await show(t, 'marketplaces', async (root, opened) => {
      assert.equal(opened.data.height, 600);
      const grip = root.find('ext-grip');
      grip.fire('keydown', { key: 'ArrowDown' });
      grip.fire('keydown', { key: 'ArrowDown', shiftKey: true });
      assert.deepEqual(opened.heights, [616, 680]);
      await until(async () => opened.commands.filter((c) => c.name === 'claude-extensions.size').length === 2, 'записано');
    });
    await show(t, 'marketplaces', async (root, opened) => {
      assert.equal(opened.data.height, 680);
      root.find('ext-grip').fire('keydown', { key: 'Home' });
      assert.deepEqual(opened.heights, [600]);
    });
  });

  it('отключение магазина называет удаляемые плагины; отказ claude остаётся в форме и повторяется; ссылка открывается; щелчок сворачивает', async () => {
    await using t = await rig();
    await show(t, 'marketplaces', async (root, opened) => {
      const row = () => root.byClass('ext-row').find((r) => r.byClass('ext-label')[0]?.textContent === 'smoke-market')!;
      const button = (label: string) => row().findAll((e) => e.tagName === 'BUTTON' && e.textContent === label)[0]!;
      assert.equal(row().getAttribute('aria-expanded'), 'false');
      row().click();
      assert.equal(row().getAttribute('aria-expanded'), 'true');
      assert.ok(labels(root).includes('smk-remote'));
      button('Отключить…').click();
      assert.match(root.find('ext-action-text').textContent, /удалит установленные из него плагины: smk-plugin/);
      assert.equal(root.find('ext-action-scope-field').hidden, true);
      assert.equal(root.find('ext-action-dir-field').hidden, true);
      root.find('ext-action-cancel').click();
      assert.equal(root.find('ext-action').hidden, true);
      button('Отключить…').click();
      root.find('ext-action-run').click();
      await until(() => opened.commands.some((c) => c.name === 'claude-extensions.act'), 'вызвано');
      await until(() => root.find('ext-action-cancel').textContent === 'Закрыть', 'выполнено');
      assert.ok(t.calls().some((c) => c.args.startsWith('plugin marketplace remove smoke-market')));

      // Отказ действия: текст остаётся в форме, кнопка снова доступна.
      root.find('ext-add-market').click();
      root.find('ext-action-scope').value = 'user';
      root.find('ext-action-scope').fire('change');
      assert.equal(root.find('ext-action-dir-field').hidden, true);
      opened.ctx.commands.run = async () => Promise.reject(new Error('claude упал'));
      root.find('ext-action-source').value = 'owner/repo';
      root.find('ext-action-run').click();
      await until(() => root.find('ext-action-result').textContent === 'claude упал', 'отказ показан');
      assert.equal(root.find('ext-action-run').disabled, false);

      // Отказ проверки связи и чтения виден строкой состояния.
      root.find('ext-tabs').fire('cy-select', { detail: { id: 'mcp' } });
      root.find('ext-probe').click();
      await until(() => root.find('ext-status').textContent.includes('Проверка: claude упал'), 'проверка');
      opened.ctx.commands.run = async () => Promise.reject(new Error('чтение упало'));
      root.find('ext-refresh').click();
      await until(() => root.find('ext-status').textContent.includes('чтение упало'), 'чтение');
      assert.ok(!labels(root).includes('smk-mcp'));
    });
  });

  it('высота тянется мышью по экрану и записывается только после сдвига; двойной щелчок возвращает высоту по умолчанию', async () => {
    await using t = await rig();
    await show(t, 'marketplaces', async (root, opened) => {
      const grip = root.find('ext-grip');
      const sizes = () => opened.commands.filter((c) => c.name === 'claude-extensions.size').map((c) => c.args[0]);
      grip.fire('pointerdown', { button: 2, screenY: 0 });
      grip.fire('pointerdown', { button: 0, screenY: 100, pointerId: 1 });
      grip.fire('pointermove', { screenY: 100 });
      grip.fire('pointerup');
      assert.deepEqual([opened.heights, sizes()], [[], []]);
      grip.fire('pointerdown', { button: 0, screenY: 100, pointerId: 1 });
      grip.fire('pointermove', { screenY: -900 });
      grip.fire('pointermove', { screenY: 150 });
      grip.fire('pointerup');
      grip.fire('pointermove', { screenY: 500 });
      assert.deepEqual([opened.heights, sizes()], [[320, 650], [650]]);
      grip.fire('dblclick');
      grip.fire('keydown', { key: 'ArrowUp' });
      grip.fire('keydown', { key: 'Tab' });
      assert.deepEqual(opened.heights.slice(2), [600, 584]);
      root.find('ext-close').click();
      await until(() => !t.kernel.window.modal, 'окно закрыто');
    });
  });
});

describe('окно расширений: открытие', () => {
  const listings = (t: Rig): number => t.calls().filter((c) => c.args === 'plugin marketplace list --json').length;

  it('чтение начинается вместе с открытием окна, и первый запрос вида получает его, а не запускает claude второй раз', async () => {
    await using t = await rig();
    const opened = await openWindow(t, 'marketplaces');
    try {
      // Вида ещё нет: читает главная часть, пока грузится кадр.
      await until(() => listings(t) === 1, 'claude запущен до запроса вида');
      const reply = (await t.run('claude-extensions.load', { dirs: opened.data.context.repos })) as { marketplaces: unknown[] };
      assert.ok(reply.marketplaces.length > 0);
      assert.equal(listings(t), 1);
      await t.run('claude-extensions.load', { dirs: opened.data.context.repos });
      assert.equal(listings(t), 2, 'следующий запрос читает заново');
    } finally {
      t.kernel.closeModal('claude-extensions', 'extensions', undefined);
      await opened.done;
    }
  });

  it('повторное открытие сразу показывает прошлое чтение, пока идёт новое (ai-cyborg: ExtensionsDialog.open)', async () => {
    await using t = await rig();
    await show(t, 'marketplaces', async () => undefined);
    const { mount } = await import('../ui/extensions.ts');
    await withDocument(async () => {
      const opened = await openWindow(t, 'installed');
      const root = new FakeElement('div');
      root.mounted = true;
      let release = (): void => undefined;
      const held = new Promise<void>((resolve) => (release = resolve));
      const commands = {
        run: async (command: string, ...args: unknown[]) => {
          const reply = await opened.ctx.commands.run(command, ...args);
          if (command === 'claude-extensions.load') await held;
          return reply;
        },
      };
      const view = mount(root as unknown as HTMLElement, { ...opened.ctx, commands } as typeof opened.ctx);
      try {
        await until(() => labels(root).includes('smk-plugin'), 'прошлое чтение на экране');
        assert.match(root.find('ext-status').textContent, /^Читаю/);
        release();
        await until(() => !root.find('ext-status').textContent.startsWith('Читаю'), 'новое чтение');
        assert.ok(labels(root).includes('smk-plugin'));
      } finally {
        release();
        view.dispose();
        t.kernel.closeModal('claude-extensions', 'extensions', undefined);
        await opened.done;
      }
    });
  });
});
