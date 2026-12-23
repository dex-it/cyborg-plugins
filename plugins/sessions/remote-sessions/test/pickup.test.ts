// Подхват при запуске (FR-17005, `remote:discover` и открытие вкладок в ai-cyborg) и предупреждение о нехватке места (`remote:disk-low`).
// Первый запуск плагина создаёт сессию на подставном хосте и уходит, оставив демон (так Cyborg закрывают при живой сессии); второй запуск - «новое окно» на том же хосте.
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { describe, it } from 'node:test';
import type { PluginContext } from '@cyborg-harness/contracts';
import { Windows } from '../windows.ts';
import { rig, until } from './kit.ts';

const GiB = 1024 ** 3;

interface Info {
  resumeId: string;
  sid: string;
}

describe('автоподхват живых сессий при запуске', () => {
  it('Cyborg закрыт, сессия жива на хосте: следующий запуск открывает её вкладкой sessions (ssh -tt ... attach своей сессии), других вкладок нет', async () => {
    const first = await rig({ repos: true, keepHost: true });
    assert.ok(first.repos);
    const info = (await first.call('remote-sessions.create', 'p1', { host: 'dev1', repo: first.repos.work.dir, branch: 'pick-1' })) as Info;
    await first[Symbol.asyncDispose]();
    using _box = first.box;
    using _shim = { [Symbol.dispose]: () => rmSync(first.shim, { recursive: true, force: true }) };
    await using second = await rig({ repos: true, reuseRepos: first.repos, sshHome: first.sshHome, reuseState: first.state, withSessions: true, settings: { autopickup: true } });
    await until('вкладка подхвачена', () => second.pty.procs.some((p) => p.file === 'ssh' && (p.args.at(-1) ?? '').includes(`attach ${info.sid} `)));
    assert.equal(second.pty.procs.filter((p) => p.file === 'ssh').length, 1);
    // Итог пишется после того, как подхват открыл все вкладки: до него нельзя ни проверять журнал, ни выгружать ядро (sessions ещё зовёт launch и watch у уходящего поставщика - гонка при остановке).
    await until('итог подхвата записан в журнал плагина', () => second.logs.some((l) => l.includes('подхвачено удалённых сессий: 1')));
    await until('опрос событий подхваченной вкладки идёт', () => second.sshLog().some((c) => c.includes('events.jsonl')));
  });

  it('autopickup: false в настройках плагина - вкладки не открываются; пустой хост и хост без ответа запуск не рушат', async () => {
    const first = await rig({ repos: true, keepHost: true });
    assert.ok(first.repos);
    await first.call('remote-sessions.create', 'p1', { host: 'dev1', repo: first.repos.work.dir, branch: 'pick-2' });
    await first[Symbol.asyncDispose]();
    using _box = first.box;
    using _shim = { [Symbol.dispose]: () => rmSync(first.shim, { recursive: true, force: true }) };
    await using off = await rig({ repos: true, reuseRepos: first.repos, sshHome: first.sshHome, reuseState: first.state, withSessions: true, settings: { autopickup: false } });
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(off.pty.procs.filter((p) => p.file === 'ssh').length, 0, 'подхват выключен');
    await using down = await rig({ repos: true, withSessions: true, hosts: ['dev1', 'down'], sshFail: 'down', settings: { autopickup: true } });
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(down.pty.procs.length, 0);
    assert.deepEqual(down.kernel.journal.filter((e) => e.kind === 'failed' || e.kind === 'invalid'), []);
    assert.ok(down.logs.some((l) => l.includes('подхват: хост down не ответил')), 'молчащий хост назван в журнале');
  });
});

describe('remote:disk-low: предупреждение о нехватке места', () => {
  function windows(hosts: Record<string, string[]>) {
    const modals: { view: string; data: unknown }[] = [];
    const logs: string[] = [];
    const ctx = {
      log: (m: string) => void logs.push(m),
      views: { modal: async (view: string, init: { data: unknown }) => void modals.push({ view, data: init.data }) },
    } as unknown as PluginContext;
    const w = new Windows({
      ctx,
      service: undefined as never,
      hostsOf: (id) => hosts[id] ?? [],
      projects: async () => Object.keys(hosts).map((id) => ({ id, repos: ['/r'] })),
      selected: async () => null,
    });
    return { w, modals, logs };
  }

  it('места достаточно - предупреждения нет', async () => {
    const { w, modals } = windows({ p1: ['dev1'] });
    w.lowSpace('dev1', { free: 50 * GiB, total: 100 * GiB });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(modals.length, 0);
  });

  it('мало места (меньше 5 ГиБ или 10 %): окно «Хосты» открывается на вкладке «Место» с этим хостом и предупреждением, одно на хост; места достаточно - тишина', async () => {
    const { w, modals } = windows({ p1: ['dev1', 'dev2'] });
    w.lowSpace('dev1', { free: 50 * GiB, total: 1000 * GiB });
    w.lowSpace('dev2', { free: 6 * GiB, total: 20 * GiB });
    await until('окно открыто', () => modals.length === 1);
    assert.deepEqual(modals[0]?.data, { projectId: 'p1', hosts: ['dev1', 'dev2'], tab: 'disk', host: 'dev1', warning: 'На dev1 мало места: свободно 50,0 ГиБ. Удалите ненужные сессии.' });
    w.lowSpace('dev1', { free: GiB, total: 1000 * GiB });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(modals.length, 1, 'повтор для того же хоста молчит');
    w.lowSpace('dev3', { free: GiB, total: 1000 * GiB });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(modals.length, 1, 'хост без проекта окна не открывает (предупреждение только в журнале)');
  });
});
