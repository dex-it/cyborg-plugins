import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { serialize } from 'node:v8';
import { activateStatusHub, STATUS_CARD_VIEW, STATUS_COMMANDS, STATUS_VIEW, type CardState, type DetailsAnswer, type StatusEnv, type StatusHost, type StatusPart } from '../status-activate.ts';
import type { JiraDetailsResult, JiraIssue, Mr, MrIntent, StatusProject } from '../status-input.ts';
import type { StatusSources } from '../status-hub.ts';
import { issue, jiraOf, listOf, mr, project } from './status-kit.ts';

// Главная часть «Статуса» на подставной среде: команды видов, проверка ключей по снимку, сообщения видам, один результат на все выборки.

const settle = (): Promise<void> => new Promise((go) => setImmediate(go));

interface Rig {
  readonly part: StatusPart;
  readonly commands: Map<string, (...args: unknown[]) => unknown>;
  readonly posts: { view: string; message: { type: string; [k: string]: unknown } }[];
  readonly modals: { view: string; title: string; data: unknown; escape: string }[];
  readonly closeModal: () => void;
  readonly fetches: string[];
  readonly started: string[];
  readonly state: { project: StatusProject | null; sessions: Set<string>; now: number; tick: () => void; hold: Promise<void> | null };
  run<T = unknown>(name: string, ...args: unknown[]): Promise<T>;
}

async function rig(own: { mrs?: Mr[]; review?: Mr[]; issues?: JiraIssue[] } = {}, options: { read?: boolean } = {}): Promise<Rig> {
  const commands: Rig['commands'] = new Map();
  const posts: Rig['posts'] = [];
  const modals: Rig['modals'] = [];
  const fetches: string[] = [];
  const started: string[] = [];
  const state: Rig['state'] = { project: project(), sessions: new Set(), now: 2_000_000, tick: () => undefined, hold: null };
  let closeModal = (): void => undefined;
  const sources: StatusSources = {
    async listMrs(_id, filter, recheck) {
      fetches.push(`mrs:${filter}:${recheck}`);
      return listOf(filter === 'author' ? (own.mrs ?? []) : (own.review ?? []));
    },
    async mrDetails() {
      fetches.push('details');
      return null;
    },
    async listJira(_id, recheck) {
      fetches.push(`jira:${recheck}`);
      return jiraOf(own.issues ?? []);
    },
  };
  const host: StatusHost = {
    sources,
    project: async () => state.project,
    sessionKeys: async () => new Set(state.sessions),
    async startMr(_p, m, intent: MrIntent) {
      started.push(`mr:${m.key}:${intent}`);
      await state.hold;
    },
    async startJira(_p, i, linked) {
      started.push(`jira:${i.key}:${linked?.key ?? '-'}`);
      await state.hold;
    },
    async jiraDetails(_id, key): Promise<JiraDetailsResult> {
      fetches.push(`view:${key}`);
      return { details: { issue: issue(key, { description: 'Описание' }), comments: [], total: 0 } };
    },
    async openMr(m) {
      started.push(`open:${m.key}`);
    },
    async openJira(_id, key) {
      started.push(`open-jira:${key}`);
      return {};
    },
  };
  const env: StatusEnv = {
    reg: (name, handler) => void commands.set(name, handler),
    channel: (view) => ({ post: async (message) => void posts.push({ view, message: message as Rig['posts'][number]['message'] }) }),
    modal: (view, init) =>
      new Promise((go) => {
        modals.push({ view, title: init.title, data: init.data, escape: init.escape });
        closeModal = () => go(undefined);
      }),
    log: () => undefined,
    now: () => state.now,
    every: (_ms, run) => {
      state.tick = run;
      return () => undefined;
    },
  };
  const part = activateStatusHub(env, host);
  await part.projectChanged();
  const result: Rig = {
    part, commands, posts, modals, fetches, started, state,
    closeModal: () => closeModal(),
    run: async (name, ...args) => {
      const handler = commands.get(name);
      assert.ok(handler, `команда ${name} не зарегистрирована`);
      return (await handler(...args)) as never;
    },
  };
  // Вид-кнопка спрашивает состояние при монтировании: с этого начинается сбор данных.
  if (options.read !== false) {
    await result.run(STATUS_COMMANDS.card);
    await settle();
  }
  return result;
}

describe('Статус: главная часть (FR-11002, FR-11003)', () => {
  it('индикатор уходит виду «status» при каждой перемене и не повторяется, пока не изменился', async () => {
    const failed = mr({ pipeline: 'упал' });
    const r = await rig({ mrs: [failed] });
    const indicators = r.posts.filter((p) => p.view === STATUS_VIEW).map((p) => p.message.indicator as { level: string; count: number });
    assert.deepEqual(indicators.map((i) => [i.level, i.count]), [['unknown', 0], ['bad', 1]]);
    await r.run(STATUS_COMMANDS.reload);
    assert.equal(r.posts.filter((p) => p.view === STATUS_VIEW).length, 2, 'тот же индикатор второй раз не шлётся');
  });

  it('один результат на все выборки: чтение карточки, открытие и сообщения видам не повторяют вызовов gh, glab и jira', async () => {
    const r = await rig({ mrs: [mr()], issues: [issue('A-1')] });
    assert.deepEqual(r.fetches, ['jira:false', 'mrs:author:false', 'mrs:review:false']);
    for (let i = 0; i < 5; i++) await r.run(STATUS_COMMANDS.card);
    await r.run(STATUS_COMMANDS.open);
    r.closeModal();
    await settle();
    await r.run(STATUS_COMMANDS.open);
    await r.run(STATUS_COMMANDS.details, 'A-1');
    assert.deepEqual(r.fetches.filter((f) => !f.startsWith('view:')), ['jira:false', 'mrs:author:false', 'mrs:review:false']);
  });

  it('«Обновить» перепроверяет вход: те же выборки с признаком', async () => {
    const r = await rig({ mrs: [mr()], issues: [issue('A-1')] });
    r.fetches.length = 0;
    await r.run(STATUS_COMMANDS.reload);
    assert.deepEqual(r.fetches, ['jira:true', 'mrs:author:true', 'mrs:review:false']);
  });

  it('карточка открывается окном, где Escape принадлежит виду; открытая не открывается второй раз, закрытая - снова', async () => {
    const r = await rig({ mrs: [mr()] });
    await r.run(STATUS_COMMANDS.open);
    await r.run(STATUS_COMMANDS.open);
    assert.equal(r.modals.length, 1);
    assert.deepEqual([r.modals[0]?.view, r.modals[0]?.title, r.modals[0]?.escape], [STATUS_CARD_VIEW, 'Smoke', 'view']);
    r.closeModal();
    await settle();
    await r.run(STATUS_COMMANDS.open);
    assert.equal(r.modals.length, 2);
  });

  it('карточка перерисовывается только пока открыта; открытая сессия по MR заменяет кнопки на «К сессии»', async () => {
    const m = mr({ pipeline: 'упал' });
    const r = await rig({ mrs: [m] });
    assert.equal(r.posts.filter((p) => p.view === STATUS_CARD_VIEW).length, 0);
    await r.run(STATUS_COMMANDS.open);
    await r.run(STATUS_COMMANDS.reload);
    assert.ok(r.posts.filter((p) => p.view === STATUS_CARD_VIEW).length >= 1);
    r.state.sessions.add(m.key);
    const { card } = (await r.run(STATUS_COMMANDS.card)) as CardState;
    const row = (card.sections.find((s) => s.kind === 'mrs' && s.id === 'mine') as { rows: { actions: { label: string }[] }[] }).rows[0];
    assert.deepEqual(row?.actions.map((a) => a.label), ['К сессии']);
  });

  it('проект сменился: данные прежнего не показываются до первого ответа; проект не выбран - кнопки нет', async () => {
    const r = await rig({ mrs: [mr({ pipeline: 'упал' })] });
    assert.equal(((await r.run(STATUS_COMMANDS.card)) as CardState).indicator.level, 'bad');
    r.state.project = project({ id: 'p2', name: 'Другой' });
    const changed = r.part.projectChanged();
    await changed;
    await settle();
    const after = (await r.run(STATUS_COMMANDS.card)) as CardState;
    assert.equal(after.card.project, 'Другой');
    r.state.project = null;
    await r.part.projectChanged();
    const none = (await r.run(STATUS_COMMANDS.card)) as CardState;
    assert.equal(none.indicator.visible, false);
  });
});

describe('Статус: большая карточка (HA-1113)', () => {
  it('в сообщение и данные окна не помещается: виду идут пустой сигнал и пустая карточка, всё целиком отдаёт команда', async () => {
    const mrs = Array.from({ length: 200 }, () => mr({ title: 'Длинное название изменения '.repeat(4) }));
    const r = await rig({ mrs });
    await r.run(STATUS_COMMANDS.open);
    await r.run(STATUS_COMMANDS.reload);
    await settle();
    const data = r.modals[0]?.data as { pending: boolean; sections: unknown[] };
    assert.deepEqual([data.pending, data.sections], [true, []]);
    const sent = r.posts.filter((p) => p.view === STATUS_CARD_VIEW);
    assert.ok(sent.length > 0);
    assert.ok(sent.every((p) => p.message.card === undefined || serialize(p.message).byteLength <= 64 * 1024), 'сообщение больше предела ядра');
    assert.deepEqual(sent.at(-1)?.message, { type: 'card' });
    const { card } = await r.run<CardState>(STATUS_COMMANDS.card);
    const section = card.sections.find((s) => s.kind === 'mrs' && s.id === 'mine');
    assert.equal(section?.kind === 'mrs' ? section.rows.length : 0, 200);
  });
});

describe('Статус: раскрытые задачи (HA-1109)', () => {
  it('помнятся между открытиями карточки, принимаются только из списка, сбрасываются сменой проекта', async () => {
    const r = await rig({ issues: [issue('DEX-1')] });
    const expanded = async (): Promise<string[]> => (await r.run<CardState>(STATUS_COMMANDS.card)).card.expanded;
    await r.run(STATUS_COMMANDS.expand, 'DEX-1', true);
    await r.run(STATUS_COMMANDS.expand, 'OTHER-1', true);
    await r.part.projectChanged();
    await settle();
    assert.deepEqual(await expanded(), ['DEX-1'], 'тот же проект - раскрытое на месте');
    await r.run(STATUS_COMMANDS.open);
    assert.deepEqual((r.modals[0]?.data as { expanded: string[] }).expanded, ['DEX-1']);
    await r.run(STATUS_COMMANDS.expand, 'DEX-1', false);
    assert.deepEqual(await expanded(), []);
    await r.run(STATUS_COMMANDS.expand, 'DEX-1', true);
    r.state.project = project({ id: 'p2' });
    await r.part.projectChanged();
    await settle();
    assert.deepEqual(await expanded(), []);
  });
});

describe('Статус: таймер по видимости окна (HA-1112)', () => {
  it('пока окно на виду, таймер опрашивает (фокус не нужен); свёрнутое не опрашивается; возврат на экран обновляет данные старше 5 минут', async () => {
    const r = await rig({ mrs: [mr()] });
    const count = (): number => r.fetches.filter((f) => f.startsWith('mrs:author')).length;
    assert.equal(count(), 1);
    r.state.tick();
    await settle();
    assert.equal(count(), 2);
    await r.run(STATUS_COMMANDS.window, false);
    r.state.tick();
    await settle();
    assert.equal(count(), 2, 'свёрнутое окно не опрашивается');
    await r.run(STATUS_COMMANDS.window, true);
    await settle();
    assert.equal(count(), 2, 'свежие данные возврат не обновляет');
    await r.run(STATUS_COMMANDS.window, false);
    r.state.now += 6 * 60_000;
    await r.run(STATUS_COMMANDS.window, true);
    await settle();
    assert.equal(count(), 3);
  });
});

describe('Статус: сбор начинается с читателя', () => {
  it('без вида выборок нет: проект выбран, а ни одного вызова gh, glab и jira; первый запрос состояния их запускает', async () => {
    const r = await rig({ mrs: [mr()], issues: [issue('A-1')] }, { read: false });
    await r.part.projectChanged();
    await settle();
    assert.deepEqual(r.fetches, []);
    assert.deepEqual(r.posts, []);
    await r.run(STATUS_COMMANDS.card);
    await settle();
    assert.deepEqual(r.fetches, ['jira:false', 'mrs:author:false', 'mrs:review:false']);
  });
});

describe('Статус: команды видов (FR-11008, FR-11009, FR-11010)', () => {
  it('«Разобрать пайплайн»: сессия по MR из снимка с намерением ci', async () => {
    const m = mr({ pipeline: 'упал' });
    const r = await rig({ mrs: [m] });
    await r.run(STATUS_COMMANDS.start, 'mr', m.key, 'ci');
    assert.deepEqual(r.started, [`mr:${m.key}:ci`]);
  });

  it('ключ, которого нет в последнем списке, и неизвестное намерение отклоняются до службы', async () => {
    const m = mr();
    const r = await rig({ mrs: [m], issues: [issue('DEX-1')] });
    await assert.rejects(r.run(STATUS_COMMANDS.start, 'mr', 'github:github.com/x/y!1', 'ci'), /нет в последнем списке/);
    await assert.rejects(r.run(STATUS_COMMANDS.start, 'mr', m.key, 'rm -rf'), /намерение/);
    await assert.rejects(r.run(STATUS_COMMANDS.start, 'jira', 'DEX-1; ls'), /нет в последнем списке/);
    await assert.rejects(r.run(STATUS_COMMANDS.start, 'jira', 'OTHER-1'), /нет в последнем списке/);
    await assert.rejects(r.run(STATUS_COMMANDS.start, 'task', 'x'), /род/);
    assert.deepEqual(r.started, []);
  });

  it('«Начать» по задаче: репозиторий связанного MR передаётся службе; двойной нажим не открывает вторую сессию', async () => {
    const linked = mr({ title: 'DEX-1 выгрузка' });
    const r = await rig({ mrs: [linked], issues: [issue('DEX-1')] });
    let release = (): void => undefined;
    r.state.hold = new Promise<void>((go) => (release = go));
    const first = r.run(STATUS_COMMANDS.start, 'jira', 'DEX-1');
    await r.run(STATUS_COMMANDS.start, 'jira', 'DEX-1');
    release();
    await first;
    assert.deepEqual(r.started, [`jira:DEX-1:${linked.key}`]);
    await r.run(STATUS_COMMANDS.start, 'jira', 'DEX-1');
    assert.equal(r.started.length, 2, 'после завершения действие доступно снова');
  });

  it('детали задачи только из списка; чужой ключ службе не доходит', async () => {
    const r = await rig({ issues: [issue('DEX-1')] });
    const ok = await r.run<DetailsAnswer>(STATUS_COMMANDS.details, 'DEX-1');
    assert.ok('view' in ok && ok.view.description === 'Описание');
    const bad = await r.run<DetailsAnswer>(STATUS_COMMANDS.details, '--raw');
    assert.ok('error' in bad);
    assert.deepEqual(r.fetches.filter((f) => f.startsWith('view:')), ['view:DEX-1']);
  });

  it('открыть в браузере: MR и задача только из списка', async () => {
    const m = mr();
    const r = await rig({ mrs: [m], issues: [issue('DEX-1')] });
    assert.deepEqual(await r.run(STATUS_COMMANDS.browse, 'mr', m.key), {});
    assert.deepEqual(await r.run(STATUS_COMMANDS.browse, 'jira', 'DEX-1'), {});
    assert.ok('error' in ((await r.run(STATUS_COMMANDS.browse, 'mr', 'чужой')) as object));
    assert.ok('error' in ((await r.run(STATUS_COMMANDS.browse, 'jira', 'X-9')) as object));
    assert.deepEqual(r.started, [`open:${m.key}`, 'open-jira:DEX-1']);
  });

  it('сессию сам «Статус» не открывает: без команды start служба сессий не вызвана', async () => {
    const r = await rig({ mrs: [mr({ pipeline: 'упал', comments: true })], review: [mr({ own: false })], issues: [issue('A-1')] });
    await r.run(STATUS_COMMANDS.open);
    await r.run(STATUS_COMMANDS.reload);
    assert.deepEqual(r.started, []);
  });
});
