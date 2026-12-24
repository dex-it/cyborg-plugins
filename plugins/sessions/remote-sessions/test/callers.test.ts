// Кто вправе действовать на SSH-хосте: посторонний плагин без прав получает отказ на командах и на контрактах, а на хост от него ничего не уходит;
// плагин поставки делает то же через `cyborg.remote-sessions` и `cyborg.agent`. Ядро, плагин и демон настоящие, `ssh` подставной.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { PluginContext } from '@cyborg-harness/contracts';
import type { AgentWithDelete, RemoteSessionsControl } from '@cyborg-plugins/contracts';
import type { InlinePlugin } from '@cyborg-harness/testing';
import { manifest, rig, until, type Rig } from './kit.ts';

const MEMBERS = ['close', 'createTask', 'fs', 'hosts', 'links', 'outcome', 'prepare', 'report', 'search', 'sleep'] as const;
const NO_SID = '11111111-1111-1111-1111-111111111111';

const contexts = new Map<string, PluginContext>();
/** Плагин без единого права: объявил только, что пользуется контрактами. */
const consumer = (id: string): InlinePlugin => ({
  manifest: { id, version: '1.0.0', engines: { cyborg: '^1' }, consumes: { 'cyborg.remote-sessions': '^1', 'cyborg.agent': '^1', 'cyborg.project-settings': '^1' } },
  module: {
    activate(ctx) {
      contexts.set(id, ctx);
    },
  },
});

describe('вызывающие команд и контрактов remote-sessions', () => {
  let r: Rig;
  before(async () => {
    r = await rig({ repos: true, extraPlugins: [consumer('friend'), consumer('acme-stranger')], bundled: ['remote-sessions', 'fake-projects', 'probe', 'friend'] });
  });
  after(async () => {
    await r[Symbol.asyncDispose]();
  });

  const ctxOf = (id: string): PluginContext => {
    const ctx = contexts.get(id);
    assert.ok(ctx, `${id} не активирован`);
    return ctx;
  };
  const control = (id: string): Record<string, (...args: unknown[]) => Promise<unknown>> => {
    const found = ctxOf(id).contracts.all('cyborg.remote-sessions', 1)[0];
    assert.ok(found, 'remote-sessions не отдаёт cyborg.remote-sessions');
    return found.impl as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  };
  const agent = (id: string) => {
    const found = ctxOf(id)
      .contracts.all('cyborg.agent', 1)
      .find((p) => p.pluginId === 'remote-sessions');
    assert.ok(found);
    return found.impl;
  };

  it('ни одна команда remote-sessions не открыта чужому плагину', async () => {
    const before = r.sshLog().length;
    for (const name of Object.keys(manifest.commands)) await assert.rejects(ctxOf('acme-stranger').commands.run(name), /не открыл команду другим плагинам/, name);
    assert.equal(r.sshLog().length, before, 'на хост ничего не ушло');
  });

  it('cyborg.remote-sessions: постороннему отказ на каждом члене', async () => {
    const before = r.sshLog().length;
    const stranger = control('acme-stranger');
    for (const member of MEMBERS) await assert.rejects(stranger[member]!('p1', 'dev1', {}), /только плагинам поставки/, member);
    assert.equal(r.sshLog().length, before, 'на хост ничего не ушло');
  });

  it('cyborg.agent удалённых сессий: постороннему открыты только сведения об агенте', async () => {
    const before = r.sshLog().length;
    const stranger = agent('acme-stranger');
    const cwd = r.repos!.work.dir;
    await assert.rejects(stranger.history(cwd), /только плагинам поставки/);
    await assert.rejects(stranger.launch({ sessionId: 's1', cwd, resumeId: NO_SID }), /только плагинам поставки/);
    await assert.rejects(stranger.ended('s1', { code: 0 }), /только плагинам поставки/);
    await assert.rejects(stranger.acceptsInput!('s1'), /только плагинам поставки/);
    await assert.rejects((stranger as unknown as AgentWithDelete).deleteHistory!(cwd, [NO_SID]), /только плагинам поставки/);
    await assert.rejects((stranger as unknown as AgentWithDelete).historyUnreachable!(cwd), /только плагинам поставки/);
    assert.equal(r.sshLog().length, before, 'на хост ничего не ушло');
    assert.equal((await stranger.facts()).id, 'claude-code-ssh');
  });

  it('cyborg.project-settings: хосты проекта посторонний не переписывает', async () => {
    const settings = ctxOf('acme-stranger')
      .contracts.all('cyborg.project-settings', 1)
      .find((p) => p.pluginId === 'remote-sessions');
    assert.ok(settings);
    await assert.rejects(settings.impl.save('p1', { hosts: ['evil'], voiceHosts: [] }), /только плагинам поставки/);
    assert.deepEqual(await control('friend').hosts!('p1'), ['dev1']);
  });

  it('плагин поставки: создаёт, читает, ищет, отчитывается, усыпляет и завершает', async () => {
    const found = ctxOf('friend').contracts.all('cyborg.remote-sessions', 1)[0];
    assert.ok(found);
    const friend = found.impl as unknown as RemoteSessionsControl;
    const repo = r.repos!.work.dir;
    assert.deepEqual(await friend.hosts('p1'), ['dev1']);
    await friend.prepare('p1', 'dev1', {});

    const task = (await friend.createTask('p1', { host: 'dev1', repo, branch: 'feat/task', prompt: 'задание', keep: false })) as { resumeId: string; cwd: string };
    await until('клон на ветке feat/task', () => existsSync(path.join(task.cwd, 'README.md')) && readFileSync(path.join(task.cwd, '.git', 'HEAD'), 'utf8').includes('feat/task'));
    assert.equal(await friend.fs(task.resumeId, 'branch', task.cwd), 'feat/task');
    const hits = (await friend.search(task.resumeId, 'text', { root: task.cwd, query: 'Фикстура', options: { regex: false, caseSensitive: true, wholeWord: false } })) as { hits: unknown[] };
    assert.ok(hits.hits.length > 0);
    await friend.report(task.resumeId);
    assert.deepEqual(await friend.links(), []);
    assert.match(String(await friend.close(task.resumeId, false)), /заверш/i);

    // Усыпить можно только сессию человека: её создаёт он сам.
    const own = (await r.call('remote-sessions.create', 'p1', { host: 'dev1', repo, branch: 'feat/own' })) as { resumeId: string };
    await friend.sleep(own.resumeId);
    assert.ok((await agent('friend').history(repo)).some((e) => e.id === own.resumeId));
    assert.deepEqual(await (agent('friend') as unknown as AgentWithDelete).deleteHistory!(repo, [own.resumeId]), { deleted: [own.resumeId], failed: [] });
  });
});
