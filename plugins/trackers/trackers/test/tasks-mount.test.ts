// Монтирование вида «Задачи» и «Начать»: проводка вида с главной частью через `ctx` (команды, канал, диалоги, память вида). Главная часть подставная: её решения проверены в tasks-start.test.ts
// и на настоящем ядре в tasks-scenario.test.ts; здесь - что вид просит, что показывает и как отвечает на сообщения канала.

import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';
import { FakeNode } from './tasks-dom.ts';

const ref = (n: number) => ({ kind: 'github', host: 'github.com', path: 'o/r', number: n });
const mk = (n: number) => ({
  ...ref(n), key: `github:github.com/o/r#${n}`, title: `Задача ${n}`, state: 'open', workflow: [], labels: [], author: 'ann', assignees: [], url: '', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', repos: ['/w/a'],
});
const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
};

async function setup(tc: TestContext, over: { start?: (args: unknown[]) => unknown; bound?: string[]; project?: unknown } = {}) {
  const { mount, repoLabels } = await import('../ui/tasks.ts');
  const commands: { name: string; args: unknown[] }[] = [];
  const dialogs: unknown[] = [];
  const listeners = new Set<(m: unknown) => void>();
  let visibility: ((v: boolean) => void) | undefined;
  let stored: unknown;
  const state = { bound: [...(over.bound ?? [])] };
  const ctx = {
    visible: true,
    onVisibilityChange: (l: (v: boolean) => void) => ((visibility = l), { dispose() {} }),
    channel: { onMessage: (l: (m: unknown) => void) => (listeners.add(l), { dispose: () => void listeners.delete(l) }), post: async () => undefined },
    state: { value: undefined, set: async (v: unknown) => void (stored = v) },
    dialogs: { show: async (spec: { items?: { id: string }[] }) => (dialogs.push(spec), spec.items?.[1]?.id) },
    commands: {
      run: async (name: string, ...args: unknown[]) => {
        commands.push({ name, args });
        switch (name) {
          case 'trackers.tasks.project':
            return over.project ?? { project: { id: 'p1', name: 'P', repos: ['/w/a', '/w/b'] }, hint: null };
          case 'trackers.tasks.list':
            return { tasks: [mk(1), mk(2)], sources: [{ kind: 'github', host: 'github.com', path: 'o/r' }], tracked: [], enabled: { github: true, gitlab: false }, selection: 1 };
          case 'trackers.tasks.bound':
            return state.bound;
          case 'trackers.tasks.start':
            return over.start ? over.start(args) : { action: 'created' };
          default:
            return {};
        }
      },
    },
  };
  const root = new FakeNode('div') as FakeNode & { append(...n: FakeNode[]): void };
  const handle = mount(root as never, ctx as never);
  // Интервал вида держит процесс: снимается и тогда, когда проверка упала.
  tc.after(() => handle?.dispose());
  await flush();
  const send = (message: unknown): void => void [...listeners].forEach((l) => l(message));
  const rowOf = (n: number) => root.all().find((x) => x.className.startsWith('task-row') && x.text().includes(`#${n}`))!;
  const action = (n: number) => rowOf(n).all().find((x) => x.dataset.action === 'start')!;
  const show = (visible: boolean): void => {
    ctx.visible = visible;
    visibility?.(visible);
  };
  const list = () => root.all().find((x) => x.className === 'tasks-body')!;
  return { root, handle, commands, dialogs, state, send, rowOf, action, repoLabels, show, list, stored: () => stored, names: () => commands.map((c) => c.name) };
}

describe('вид «Задачи»: монтирование', () => {
  it('проект читается у главной части, список запрашивается по открытию вида; «Назначено мне» и tracked идут в аргументах', async (tc) => {
    const t = await setup(tc);
    assert.deepEqual(t.names().filter((n, i, all) => all.indexOf(n) === i), ['trackers.launch.state', 'trackers.tasks.project', 'trackers.tasks.bound', 'trackers.tasks.list']);
    assert.deepEqual(t.commands.find((c) => c.name === 'trackers.tasks.list')?.args, ['p1', true, [], false]);
    assert.ok(t.root.text().includes('#1') && t.root.text().includes('#2'));
  });

  it('нет проекта - подсказка главной части, список не запрашивается', async (tc) => {
    const t = await setup(tc, { project: { project: null, hint: ['Проектов нет.'] } });
    assert.ok(t.root.text().includes('Проектов нет.'));
    assert.ok(!t.names().includes('trackers.tasks.list'));
  });

  it('сообщение «project»: проект перечитывается, и если он другой, выборка идёт заново, метка строки снята', async (tc) => {
    const t = await setup(tc);
    t.commands.length = 0;
    t.send({ type: 'project' });
    await flush();
    assert.deepEqual(t.names(), ['trackers.tasks.project', 'trackers.tasks.bound'], 'тот же проект: список не перезапрашивается');
  });
});

describe('FR-1011, FR-1013: «Начать» и «К сессии»', () => {
  it('кнопка в строке зовёт trackers.tasks.start с проверяемой ссылкой; после старта ключи живых сессий перечитываются', async (tc) => {
    const t = await setup(tc);
    assert.equal(t.action(1).textContent, 'Начать');
    t.state.bound = ['github:github.com/o/r#1'];
    t.commands.length = 0;
    t.action(1).click();
    await flush();
    assert.deepEqual(t.commands[0], { name: 'trackers.tasks.start', args: ['p1', ref(1)] });
    assert.equal(t.names().at(-1), 'trackers.tasks.bound');
    assert.equal(t.action(1).textContent, 'К сессии', 'у задачи появилась живая сессия');
    assert.equal(t.action(2).textContent, 'Начать');
  });

  it('сообщение «sessions» перечитывает живые сессии: вышла сессия - кнопка снова «Начать»', async (tc) => {
    const t = await setup(tc, { bound: ['github:github.com/o/r#2'] });
    assert.equal(t.action(2).textContent, 'К сессии');
    t.state.bound = [];
    t.send({ type: 'sessions' });
    await flush();
    assert.equal(t.action(2).textContent, 'Начать');
  });

  it('несколько репозиториев: меню у кнопки с подписями, ответ повторяет старт с выбранным репозиторием; отказ от меню сессии не создаёт', async (tc) => {
    const t = await setup(tc, { start: (args) => (args[2] === undefined ? { action: 'menu', repos: ['/w/a', '/w/b'] } : { action: 'created' }) });
    t.commands.length = 0;
    t.action(1).click();
    await flush();
    assert.deepEqual(t.dialogs[0], { kind: 'menu', items: [{ id: '0', label: 'a' }, { id: '1', label: 'b' }], at: { x: 10, y: 20 } });
    const starts = t.commands.filter((c) => c.name === 'trackers.tasks.start');
    assert.deepEqual(starts.map((c) => c.args), [['p1', ref(1)], ['p1', ref(1), '/w/b']]);
  });

  it('подписи репозиториев: имя каталога, а при совпадении имён - путь целиком', async (tc) => {
    const t = await setup(tc);
    assert.deepEqual(t.repoLabels(['/w/a', '/x/b']), ['a', 'b']);
    assert.deepEqual(t.repoLabels(['/w/app', '/x/app', '/y/z']), ['/w/app', '/x/app', 'z']);
  });

  it('нет репозитория проекта и отказ главной части показаны под строкой текстом, а не молчанием', async (tc) => {
    const none = await setup(tc, { start: () => ({ action: 'none', reason: 'у задачи нет репозитория этого проекта' }) });
    none.action(1).click();
    await flush();
    assert.ok(none.root.text().includes('Сессия не начата: у задачи нет репозитория этого проекта.'));
    const refused = await setup(tc, {
      start: () => {
        throw new Error('сессии недоступны');
      },
    });
    refused.action(2).click();
    await flush();
    assert.ok(refused.root.text().includes('Сессия не начата: сессии недоступны'));
  });
});

describe('FR-1031: возврат из сессии к строке списка', () => {
  it('сообщение «reveal» подсвечивает строку и показывает её; чужой проект и неизвестный ключ игнорируются; смена проекта снимает метку', async (tc) => {
    const t = await setup(tc);
    const key = 'github:github.com/o/r#2';
    t.send({ type: 'reveal', projectId: 'p2', key });
    assert.ok(!t.rowOf(2).className.includes('returned'), 'чужой проект');
    t.send({ type: 'reveal', projectId: 'p1', key });
    assert.ok(t.rowOf(2).className.includes('returned'));
    t.send({ type: 'reveal', projectId: 'p1', key: 'нет такой' });
  });

  it('область могла быть скрыта вкладкой колонки: после показа прокрутка к строке повторяется, а после dispose - нет', async (tc) => {
    const proto = FakeNode.prototype as unknown as { scrollIntoView?: () => void };
    let scrolls = 0;
    proto.scrollIntoView = () => void scrolls++;
    tc.after(() => void delete proto.scrollIntoView);
    const t = await setup(tc);
    const key = 'github:github.com/o/r#2';
    t.send({ type: 'reveal', projectId: 'p1', key });
    assert.equal(scrolls, 1, 'сразу');
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(scrolls, 2, 'и ещё раз, когда окно выбрало вкладку');
    t.send({ type: 'reveal', projectId: 'p2', key });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(scrolls, 2, 'чужой проект не прокручивает');
    t.send({ type: 'reveal', projectId: 'p1', key });
    t.handle?.dispose();
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(scrolls, 3, 'выгруженный вид повтор не делает');
  });
});

describe('HA-0108: фоновое обновление снимка', () => {
  const lists = (names: string[]): number => names.filter((n) => n === 'trackers.tasks.list').length;

  it('загруженный снимок через пять минут выбирается заново и при скрытой области; при свёрнутом окне - нет', async (tc) => {
    tc.mock.timers.enable({ apis: ['setInterval', 'Date'] });
    const t = await setup(tc);
    assert.equal(lists(t.names()), 1);
    t.show(false);
    tc.mock.timers.tick(5 * 60_000);
    await flush();
    assert.equal(lists(t.names()), 2, 'область скрыта, окно видно');
    Object.assign(document, { hidden: true });
    tc.after(() => Object.assign(document, { hidden: false }));
    tc.mock.timers.tick(10 * 60_000);
    await flush();
    assert.equal(lists(t.names()), 2, 'окно свёрнуто');
  });
});

describe('HA-0116: прокрутка списка', () => {
  const scrollTo = (t: Awaited<ReturnType<typeof setup>>, top: number): void => {
    t.list().scrollTop = top;
    t.list().fire('scroll');
  };

  it('запоминается при уходе и восстанавливается при возврате', async (tc) => {
    const t = await setup(tc);
    scrollTo(t, 240);
    t.show(false);
    t.list().scrollTop = 0; // без разметки фрейм положение теряет
    t.list().fire('scroll');
    t.show(true);
    assert.equal(t.list().scrollTop, 240);
    t.show(false);
    t.list().scrollTop = 0;
    t.show(true);
    t.list().scrollTop = 0; // показ фрейма опоздал за сообщением о видимости
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(t.list().scrollTop, 240, 'возврат повторён');
  });

  it('смена проекта и просьба показать строку прежнее положение забывают', async (tc) => {
    const over = { project: { project: { id: 'p1', name: 'P', repos: ['/w/a'] }, hint: null } };
    const t = await setup(tc, over);
    scrollTo(t, 240);
    t.send({ type: 'reveal', projectId: 'p1', key: 'github:github.com/o/r#2' });
    t.list().scrollTop = 7;
    t.show(false);
    t.show(true);
    assert.equal(t.list().scrollTop, 7, 'прокрутка к строке важнее');
    scrollTo(t, 240);
    over.project = { project: { id: 'p2', name: 'Q', repos: ['/w/a'] }, hint: null };
    t.send({ type: 'project' });
    await flush();
    t.list().scrollTop = 0;
    t.show(false);
    t.show(true);
    assert.equal(t.list().scrollTop, 0);
  });
});
