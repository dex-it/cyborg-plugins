// Вид «Сессии»: состояние и заголовок вкладки из меток (FR-1014, FR-2013), порядок, закрытие, клавиатура (tabs, reorder, neighbor, title, panel-return).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { InlinePlugin } from '@cyborg-harness/testing';
import { until, type FakeElement } from './dom.ts';
import { rig, type ProjectsFake, type Rig } from './kit.ts';
import { labelOf, mounted, titleOf } from './ui-kit.ts';

const task = (key: string, title: string, status = 'открыта') => ({ key, title, status, url: `https://tracker/${key}` });

/** Подставной trackers: только команды возврата к списку; пустой ключ ничего не открывает, как у настоящего. */
function fakeTrackers(): { plugin: InlinePlugin; calls: [string, string][] } {
  const calls: [string, string][] = [];
  return {
    calls,
    plugin: {
      manifest: { id: 'trackers', version: '1.0.0', engines: { cyborg: '^1' }, commands: { 'trackers.tasks.reveal': { args: ['string'], callers: 'plugins' }, 'trackers.mrs.reveal': { args: ['string'], callers: 'plugins' } } },
      module: {
        activate(ctx) {
          for (const name of ['trackers.tasks.reveal', 'trackers.mrs.reveal']) ctx.commands.register(name, (key) => void (String(key) !== '' && calls.push([name, String(key)])));
          return undefined;
        },
      },
    },
  };
}

describe('вид «Сессии»: состояние и заголовок вкладки из меток', () => {
  it('FR-1031: с trackers на вкладке с задачей или MR есть кнопка «К #N в списке», нажатие зовёт список; без привязки её нет', async () => {
    const trackers = fakeTrackers();
    await using r = await rig({ extra: [trackers.plugin] });
    const { sessionId } = await r.sessions.create({ cwd: r.repoA });
    await mounted(r, async (m) => {
      await until(() => m.tabs().length === 1, 'вкладка');
      const button = (): FakeElement => (m.tabs()[0] as FakeElement).byClass('return')[0] as FakeElement;
      assert.equal(button().hidden, true);
      await r.sessions.setLabels(sessionId, { task: task('p1\u00007', '#7 Задача') });
      await until(() => button().hidden === false, 'кнопка задачи');
      assert.equal(button().textContent, 'К #7 в списке');
      button().click();
      await until(() => trackers.calls.length === 1, 'вызов списка задач');
      await r.sessions.setLabels(sessionId, { mr: task('p1\u0000!3', '!3 Правка') });
      await until(() => button().textContent === 'К !3 в списке', 'кнопка MR');
      button().click();
      await until(() => trackers.calls.length === 2, 'вызов списка MR');
      assert.deepEqual(trackers.calls, [['trackers.tasks.reveal', 'p1\u00007'], ['trackers.mrs.reveal', 'p1\u0000!3']]);
    });
  });

  it('FR-1031: без trackers кнопки возврата нет', async () => {
    await using r = await rig();
    await r.sessions.create({ cwd: r.repoA, labels: { task: task('p1\u00007', '#7 Задача') } });
    await mounted(r, async (m) => {
      await until(() => m.tabs()[0]?.getAttribute('data-return') === 'К #7 в списке', 'привязка дошла до вида');
      assert.equal((m.tabs()[0] as FakeElement).byClass('return')[0]?.hidden, true);
    });
  });

  it('работает, ждёт, вышла: состояние на вкладке; метки собирают заголовок «CC1 · #7 Название · открыта» и подсказку, выход снимает привязку', async () => {
    await using r = await rig();
    const { sessionId } = await r.sessions.create({ cwd: r.repoA });
    const proc = r.last();
    await mounted(r, async (m) => {
      await until(() => m.tabs().length === 1, 'вкладка');
      const tab = m.tabs()[0] as FakeElement;
      await r.armed(proc);
      await r.hook(proc, { hook_event_name: 'PostToolUse', tool_name: 'Edit' });
      await until(() => tab.getAttribute('data-state') === 'working', 'работает');
      await r.hook(proc, { hook_event_name: 'Notification', notification_type: 'permission_prompt' });
      await until(() => tab.getAttribute('data-state') === 'waiting', 'ждёт');
      assert.match(tab.getAttribute('aria-label') ?? '', /ждёт: Просит разрешение/);
      // метки: заголовок и подсказка, кнопка возврата к списку
      await r.sessions.setLabels(sessionId, { task: task('p1#7', '#7 Дерево файлов') });
      await until(() => labelOf(tab) === 'Claude Code 1 · #7 Дерево файлов · открыта', 'заголовок задачи');
      assert.match(tab.title, /https:\/\/tracker\/p1#7/);
      assert.equal(tab.getAttribute('data-return'), 'К #7 в списке');
      await r.sessions.setLabels(sessionId, { mr: task('p1!3', '!3 Дерево', 'workflow::review, открыт') });
      await until(() => labelOf(tab) === 'Claude Code 1 · #7 Дерево файлов · открыта · !3 Дерево · workflow::review, открыт', 'заголовок задачи и MR');
      // выход: привязка снята, заголовок прежний, вкладка остаётся с предложением восстановить
      proc.exit(0);
      await until(() => tab.getAttribute('data-state') === 'exited', 'вышла');
      await until(() => labelOf(tab) === 'Claude Code 1 · repo-a', 'привязка снята');
      const notice = m.root.byClass('notice')[0] as FakeElement;
      assert.equal(notice.hidden, false);
      assert.match(notice.children[0]?.textContent ?? '', /Сессия завершена \(код 0\)/);
    });
    r.clean();
  });

  it('заголовок вкладки с метками собирается только в виде: документ окна его не получает', async () => {
    await using r = await rig();
    await r.sessions.create({ cwd: r.repoA, labels: { task: task('p1#7', '#7 Уник-название') } });
    await mounted(r, async (m) => {
      await until(() => m.tabs()[0] && labelOf(m.tabs()[0] as FakeElement).includes('Уник-название'), 'заголовок виден в виде');
      assert.ok(!JSON.stringify(r.kernel.documents).includes('Уник'));
    });
  });
});

describe('вид «Сессии»: порядок вкладок, закрытие, клавиатура', () => {
  const three = async (r: Rig): Promise<void> => {
    for (const cwd of [r.repoA, r.repoB, r.repoA]) await r.sessions.create({ cwd });
  };
  const drag = (from: FakeElement, to: FakeElement): void => {
    const dataTransfer = { setData() {}, effectAllowed: '', dropEffect: '' };
    from.fire('dragstart', { dataTransfer });
    to.fire('dragover', { dataTransfer });
    to.fire('drop', { dataTransfer });
    from.fire('dragend', { dataTransfer });
  };

  it('перетаскивание вкладки меняет порядок и запоминает его в памяти вида; после перезапуска вида порядок тот же', async () => {
    await using r = await rig();
    await three(r);
    let remembered: unknown;
    await mounted(r, async (m) => {
      await until(() => m.tabs().length === 3, 'три вкладки');
      assert.deepEqual(m.tabs().map(labelOf), ['Claude Code 1 · repo-a', 'Claude Code 2 · repo-b', 'Claude Code 3 · repo-a']);
      drag(m.tabs()[0] as FakeElement, m.tabs()[2] as FakeElement);
      assert.deepEqual(m.tabs().map(labelOf), ['Claude Code 2 · repo-b', 'Claude Code 3 · repo-a', 'Claude Code 1 · repo-a']);
      await until(() => m.ui.state.saved.length > 0, 'порядок записан в память вида');
      remembered = m.ui.state.value;
    });
    await mounted(
      r,
      async (m) => {
        await until(() => m.tabs().length === 3, 'три вкладки после перезапуска вида');
        assert.deepEqual(m.tabs().map(labelOf), ['Claude Code 2 · repo-b', 'Claude Code 3 · repo-a', 'Claude Code 1 · repo-a']);
      },
      { state: remembered },
    );
  });

  it('стрелки переводят фокус по вкладкам (tablist), выбранная вкладка одна в порядке табуляции', async () => {
    await using r = await rig();
    await three(r);
    await mounted(r, async (m) => {
      await until(() => m.tabs().length === 3, 'три вкладки');
      const [a, b, c] = m.tabs() as [FakeElement, FakeElement, FakeElement];
      assert.equal(m.root.find('strip').getAttribute('role'), 'tablist');
      assert.deepEqual([a, b, c].map((t) => t.tabIndex), [-1, -1, 0], 'выбрана последняя вкладка');
      const ev = a.fire('keydown', { key: 'ArrowRight' });
      assert.ok(ev.prevented);
      assert.equal(b.focused, 1);
      c.fire('keydown', { key: 'ArrowRight' });
      assert.equal(a.focused, 1, 'по кругу');
      b.fire('click');
      assert.deepEqual([a, b, c].map((t) => t.getAttribute('aria-selected')), ['false', 'true', 'false']);
    });
  });

  it('выбранная вкладка прокручивается в видимую часть полосы минимальным сдвигом (FR-10009)', async () => {
    await using r = await rig();
    await three(r);
    await mounted(r, async (m) => {
      await until(() => m.tabs().length === 3, 'три вкладки');
      const [a] = m.tabs() as [FakeElement];
      const before = a.scrolled.length;
      a.fire('click');
      assert.deepEqual(a.scrolled.slice(before), [{ block: 'nearest', inline: 'nearest' }]);
    });
  });

  it('закрытие работающей сессии спрашивает слой ядра, вышедшей - нет; после закрытия выбирается сосед справа, у последней - слева', async () => {
    await using r = await rig();
    await three(r);
    await mounted(r, async (m) => {
      await until(() => m.tabs().length === 3, 'три вкладки');
      const [a, b, c] = m.tabs() as [FakeElement, FakeElement, FakeElement];
      b.fire('click');
      (b.byClass('close')[0] as FakeElement).fire('click');
      assert.equal(titleOf(await m.ui.answer('no')), 'Сессия ещё работает');
      assert.equal(m.tabs().length, 3, 'отмена: вкладка осталась, процесс жив');
      assert.equal(r.pty.procs[1]?.killed, undefined);
      (b.byClass('close')[0] as FakeElement).fire('click');
      await m.ui.answer('yes');
      await until(() => m.tabs().length === 2, 'вкладка закрыта');
      assert.equal(r.pty.procs[1]?.killed, 'SIGHUP', 'процесс завершён');
      assert.equal(c.getAttribute('aria-selected'), 'true', 'сосед справа');
      // последняя вкладка: сосед слева; процесс вышел сам - вопроса нет
      r.pty.procs[2]?.exit(0);
      await until(() => c.getAttribute('data-state') === 'exited', 'вышла');
      (c.byClass('close')[0] as FakeElement).fire('click');
      await until(() => m.tabs().length === 1, 'закрыта без вопроса');
      assert.equal(r.kernel.window.dialog, undefined);
      assert.equal(a.getAttribute('aria-selected'), 'true', 'сосед слева');
      assert.equal(r.kernel.documents.length, 1, 'документ закрытой вкладки убран из окна');
    });
  });
});

describe('вид «Сессии»: вкладки выбранного проекта (FR-10011)', () => {
  it('полоса и сосед после закрытия - по проекту; смена проекта включает его вкладку, без вкладок - пустой экран; показ чужой сессии переключает проект', async () => {
    let fake: ProjectsFake | undefined;
    const choose = (id: string): void => {
      fake!.selectedId = id;
      fake!.select(id);
    };
    const projectsPlugin: InlinePlugin = {
      manifest: { id: 'projects', version: '1.0.0', engines: { cyborg: '^1' }, commands: { 'projects.select': { args: ['string'], callers: 'plugins' } } },
      module: {
        activate(ctx) {
          ctx.commands.register('projects.select', (id) => choose(String(id)));
          return undefined;
        },
      },
    };
    await using r = await rig({ extra: [projectsPlugin] });
    fake = r.projects;
    r.projects.others.push({ id: 'p2', repos: [r.repoB] });
    const first = await r.sessions.create({ cwd: r.repoA });
    await r.sessions.create({ cwd: r.repoA });
    choose('p2');
    await r.sessions.create({ cwd: r.repoB });
    choose('p1');
    await mounted(r, async (m) => {
      const visible = (): string[] => m.tabs().filter((t) => !t.hidden).map(labelOf);
      const selected = (): string[] => m.tabs().filter((t) => t.getAttribute('aria-selected') === 'true').map(labelOf);
      await until(() => m.tabs().length === 3, 'три вкладки');
      assert.deepEqual(visible(), ['Claude Code 1 · repo-a', 'Claude Code 2 · repo-a']);
      assert.deepEqual(selected(), ['Claude Code 2 · repo-a']);
      m.tabs()[0]!.fire('click');

      choose('p2');
      await until(() => visible().join() === 'Claude Code 3 · repo-b', 'полоса проекта p2');
      assert.deepEqual(selected(), ['Claude Code 3 · repo-b']);
      choose('p1');
      await until(() => visible().length === 2, 'полоса проекта p1');
      assert.deepEqual(selected(), ['Claude Code 1 · repo-a'], 'возврат на последнюю вкладку проекта');

      // Закрытие последней вкладки проекта не уводит в чужой.
      choose('p2');
      await until(() => selected().join() === 'Claude Code 3 · repo-b', 'вкладка p2');
      m.tabs()[2]!.byClass('close')[0]!.fire('click');
      await m.ui.answer('yes');
      await until(() => m.tabs().length === 2, 'вкладка закрыта');
      assert.deepEqual([visible(), selected()], [[], []]);
      assert.equal(m.root.find('empty').hidden, false, 'пустой экран проекта');

      await r.sessions.reveal(first.sessionId);
      await until(() => selected().join() === 'Claude Code 1 · repo-a', 'показ сессии другого проекта');
      assert.equal(r.projects.selectedId, 'p1');
      assert.equal(m.root.find('empty').hidden, true);
    });
  });
});
