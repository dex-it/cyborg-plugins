import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { RefreshGate, type RefreshTrigger } from '../flow.ts';
import type { MrListResult } from '../mrs-model.ts';
import { refreshMrs, type MrRefreshApi } from '../mrs-refresh.ts';
import { mrMeta } from '../mrs-view-model.ts';

// Двухфазная выборка вида MR: перенос блока `refreshMrs` и проводки recheck из test/flow.test.ts ai-cyborg, утверждения те же.
// Остальные блоки flow.test.ts - реестр сессий задач (`TaskSessionRegistry`, `StartGuard`, `decideStart`), RefreshGate и дебаунс: реестр заменён метками сессии (binding.ts, M-13; для MR - mrs.test.ts, «метка сессии»), общий поток панели - тесты M-13.

describe('FR-2009 refreshMrs: двухфазная выборка MR', () => {
  const mr = (n: number) => ({ key: `k${n}`, kind: 'gitlab', number: n, author: 'bob', sourceBranch: 'f', targetBranch: 'm', draft: false, pipeline: null, approvals: null });
  const list = { mrs: [mr(1)], sources: [], tracked: [], enabled: { github: false, gitlab: true }, detailsId: 7, awaiting: ['k1'] } as unknown as MrListResult;
  const args = { projectId: 'p', filter: 'all' as const, tracked: [], trigger: 'open' as const };
  const harness = (details: Promise<unknown>) => {
    const events: string[] = [];
    const api: MrRefreshApi = { listMrs: async () => list, mrDetails: () => details as never };
    const sink = {
      listed: (r: MrListResult, pending: Set<string>) => events.push(`listed:${[...pending]}:${mrMeta(r.mrs[0]!, pending.has('k1'))}`),
      detailed: (r: MrListResult) => events.push(`detailed:${mrMeta(r.mrs[0]!)}`),
    };
    return { events, api, sink };
  };

  it('до деталей строка с «…», после - значения', async () => {
    const gate = new RefreshGate();
    const h = harness(Promise.resolve({ details: [{ key: 'k1', pipeline: 'успешен', approvals: 'апрувов: 1' }], tracked: [] }));
    await refreshMrs(h.api, gate, gate.begin(false)!, args, h.sink);
    assert.deepEqual(h.events, ['listed:k1:bob · f → m · пайплайн: … · апрувов: …', 'detailed:bob · f → m · пайплайн: успешен · апрувов: 1']);
  });

  it('новая выборка во время деталей: детали прежней не применяются', async () => {
    const gate = new RefreshGate();
    let release!: (v: unknown) => void;
    const h = harness(new Promise((r) => (release = r)));
    const first = refreshMrs(h.api, gate, gate.begin(false)!, args, h.sink);
    await new Promise((r) => setImmediate(r));
    assert.equal(gate.loading, false);
    gate.begin(false);
    release({ details: [], tracked: [] });
    await first;
    assert.equal(h.events.length, 1);
    assert.ok(h.events[0]!.startsWith('listed:'));
  });

  it('смена проекта до списка: ни списка, ни деталей; отказ деталей - «—» у ожидавших', async () => {
    const gate = new RefreshGate();
    const h = harness(Promise.resolve(null));
    const token = gate.begin(false)!;
    gate.cancel();
    await refreshMrs(h.api, gate, token, args, h.sink);
    assert.deepEqual(h.events, []);
    const g2 = new RefreshGate();
    const rejected = harness(Promise.reject(new Error('x')));
    await refreshMrs(rejected.api, g2, g2.begin(false)!, args, rejected.sink);
    assert.ok(rejected.events[1]!.includes('пайплайн: — · апрувов: —'));
  });

  it('отказ listMrs: список с текстом исключения, mrDetails не вызывается', async () => {
    const gate = new RefreshGate();
    const events: string[] = [];
    let detailsCalls = 0;
    const api: MrRefreshApi = {
      listMrs: async () => {
        throw new Error('сбой канала');
      },
      mrDetails: async () => {
        detailsCalls++;
        return null;
      },
    };
    const sink = { listed: (r: MrListResult) => events.push(`listed:${r.error}:${r.mrs.length}`), detailed: () => events.push('detailed') };
    await refreshMrs(api, gate, gate.begin(false)!, args, sink);
    assert.deepEqual(events, ['listed:сбой канала:0']);
    assert.equal(detailsCalls, 0);
  });

  it('detailsId: null - только список, второго вызова нет', async () => {
    const gate = new RefreshGate();
    const events: string[] = [];
    let detailsCalls = 0;
    const api: MrRefreshApi = { listMrs: async () => ({ ...list, detailsId: null, awaiting: [] }) as MrListResult, mrDetails: async () => (detailsCalls++, null) };
    const sink = { listed: () => events.push('listed'), detailed: () => events.push('detailed') };
    await refreshMrs(api, gate, gate.begin(false)!, args, sink);
    assert.deepEqual(events, ['listed']);
    assert.equal(detailsCalls, 0);
  });

  it('канал списка MR получает recheck из триггера: true только у «Обновить»', async () => {
    const seen: boolean[] = [];
    const api: MrRefreshApi = {
      listMrs: async (_p, _f, _t, recheck) => (seen.push(recheck), { mrs: [], sources: [], tracked: [], enabled: { github: false, gitlab: false }, detailsId: null, awaiting: [] } as unknown as MrListResult),
      mrDetails: async () => null,
    };
    for (const trigger of ['open', 'tab', 'filter', 'project', 'reload'] as RefreshTrigger[]) {
      const gate = new RefreshGate();
      await refreshMrs(api, gate, gate.begin(false)!, { projectId: 'p', filter: 'all', tracked: [], trigger }, { listed: () => {}, detailed: () => {} });
    }
    assert.deepEqual(seen, [false, false, false, false, true]);
  });
});
