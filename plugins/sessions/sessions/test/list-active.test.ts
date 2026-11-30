// cyborg.sessions 1.4 (M-05d, FR-17006): `list`, `active`, `onActive` и `SessionInfo.remote` у настоящего поставщика через границу хоста (проба - чужой плагин).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Remote, Sessions } from '@cyborg-harness/contracts';
import type { SessionsV13 } from '@cyborg-plugins/contracts';
import { rig, until } from './kit.ts';

const TOKEN = 'R'.repeat(43);
const SID = '01234567-89ab-cdef-0123-456789abcdef';

test('list: вкладки по порядку открытия с id, title и cwd; удалённая несёт remote { resumeId, roots } из привязки; active и onActive следуют за выбором вида', async () => {
  await using r = await rig();
  const sessions = r.probe.contracts.get('cyborg.sessions', 1) as Remote<SessionsV13 & Sessions>;
  const seen: (string | null)[] = [];
  const sub = await sessions.onActive!((id) => void seen.push(id));
  assert.deepEqual(await sessions.list!(), []);
  assert.equal(await sessions.active!(), null);

  const local = await r.sessions.create({ cwd: r.repoA });
  const far = await r.sessions.create({ cwd: r.repoB });
  const proc = r.last();
  await r.armed(proc);
  await sessions.adoptRemote(far.sessionId, { host: 'dev1', sid: SID, token: TOKEN, roots: ['/home/u/app', '/home/u/lib', 'относительный'] });

  const list = await sessions.list!();
  assert.deepEqual(
    list.map((i) => [i.id, i.cwd, i.remote]),
    [
      [local.sessionId, r.repoA, undefined],
      [far.sessionId, r.repoB, { resumeId: SID, roots: ['/home/u/app', '/home/u/lib'] }],
    ],
    'в roots только абсолютные пути хоста',
  );
  assert.equal(list[0]?.title, local.title);

  // Выбор вкладки в виде: команда `sessions.active` с документом.
  const doc = (id: string): string => {
    const tab = r.kernel.documents.find((d) => d.title === list.find((i) => i.id === id)?.title);
    assert.ok(tab);
    return tab.id;
  };
  await r.kernel.runOwn('sessions', 'sessions.active', doc(far.sessionId));
  await until('onActive пришёл', () => seen.length === 1);
  assert.equal(await sessions.active!(), far.sessionId);
  await r.kernel.runOwn('sessions', 'sessions.active', doc(far.sessionId));
  await r.kernel.runOwn('sessions', 'sessions.active');
  await until('активной нет', () => seen.length === 2);
  assert.deepEqual(seen, [far.sessionId, null], 'одно и то же значение подряд не приходит');
  assert.equal(await sessions.active!(), null);
  await r.kernel.runOwn('sessions', 'sessions.active', doc(local.sessionId));
  await r.kernel.runOwn('sessions', 'sessions.active', 'нет-такого-документа');
  assert.equal(await sessions.active!(), null, 'документ, который не вкладка сессии, - вкладок нет');
  sub.dispose();
  void proc;
});
