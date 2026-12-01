// Источники проекта по remote его репозиториев на настоящих `git` и `projects`: FR-1002, FR-1007, FR-1010 (включённые источники), FR-1016 (только чтение).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { onlyTools, repo, rig, scratch } from './kit.ts';

interface Sources {
  enabled: { github: boolean; gitlab: boolean };
  sources: { kind: string; host: string; path: string; repos: string[] }[];
  blocked: { kind: string; host: string; path: string; error?: string }[];
  errors: { error?: string }[];
}

describe('FR-1002: источники задач по remote репозиториев проекта', () => {
  it('remote всех репозиториев проекта, оба трекера; один источник из двух репозиториев - один раз; чужой проект и чужие хосты не попадают', async () => {
    using a = repo({ remote: 'git@github.com:acme/demo.git' });
    using b = repo({ remote: 'https://github.com/acme/demo.git' });
    using c = repo({ remote: 'git@gitlab.example.com:grp/sub/app.git' });
    using other = repo({ remote: 'git@github.com:x/other.git' });
    using nogit = repo({ remote: 'git@bitbucket.org:x/y.git' });
    await using t = await rig({
      tools: { gh: true, glab: { host: 'gitlab.example.com' } },
      projects: [
        { id: 'p1', repos: [a.dir, b.dir, c.dir, nogit.dir], trackers: { github: true, gitlab: true } },
        { id: 'p2', repos: [other.dir], trackers: { github: true, gitlab: true } },
      ],
    });
    const r = (await t.own('trackers.sources', 'p1')) as Sources;
    assert.deepEqual(r.sources.map((s) => [s.kind, s.host, s.path, s.repos]), [
      ['github', 'github.com', 'acme/demo', [a.dir, b.dir]],
      ['gitlab', 'gitlab.example.com', 'grp/sub/app', [c.dir]],
    ]);
    assert.deepEqual(r.blocked, []);
    t.clean();
  });

  it('FR-1010: включён только GitLab - remote GitHub не опрашиваются; выключены оба - источников нет и процессов нет', async () => {
    using a = repo({ remote: 'git@github.com:acme/demo.git' });
    using c = repo({ remote: 'git@gitlab.example.com:grp/app.git' });
    await using t = await rig({ projects: [{ id: 'p1', repos: [a.dir, c.dir], trackers: { github: false, gitlab: true } }, { id: 'p2', repos: [a.dir] }] });
    const only = (await t.own('trackers.sources', 'p1')) as Sources;
    assert.deepEqual(only.sources.map((s) => s.kind), ['gitlab']);
    assert.deepEqual(only.enabled, { github: false, gitlab: true });
    const calls = t.box.log('gh').length;
    const none = (await t.own('trackers.sources', 'p2')) as Sources;
    assert.deepEqual([none.sources, none.blocked], [[], []]);
    assert.deepEqual(none.enabled, { github: false, gitlab: false });
    assert.equal(t.box.log('gh').length, calls, 'проект без источников не запускает gh');
    assert.deepEqual((await t.own('trackers.sources', 'нет-такого')) as Sources, { enabled: { github: false, gitlab: false }, sources: [], blocked: [], errors: [] });
  });

  it('FR-1007: хост GitLab, на который glab не залогинен, - отказ источника с причиной, а не «нет remote»; glab не установлен - отказ верхнего уровня', async () => {
    using c = repo({ remote: 'git@gitlab.example.com:grp/app.git' });
    await using t = await rig({ tools: { gh: true, glab: false }, projects: [{ id: 'p1', repos: [c.dir], trackers: { github: false, gitlab: true } }] });
    const r = (await t.own('trackers.sources', 'p1')) as Sources;
    assert.deepEqual(r.sources, []);
    assert.deepEqual(r.blocked.map((s) => [s.host, s.path, s.error]), [['gitlab.example.com', 'grp/app', 'вход в gitlab.example.com не выполнен: glab auth login --hostname gitlab.example.com']]);
    using files = scratch();
    await using bare = await rig({ os: { env: { PATH: onlyTools(files.dir, ['git']), HOME: '/' } }, projects: [{ id: 'p1', repos: [c.dir], trackers: { github: false, gitlab: true } }] });
    const none = (await bare.own('trackers.sources', 'p1')) as Sources;
    assert.deepEqual(none.errors.map((e) => e.error), ['glab не установлен']);
  });

  it('FR-1002: репозиторий без remote и каталог не из git - не источник, ошибки нет', async () => {
    using bare = repo();
    await using t = await rig({ projects: [{ id: 'p1', repos: [bare.dir], trackers: { github: true, gitlab: true } }] });
    const r = (await t.own('trackers.sources', 'p1')) as Sources;
    assert.deepEqual([r.sources, r.blocked, r.errors], [[], [], []]);
    t.clean();
  });
});
