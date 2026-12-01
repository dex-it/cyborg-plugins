// Модель панели задач без DOM (ai-cyborg: test/model.test.ts - задачи, test/flow.test.ts - выборка и обновление, test/panel-return.test.ts - метка строки). Утверждения прежние;
// меняются пути импорта и тип проекта; привязка сессий и «Начать» (TaskSessionRegistry, StartGuard, decideStart) проверяются в binding.test.ts основной части.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Task, TasksResult } from '../tasks-list.ts';
import {
  availableLabels, cycleLabel, debounce, descriptionText, DescriptionStore, detailsLines, emptyView, fetchFailed, filterByLabels, findTask, keepSnapshotOnError, labelEmpty, labelInk, parseLabelFilter,
  recheckFor, refreshOnPanelEvent, RefreshGate, requireLabel, RowMarks, sameSnapshot, serializeLabelFilter, sessionLabel, snapshotStale, SNAPSHOT_TTL_MS, sortTasks, sourceLabel, statusText, taskTooltip,
  wireRefresh, type LabelFilter, type PanelEvent, type RefreshTrigger, type Timers,
} from '../tasks-model.ts';


const task = (n: number, over: Partial<Task> = {}): Task => ({
  kind: 'github', host: 'github.com', path: 'o/r', number: n, key: `github:github.com/o/r#${n}`, title: `T${n}`, state: 'open',
  workflow: [], labels: [], author: 'u', assignees: [], url: `https://github.com/o/r/issues/${n}`, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', repos: ['/a'], ...over,
});
describe('FR-1005: sortTasks', () => {
  const a = task(1, { createdAt: '2026-03-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' });
  const b = task(2, { createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-03-01T00:00:00Z' });
  const c = task(3, { createdAt: '2026-02-01T00:00:00Z', updatedAt: '2026-02-01T00:00:00Z' });
  it('по дате обновления новые сверху', () => assert.deepEqual(sortTasks([a, b, c], 'updated').map((t) => t.number), [2, 3, 1]));
  it('по дате создания', () => assert.deepEqual(sortTasks([a, b, c], 'created').map((t) => t.number), [1, 3, 2]));
  it('по номеру по убыванию', () => assert.deepEqual(sortTasks([a, b, c], 'number').map((t) => t.number), [3, 2, 1]));
  it('при равенстве - по ключу, вход не меняется', () => {
    const x = task(5, { key: 'b' });
    const y = task(5, { key: 'a' });
    const input = [x, y];
    assert.deepEqual(sortTasks(input, 'number').map((t) => t.key), ['a', 'b']);
    assert.deepEqual(input, [x, y]);
  });
});

describe('заголовок сессии', () => {
  it('номер, название и статус', () => {
    assert.equal(sessionLabel(2, task(7, { title: 'Починить' })), 'CC2 · #7 Починить · открыта');
  });
  it('закрытая и GitLab с workflow-метками', () => {
    assert.equal(statusText(task(1, { state: 'closed' })), 'закрыта');
    assert.equal(statusText(task(1, { workflow: ['workflow::in review'] })), 'открыта, workflow::in review');
  });
  it('подсказка содержит полное название, статус и ссылку', () => {
    const long = 'x'.repeat(300);
    const tip = taskTooltip(task(7, { title: long }));
    assert.ok(tip.includes(long));
    assert.ok(tip.includes('Статус: открыта'));
    assert.ok(tip.includes('https://github.com/o/r/issues/7'));
  });
});

describe('FR-1008: emptyView и поиск', () => {
  const base: TasksResult = { tasks: [], sources: [], tracked: [], enabled: { github: true, gitlab: false } };
  it('нет включённых источников', () => assert.equal(emptyView({ ...base, enabled: { github: false, gitlab: false } }), 'disabled'));
  it('нет remote трекера', () => assert.equal(emptyView(base), 'no-remotes'));
  it('источник без задач', () => assert.equal(emptyView({ ...base, sources: [{ kind: 'github', host: 'github.com', path: 'o/r' }] }), 'no-tasks'));
  it('все источники упали - только ошибки', () =>
    assert.equal(emptyView({ ...base, sources: [{ kind: 'github', host: 'github.com', path: 'o/r', error: 'x' }] }), null));
  it('есть задачи - список', () => assert.equal(emptyView({ ...base, tasks: [task(1)] }), null));
  it('findTask ищет в списке и в tracked', () => {
    const r = { ...base, tasks: [task(1)], tracked: [task(2)] };
    assert.equal(findTask(r, task(2).key)?.number, 2);
    assert.equal(findTask(r, 'none'), undefined);
  });
  it('sourceLabel', () => {
    assert.equal(sourceLabel({ kind: 'github', host: 'github.com', path: 'o/r' }), 'GitHub o/r');
    assert.equal(sourceLabel({ kind: 'gitlab', host: 'git.corp', path: 'g/p' }), 'GitLab git.corp/g/p');
    assert.equal(sourceLabel({ kind: 'gitlab', host: '', path: '' }), 'GitLab');
  });
});

describe('FR-1022: фильтр по комбинации меток', () => {
  const lab = (...names: string[]) => names.map((name) => ({ name, color: null }));
  const t = task(1, { labels: lab('a', 'b') });
  const f = (...pairs: [string, '+' | '-'][]): LabelFilter => new Map(pairs);
  it('И по обязательным и НЕ по исключённым', () => {
    for (const ok of [f(['a', '+']), f(['a', '+'], ['b', '+']), f(['a', '+'], ['c', '-']), f()]) assert.equal(filterByLabels([t], ok).length, 1);
    for (const bad of [f(['a', '+'], ['b', '-']), f(['c', '+'])]) assert.equal(filterByLabels([t], bad).length, 0);
  });
  it('только исключённые оставляют и задачи без меток', () => {
    assert.equal(filterByLabels([task(2)], f(['a', '-'])).length, 1);
  });
  it('requireLabel ставит + для новой и исключённой, вход не меняется', () => {
    const input = f(['a', '-']);
    assert.equal(requireLabel(input, 'a').get('a'), '+');
    assert.equal(requireLabel(input, 'z').get('z'), '+');
    assert.equal(input.get('a'), '-');
  });
  it('cycleLabel: + -> − -> снята', () => {
    const one = cycleLabel(f(), 'a');
    assert.equal(one.get('a'), '+');
    const two = cycleLabel(one, 'a');
    assert.equal(two.get('a'), '-');
    assert.equal(cycleLabel(two, 'a').has('a'), false);
  });
  it('сохранение: круг и повреждённые значения', () => {
    const x = f(['a', '+'], ['b c', '-']);
    assert.deepEqual([...parseLabelFilter(serializeLabelFilter(x))], [...x]);
    for (const bad of ['{', '[1]', '[["a","x"]]', '[["","+"]]', '{"a":"+"}', '[["a","+"],1]']) assert.equal(parseLabelFilter(bad).size, 0);
    assert.equal(parseLabelFilter(null).size, 0);
  });
  it('availableLabels: одноимённые метки в одну запись, сохранённая без задач остаётся, регистр различается', () => {
    const tasks = [
      task(1, { labels: [{ name: 'bug', color: null }, { name: 'Bug', color: '#111111' }] }),
      task(2, { labels: [{ name: 'bug', color: '#ff0000' }] }),
    ];
    const m = availableLabels(tasks, f(['gone', '+']));
    assert.deepEqual([...m.keys()].sort(), ['Bug', 'bug', 'gone']);
    assert.equal(m.get('bug'), '#ff0000');
    assert.equal(m.get('gone'), null);
  });
  it('labelEmpty: только при непустой выборке и пустом результате', () => {
    assert.equal(labelEmpty([t], f(['c', '+'])), true);
    assert.equal(labelEmpty([], f(['c', '+'])), false);
    assert.equal(labelEmpty([t], f(['a', '+'])), false);
    assert.equal(labelEmpty([t], f()), false);
  });
});
describe('labelInk', () => {
  it('чёрный на светлом, белый на тёмном, null на неверном', () => {
    assert.equal(labelInk('#ffffff'), '#000000');
    assert.equal(labelInk('#000000'), '#ffffff');
    assert.equal(labelInk('#1d1d80'), '#ffffff');
    assert.equal(labelInk('#fbca04'), '#000000');
    assert.equal(labelInk(null), null);
    assert.equal(labelInk('red'), null);
  });
});

describe('FR-1023: детали задачи', () => {
  it('detailsLines: автор, исполнители, даты', () => {
    const lines = detailsLines(task(1, { author: 'u', assignees: ['a', 'b'], createdAt: 'мусор' }));
    assert.equal(lines[0], 'Автор: u');
    assert.equal(lines[1], 'Исполнители: a, b');
    assert.equal(lines[2], 'Создана: —');
    assert.ok(lines[3]?.startsWith('Обновлена: '));
  });
  it('нет исполнителей - «не назначены»', () => assert.equal(detailsLines(task(1))[1], 'Исполнители: не назначены'));
  it('пустое описание', () => {
    for (const v of ['', '  \n', null, undefined]) assert.equal(descriptionText(v), 'Описания нет');
    assert.equal(descriptionText('<b>x</b>'), '<b>x</b>');
  });
});

describe('FR-1023: DescriptionStore', () => {
  it('готовое переживает повторное раскрытие, сброс стирает, поздний ответ прежнего поколения отбрасывается', () => {
    const s = new DescriptionStore();
    const g = s.begin('k')!;
    assert.equal(s.begin('k'), null);
    assert.deepEqual(s.get('k'), { state: 'loading' });
    assert.ok(s.finish('k', g, { description: 'd' }));
    assert.equal(s.begin('k'), null);
    s.reset();
    assert.equal(s.get('k'), undefined);
    const old = s.begin('k')!;
    s.reset();
    assert.equal(s.finish('k', old, { description: 'late' }), false);
    assert.equal(s.get('k'), undefined);
  });
  it('отказ не кэшируется: после повторного раскрытия новый запрос', () => {
    const s = new DescriptionStore();
    const g = s.begin('k')!;
    s.finish('k', g, { error: 'boom' });
    assert.deepEqual(s.get('k'), { state: 'error', message: 'boom' });
    assert.equal(s.begin('k'), null);
    s.forgetError('k');
    assert.notEqual(s.begin('k'), null);
  });
});

describe('FR-1006, FR-1007: fetchFailed - выборка не удалась целиком', () => {
  const src = (path: string, error?: string) => ({ kind: 'github' as const, host: 'github.com', path, ...(error ? { error } : {}) });
  it('ошибка верхнего уровня, либо у каждого источника с адресом ошибка; частичный отказ и пустой набор - нет', () => {
    assert.equal(fetchFailed({ error: 'Проект не найден', sources: [] }), true);
    assert.equal(fetchFailed({ sources: [src('o/a', 'нет сети'), src('o/b', 'таймаут')] }), true);
    assert.equal(fetchFailed({ sources: [src('o/a', 'нет сети'), src('o/b')] }), false, 'частичный отказ: ответ заменяет снимок');
    assert.equal(fetchFailed({ sources: [] }), false, 'источников нет - это не отказ');
    assert.equal(fetchFailed({ sources: [src('', 'нет remote')] }), false, 'запись без адреса не источник');
  });
});
describe('FR-1006: RefreshGate', () => {
  it('без force второй запрос во время загрузки не начинается', () => {
    const g = new RefreshGate();
    const t = g.begin(false);
    assert.notEqual(t, null);
    assert.equal(g.loading, true);
    assert.equal(g.begin(false), null);
  });
  it('force начинает новый запрос, ответ старого отбрасывается и не снимает загрузку', () => {
    const g = new RefreshGate();
    const old = g.begin(false)!;
    const fresh = g.begin(true)!;
    assert.equal(g.finish(old), false);
    assert.equal(g.loading, true);
    assert.equal(g.finish(fresh), true);
    assert.equal(g.loading, false);
  });
  it('isCurrent: токен текущей выборки, пока нет новой и не было cancel', () => {
    const g = new RefreshGate();
    const first = g.begin(false)!;
    assert.equal(g.isCurrent(first), true);
    g.finish(first);
    assert.equal(g.isCurrent(first), true);
    const second = g.begin(false)!;
    assert.equal(g.isCurrent(first), false);
    g.cancel();
    assert.equal(g.isCurrent(second), false);
  });
  it('cancel отбрасывает ответ в полёте', () => {
    const g = new RefreshGate();
    const t = g.begin(false)!;
    g.cancel();
    assert.equal(g.finish(t), false);
    assert.equal(g.loading, false);
  });
});
describe('FR-1006: проводка выборки', () => {
  it('кэш входа сбрасывает только «Обновить»: открытие, вкладка, фильтр и проект - нет', () => {
    assert.equal(recheckFor('reload'), true);
    for (const t of ['open', 'tab', 'filter', 'project'] as const) assert.equal(recheckFor(t), false, t);
  });

  it('«Обновить» просит новую проверку входа через дебаунс, фильтр вытесняет выборку; события панели - по устареванию снимка', () => {
    const handlers = new Map<string, () => void>();
    const control = (name: string) => ({ addEventListener: (type: string, fn: () => void) => void handlers.set(`${name}:${type}`, fn) });
    const timers = fakeTimers();
    const seen: [boolean, RefreshTrigger][] = [];
    wireRefresh({ filter: control('filter'), reload: control('reload') }, async (force, trigger) => void seen.push([force, trigger]), timers);
    handlers.get('filter:change')!();
    handlers.get('reload:click')!();
    handlers.get('reload:click')!();
    assert.deepEqual(seen, [[true, 'filter']]);
    timers.flush();
    assert.deepEqual(seen, [[true, 'filter'], [true, 'reload']]);
    assert.deepEqual(seen.map(([, t]) => recheckFor(t)), [false, true]);

    const now = 1_000_000_000;
    const panel: [boolean, RefreshTrigger][] = [];
    const push = async (force: boolean, trigger: RefreshTrigger) => void panel.push([force, trigger]);
    for (const e of ['open', 'tab', 'project'] as PanelEvent[]) void refreshOnPanelEvent(push, e, null, now);
    assert.deepEqual(panel, [[false, 'open'], [false, 'tab'], [true, 'project']]);
    assert.deepEqual(panel.map(([, t]) => recheckFor(t)), [false, false, false]);

    panel.length = 0;
    for (const e of ['open', 'tab', 'project'] as PanelEvent[]) void refreshOnPanelEvent(push, e, now - 1000, now);
    assert.deepEqual(panel, [[true, 'project']], 'свежий снимок: открытие и вкладка не выбирают заново');
    void refreshOnPanelEvent(push, 'tab', now - SNAPSHOT_TTL_MS, now);
    assert.deepEqual(panel.at(-1), [false, 'tab']);
  });

  it('снимок устаревает через пять минут; его отсутствие - устаревший снимок', () => {
    assert.equal(SNAPSHOT_TTL_MS, 5 * 60_000);
    assert.equal(snapshotStale(null, 0), true);
    assert.equal(snapshotStale(0, SNAPSHOT_TTL_MS - 1), false);
    assert.equal(snapshotStale(0, SNAPSHOT_TTL_MS), true);
  });

  it('неудача фоновой выборки не стирает снимок; открытие, вкладка, фильтр, «Обновить» и выборка без снимка её показывают', () => {
    assert.equal(keepSnapshotOnError('timer', true, true), true);
    assert.equal(keepSnapshotOnError('timer', true, false), false, 'удачный ответ заменяет снимок');
    assert.equal(keepSnapshotOnError('timer', false, true), false, 'снимка нет - показать ошибку');
    for (const t of ['open', 'tab', 'filter', 'project', 'reload'] as RefreshTrigger[]) assert.equal(keepSnapshotOnError(t, true, true), false, t);
  });

  it('ответы равны по содержимому: номер выборки и служебные поля деталей в счёт не идут', () => {
    const a = { tasks: [{ n: 1 }], selection: 1, detailsId: 'x', awaiting: ['k'] };
    assert.equal(sameSnapshot(a, { tasks: [{ n: 1 }], selection: 2, detailsId: null, awaiting: [] }), true);
    assert.equal(sameSnapshot(a, { tasks: [{ n: 2 }], selection: 1 }), false);
  });

  it('дебаунс сливает серию вызовов в один', () => {
    const timers = fakeTimers();
    let calls = 0;
    const kick = debounce(() => calls++, 300, timers);
    kick();
    kick();
    kick();
    assert.equal(timers.pending(), 1);
    timers.flush();
    assert.equal(calls, 1);
    kick();
    timers.flush();
    assert.equal(calls, 2);
  });
});

function fakeTimers(): Timers & { flush(): void; pending(): number } {
  const queue = new Map<number, () => void>();
  let next = 0;
  return {
    set: (fn) => (queue.set(++next, fn), next),
    clear: (handle) => void queue.delete(handle as number),
    flush: () => {
      const fns = [...queue.values()];
      queue.clear();
      for (const fn of fns) fn();
    },
    pending: () => queue.size,
  };
}

class FakeRow {
  classes = new Set<string>();
  scrolled = 0;
  classList = {
    toggle: (c: string, on?: boolean) => {
      if (on ?? !this.classes.has(c)) this.classes.add(c);
      else this.classes.delete(c);
    },
  };
  scrollIntoView() {
    this.scrolled++;
  }
}
const row = () => new FakeRow() as unknown as HTMLElement & FakeRow;

describe('FR-1031: RowMarks - строка, с которой ушли в сессию', () => {
  it('метка подсвечивает строку, переходит на другую и снимается', () => {
    const marks = new RowMarks();
    const a = row();
    const b = row();
    marks.register('a', a);
    marks.register('b', b);
    marks.set('a');
    assert.ok(a.classes.has('returned') && !b.classes.has('returned'));
    marks.set('b');
    assert.ok(!a.classes.has('returned') && b.classes.has('returned'));
    marks.set(null);
    assert.ok(!a.classes.has('returned') && !b.classes.has('returned'));
  });

  it('метка переживает перерисовку: новая строка с тем же ключом подсвечена сразу', () => {
    const marks = new RowMarks();
    marks.register('a', row());
    marks.set('a');
    marks.clear();
    const fresh = row();
    marks.register('a', fresh);
    assert.ok(fresh.classes.has('returned'));
  });

  it('reveal показывает строку; если строки нет в списке - false, а метка остаётся до её появления', () => {
    const marks = new RowMarks();
    const a = row();
    marks.register('a', a);
    assert.equal(marks.reveal('a'), true);
    assert.equal(a.scrolled, 1);
    assert.equal(marks.reveal('gone'), false);
    const later = row();
    marks.clear();
    marks.register('gone', later);
    assert.ok(later.classes.has('returned'));
  });
});
