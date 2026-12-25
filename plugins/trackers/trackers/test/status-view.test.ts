// Виды «Статуса» на подставном DOM (FR-11002, FR-11004, FR-11005, FR-11007, FR-11008, FR-11009): кнопка в панели инструментов и окно карточки. Настоящий фрейм, CSP, `cy-*` и вид в двух темах проверяет окно приложения.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { UiContext } from '@cyborg-harness/contracts';
import { FakeElement } from '../../../sessions/remote-sessions/test/dom.ts';
import type { CardState } from '../status-activate.ts';
import { buildCard, cardText, indicatorOf, issueDetailView, type Card } from '../status-card.ts';
import { mount as mountButton } from '../ui/status.ts';
import { mount as mountCard } from '../ui/status-card.ts';
import { issue, jiraOf, listOf, mr, project, snapshot } from './status-kit.ts';

const NOW = Date.parse('2026-12-01T12:00:00Z');
const asRoot = (e: FakeElement): HTMLElement => e as unknown as HTMLElement;
const flat = (text: string): string => text.replace(/\s+/g, '');
const settle = (): Promise<void> => new Promise((go) => setImmediate(go));

interface Doc {
  handlers: Map<string, ((event: { key?: string; target?: unknown }) => void)[]>;
}

/** Подставной document: создание элементов и слушатели событий страницы. */
async function withPage<T>(body: (doc: Doc) => Promise<T>): Promise<T> {
  const doc: Doc = { handlers: new Map() };
  const document = {
    createElement: (tag: string) => new FakeElement(tag),
    body: new FakeElement('body'),
    documentElement: new FakeElement('html'),
    addEventListener: (type: string, h: never) => void doc.handlers.set(type, [...(doc.handlers.get(type) ?? []), h]),
    removeEventListener: (type: string, h: never) => void doc.handlers.set(type, (doc.handlers.get(type) ?? []).filter((x) => x !== h)),
  };
  Object.defineProperty(globalThis, 'document', { value: document, configurable: true });
  try {
    return await body(doc);
  } finally {
    Reflect.deleteProperty(globalThis, 'document');
  }
}

interface Call {
  name: string;
  args: unknown[];
}

function fakeCtx(options: { data?: unknown; answer?: (call: Call) => unknown }): { ctx: UiContext; calls: Call[]; send(message: unknown): void; closed: { count: number } } {
  const calls: Call[] = [];
  const closed = { count: 0 };
  let listener: ((m: unknown) => void) | undefined;
  const ctx = {
    commands: {
      run: async (name: string, ...args: unknown[]) => {
        const call = { name, args };
        calls.push(call);
        const answer = options.answer?.(call);
        if (answer instanceof Error) throw answer;
        return answer;
      },
    },
    channel: { post: async () => undefined, onMessage: (l: (m: unknown) => void) => ((listener = l), { dispose: () => void (listener = undefined) }) },
    modal: { data: options.data, resize: async () => undefined, close: async () => void closed.count++ },
  } as unknown as UiContext;
  return { ctx, calls, send: (m) => listener?.(m), closed };
}

const smk = issue('SMK-1', { summary: 'Задача из Jira', status: 'In Progress', category: 'indeterminate', priority: 'High', updated: '2026-10-26T12:00:00.000+0000' });
const failed = mr({ pipeline: 'упал', comments: true, title: 'SMK-1 выгрузка' });
const buildData = (over: Partial<Parameters<typeof snapshot>[0]> = {}): { card: Card; state: CardState } => {
  const data = snapshot({ at: NOW, mine: listOf([failed]), review: listOf([mr({ own: false })]), jira: jiraOf([smk]), ...over });
  const card = buildCard({ project: project(), data, loading: false, now: NOW, hasSession: () => false });
  return { card, state: { indicator: indicatorOf(project(), data), card } };
};

describe('Вид «Статус» (панель инструментов)', () => {
  it('кнопка скрыта, пока нет данных; индикатор из команды и из сообщений: цвет, счётчик «99+», подсказка; нажатие просит окно карточки, двойное - одно', async () => {
    await withPage(async () => {
      const { state } = buildData();
      const root = new FakeElement('div');
      const c = fakeCtx({ answer: (call) => (call.name === 'trackers.status.card' ? state : undefined) });
      const view = mountButton(asRoot(root), c.ctx);
      await settle();
      const button = root.find('status-toggle');
      const dot = button.byClass('status-dot')[0] as FakeElement;
      assert.equal(button.hidden, false);
      assert.equal(dot.dataset.level, 'bad');
      assert.equal(button.byClass('status-count')[0]?.text, '2');
      assert.equal(button.title, 'Статус: Есть упавший пайплайн (2)');
      c.send({ type: 'indicator', indicator: { visible: true, level: 'attention', count: 120, countText: '99+', title: 'Статус: Что-то ждёт вас (120)' } });
      assert.equal(dot.dataset.level, 'attention');
      assert.equal(button.byClass('status-count')[0]?.text, '99+');
      c.send({ type: 'indicator', indicator: { visible: false, level: 'unknown', count: 0, countText: '0', title: 'x' } });
      assert.equal(button.hidden, true);
      c.send({ type: 'indicator', indicator: { visible: true, level: 'ok', count: 0, countText: '0', title: 'Статус: Всё спокойно' } });
      assert.equal(button.byClass('status-count')[0]?.hidden, true);
      button.click();
      button.click();
      await settle();
      assert.equal(c.calls.filter((x) => x.name === 'trackers.status.open').length, 1, 'пока окно просится, второе нажатие его не дублирует');
      button.click();
      await settle();
      assert.equal(c.calls.filter((x) => x.name === 'trackers.status.open').length, 2);
      view.dispose();
    });
  });
});

describe('Вид «Статус»: видимость окна (HA-1112)', () => {
  it('сообщает, на виду ли окно, при монтировании и при каждой перемене; после dispose молчит', async () => {
    await withPage(async (doc) => {
      const c = fakeCtx({ answer: (call) => (call.name === 'trackers.status.card' ? buildData().state : undefined) });
      const view = mountButton(asRoot(new FakeElement('div')), c.ctx);
      const change = (hidden: boolean): void => {
        Object.assign(document, { hidden });
        for (const h of doc.handlers.get('visibilitychange') ?? []) h({});
      };
      change(true);
      change(false);
      view.dispose();
      assert.deepEqual(c.calls.filter((x) => x.name === 'trackers.status.window').map((x) => x.args[0]), [true, false, true]);
      assert.equal(doc.handlers.get('visibilitychange')?.length, 0);
    });
  });
});

describe('Вид «Статус»: окно карточки', () => {
  it('рисует карточку S8 тем же текстом, что модель (cardText); чужой текст - через textContent', async () => {
    await withPage(async () => {
      const { card } = buildData();
      const root = new FakeElement('div');
      const c = fakeCtx({ data: card });
      mountCard(asRoot(root), c.ctx);
      assert.equal(flat(root.text), flat(cardText(card)));
      assert.match(root.text, /Мои MR\/PR: 1/);
      const hostile = buildData({ jira: jiraOf([issue('X-1', { summary: '<img src=x onerror=alert(1)>' })]) }).card;
      c.send({ type: 'card', card: hostile });
      assert.ok(root.text.includes('<img src=x onerror=alert(1)>'), 'текст остался текстом');
      assert.equal(root.findAll((e) => e.tagName === 'IMG').length, 0);
    });
  });

  it('выборка кончилась до подписки окна: карточка перечитывает состояние; пришедшее сообщение ответом не затирается', async () => {
    await withPage(async () => {
      const { card, state } = buildData();
      const loading = buildCard({ project: project(), data: null, loading: true, now: NOW, hasSession: () => false });
      const answer = (call: Call): unknown => (call.name === 'trackers.status.card' ? state : undefined);
      const root = new FakeElement('div');
      mountCard(asRoot(root), fakeCtx({ data: loading, answer }).ctx);
      await settle();
      assert.equal(flat(root.text), flat(cardText(card)));

      const newer = buildData({ jira: jiraOf([issue('SMK-2', { summary: 'Пришла сообщением' })]) }).card;
      const second = new FakeElement('div');
      const c = fakeCtx({ data: loading, answer });
      mountCard(asRoot(second), c.ctx);
      c.send({ type: 'card', card: newer });
      await settle();
      assert.equal(flat(second.text), flat(cardText(newer)));
    });
  });

  it('HA-1113: сигнал без карточки - вид берёт её командой; ответ старше пришедшей карточки не применяется', async () => {
    await withPage(async () => {
      const { card, state } = buildData();
      const root = new FakeElement('div');
      let answer: CardState = state;
      const c = fakeCtx({ data: card, answer: (call) => (call.name === 'trackers.status.card' ? answer : undefined) });
      mountCard(asRoot(root), c.ctx);
      await settle();
      const fresh = buildData({ jira: jiraOf([issue('SMK-2', { summary: 'Взята командой' })]) });
      answer = fresh.state;
      c.send({ type: 'card' });
      await settle();
      assert.equal(flat(root.text), flat(cardText(fresh.card)));
      const newer = buildData({ jira: jiraOf([issue('SMK-3', { summary: 'Пришла сообщением' })]) }).card;
      c.send({ type: 'card' });
      c.send({ type: 'card', card: newer });
      await settle();
      assert.equal(flat(root.text), flat(cardText(newer)));
    });
  });

  it('FR-11006: ключ задачи раскрывает детали (команда по ключу), повторный клик сворачивает; «Открыть в Jira» - команда, ошибка браузера в карточке', async () => {
    await withPage(async () => {
      const { card } = buildData();
      const root = new FakeElement('div');
      const view = issueDetailView({ issue: issue('SMK-1', { type: 'Bug', description: 'Описание из Jira' }), comments: [{ author: 'Коллега', created: '', text: 'Комментарий из Jira' }], total: 1 }, NOW);
      const c = fakeCtx({ data: card, answer: (call) => (call.name === 'trackers.status.details' ? { view } : call.name === 'trackers.status.browse' ? { error: 'нет права' } : undefined) });
      mountCard(asRoot(root), c.ctx);
      root.byClass('status-link').find((e) => e.text === 'SMK-1')?.click();
      assert.match(root.text, /Загрузка…/);
      await settle();
      assert.deepEqual(c.calls.filter((x) => x.name === 'trackers.status.details').map((x) => x.args), [['SMK-1']]);
      assert.match(root.text, /Тип: Bug.*Описание из Jira.*Комментарии \(последние 1 из 1\).*Коллега.*Комментарий из Jira/);
      root.findAll((e) => e.text === 'Открыть в Jira' && e.tagName === 'CY-BUTTON')[0]?.click();
      await settle();
      assert.match(root.text, /Браузер не открылся: нет права/);
      assert.deepEqual(c.calls.at(-1), { name: 'trackers.status.browse', args: ['jira', 'SMK-1'] });
      root.byClass('status-link').find((e) => e.text === 'SMK-1')?.click();
      assert.doesNotMatch(root.text, /Описание из Jira/);
    });
  });

  it('HA-1109: раскрытая задача сообщается главной части и раскрывается в заново открытом окне', async () => {
    await withPage(async () => {
      const { card } = buildData();
      const view = issueDetailView({ issue: issue('SMK-1', { description: 'Описание из Jira' }), comments: [], total: 0 }, NOW);
      const c = fakeCtx({ data: card, answer: (call) => (call.name === 'trackers.status.details' ? { view } : undefined) });
      const root = new FakeElement('div');
      mountCard(asRoot(root), c.ctx);
      const key = (): FakeElement | undefined => root.byClass('status-link').find((e) => e.text === 'SMK-1');
      key()?.click();
      key()?.click();
      assert.deepEqual(c.calls.filter((x) => x.name === 'trackers.status.expand').map((x) => x.args), [['SMK-1', true], ['SMK-1', false]]);
      const again = new FakeElement('div');
      mountCard(asRoot(again), fakeCtx({ data: { ...card, expanded: ['SMK-1'] }, answer: (call) => (call.name === 'trackers.status.details' ? { view } : undefined) }).ctx);
      await settle();
      assert.match(again.text, /Описание из Jira/);
    });
  });

  it('HA-1109: «Обновить» сбрасывает детали и ошибки открытия и перечитывает раскрытые после выборки; ответ прежнего запроса отбрасывается', async () => {
    await withPage(async () => {
      const { card } = buildData();
      const detail = (text: string) => ({ view: issueDetailView({ issue: issue('SMK-1', { description: text }), comments: [], total: 0 }, NOW) });
      let finishReload = (): void => undefined;
      let late = (_answer: unknown): void => undefined;
      let requests = 0;
      const c = fakeCtx({
        data: card,
        answer: (call) => {
          if (call.name === 'trackers.status.details') return ++requests === 1 ? new Promise((go) => (late = go)) : detail('Свежее описание');
          if (call.name === 'trackers.status.reload') return new Promise<void>((go) => (finishReload = go));
          return call.name === 'trackers.status.browse' ? { error: 'нет права' } : undefined;
        },
      });
      const root = new FakeElement('div');
      mountCard(asRoot(root), c.ctx);
      root.byClass('status-link').find((e) => e.text === 'SMK-1')?.click();
      root.findAll((e) => e.text === 'Открыть в Jira' && e.tagName === 'CY-BUTTON')[0]?.click();
      await settle();
      root.findAll((e) => e.text === 'Обновить' && e.tagName === 'CY-BUTTON')[0]?.click();
      assert.equal(requests, 1, 'детали перечитываются после выборки, а не вместе с ней');
      late(detail('Старое описание'));
      await settle();
      assert.doesNotMatch(root.text, /Старое описание/);
      finishReload();
      await settle();
      await settle();
      assert.equal(requests, 2);
      assert.match(root.text, /Свежее описание/);
      assert.doesNotMatch(root.text, /Браузер не открылся/);
    });
  });

  it('FR-11008, FR-11009: «Начать» и кнопки MR шлют команду запуска и закрывают окно; отказ остаётся в карточке, окно открыто', async () => {
    await withPage(async () => {
      const { card } = buildData();
      const root = new FakeElement('div');
      let refuse = false;
      const c = fakeCtx({ data: card, answer: (call) => (call.name === 'trackers.status.start' && refuse ? new Error('сессия по этому MR уже открывается') : undefined) });
      mountCard(asRoot(root), c.ctx);
      const buttons = (label: string): FakeElement[] => root.findAll((e) => e.tagName === 'CY-BUTTON' && e.text === label);
      buttons('Начать')[0]?.click();
      await settle();
      assert.deepEqual(c.calls.at(-1), { name: 'trackers.status.start', args: ['jira', 'SMK-1'] });
      assert.equal(c.closed.count, 1);
      buttons('Разобрать пайплайн')[0]?.click();
      await settle();
      assert.deepEqual(c.calls.at(-1), { name: 'trackers.status.start', args: ['mr', failed.key, 'ci'] });
      assert.equal(c.closed.count, 2);
      buttons('Доработать')[0]?.click();
      assert.deepEqual(c.calls.at(-1)?.args.slice(2), ['rework']);
      await settle();
      refuse = true;
      buttons('Ревью')[0]?.click();
      await settle();
      assert.equal(c.closed.count, 3, 'отказ окно не закрыл');
      assert.match(root.text, /сессия по этому MR уже открывается/);
    });
  });

  it('«К сессии» и «Начать недоступна без репозитория»: кнопки по данным карточки', async () => {
    await withPage(async () => {
      const data = snapshot({ at: NOW, mine: listOf([failed]), review: listOf([]), jira: jiraOf([smk]) });
      const withSession = buildCard({ project: project({ repos: [] }), data, loading: false, now: NOW, hasSession: (key) => key === failed.key });
      const root = new FakeElement('div');
      mountCard(asRoot(root), fakeCtx({ data: withSession }).ctx);
      const go = root.findAll((e) => e.tagName === 'CY-BUTTON');
      assert.deepEqual(go.map((e) => e.text), ['Обновить', 'Начать', 'К сессии']);
      assert.equal(go[1]?.disabled, true);
      assert.match(go[1]?.title ?? '', /добавьте репозиторий/);
    });
  });

  it('«Обновить» шлёт команду; идёт загрузка - кнопка выключена; Escape и клик вне карточки закрывают окно; после dispose слушателей нет', async () => {
    await withPage(async (doc) => {
      const { card } = buildData();
      const root = new FakeElement('div');
      const c = fakeCtx({ data: { ...card, loading: true } });
      const view = mountCard(asRoot(root), c.ctx);
      const reload = root.findAll((e) => e.tagName === 'CY-BUTTON')[0] as FakeElement;
      assert.deepEqual([reload.text, reload.disabled], ['Обновляется…', true]);
      c.send({ type: 'card', card });
      const again = root.findAll((e) => e.tagName === 'CY-BUTTON')[0] as FakeElement;
      assert.deepEqual([again.text, again.disabled], ['Обновить', false]);
      again.click();
      assert.deepEqual(c.calls.at(-1)?.name, 'trackers.status.reload');
      for (const h of doc.handlers.get('keydown') ?? []) h({ key: 'Enter' });
      assert.equal(c.closed.count, 0);
      for (const h of doc.handlers.get('keydown') ?? []) h({ key: 'Escape' });
      assert.equal(c.closed.count, 1);
      for (const h of doc.handlers.get('click') ?? []) h({ target: root });
      assert.equal(c.closed.count, 2);
      for (const h of doc.handlers.get('click') ?? []) h({ target: again });
      assert.equal(c.closed.count, 2, 'клик внутри карточки окно не закрывает');
      view.dispose();
      assert.deepEqual([doc.handlers.get('keydown')?.length, doc.handlers.get('click')?.length], [0, 0]);
    });
  });
});
