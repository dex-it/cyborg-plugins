import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { applyMrDetails as withDetails } from '../mrs-view-model.ts';
import { FRESH_MS, REFRESH_MS, StatusHub, type StatusSources } from '../status-hub.ts';
import type { JiraListResult, MrDetailsResult, MrFilterKind, MrListResult, StatusProject } from '../status-input.ts';
import { issue, jiraOf, listOf, mr, project } from './status-kit.ts';

// Сбор «Статуса» на подставных выборках (FR-11003, ADR-0009): порядок вызовов, перепроверка входа, свежесть, таймер, отбрасывание запоздалых ответов.

interface Rig {
  readonly hub: StatusHub;
  readonly calls: string[];
  clock: { now: number };
  state: { project: StatusProject | null; visible: boolean };
  readonly changes: { count: number };
  readonly timers: { ms: number; run: () => void; stopped: boolean }[];
  /** Ответы выборок: по умолчанию сразу; gate задерживает ответ до `release`. */
  gate: { held: Map<string, () => void>; hold(name: string): void; unhold(name: string): void };
  sources: StatusSources;
}

function rig(over: Partial<StatusSources> = {}): Rig {
  const calls: string[] = [];
  const clock = { now: 1_000_000 };
  const state: Rig['state'] = { project: project(), visible: true };
  const changes = { count: 0 };
  const timers: Rig['timers'] = [];
  const held = new Map<string, () => void>();
  const holds = new Set<string>();
  const waitFor = (name: string): Promise<void> => (holds.has(name) ? new Promise<void>((go) => held.set(name, go)) : Promise.resolve());
  const author = mr({ pipeline: null });
  const sources: StatusSources = {
    async listMrs(projectId: string, filter: MrFilterKind, recheck: boolean): Promise<MrListResult> {
      calls.push(`mrs:${projectId}:${filter}:${recheck ? 'recheck' : 'cached'}`);
      await waitFor(`mrs:${filter}`);
      return listOf([filter === 'author' ? author : mr({ own: false })], { detailsId: filter === 'author' ? 7 : 8, awaiting: [author.key] });
    },
    async mrDetails(detailsId: number): Promise<MrDetailsResult | null> {
      calls.push(`details:${detailsId}`);
      return { details: [{ key: author.key, pipeline: 'упал', approvals: 'апрувов: 1', comments: true }], tracked: [] };
    },
    async listJira(projectId: string, recheck: boolean): Promise<JiraListResult> {
      calls.push(`jira:${projectId}:${recheck ? 'recheck' : 'cached'}`);
      await waitFor('jira');
      return jiraOf([issue('A-1')]);
    },
    ...over,
  };
  const hub = new StatusHub({
    sources,
    project: () => state.project,
    now: () => clock.now,
    visible: () => state.visible,
    every: (ms, run) => {
      const t = { ms, run, stopped: false };
      timers.push(t);
      return () => void (t.stopped = true);
    },
    changed: () => void changes.count++,
  });
  return { hub, calls, clock, state, changes, timers, sources, gate: { held, hold: (name) => void holds.add(name), unhold: (name) => void holds.delete(name) } };
}

const settle = (): Promise<void> => new Promise((go) => setImmediate(go));

describe('Статус: сбор данных (FR-11003)', () => {
  it('порядок: Jira стартует сразу, MR автора, затем рецензента, у каждого второй вызов деталей; вход не перепроверяется', async () => {
    const r = rig();
    r.hub.projectChanged();
    await settle();
    assert.deepEqual(r.calls, ['jira:p1:cached', 'mrs:p1:author:cached', 'details:7', 'mrs:p1:review:cached', 'details:8']);
    const data = r.hub.snapshot();
    assert.equal(data?.projectId, 'p1');
    assert.equal(data?.mine?.mrs[0]?.pipeline, 'упал');
    assert.equal(data?.mine?.mrs[0]?.comments, true);
    assert.equal(data?.jira?.issues[0]?.key, 'A-1');
    assert.equal(r.hub.loading(), false);
  });

  it('один результат на все выборки: повторные чтения и открытия свежей карточки не ходят за данными', async () => {
    const r = rig();
    r.hub.projectChanged();
    await settle();
    const before = r.calls.length;
    for (let i = 0; i < 5; i++) {
      r.hub.snapshot();
      r.hub.opened();
    }
    r.clock.now += FRESH_MS;
    r.hub.opened();
    await settle();
    assert.equal(r.calls.length, before);
  });

  it('карточка старше минуты при открытии обновляется один раз, пока опрос идёт - не дублируется', async () => {
    const r = rig();
    r.hub.projectChanged();
    await settle();
    const before = r.calls.length;
    r.clock.now += FRESH_MS + 1;
    r.gate.hold('jira');
    r.hub.opened();
    r.hub.opened();
    r.hub.opened();
    await settle();
    assert.equal(r.calls.filter((c) => c.startsWith('jira')).length, 2, 'вызов Jira один на опрос');
    assert.equal(r.calls.length - before, 5, 'один опрос: Jira, два списка MR и два вызова деталей');
    assert.equal(r.hub.loading(), true);
    r.gate.held.get('jira')?.();
    await settle();
    assert.equal(r.hub.loading(), false);
  });

  it('«Обновить» перепроверяет вход: Jira и MR автора с признаком, список ревью - без него (ADR-0009, п.3)', async () => {
    const r = rig();
    r.hub.projectChanged();
    await settle();
    r.calls.length = 0;
    await r.hub.refresh('reload');
    assert.deepEqual(r.calls, ['jira:p1:recheck', 'mrs:p1:author:recheck', 'details:7', 'mrs:p1:review:cached', 'details:8']);
  });

  it('«Обновить» вытесняет идущий опрос: ответ прежнего отброшен', async () => {
    const r = rig();
    r.gate.hold('jira');
    r.hub.projectChanged();
    await settle();
    const old = r.gate.held.get('jira');
    r.gate.held.delete('jira');
    r.gate.unhold('jira');
    const second = r.hub.refresh('reload');
    old?.();
    await second;
    await settle();
    assert.equal(r.hub.snapshot()?.at, r.clock.now);
    assert.equal(r.calls.filter((c) => c.startsWith('mrs:p1:author')).length, 2);
  });

  it('смена проекта отбрасывает данные прежнего и запоздалый ответ', async () => {
    const r = rig();
    r.gate.hold('mrs:author');
    r.hub.projectChanged();
    await settle();
    const late = r.gate.held.get('mrs:author');
    r.state.project = project({ id: 'p2', name: 'Другой' });
    r.gate.held.clear();
    r.gate.unhold('mrs:author');
    r.hub.projectChanged();
    late?.();
    await settle();
    assert.equal(r.hub.snapshot()?.projectId, 'p2');
    assert.equal(r.timers.filter((t) => !t.stopped).length, 1, 'таймер прежнего проекта остановлен');
  });

  it('проект без источников: вызовов нет, опроса нет; проект выбран и снят - данные сброшены', async () => {
    const r = rig();
    r.state.project = project({ trackers: { github: false, gitlab: false }, jira: { enabled: false } });
    r.hub.projectChanged();
    await r.hub.refresh('reload');
    assert.deepEqual(r.calls, []);
    assert.equal(r.timers.length, 0);
    r.state.project = project();
    r.hub.projectChanged();
    await settle();
    r.state.project = null;
    r.hub.projectChanged();
    assert.equal(r.hub.snapshot(), null);
    assert.equal(r.timers.every((t) => t.stopped), true);
  });

  it('вызывается только то, что включено: только Jira - без MR, только код - без Jira', async () => {
    const r = rig();
    r.state.project = project({ trackers: { github: false, gitlab: false } });
    r.hub.projectChanged();
    await settle();
    assert.deepEqual(r.calls, ['jira:p1:cached']);
    assert.equal(r.hub.snapshot()?.mine, null);
    r.calls.length = 0;
    r.state.project = project({ jira: { enabled: false }, trackers: { github: false, gitlab: true } });
    r.hub.projectChanged();
    await settle();
    assert.deepEqual(r.calls, ['mrs:p1:author:cached', 'details:7', 'mrs:p1:review:cached', 'details:8']);
    assert.equal(r.hub.snapshot()?.jira, null);
  });

  it('таймер раз в 5 минут, пока окно на виду; свёрнутое окно не опрашивается; возврат окна - обновление, если данные старше 5 минут', async () => {
    const r = rig();
    r.hub.projectChanged();
    await settle();
    assert.equal(r.timers[0]?.ms, REFRESH_MS);
    r.calls.length = 0;
    r.state.visible = false;
    r.timers[0]?.run();
    await settle();
    assert.deepEqual(r.calls, []);
    r.state.visible = true;
    r.hub.windowShown();
    await settle();
    assert.deepEqual(r.calls, [], 'данные свежие');
    r.clock.now += REFRESH_MS + 1;
    r.hub.windowShown();
    await settle();
    assert.equal(r.calls[0], 'jira:p1:cached');
    r.calls.length = 0;
    r.timers[0]?.run();
    await settle();
    assert.equal(r.calls[0], 'jira:p1:cached');
  });

  it('отказ одного источника не прячет остальные: упавшие MR автора - ошибка в списке, Jira и ревью целы', async () => {
    const r = rig({
      async listMrs(_id, filter) {
        if (filter === 'author') throw new Error('gh не отвечает');
        return listOf([mr({ own: false })]);
      },
    });
    r.hub.projectChanged();
    await settle();
    const data = r.hub.snapshot();
    assert.equal(data?.mine?.error, 'gh не отвечает');
    assert.equal(data?.review?.mrs.length, 1);
    assert.equal(data?.jira?.issues.length, 1);
  });

  it('отказ Jira - ошибка в её результате, MR целы; отказ деталей - MR без пайплайна', async () => {
    const r = rig({
      async listJira() {
        throw new Error('jira не отвечает');
      },
      async mrDetails() {
        throw new Error('лимит');
      },
    });
    r.hub.projectChanged();
    await settle();
    const data = r.hub.snapshot();
    assert.deepEqual([data?.jira?.error, data?.jira?.issues.length], ['jira не отвечает', 0]);
    assert.equal(data?.mine?.mrs[0]?.pipeline, null);
    assert.equal(data?.review?.mrs.length, 1);
  });

  it('dispose снимает таймер и отбрасывает идущий опрос', async () => {
    const r = rig();
    r.gate.hold('jira');
    r.hub.projectChanged();
    await settle();
    r.hub.dispose();
    r.gate.held.get('jira')?.();
    await settle();
    assert.equal(r.hub.snapshot(), null);
    assert.equal(r.timers[0]?.stopped, true);
  });
});

describe('Статус: детали списка', () => {
  it('порядок строк прежний, MR без записи деталей - «—»; детали не пришли - пайплайн не известен', () => {
    const a = mr({ pipeline: null });
    const b = mr({ pipeline: null });
    const list = listOf([a, b], { detailsId: 3, awaiting: [a.key, b.key] });
    const merged = withDetails(list, { details: [{ key: b.key, pipeline: 'идёт', approvals: 'апрувов: 2' }], tracked: [] });
    assert.deepEqual(merged.mrs.map((m) => [m.key, m.pipeline, m.approvals]), [[a.key, null, null], [b.key, 'идёт', 'апрувов: 2']]);
    assert.deepEqual([merged.detailsId, merged.awaiting], [null, []]);
    assert.deepEqual(withDetails(list, null).mrs.map((m) => m.pipeline), [null, null]);
  });
});
