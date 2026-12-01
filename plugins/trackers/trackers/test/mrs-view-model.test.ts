import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Mr, MrListResult } from '../mrs-model.ts';
import {
  applyMrDetails,
  keepKnownDetails,
  MrMetaSlots,
  mrActionLabel,
  mrActionVisible,
  mrEmptyView,
  mrIntent,
  mrMeta,
  mrSessionLabel,
  mrStatusText,
  mrTooltip,
} from '../mrs-view-model.ts';
import { fetchFailed, sortByKey } from '../tasks-model.ts';

// Модель вида MR без DOM: перенос блоков «MR: заголовки и действия», `applyMrDetails`, `keepKnownDetails` из test/model.test.ts и `MrMetaSlots` из test/flow.test.ts ai-cyborg, утверждения те же.

const mr = (n: number, over: Partial<Mr> = {}): Mr => ({
  kind: 'gitlab', host: 'git.corp', path: 'g/p', number: n, key: `gitlab:git.corp/g/p!${n}`, title: `M${n}`, author: 'bob', sourceBranch: 'feat', targetBranch: 'main',
  draft: false, state: 'open', pipeline: 'успешен', approvals: 'апрувов: 1', url: `https://git.corp/g/p/-/merge_requests/${n}`,
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', own: false, repos: ['/a'], ...over,
});

describe('FR-2006 MR: заголовки и действия', () => {
  it('статус: открыт, черновик, влит, закрыт', () => {
    assert.deepEqual([mr(1), mr(1, { draft: true }), mr(1, { state: 'merged' }), mr(1, { state: 'closed', draft: true })].map(mrStatusText), ['открыт', 'черновик', 'влит', 'закрыт']);
  });
  it('FR-2013 заголовок сессии и подсказка; пайплайн не получен - «—»; номер с префиксом вида', () => {
    assert.equal(mrSessionLabel(3, mr(7, { title: 'Фикс' })), 'CC3 · !7 Фикс · открыт · успешен');
    assert.equal(mrSessionLabel(3, mr(7, { kind: 'github', pipeline: null, state: 'merged' })), 'CC3 · #7 M7 · влит · —');
    assert.equal(mrTooltip(mr(7)), '!7 M7\nСтатус: открыт\nПайплайн: успешен\nhttps://git.corp/g/p/-/merge_requests/7');
  });
  it('FR-2010 действие по автору: чужой - ревью, свой - доработка', () => {
    assert.deepEqual([mrIntent(mr(1)), mrActionLabel(mr(1))], ['review', 'Ревью']);
    assert.deepEqual([mrIntent(mr(1, { own: true })), mrActionLabel(mr(1, { own: true }))], ['rework', 'Доработать']);
    assert.equal(mrActionVisible(mr(1)), true);
    assert.equal(mrActionVisible(mr(1, { own: true, comments: false })), false);
    assert.equal(mrActionVisible(mr(1, { own: true, comments: null })), false);
    assert.equal(mrActionVisible(mr(1, { own: true, comments: true })), true);
  });
  it('FR-2015 строка: автор, ветки, черновик, пайплайн, апрувы; не полученное - «—»; название буквально текстом', () => {
    assert.equal(mrMeta(mr(1, { draft: true })), 'bob · feat → main · черновик · пайплайн: успешен · апрувов: 1');
    assert.equal(mrMeta(mr(1, { pipeline: null, approvals: null })), 'bob · feat → main · пайплайн: — · апрувов: —');
    assert.equal(mrMeta(mr(1, { pipeline: null, approvals: null }), true), 'bob · feat → main · пайплайн: … · апрувов: …');
    assert.equal(mrSessionLabel(1, mr(1, { title: '<img src=x onerror=1>' })).includes('<img src=x onerror=1>'), true);
  });
});

describe('FR-2003 applyMrDetails', () => {
  const list = (): MrListResult => ({
    mrs: [mr(1, { pipeline: null, approvals: null }), mr(2, { pipeline: null, approvals: null }), mr(3, { pipeline: null, approvals: null })],
    sources: [], tracked: [], enabled: { github: false, gitlab: true }, detailsId: 4, awaiting: ['a'],
  });
  it('значения встают по ключам, порядок прежний, MR без записи - «—», хвост tracked из деталей', () => {
    const extra = mr(9);
    const r = applyMrDetails(list(), { details: [{ key: mr(3).key, pipeline: 'упал', approvals: 'апрувов: 2' }, { key: mr(1).key, pipeline: null, approvals: 'апрувов: 0' }], tracked: [extra] });
    assert.deepEqual(r.mrs.map((m) => [m.number, m.pipeline, m.approvals]), [[1, null, 'апрувов: 0'], [2, null, null], [3, 'упал', 'апрувов: 2']]);
    assert.deepEqual([r.tracked, r.awaiting, r.detailsId], [[extra], [], null]);
  });
  it('детали не получены - у всех «—»', () => {
    const r = applyMrDetails(list(), null);
    assert.ok(r.mrs.every((m) => m.pipeline === null && m.approvals === null));
    assert.deepEqual(r.tracked, []);
  });
});

describe('FR-2009 keepKnownDetails: фоновое обновление не затирает известные детали', () => {
  const k = (key: string, extra: Partial<Mr> = {}) => ({ key, pipeline: null, approvals: null, comments: null, ...extra }) as unknown as Mr;
  const list = (mrs: Mr[], tracked: Mr[] = []) => ({ mrs, tracked, sources: [], enabled: { github: true, gitlab: false }, detailsId: null, awaiting: [] }) as unknown as MrListResult;
  it('пустые поля берутся из прежнего снимка по ключу, пришедшие значения остаются новыми', () => {
    const prev = list([k('a', { pipeline: 'ok', approvals: '1/2', comments: true }), k('b', { pipeline: 'ok' })], [k('t', { pipeline: 'run' })]);
    const next = list([k('a'), k('b', { pipeline: 'failed' }), k('c')]);
    const kept = keepKnownDetails(next, prev);
    assert.deepEqual(kept.mrs.map((m) => [m.key, m.pipeline, m.approvals, m.comments]), [['a', 'ok', '1/2', true], ['b', 'failed', null, null], ['c', null, null, null]]);
    assert.deepEqual(kept.tracked.map((m) => m.key), ['t'], 'не пришли MR вне списка - прежние');
    assert.equal(keepKnownDetails(next, null), next, 'снимка нет - ответ как есть');
    assert.deepEqual(keepKnownDetails(list([k('a')], [k('n')]), prev).tracked.map((m) => m.key), ['n'], 'пришедшие MR вне списка новее прежних');
  });
});

describe('FR-2009 MrMetaSlots', () => {
  it('register запоминает строку под ключом MR и возвращает её же: детали ложатся в неё', () => {
    const slots = new MrMetaSlots();
    const node = slots.register('k1', { textContent: 'до' });
    node.textContent = mrMeta({ author: 'bob', sourceBranch: 'f', targetBranch: 'm', draft: false, pipeline: null, approvals: null }, true);
    slots.fill({ mrs: [{ key: 'k1', author: 'bob', sourceBranch: 'f', targetBranch: 'm', draft: false, pipeline: 'упал', approvals: 'апрувов: 2' }] });
    assert.equal(node.textContent, 'bob · f → m · пайплайн: упал · апрувов: 2');
  });

  it('детали дописываются в уже показанные строки: слоты те же, строки без слота пропускаются', () => {
    const slots = new MrMetaSlots();
    const slot = { textContent: mrMeta({ author: 'bob', sourceBranch: 'f', targetBranch: 'm', draft: false, pipeline: null, approvals: null }, true) };
    slots.register('k1', slot);
    const row = (key: string, pipeline: string) => ({ key, author: 'bob', sourceBranch: 'f', targetBranch: 'm', draft: false, pipeline, approvals: 'апрувов: 1' });
    slots.fill({ mrs: [row('k1', 'успешен'), row('k2', 'упал')] });
    assert.equal(slot.textContent, 'bob · f → m · пайплайн: успешен · апрувов: 1');
    slots.clear();
    slots.fill({ mrs: [row('k1', 'упал')] });
    assert.equal(slot.textContent, 'bob · f → m · пайплайн: успешен · апрувов: 1');
  });
});

describe('FR-2007 MR: сортировка', () => {
  it('sortByKey: большее сверху, при равенстве по ключу', () => {
    const a = mr(1, { updatedAt: '2026-03-01T00:00:00Z' });
    const b = mr(2, { updatedAt: '2026-03-01T00:00:00Z' });
    const c = mr(3, { updatedAt: 'мусор' });
    assert.deepEqual(sortByKey([c, b, a], 'updated').map((m) => m.number), [1, 2, 3]);
    assert.deepEqual(sortByKey([a, b, c], 'number').map((m) => m.number), [3, 2, 1]);
  });
});

describe('FR-2008 MR: пустые состояния', () => {
  const result = (over: Partial<MrListResult>): MrListResult => ({ mrs: [], sources: [], tracked: [], enabled: { github: true, gitlab: false }, detailsId: null, awaiting: [], ...over });
  const src = (error?: string) => ({ kind: 'github' as const, host: 'github.com', path: 'o/r', ...(error ? { error } : {}) });
  it('четыре исхода', () => {
    assert.equal(mrEmptyView(result({ enabled: { github: false, gitlab: false } })), 'disabled');
    assert.equal(mrEmptyView(result({})), 'no-remotes');
    assert.equal(mrEmptyView(result({ sources: [src()] })), 'no-mrs');
    assert.equal(mrEmptyView(result({ sources: [src('boom')] })), null);
    assert.equal(mrEmptyView(result({ mrs: [mr(1)], sources: [src()] })), null);
  });
  it('glab-ошибка без path не заменяет «нет remote»', () => {
    assert.equal(mrEmptyView(result({ sources: [{ kind: 'gitlab', host: '', path: '', error: 'x' }] })), 'no-remotes');
  });
});

describe('FR-2004 fetchFailed: выборка не удалась целиком', () => {
  const src = (path: string, error?: string) => ({ kind: 'github' as const, host: 'github.com', path, ...(error ? { error } : {}) });
  it('ошибка верхнего уровня, либо у каждого источника с адресом ошибка; частичный отказ и пустой набор - нет', () => {
    assert.equal(fetchFailed({ error: 'Проект не найден', sources: [] }), true);
    assert.equal(fetchFailed({ sources: [src('o/a', 'нет сети'), src('o/b', 'таймаут')] }), true);
    assert.equal(fetchFailed({ sources: [src('o/a', 'нет сети'), src('o/b')] }), false, 'частичный отказ: ответ заменяет снимок');
    assert.equal(fetchFailed({ sources: [] }), false, 'источников нет - это не отказ');
    assert.equal(fetchFailed({ sources: [src('', 'нет remote')] }), false, 'запись без адреса не источник');
  });
});
