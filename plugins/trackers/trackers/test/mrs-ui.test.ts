// Вид «MR и PR» (ui/mrs.ts) на настоящем плагине trackers и настоящем `sessions`: `UiContext` подставной (команды - `kernel.runOwn`, проект - как у `cyborg.projects`, диалоги - записываются),
// DOM - упрощённый из тестов sessions (настоящий фрейм и элементы cy-* проверяет окно приложения). Образец утверждений - src/renderer/mrs.ts ai-cyborg, FR-2006 - FR-2012.

import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { DialogSpec, UiContext } from '@cyborg-harness/contracts';
import { claudeHome } from '@cyborg-plugins/fixtures';
import { FakeElement, withDocument } from '../../../sessions/sessions/test/dom.ts';
import { AGENT_DIR, PLUGIN_DIR as SESSIONS_DIR } from '../../../sessions/sessions/test/kit.ts';
import { mountMrs } from '../ui/mrs.ts';
import { repo, rig, until, type Rig } from './kit.ts';

const BOTH = { github: true, gitlab: true };

class El extends FakeElement {
  readonly dataset: Record<string, string> = {};
  scrollTop = 0;
  querySelector(selector: string): El | null {
    return (this.querySelectorAll(selector)[0] as El | undefined) ?? null;
  }
  getBoundingClientRect(): { left: number; bottom: number } {
    return { left: 10, bottom: 20 };
  }
  override replaceChildren(...nodes: FakeElement[]): void {
    super.replaceChildren(...nodes);
  }
}

const asRoot = (e: FakeElement): HTMLElement => e as unknown as HTMLElement;

interface Ui {
  readonly ctx: UiContext;
  readonly dialogs: DialogSpec[];
  readonly state: { value: unknown; saved: unknown[] };
  answer: string | undefined;
  /** Показ и скрытие области вида. */
  show(visible: boolean): void;
  /** Команды вида по порядку. */
  readonly calls: string[];
  /** Сдвиг часов вида и фоновый шаг (`every`). */
  clock: number;
  tick(): void;
  /** Сообщение главной части виду. */
  send(message: unknown): void;
}

function uiOf(t: Rig, project: { id: string; repos: string[] } | null, saved?: unknown): Ui {
  const state = { value: saved, saved: [] as unknown[] };
  const dialogs: DialogSpec[] = [];
  const visibility: ((v: boolean) => void)[] = [];
  const inbox: ((message: unknown) => void)[] = [];
  const ui: Ui = {
    send: (message) => inbox.forEach((listener) => listener(message)),
    dialogs,
    state,
    answer: undefined,
    calls: [],
    clock: 0,
    tick: () => void 0,
    show: (visible) => {
      (ui.ctx as { visible: boolean }).visible = visible;
      visibility.forEach((listener) => listener(visible));
    },
    ctx: {
      pluginId: 'trackers',
      view: 'mrs',
      commands: { run: (command: string, ...args: unknown[]) => (ui.calls.push(command), t.own(command, ...args)) },
      contracts: { get: async () => ({ selected: async () => (project ? { id: project.id, name: project.id, description: '', repos: project.repos } : null) }) },
      state: { get value() { return state.value; }, set: async (value: unknown) => void (state.value = value, state.saved.push(value)) },
      dialogs: { show: async (spec: DialogSpec) => (dialogs.push(spec), ui.answer) },
      visible: true,
      channel: { onMessage: (listener: (message: unknown) => void) => (inbox.push(listener), { dispose: () => void 0 }) },
      onVisibilityChange: (listener: (visible: boolean) => void) => (visibility.push(listener), { dispose: () => void 0 }),
    } as unknown as UiContext,
  };
  return ui;
}

async function viewOf<T>(t: Rig, project: { id: string; repos: string[] } | null, body: (root: El, ui: Ui) => Promise<T>, saved?: unknown): Promise<T> {
  const doc = { createElement: (tag: string) => new El(tag), createTextNode: (text: string) => Object.assign(new El('#text'), { textContent: text }) };
  return withDocument(async () => {
    Object.defineProperty(globalThis, 'document', { value: doc, configurable: true });
    const root = new El('div');
    const ui = uiOf(t, project, saved);
    const timers = { set: () => 0, clear: () => undefined, every: (fn: () => void) => ((ui.tick = fn), 0) };
    const view = mountMrs(asRoot(root), ui.ctx, { timers, now: () => Date.now() + ui.clock });
    try {
      return await body(root, ui);
    } finally {
      view.dispose();
    }
  });
}

const rows = (root: FakeElement): FakeElement[] => root.byClass('task-row');
const metaOf = (row: FakeElement | undefined): string => row?.byClass('task-meta')[0]?.textContent ?? '';
const buttonOf = (row: FakeElement | undefined): FakeElement | undefined => row?.findAll((e) => (e as El).dataset?.action === 'start')[0];

describe('FR-2006 / FR-2007 / FR-2008 вид «MR и PR»', () => {
  it('строки: «#N название», автор, ветки, пайплайн и апрувы после деталей; свежие первыми; «Ревью» чужому, свой без замечаний - без кнопки', async () => {
    using r = repo({ remote: 'git@github.com:acme/demo.git' });
    await using t = await rig({ tools: { gh: { items: 4 }, glab: false }, projects: [{ id: 'p1', repos: [r.dir], trackers: BOTH }] });
    await viewOf(t, { id: 'p1', repos: [r.dir] }, async (root) => {
      await until('четыре строки с деталями', () => rows(root).length === 4 && metaOf(rows(root)[0]).includes('успешен'));
      // updated_at у подставного gh растёт с номером (…-2N): №4 свежее всех
      assert.deepEqual(rows(root).map((row) => (row.byClass('task-number')[0] as FakeElement).textContent), ['#4', '#3', '#2', '#1']);
      assert.equal(metaOf(rows(root)[0]), 'colleague · feat-4 → main · пайплайн: успешен · апрувов: 1');
      assert.equal(buttonOf(rows(root)[0])?.textContent, 'Ревью');
      assert.equal(buttonOf(rows(root)[1]), undefined, 'свой MR без замечаний: «Доработать» не показывается');
    });
  });

  it('FR-1031: сообщение reveal подсвечивает строку своего проекта; чужого проекта - нет', async () => {
    using r = repo({ remote: 'git@github.com:acme/demo.git' });
    await using t = await rig({ tools: { gh: { items: 2 }, glab: false }, projects: [{ id: 'p1', repos: [r.dir], trackers: BOTH }] });
    await viewOf(t, { id: 'p1', repos: [r.dir] }, async (root, ui) => {
      await until('строки', () => rows(root).length === 2);
      const marked = (): string[] => rows(root).filter((row) => row.className.includes('returned')).map((row) => (row.byClass('task-number')[0] as FakeElement).textContent);
      const key = (rows(root)[1] as unknown as { dataset: { key: string } }).dataset.key;
      ui.send({ type: 'reveal', projectId: 'другой', key });
      assert.deepEqual(marked(), []);
      ui.send({ type: 'reveal', projectId: 'p1', key });
      assert.deepEqual(marked(), ['#1']);
    });
  });

  it('пустые состояния: источники не включены, нет remote, открытых MR нет; ошибка источника - строка с его названием', async () => {
    using r = repo({ remote: 'git@github.com:acme/demo.git' });
    using plain = repo();
    await using off = await rig({ tools: { gh: true, glab: false }, projects: [{ id: 'p1', repos: [r.dir] }] });
    await viewOf(off, { id: 'p1', repos: [r.dir] }, async (root) => {
      await until('отключено', () => root.byClass('tasks-note').some((n) => n.textContent === 'Источники проекта не включены.'));
    });
    await using none = await rig({ tools: { gh: true, glab: false }, projects: [{ id: 'p1', repos: [plain.dir], trackers: BOTH }] });
    await viewOf(none, { id: 'p1', repos: [plain.dir] }, async (root) => {
      await until('нет remote', () => root.byClass('tasks-note').some((n) => /нет remote GitHub или GitLab/.test(n.textContent)));
    });
    await using empty = await rig({ tools: { gh: { items: 0 }, glab: false }, projects: [{ id: 'p1', repos: [r.dir], trackers: BOTH }] });
    await viewOf(empty, { id: 'p1', repos: [r.dir] }, async (root) => {
      await until('нет MR', () => root.byClass('tasks-note').some((n) => n.textContent === 'Открытых MR нет'));
    });
    await using down = await rig({ tools: { gh: false, glab: false }, projects: [{ id: 'p1', repos: [r.dir], trackers: BOTH }] });
    await viewOf(down, { id: 'p1', repos: [r.dir] }, async (root) => {
      await until('ошибка источника', () => root.byClass('tasks-error').some((n) => n.textContent.startsWith('GitHub acme/demo: ')));
    });
  });

  it('нет проекта и нет репозиториев - подсказка вместо списка', async () => {
    await using t = await rig({ tools: { gh: true, glab: false } });
    await viewOf(t, null, async (root) => {
      await until('подсказка', () => root.byClass('tasks-note').some((n) => n.textContent === 'Проекта нет.'));
    });
    await viewOf(t, { id: 'p1', repos: [] }, async (root) => {
      await until('подсказка', () => root.byClass('tasks-note').some((n) => n.textContent === 'В проекте нет репозиториев.'));
    });
  });

  it('FR-10002 фильтр и сортировка: выбор запоминается в памяти вида под ключами ai-cyborg (cyborg.mrs.filter, cyborg.mrs.sort) и берётся при следующем открытии; «Author: я» отправляет фильтр плагину', async () => {
    using r = repo({ remote: 'git@github.com:acme/demo.git' });
    await using t = await rig({ tools: { gh: { items: 4 }, glab: false }, projects: [{ id: 'p1', repos: [r.dir], trackers: BOTH }] });
    await viewOf(t, { id: 'p1', repos: [r.dir] }, async (root, ui) => {
      await until('строки', () => rows(root).length === 4);
      const selects = root.findAll((e) => e.tagName === 'SELECT');
      assert.deepEqual(selects.map((s) => s.value), ['all', 'updated']);
      selects[1]!.value = 'number';
      selects[1]!.fire('change');
      assert.deepEqual(ui.state.saved.at(-1), { 'cyborg.mrs.sort': 'number' }, 'записывается только изменённая настройка, как в ai-cyborg');
      assert.deepEqual(rows(root).map((row) => (row.byClass('task-number')[0] as FakeElement).textContent), ['#4', '#3', '#2', '#1']);
      selects[0]!.value = 'author';
      selects[0]!.fire('change');
      await until('только свои', () => rows(root).length === 2);
      assert.deepEqual(ui.state.saved.at(-1), { 'cyborg.mrs.filter': 'author', 'cyborg.mrs.sort': 'number' });
    });
    await viewOf(t, { id: 'p1', repos: [r.dir] }, async (root) => {
      await until('только свои после открытия', () => rows(root).length === 2);
      assert.deepEqual(root.findAll((e) => e.tagName === 'SELECT').map((s) => s.value), ['author', 'number']);
    }, { 'cyborg.mrs.filter': 'author', 'cyborg.mrs.sort': 'number' });
  });

  it('FR-10002 повреждённые значения (снятый вариант, не строка) - значения по умолчанию; чужие ключи памяти вида при записи сохраняются', async () => {
    using r = repo({ remote: 'git@github.com:acme/demo.git' });
    await using t = await rig({ tools: { gh: { items: 4 }, glab: false }, projects: [{ id: 'p1', repos: [r.dir], trackers: BOTH }] });
    await viewOf(t, { id: 'p1', repos: [r.dir] }, async (root, ui) => {
      await until('строки', () => rows(root).length === 4);
      const selects = root.findAll((e) => e.tagName === 'SELECT');
      assert.deepEqual(selects.map((s) => s.value), ['all', 'updated']);
      selects[1]!.value = 'created';
      selects[1]!.fire('change');
      assert.deepEqual(ui.state.saved.at(-1), { 'cyborg.mrs.filter': 'removed-in-this-version', 'cyborg.mrs.other': 'x', 'cyborg.mrs.sort': 'created' });
    }, { 'cyborg.mrs.filter': 'removed-in-this-version', 'cyborg.mrs.sort': 7, 'cyborg.mrs.other': 'x' });
  });
});

describe('FR-2011 / FR-2012 кнопка «Ревью» и «К сессии» в виде', () => {
  it('«Ревью» открывает сессию, кнопка становится «К сессии»; несколько репозиториев - меню ядра, затем выбранный', async () => {
    using a = repo({ remote: 'git@github.com:acme/demo.git' });
    using b = repo({ remote: 'git@github.com:acme/demo.git' });
    const home = claudeHome();
    await using t = await rig({
      tools: { gh: { items: 2 }, glab: false },
      extra: [AGENT_DIR, SESSIONS_DIR],
      os: { home: home.dir, dataDir: mkdtempSync(path.join(tmpdir(), 'cyborg-trackers-data-')) },
      projects: [{ id: 'p1', repos: [a.dir, b.dir], trackers: BOTH }],
    });
    await t.kernel.waitForJournal({ kind: 'activated', pluginId: 'sessions' });
    await viewOf(t, { id: 'p1', repos: [a.dir, b.dir] }, async (root, ui) => {
      await until('строки', () => rows(root).length === 2 && metaOf(rows(root)[0]).includes('успешен'));
      const review = rows(root).find((row) => row.byClass('task-number')[0]?.textContent === '#2');
      assert.equal(buttonOf(review)?.textContent, 'Ревью');
      ui.answer = b.dir;
      buttonOf(review)!.click();
      await until('сессия открыта', () => t.kernel.pty.procs.length === 1);
      assert.equal(t.kernel.pty.procs[0]?.options.cwd, b.dir);
      const menu = ui.dialogs[0] as unknown as { kind: string; items: { id: string }[]; at: { x: number; y: number } };
      assert.deepEqual([menu.kind, menu.items.map((i) => i.id).sort(), menu.at], ['menu', [a.dir, b.dir].sort(), { x: 10, y: 20 }]);
      await until('кнопка «К сессии»', () => buttonOf(rows(root).find((row) => row.byClass('task-number')[0]?.textContent === '#2'))?.textContent === 'К сессии');
      buttonOf(rows(root).find((row) => row.byClass('task-number')[0]?.textContent === '#2'))!.click();
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(t.kernel.pty.procs.length, 1, 'повторное действие не создаёт вторую сессию');
    });
    home[Symbol.dispose]();
  });
});

const lists = (ui: Ui): number => ui.calls.filter((c) => c === 'trackers.mrs.list').length;
const loaded = async (root: El): Promise<void> => void (await until('строки с деталями', () => rows(root).length === 2 && metaOf(rows(root)[0]).includes('успешен')));
const settled = (): Promise<void> => new Promise((r) => setTimeout(r, 300));

describe('HA-0211: когда список MR выбирается заново', () => {
  it('возврат в вид со свежим снимком не выбирает, со снимком старше пяти минут - выбирает', async () => {
    using r = repo({ remote: 'git@github.com:acme/demo.git' });
    await using t = await rig({ tools: { gh: { items: 2 }, glab: false }, projects: [{ id: 'p1', repos: [r.dir], trackers: BOTH }] });
    await viewOf(t, { id: 'p1', repos: [r.dir] }, async (root, ui) => {
      await loaded(root);
      assert.equal(lists(ui), 1);
      ui.show(false);
      ui.show(true);
      await settled();
      assert.equal(lists(ui), 1);
      ui.show(false);
      ui.clock = 5 * 60_000;
      ui.show(true);
      await until('выборка', () => lists(ui) === 2);
    });
  });

  it('загруженный снимок по устареванию обновляется и в скрытой области; свёрнутое окно и вид без снимка не опрашиваются', async () => {
    using r = repo({ remote: 'git@github.com:acme/demo.git' });
    await using t = await rig({ tools: { gh: { items: 2 }, glab: false }, projects: [{ id: 'p1', repos: [r.dir], trackers: BOTH }] });
    await viewOf(t, { id: 'p1', repos: [r.dir] }, async (root, ui) => {
      await loaded(root);
      ui.show(false);
      ui.clock = 5 * 60_000;
      Object.assign(document, { hidden: true });
      ui.tick();
      await settled();
      assert.equal(lists(ui), 1, 'окно свёрнуто');
      Object.assign(document, { hidden: false });
      ui.tick();
      await until('фоновая выборка', () => lists(ui) === 2);
    });
    await viewOf(t, null, async (_root, ui) => {
      await settled();
      ui.tick();
      await settled();
      assert.equal(lists(ui), 0);
    });
  });

  it('сообщение «project»: другие репозитории или источники - выборка заново (в скрытом виде - при показе), прежние - нет', async () => {
    using a = repo({ remote: 'git@github.com:acme/demo.git' });
    using b = repo({ remote: 'git@github.com:acme/demo.git' });
    await using t = await rig({ tools: { gh: { items: 2 }, glab: false }, projects: [{ id: 'p1', repos: [a.dir, b.dir], trackers: BOTH }] });
    const project = { id: 'p1', repos: [a.dir] };
    await viewOf(t, project, async (root, ui) => {
      await loaded(root);
      ui.send({ type: 'project' });
      ui.send({ type: 'project', sourcesOf: 'другой' });
      await settled();
      assert.equal(lists(ui), 1);
      ui.send({ type: 'project', sourcesOf: 'p1' });
      await until('источники изменились', () => lists(ui) === 2);
      await loaded(root);
      ui.show(false);
      project.repos = [a.dir, b.dir];
      ui.send({ type: 'project' });
      await settled();
      assert.equal(lists(ui), 2, 'скрытый вид ждёт показа');
      ui.show(true);
      await until('репозитории изменились', () => lists(ui) === 3);
    });
  });
});

describe('HA-0116: прокрутка списка MR', () => {
  it('запоминается при уходе и восстанавливается при возврате', async () => {
    using r = repo({ remote: 'git@github.com:acme/demo.git' });
    await using t = await rig({ tools: { gh: { items: 2 }, glab: false }, projects: [{ id: 'p1', repos: [r.dir], trackers: BOTH }] });
    await viewOf(t, { id: 'p1', repos: [r.dir] }, async (root, ui) => {
      await loaded(root);
      const list = root.byClass('tasks-body')[0] as El;
      list.scrollTop = 180;
      list.fire('scroll');
      ui.show(false);
      list.scrollTop = 0;
      list.fire('scroll');
      ui.show(true);
      assert.equal(list.scrollTop, 180);
    });
  });
});
