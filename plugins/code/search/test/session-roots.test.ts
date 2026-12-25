// FR-13002 (HA-1304): у активной локальной сессии ищется по корням её дерева - свой корень (репозиторий или worktree рабочего каталога), затем остальные репозитории проекта.
// Ядро, `search`, `git` и `projects` настоящие; `cyborg.sessions` 1.4 подставной (настоящий требует агента и pty).

import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { PluginContext, SessionEvent } from '@cyborg-harness/contracts';
import type { InlinePlugin } from '@cyborg-harness/testing';
import type { LinesReply } from '../protocol.ts';
import { openSearch, repo, rig, type Rig } from './kit.ts';

const plain = { regex: false, caseSensitive: false, wholeWord: false };

function fakeSessions(cwd: () => string): { plugin: InlinePlugin; emit(event: SessionEvent): void; readonly busy: Set<string> } {
  const listeners = new Set<(event: SessionEvent) => void>();
  const busy = new Set<string>();
  return {
    busy,
    emit: (event) => listeners.forEach((l) => l(event)),
    plugin: {
      manifest: { id: 'fake-sessions', version: '1.0.0', engines: { cyborg: '^1' }, provides: { 'cyborg.sessions': '1.4' } },
      module: {
        activate(ctx: PluginContext) {
          ctx.contracts.provide('cyborg.sessions', '1.4', {
            onChange: (listener: (event: SessionEvent) => void) => (listeners.add(listener), { dispose: () => void listeners.delete(listener) }),
            reveal: async () => undefined,
            uses: async (root: string) => busy.has(root),
            list: async () => [{ id: 's1', title: 'CC1', cwd: cwd() }],
            active: async () => 's1',
            onActive: () => ({ dispose() {} }),
          } as never);
          return undefined;
        },
      },
    },
  };
}

/** Окно открыто и закрыто без выбора: корни, которые оно получило. */
async function rootsOfWindow(t: Rig): Promise<{ path: string; label: string }[]> {
  const o = await openSearch(t, 'files');
  await o.ctx.modal?.close();
  await o.done;
  return o.data.roots.map((r) => ({ path: r.path, label: r.label }));
}

describe('FR-13002: корни поиска у активной локальной сессии', () => {
  it('worktree вне репозиториев проекта - первый корень, его файлы и строки находятся; репозиторий запуска не дублируется', async () => {
    using main = repo({ files: { 'a.txt': 'alpha\n' } });
    using other = repo({ files: { 'o.txt': 'other\n' } });
    const aux = realpathSync(mkdtempSync(path.join(tmpdir(), 'cyborg-search-wt-')));
    const tree = path.join(aux, 'side');
    main.git('worktree', 'add', '-q', '-b', 'side', tree);
    writeFileSync(path.join(tree, 'only-here.txt'), 'needle in worktree\n');
    try {
      const sessions = fakeSessions(() => tree);
      sessions.busy.add(main.dir);
      await using t = await rig({ repos: [main.dir, other.dir], extra: [sessions.plugin] });
      const o = await openSearch(t, 'text');
      assert.deepEqual(o.data.roots.map((r) => r.path), [tree, other.dir, t.plain]);
      assert.equal(o.data.roots[0]?.label, `${path.basename(main.dir)} ⎇ side`);
      const reply = (await t.kernel.runOwn('search', 'search.text', o.data.ticket, { root: tree, query: 'needle', options: plain })) as LinesReply;
      assert.equal(reply.error, undefined);
      assert.deepEqual(reply.hits.map((h) => h.rel), ['only-here.txt']);
      await t.kernel.runOwn('search', 'search.load', o.data.ticket);
      const found = (await t.kernel.runOwn('search', 'search.files', o.data.ticket, 'only-here', plain)) as { total: number };
      assert.equal(found.total, 1);
      await o.ctx.modal?.close({ path: `${tree}/only-here.txt` });
      await o.done;
      assert.deepEqual(t.viewer.opened, [{ path: `${tree}/only-here.txt` }]);
    } finally {
      rmSync(aux, { recursive: true, force: true });
    }
  });

  it('рабочий каталог берётся из событий сессии, а не только из каталога запуска', async () => {
    using main = repo({ files: { 'sub/a.txt': 'alpha\n' } });
    using other = repo({ files: { 'o.txt': 'other\n' } });
    const sessions = fakeSessions(() => path.join(main.dir, 'sub'));
    await using t = await rig({ repos: [main.dir, other.dir], extra: [sessions.plugin] });
    assert.deepEqual((await rootsOfWindow(t)).map((r) => r.path), [main.dir, other.dir, t.plain], 'каталог внутри репозитория - корень репозитория');
    sessions.emit({ sessionId: 's1', title: 'CC1', change: { type: 'cwd', cwd: other.dir } });
    assert.deepEqual((await rootsOfWindow(t)).map((r) => r.path), [other.dir, main.dir, t.plain]);
  });
});
