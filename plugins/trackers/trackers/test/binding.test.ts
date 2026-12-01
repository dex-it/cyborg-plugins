// Привязка сессии к задаче и старт «по месту»: ключи меток, поиск и обновление через `cyborg.sessions` 1.2, StartGuard и decideStart.
// Перенос TaskSessionRegistry, StartGuard и decideStart из test/flow.test.ts ai-cyborg: реестр сессий в памяти renderer теперь - метки сессии у `sessions` (FR-1015),
// утверждения о разрезе по проекту и о том, что чужую запись не стирают, выражены через ключ метки и `find`.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Remote } from '@cyborg-harness/contracts';
import type { SessionBinding, SessionBindingKind, SessionLabels, SessionLabelsPatch, SessionsV12 } from '@cyborg-plugins/contracts';
import { bindingKey, bindSession, boundKeys, decideStart, findSession, objectKey, StartGuard, statusText, toBinding } from '../binding.ts';

/** Подставной `sessions`: метки и `find` по тем правилам, что в контракте (объект трекера - у одной сессии, вышедшая сессия не находится). */
function fakeSessions(): { sessions: Remote<SessionsV12>; labels: Map<string, SessionLabels>; exited: Set<string> } {
  const labels = new Map<string, SessionLabels>();
  const exited = new Set<string>();
  const sessions = {
    list: async () => [...labels.keys()].map((id) => ({ id, title: id, cwd: '/r' })),
    labels: async (id: string) => labels.get(id) ?? null,
    setLabels: async (id: string, patch: SessionLabelsPatch) => {
      const own = { ...(labels.get(id) ?? {}) } as Record<string, SessionBinding | undefined>;
      for (const kind of ['task', 'mr'] as SessionBindingKind[]) {
        const next = patch[kind];
        if (next === undefined) continue;
        if (next === null) delete own[kind];
        else {
          for (const [other, l] of labels) if (other !== id && (l as Record<string, SessionBinding | undefined>)[kind]?.key === next.key) delete (l as Record<string, unknown>)[kind];
          own[kind] = next;
        }
      }
      labels.set(id, own);
      return own;
    },
    find: async (kind: SessionBindingKind, key: string) => [...labels].find(([id, l]) => !exited.has(id) && l[kind]?.key === key)?.[0] ?? null,
  } as unknown as Remote<SessionsV12>;
  return { sessions, labels, exited };
}

const task = { key: 'github:github.com/o/r#5', title: '#5 Название', status: 'открыта', url: 'https://github.com/o/r/issues/5' };

describe('FR-1015: привязка задачи к сессии (метки sessions, в памяти)', () => {
  it('общий remote у двух проектов: сессии не смешиваются, закрытие одной не трогает другую', async () => {
    const { sessions, exited } = fakeSessions();
    await bindSession(sessions, 'sA', 'task', 'A', task);
    assert.equal(await findSession(sessions, 'task', 'B', task.key), null);
    await bindSession(sessions, 'sB', 'task', 'B', task);
    assert.equal(await findSession(sessions, 'task', 'A', task.key), 'sA');
    assert.equal(await findSession(sessions, 'task', 'B', task.key), 'sB');
    exited.add('sB');
    assert.equal(await findSession(sessions, 'task', 'A', task.key), 'sA');
    assert.equal(await findSession(sessions, 'task', 'B', task.key), null);
  });

  it('задача #5 и MR !5 одного репозитория - разные сессии; сессия с mr находится и снимается', async () => {
    const { sessions, exited } = fakeSessions();
    await bindSession(sessions, 'sT', 'task', 'A', task);
    await bindSession(sessions, 'sM', 'mr', 'A', { ...task, key: 'github:github.com/o/r!5' });
    assert.equal(await findSession(sessions, 'task', 'A', task.key), 'sT');
    assert.equal(await findSession(sessions, 'mr', 'A', 'github:github.com/o/r!5'), 'sM');
    exited.add('sM');
    assert.equal(await findSession(sessions, 'mr', 'A', 'github:github.com/o/r!5'), null);
    assert.equal(await findSession(sessions, 'task', 'A', task.key), 'sT');
  });

  it('новая сессия по той же задаче забирает привязку: старая запись не стирает чужую', async () => {
    const { sessions } = fakeSessions();
    await bindSession(sessions, 'first', 'task', 'A', task);
    await bindSession(sessions, 'second', 'task', 'A', task);
    assert.equal(await findSession(sessions, 'task', 'A', task.key), 'second');
  });

  it('поставщик сессий без `find` и `setLabels` (старше 1.2) или без поставщика: привязки нет, исключения нет', async () => {
    for (const none of [undefined, {} as unknown as Remote<SessionsV12>]) {
      assert.equal(await findSession(none, 'task', 'A', task.key), null);
      await bindSession(none, 's', 'task', 'A', task);
      assert.deepEqual(await boundKeys(none, 'task', 'A'), []);
    }
  });

  it('boundKeys: ключи задач проекта, у которых есть сессия; чужой проект и MR не попадают', async () => {
    const { sessions } = fakeSessions();
    await bindSession(sessions, 's1', 'task', 'A', task);
    await bindSession(sessions, 's2', 'task', 'B', { ...task, key: 'other' });
    await bindSession(sessions, 's3', 'mr', 'A', { ...task, key: 'mr-key' });
    assert.deepEqual(await boundKeys(sessions, 'task', 'A'), [task.key]);
    assert.deepEqual(await boundKeys(sessions, 'mr', 'A'), ['mr-key']);
  });

  it('ключ метки и обратный разбор; заголовок и статус из задачи', () => {
    assert.deepEqual(objectKey(bindingKey('p1', 'a#1')), { projectId: 'p1', key: 'a#1' });
    assert.equal(objectKey('без разделителя'), null);
    assert.deepEqual(toBinding('p1', task), { key: bindingKey('p1', task.key), title: '#5 Название', status: 'открыта', url: task.url });
    assert.equal(statusText({ state: 'open', workflow: ['workflow::doing'] }), 'открыта, workflow::doing');
    assert.equal(statusText({ state: 'closed', workflow: [] }), 'закрыта');
  });
});

describe('FR-1011: StartGuard и decideStart', () => {
  it('StartGuard: второй клик до окончания игнорируется, после end - снова можно, другой проект независим', () => {
    const g = new StartGuard();
    assert.equal(g.begin('A', 'k'), true);
    assert.equal(g.begin('A', 'k'), false);
    assert.equal(g.begin('B', 'k'), true);
    g.end('A', 'k');
    assert.equal(g.begin('A', 'k'), true);
  });
  it('повторный клик до появления сессии MR: StartGuard не пускает второй старт; решение по repos MR', () => {
    const guard = new StartGuard();
    assert.equal(guard.begin('A', 'k!1'), true);
    assert.equal(guard.begin('A', 'k!1'), false);
    assert.deepEqual(decideStart(false, ['/a', '/b'], ['/a', '/b']), { action: 'menu', repos: ['/a', '/b'] });
    assert.deepEqual(decideStart(false, ['/gone'], ['/a']), { action: 'none' });
  });
  it('decideStart: открытая сессия проекта - переключить, даже если репозитории есть', () => {
    assert.deepEqual(decideStart(true, ['/a'], ['/a']), { action: 'switch' });
  });
  it('decideStart: один репозиторий - создать, несколько - меню, ни одного из проекта - ничего', () => {
    assert.deepEqual(decideStart(false, ['/a', '/x'], ['/a']), { action: 'create', repo: '/a' });
    assert.deepEqual(decideStart(false, ['/a', '/b'], ['/a', '/b', '/c']), { action: 'menu', repos: ['/a', '/b'] });
    assert.deepEqual(decideStart(false, ['/x'], ['/a']), { action: 'none' });
  });
});
