// Главная часть вида «MR и PR» сообщает виду о смене проекта и его источников (HA-0211): вид не перезапрашивает список при каждом показе и сам этого не узнает.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { TrackersEnv } from '../env.ts';
import { activateMrs } from '../mrs.ts';

describe('HA-0211: сообщение «project» виду «mrs»', () => {
  it('смена или правка проектов - «project»; правка источников - «project» с проектом, чьи источники изменились', () => {
    const posted: [string, unknown][] = [];
    let projectsChanged: (() => void) | undefined;
    let sourcesChanged: ((projectId: string) => void) | undefined;
    const disposable = { dispose() {} };
    activateMrs({
      ctx: {
        subscriptions: { add: () => undefined },
        contracts: { provide: () => disposable },
        views: { channel: (view: string) => ({ post: async (message: unknown) => void posted.push([view, message]) }) },
      },
      service: { deps: {} },
      settings: { onChange: (listener: (projectId: string) => void) => ((sourcesChanged = listener), disposable) },
      projects: () => ({ onChange: async (listener: () => void) => ((projectsChanged = listener), disposable) }),
      sessions: () => undefined,
      reg: () => undefined,
    } as unknown as TrackersEnv);
    projectsChanged?.();
    sourcesChanged?.('p1');
    assert.deepEqual(posted, [['mrs', { type: 'project' }], ['mrs', { type: 'project', sourcesOf: 'p1' }]]);
  });
});
