// Вид «Задачи» на подменённом DOM (ai-cyborg: test/tasks-view.test.ts). Утверждения прежние. Меняется проводка: вместо `window.cyborg` вид получает команды (`TasksApi`) и настройки (`Prefs`) параметрами,
// детали и открытие идут через `api.details` и `api.open`. Тесты `TrackerPanel` (прокрутка вкладок, reveal панели) относились к панели с двумя вкладками, которой в плагине нет: вид каждого
// трекера - отдельная область ядра, скрытая область не отмонтируется и прокрутку держит сама; возврат к строке (`reveal`, `mark`) проверен на виде.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

type Ev = { target: FakeNode; key?: string | undefined; stopped: boolean; stopPropagation(): void; preventDefault(): void };

class FakeNode {
  className = '';
  textContent = '';
  title = '';
  hidden = false;
  disabled = false;
  checked = false;
  value = '';
  type = '';
  tabIndex = -1;
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  attrs: Record<string, string> = {};
  children: FakeNode[] = [];
  parentElement: FakeNode | null = null;
  private listeners: { type: string; fn: (e: Ev) => void }[] = [];
  readonly tag: string;
  constructor(tag = '') {
    this.tag = tag;
  }
  classList = {
    add: (c: string) => { this.className = `${this.className} ${c}`.trim(); },
    remove: (c: string) => { this.className = this.className.split(' ').filter((x) => x !== c).join(' '); },
    toggle: (c: string, on?: boolean) => {
      const has = this.className.split(' ').includes(c);
      if (on ?? !has) { if (!has) this.classList.add(c); } else this.classList.remove(c);
    },
  };
  setAttribute(k: string, v: string): void { this.attrs[k] = v; }
  append(...nodes: FakeNode[]): void { for (const n of nodes) { n.parentElement = this; this.children.push(n); } }
  replaceChildren(...nodes: FakeNode[]): void { this.children = []; this.append(...nodes); }
  addEventListener(type: string, fn: (e: Ev) => void): void { this.listeners.push({ type, fn }); }
  fire(type: string, init: { key?: string } = {}): Ev {
    const ev: Ev = { target: this, key: init.key, stopped: false, stopPropagation() { this.stopped = true; }, preventDefault() {} };
    for (let n: FakeNode | null = this; n && !ev.stopped; n = n.parentElement) {
      if (n.disabled && type === 'click') break;
      for (const l of n.listeners) if (l.type === type) l.fn(ev);
    }
    return ev;
  }
  click(): void { this.fire('click'); }
  all(): FakeNode[] { return [this, ...this.children.flatMap((c) => c.all())]; }
  text(): string { return this.all().map((n) => n.textContent).join('|'); }
}

(globalThis as any).document = {
  createElement: (tag: string) => new FakeNode(tag),
  createTextNode: (text: string) => Object.assign(new FakeNode('#text'), { textContent: text }),
};

const calls = { list: 0, listArgs: [] as unknown[][], details: [] as { selection: number; number: number }[], open: [] as unknown[] };
const impl = {
  list: async (): Promise<any> => ({}),
  details: async (): Promise<any> => ({ description: 'текст описания' }),
};
const api = {
  list: (...args: unknown[]) => { calls.list++; calls.listArgs.push(args); return impl.list(); },
  details: (selection: number, ref: { number: number }) => { calls.details.push({ selection, number: ref.number }); return impl.details(); },
  open: async (ref: unknown) => { calls.open.push(ref); return {}; },
};
const store = new Map<string, string>();
const prefs = { read: (key: string) => store.get(key) ?? null, write: (key: string, value: string) => void store.set(key, value) };

const mk = (number: number, labels: string[], updatedAt = '2024-01-0' + number) => ({
  kind: 'github', host: 'github.com', path: 'o/r', number, key: `github:github.com:o/r#${number}`,
  title: `Задача ${number}`, state: 'open', workflow: [], labels: labels.map((name) => ({ name, color: '#ff0000' })),
  author: 'ann', assignees: [], url: '', createdAt: updatedAt, updatedAt, repos: [],
});
const result = (selection: number, ...tasks: ReturnType<typeof mk>[]) => ({
  tasks, sources: [], tracked: [], enabled: { github: true, gitlab: false }, selection,
});

async function setup(res = result(1, mk(1, ['bug']), mk(2, ['ui']))) {
  impl.list = async () => res;
  impl.details = async () => ({ description: 'текст описания' });
  calls.list = 0; calls.listArgs = []; calls.details = []; calls.open = []; store.clear();
  const { TasksView } = await import('../ui/tasks-view.ts');
  const host = {
    project: () => ({ id: 'p', name: 'p', repos: [] }),
    projectHint: () => null,
    trackedRefs: () => [],
    applyStatuses: () => {},
    sessionOf: () => undefined,
    startTask: () => {},
  };
  const view = new TasksView(host as any, api as any, prefs);
  await view.refresh(false, 'open');
  const root = view.element as unknown as FakeNode;
  const flush = () => new Promise((r) => setImmediate(r));
  const rowOf = (n: number) => root.all().find((x) => x.className === 'task-row' && x.text().includes(`#${n}`))!;
  const detailsOf = (n: number) => rowOf(n).parentElement!.children.find((c) => c.className === 'task-details');
  const rowChip = (n: number, name: string) => rowOf(n).all().find((x) => x.className.includes('task-label') && x.textContent === name)!;
  const barChips = () => root.all().filter((x) => x.className.includes('task-label') && x.parentElement?.className === 'tasks-labels');
  return { view, root, flush, rowOf, detailsOf, rowChip, barChips, setList: (r: any) => { impl.list = async () => r; } };
}

describe('FR-1021, FR-1022, FR-1023: вид «Задачи»', () => {
  it('клик по метке в строке делает её обязательной и не раскрывает строку', async () => {
    const t = await setup();
    t.rowChip(1, 'bug').click();
    await t.flush();
    assert.equal(t.detailsOf(1), undefined, 'строка не раскрылась');
    assert.equal(calls.details.length, 0);
    assert.ok(!t.root.text().includes('#2'), 'задача без метки отфильтрована');
    assert.ok(t.barChips().some((c) => c.textContent === '+ bug'));
  });

  it('клик по строке раскрывает и сворачивает детали; aria-expanded объявляет состояние', async () => {
    const t = await setup();
    assert.equal(t.rowOf(1).attrs['aria-expanded'], 'false');
    t.rowOf(1).click();
    await t.flush();
    assert.ok(t.detailsOf(1)!.text().includes('текст описания'));
    assert.equal(t.rowOf(1).attrs['aria-expanded'], 'true');
    t.rowOf(1).click();
    assert.equal(t.detailsOf(1), undefined);
    assert.equal(t.rowOf(1).attrs['aria-expanded'], 'false');
  });

  it('с клавиатуры: строка в порядке табуляции, Enter и пробел раскрывают, Enter на вложенной кнопке - нет', async () => {
    const t = await setup();
    const row = t.rowOf(1);
    assert.equal(row.tabIndex, 0);
    assert.equal(row.attrs.role, 'button');
    row.fire('keydown', { key: 'Enter' });
    assert.ok(t.detailsOf(1));
    t.rowOf(1).fire('keydown', { key: ' ' });
    assert.equal(t.detailsOf(1), undefined);
    t.rowOf(1).fire('keydown', { key: 'a' });
    assert.equal(t.detailsOf(1), undefined);
    t.rowOf(1).all().find((x) => x.className === 'task-number')!.fire('keydown', { key: 'Enter' });
    assert.equal(t.detailsOf(1), undefined, 'Enter на кнопке номера строку не переключает');
  });

  it('описание запрашивается с номером выборки из ответа trackers.tasks.list и кэшируется до «Обновить»', async () => {
    const t = await setup(result(7, mk(1, ['bug'])));
    t.rowOf(1).click();
    await t.flush();
    assert.deepEqual(calls.details, [{ selection: 7, number: 1 }]);
    t.rowOf(1).click();
    t.rowOf(1).click();
    assert.equal(calls.details.length, 1, 'кэш');
    t.setList(result(8, mk(1, ['bug'])));
    await t.view.refresh(false, 'reload');
    await t.flush();
    assert.deepEqual(calls.details, [{ selection: 7, number: 1 }, { selection: 8, number: 1 }]);
  });

  it('ответ без selection: детали показывают отказ, запрос не уходит', async () => {
    const t = await setup({ ...result(1, mk(1, ['bug'])), selection: undefined } as any);
    t.rowOf(1).click();
    await t.flush();
    assert.equal(calls.details.length, 0);
    assert.ok(t.detailsOf(1)!.text().includes('выборка задач неизвестна'));
  });

  it('раскрытие держится при сортировке, фильтре меток и «Обновить»; смена проекта его сбрасывает', async () => {
    const t = await setup();
    t.rowOf(2).click();
    const sort = t.root.all().find((x) => x.tag === 'select')!;
    sort.value = 'number';
    sort.fire('change');
    assert.ok(t.detailsOf(2), 'после сортировки');
    t.rowChip(2, 'ui').click();
    assert.ok(t.detailsOf(2), 'после фильтра');
    t.root.all().find((x) => x.className.includes('tasks-labels-clear'))!.click();
    await t.view.refresh(false, 'reload');
    assert.ok(t.detailsOf(2), 'после «Обновить»');
    t.view.onProjectChanged();
    await t.view.refresh(true, 'project');
    assert.equal(t.detailsOf(2), undefined, 'после смены проекта');
    calls.details = [];
    t.rowOf(2).click();
    await t.flush();
    assert.equal(calls.details.length, 1, 'кэш описаний сброшен');
  });

  it('пустой результат фильтра меток: текст и «✕», «✕» снимает фильтр', async () => {
    const t = await setup();
    t.rowChip(1, 'bug').click();
    t.barChips().find((c) => c.textContent === 'ui')!.click();
    const body = t.root.children.find((c) => c.className === 'tasks-body')!;
    assert.ok(body.text().includes('Нет задач под фильтр меток'), body.text());
    body.all().find((x) => x.textContent === '✕')!.click();
    assert.ok(t.root.text().includes('#1') && t.root.text().includes('#2'));
  });

  it('пока идёт фоновая загрузка, полоса меток остаётся с прежними метками и цветом и работает', async () => {
    const t = await setup();
    const before = t.barChips().map((c) => `${c.textContent}/${c.style.backgroundColor}`);
    assert.deepEqual(before, ['bug/#ff0000', 'ui/#ff0000']);
    let release!: (r: unknown) => void;
    impl.list = () => new Promise((r) => { release = r; });
    const pending = t.view.refresh(false, 'reload');
    const during = t.barChips();
    assert.deepEqual(during.map((c) => `${c.textContent}/${c.style.backgroundColor}`), before);
    assert.ok(during.every((c) => !c.disabled), 'снимок на экране живой');
    assert.equal(t.root.children.find((c) => c.className === 'tasks-labels')!.hidden, false);
    release(result(2, mk(1, ['bug']), mk(2, ['ui'])));
    await pending;
    assert.ok(t.barChips().every((c) => !c.disabled));
  });

  const failedResult = (selection: number) => ({
    tasks: [], sources: [{ kind: 'github', host: 'github.com', path: 'o/r', error: 'нет сети' }], tracked: [], enabled: { github: true, gitlab: false }, selection,
  });

  it('фоновая выборка, на которой упали все источники, снимок не стирает и не повторяется до конца TTL; «Обновить» ошибку показывает', async () => {
    const t = await setup();
    const at = t.view.loadedAt();
    assert.ok(at !== null);
    t.setList(failedResult(2));
    await t.view.refresh(false, 'timer');
    assert.ok(t.root.text().includes('#1') && t.root.text().includes('#2'), 'список остался');
    assert.ok(!t.root.text().includes('нет сети'));
    assert.equal(t.view.loadedAt(), at, 'время снимка не изменилось');
    const before = calls.list;
    await t.view.refresh(false, 'timer');
    assert.equal(calls.list, before, 'повтор раньше TTL не уходит в канал');
    await t.view.refresh(false, 'reload');
    assert.ok(t.root.text().includes('нет сети'), 'по «Обновить» ошибка показана');
  });

  it('ответ-неудача не считается снимком: открытие панели выберет заново, фон его не опрашивает', async () => {
    const t = await setup(failedResult(1) as any);
    assert.equal(t.view.loadedAt(), null);
    assert.ok(t.root.text().includes('нет сети'));
  });

  it('частичный отказ (упал один источник из двух) заменяет снимок', async () => {
    const t = await setup();
    const partial = {
      ...result(2, mk(3, ['bug'])),
      sources: [{ kind: 'github', host: 'github.com', path: 'o/r' }, { kind: 'gitlab', host: 'gitlab.com', path: 'g/p', error: 'нет сети' }],
    };
    t.setList(partial);
    await t.view.refresh(false, 'timer');
    assert.ok(t.root.text().includes('#3') && !t.root.text().includes('#1'));
    assert.notEqual(t.view.loadedAt(), null);
  });

  it('фон не пересоздаёт строки, пока ответ равен снимку; изменившийся ответ их заменяет', async () => {
    const t = await setup();
    const row = t.rowOf(1);
    let release!: (r: unknown) => void;
    impl.list = () => new Promise((r) => { release = r; });
    const pending = t.view.refresh(false, 'timer');
    assert.equal(t.rowOf(1), row, 'в начале выборки строки на месте');
    assert.ok(t.root.text().includes('Обновление…'), 'кнопка показывает выборку');
    release(result(5, mk(1, ['bug']), mk(2, ['ui'])));
    await pending;
    assert.equal(t.rowOf(1), row, 'ответ равен снимку: строки те же');
    assert.ok(t.root.text().includes('Обновить') && !t.root.text().includes('Обновление…'));
    t.setList(result(6, mk(1, ['bug']), mk(2, ['ui']), mk(3, ['ui'])));
    await t.view.refresh(false, 'timer');
    assert.notEqual(t.rowOf(1), row, 'ответ изменился: строки пересозданы');
    assert.ok(t.root.text().includes('#3'));
    t.rowOf(1).click();
    await t.flush();
    assert.deepEqual(calls.details.at(-1), { selection: 6, number: 1 }, 'описание берётся с номером нового ответа');
  });

  it('смена проекта очищает полосу меток', async () => {
    const t = await setup();
    t.view.onProjectChanged();
    assert.equal(t.barChips().length, 0);
  });

  it('действие в строке метит её; метка переживает перерисовку и снимается mark(null)', async () => {
    const t = await setup();
    const rowOf = (n: number) => t.root.all().find((x) => x.className.startsWith('task-row') && x.text().includes(`#${n}`))!;
    t.rowOf(2).all().find((x) => x.dataset.action === 'start')!.click();
    assert.ok(rowOf(2).className.includes('returned'));
    assert.ok(!rowOf(1).className.includes('returned'));
    t.view.repaint();
    assert.ok(rowOf(2).className.includes('returned'), 'после перерисовки строка по-прежнему помечена');
    assert.equal(t.view.reveal('github:github.com:o/r#2'), true);
    assert.equal(t.view.reveal('нет такой'), false);
    t.view.mark(null);
    assert.ok(!rowOf(2).className.includes('returned'));
  });

  it('прокрутка списка читается и восстанавливается', async () => {
    const t = await setup();
    t.view.setScroll(240);
    assert.equal(t.view.getScroll(), 240);
  });
});

describe('FR-1006: проводка команд вида', () => {
  it('trackers.tasks.list получает recheck из триггера: true только у «Обновить»; фильтр «Назначено мне» и проект идут в аргументах', async () => {
    const t = await setup();
    calls.listArgs = [];
    for (const trigger of ['open', 'tab', 'filter', 'project', 'reload'] as const) await t.view.refresh(true, trigger);
    assert.deepEqual(calls.listArgs.map((a) => a[3]), [false, false, false, false, true]);
    assert.ok(calls.listArgs.every((a) => a[0] === 'p' && a[1] === true && Array.isArray(a[2])), 'проект p, «Назначено мне» включён по умолчанию, tracked - массив');
  });

  it('ответ, который главная часть пометила как вытесненный (cancelled), не рисуется и снимком не считается', async () => {
    const t = await setup();
    const at = t.view.loadedAt();
    t.setList({ ...result(2, mk(9, ['x'])), cancelled: true });
    await t.view.refresh(true, 'reload');
    assert.ok(!t.root.text().includes('#9'));
    assert.equal(t.view.loadedAt(), at);
  });

  it('отказ команды - текст исключения на месте списка, а не падение вида', async () => {
    const t = await setup();
    impl.list = async () => {
      throw new Error('нет проекта');
    };
    await t.view.refresh(true, 'filter');
    assert.ok(t.root.text().includes('нет проекта'));
  });
});

describe('FR-10002: настройки вида переживают перезапуск (хранилище вида)', () => {
  it('«Назначено мне», сортировка и фильтр меток проекта записываются под ключами ai-cyborg и читаются новым видом', async () => {
    const t = await setup();
    const box = t.root.all().find((x) => x.tag === 'input')!;
    box.checked = false;
    box.fire('change');
    await t.flush();
    const sort = t.root.all().find((x) => x.tag === 'select')!;
    sort.value = 'number';
    sort.fire('change');
    t.rowChip(1, 'bug').click();
    assert.equal(store.get('cyborg.tasks.assigned'), '0');
    assert.equal(store.get('cyborg.tasks.sort'), 'number');
    assert.equal(store.get('cyborg.tasks.labels:p'), '[["bug","+"]]');
    const saved = new Map(store);
    const again = await setup2(saved);
    assert.equal(again.root.all().find((x) => x.tag === 'input')!.checked, false);
    assert.equal(again.root.all().find((x) => x.tag === 'select')!.value, 'number');
    assert.ok(again.barChips().some((c) => c.textContent === '+ bug'));
  });

  it('повреждённые значения - значения по умолчанию', async () => {
    const t = await setup2(new Map([['cyborg.tasks.assigned', 'да'], ['cyborg.tasks.sort', 'по-всякому'], ['cyborg.tasks.labels:p', '{']]));
    assert.equal(t.root.all().find((x) => x.tag === 'input')!.checked, true);
    assert.equal(t.root.all().find((x) => x.tag === 'select')!.value, 'updated');
    assert.ok(t.root.text().includes('#1') && t.root.text().includes('#2'));
  });
});

async function setup2(saved: Map<string, string>) {
  const t = await setup();
  store.clear();
  for (const [k, v] of saved) store.set(k, v);
  const { TasksView } = await import('../ui/tasks-view.ts');
  const host = { project: () => ({ id: 'p', name: 'p', repos: [] }), projectHint: () => null, trackedRefs: () => [], applyStatuses: () => {}, sessionOf: () => undefined, startTask: () => {} };
  const view = new TasksView(host as any, api as any, prefs);
  await view.refresh(false, 'open');
  const root = view.element as unknown as FakeNode;
  return { ...t, view, root, barChips: () => root.all().filter((x) => x.className.includes('task-label') && x.parentElement?.className === 'tasks-labels') };
}

describe('FR-1008: пояснение вместо списка', () => {
  it('нет проекта или репозиториев - текст подсказки главной части, выборки нет', async () => {
    const { TasksView } = await import('../ui/tasks-view.ts');
    const host = { project: () => null, projectHint: () => ['Проектов нет.', 'Создайте проект.'], trackedRefs: () => [], applyStatuses: () => {}, sessionOf: () => undefined, startTask: () => {} };
    calls.list = 0;
    const view = new TasksView(host as any, api as any, prefs);
    await view.refresh(true, 'open');
    const text = (view.element as unknown as FakeNode).text();
    assert.ok(text.includes('Проектов нет.') && text.includes('Создайте проект.'));
    assert.equal(calls.list, 0);
  });
});

describe('FR-1018: данные задачи - текстом', () => {
  it('название, метка и описание с разметкой попадают в textContent как есть; innerHTML и подобное в коде вида не встречаются', async () => {
    const evil = '<img src=x onerror=alert(1)>';
    const t = await setup(result(1, { ...mk(1, [evil]), title: evil }));
    assert.ok(t.rowOf(1).text().includes(evil), 'название буквально');
    assert.ok(t.barChips().some((c) => c.textContent === evil));
    impl.details = async () => ({ description: evil });
    t.rowOf(1).click();
    await t.flush();
    assert.ok(t.detailsOf(1)!.all().some((n) => n.className === 'task-description' && n.textContent === evil));
    const { readFileSync } = await import('node:fs');
    const code = readFileSync(new URL('../ui/tasks-view.ts', import.meta.url), 'utf8');
    assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write\(|createContextualFragment|DOMParser/.test(code));
  });
});
