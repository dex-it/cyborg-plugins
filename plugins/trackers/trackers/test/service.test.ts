// Вход и источники: перенос из test/trackers.test.ts ai-cyborg (TrackersService.status, warmAuth) плюс кэш входа на resolveSources (в ai-cyborg он проверялся через list - те же тесты
// вместе со списком задач идут во втором PR задачи M-13). Службе подставлены run, remotes и projects, как там: процессов и git нет.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { CliResult } from '../cli.ts';
import type { TrackedProject, TrackerSettings } from '../refs.ts';
import { TrackersService } from '../service.ts';

const ok = (stdout: string, stderr = ''): CliResult => ({ code: 0, stdout, stderr, missing: false });
const fail = (code: number, stderr: string): CliResult => ({ code, stdout: '', stderr, missing: false });
const missing: CliResult = { code: null, stdout: '', stderr: '', missing: true };
const GLAB_STATUS = `gitlab.com
  x gitlab.com: api call failed: GET https://gitlab.com/api/v4/user: 401 {message: 401 Unauthorized}
  ✓ Git operations for gitlab.com configured to use ssh protocol.
  x No token provided
git.corp
  ✓ Logged in to git.corp as mmx003 (/home/mmx/.config/glab-cli/config.yml)
  ✓ Token: **************************
`;
const BOTH: TrackerSettings = { github: true, gitlab: true };
const project: TrackedProject = { id: 'p1', name: 'P', repos: ['/w/a', '/w/b'], trackers: BOTH };
const other: TrackedProject = { id: 'p2', name: 'Q', repos: ['/w/other'], trackers: BOTH };
const tick = () => new Promise((r) => setImmediate(r));

interface Call {
  cmd: string;
  args: readonly string[];
}

describe('FR-1007: TrackersService.status', () => {
  const make = (gh: CliResult, glab: CliResult) =>
    new TrackersService({
      run: async (cmd) => (cmd === 'gh' ? gh : glab),
      remotes: async () => [],
      projects: () => ({ projects: [] }),
    });

  it('gh: вошёл с именем, не вошёл (код 4), не установлен и сбой сети - четыре разных состояния', async () => {
    assert.deepEqual((await make(ok('mmx003\n'), ok('')).status()).github, { state: 'logged-in', user: 'mmx003' });
    assert.deepEqual((await make(fail(4, 'x'), ok('')).status()).github, { state: 'logged-out' });
    assert.deepEqual((await make(missing, ok('')).status()).github, { state: 'missing' });
    const net = (await make(fail(1, 'error connecting to api.github.com'), ok('')).status()).github;
    assert.deepEqual(net, { state: 'error', message: 'error connecting to api.github.com' });
  });

  it('glab: состояние по каждому хосту, отсутствие CLI, пустой список хостов', async () => {
    const s = await make(ok('u'), ok('', GLAB_STATUS)).status();
    assert.deepEqual(s.gitlab, {
      state: 'hosts',
      hosts: [
        { host: 'gitlab.com', auth: { state: 'logged-out' } },
        { host: 'git.corp', auth: { state: 'logged-in', user: 'mmx003' } },
      ],
    });
    assert.deepEqual((await make(ok('u'), missing).status()).gitlab, { state: 'missing' });
    assert.deepEqual((await make(ok('u'), ok('', '')).status()).gitlab, { state: 'logged-out' });
  });

  it('таймаут проверки - состояние error с причиной, а не падение', async () => {
    const timeout: CliResult = { code: null, stdout: '', stderr: '', missing: false, failure: 'timeout' };
    const s = await make(timeout, timeout).status();
    assert.deepEqual(s.github, { state: 'error', message: 'трекер не ответил за 120 с' });
    assert.deepEqual(s.gitlab, { state: 'error', message: 'glab не ответил за 120 с' });
  });
});

describe('FR-1019: кэш проверки входа (на resolveSources)', () => {
  const make = (glab: () => Promise<CliResult> | CliResult, gh: () => CliResult = () => ok('me\n')) => {
    const calls: Call[] = [];
    const svc = new TrackersService({
      run: async (cmd, args) => {
        calls.push({ cmd, args });
        if (cmd === 'glab' && args[0] === 'auth') return glab();
        if (cmd === 'gh' && args.includes('user')) return gh();
        return ok('');
      },
      remotes: async () => ['git@github.com:o/a.git', 'git@git.corp:g/p.git'],
      projects: () => ({ projects: [project] }),
    });
    const auth = (cmd: string) => calls.filter((c) => c.cmd === cmd && (c.args[0] === 'auth' || c.args.includes('user'))).length;
    return { svc, auth };
  };

  it('второе обновление не зовёт auth status и api user; «Обновить» (recheck) зовёт снова', async () => {
    const { svc, auth } = make(() => ok('', GLAB_STATUS));
    for (let i = 0; i < 2; i++) await (await svc.resolveSources('p1')).loginOf();
    assert.deepEqual([auth('glab'), auth('gh')], [1, 1]);
    await (await svc.resolveSources('p1', true)).loginOf();
    assert.deepEqual([auth('glab'), auth('gh')], [2, 2]);
  });

  it('одновременные выборки при пустом кэше ждут одну проверку в полёте', async () => {
    const { svc, auth } = make(() => ok('', GLAB_STATUS));
    const all = await Promise.all([svc.resolveSources('p1'), svc.resolveSources('p1'), svc.resolveSources('p1')]);
    await Promise.all(all.map((sources) => sources.loginOf()));
    assert.deepEqual([auth('glab'), auth('gh')], [1, 1]);
  });

  it('проверка, начатая до сброса, в кэш не попадает', async () => {
    let release!: (r: CliResult) => void;
    let first = true;
    const { svc, auth } = make(() => {
      if (!first) return ok('', GLAB_STATUS);
      first = false;
      return new Promise<CliResult>((r) => (release = r));
    });
    const inFlight = svc.resolveSources('p1');
    await tick();
    svc.resetAuth();
    const fresh = await svc.resolveSources('p1');
    assert.equal(fresh.gitlabUsers.get('git.corp'), 'mmx003');
    release(ok('', 'git.corp\n  x git.corp: api call failed\n'));
    assert.equal((await inFlight).gitlabUsers.size, 0);
    await svc.resolveSources('p1');
    assert.equal(auth('glab'), 2);
  });

  it('исход «не залогинен» переиспользуется до сброса', async () => {
    let out = fail(4, 'x');
    const { svc, auth } = make(() => ok('', ''), () => out);
    const a = await (await svc.resolveSources('p1')).loginOf();
    out = ok('me\n');
    const b = await (await svc.resolveSources('p1')).loginOf();
    assert.deepEqual(b, a);
    assert.deepEqual(a, { error: 'gh не залогинен' });
    assert.deepEqual([auth('glab'), auth('gh')], [1, 1]);
    svc.resetAuth();
    const after = await svc.resolveSources('p1');
    await after.loginOf();
    assert.equal(auth('gh'), 2);
    assert.ok(await after.revise(), 'новая проверка нашла вход: выборка перестроена');
  });

  it('status() диалога проекта проверяет заново при каждом открытии и кэш выборок не трогает', async () => {
    const { svc, auth } = make(() => ok('', GLAB_STATUS));
    await svc.status();
    await svc.status();
    assert.deepEqual([auth('glab'), auth('gh')], [2, 2]);
    await (await svc.resolveSources('p1')).loginOf();
    assert.deepEqual([auth('glab'), auth('gh')], [3, 3]);
    await svc.status();
    await (await svc.resolveSources('p1')).loginOf();
    assert.deepEqual([auth('glab'), auth('gh')], [4, 4]);
  });
});

describe('FR-1019: проверка входа при старте и после сброса', () => {
  const statusOf = (user: string) => `git.corp\n  ✓ Logged in to git.corp as ${user} (/x)\n`;
  const make = (glabAuth: () => Promise<CliResult> | CliResult, ghUser: () => Promise<CliResult> | CliResult = () => ok('me\n')) => {
    const calls: Call[] = [];
    const svc = new TrackersService({
      run: async (cmd, args) => {
        calls.push({ cmd, args });
        if (cmd === 'glab' && args[0] === 'auth') return glabAuth();
        if (cmd === 'gh' && args.includes('user')) return ghUser();
        return ok('[]');
      },
      remotes: async () => ['git@github.com:o/a.git', 'git@git.corp:g/p.git'],
      projects: () => ({ projects: [project] }),
    });
    return { svc, calls, authCalls: () => calls.length };
  };

  it('warmAuth: проверка запущена до первого списка, открытие после неё не зовёт auth status и api user', async () => {
    const { svc, calls, authCalls } = make(() => ok('', statusOf('mmx')));
    const lists = () => calls.filter((c) => !(c.cmd === 'glab' && c.args[0] === 'auth') && !c.args.includes('user'));
    void svc.warmAuth();
    await tick();
    assert.equal(authCalls(), 2);
    assert.equal(lists().length, 0, 'прогрев списков не запрашивает');
    await (await svc.resolveSources('p1')).loginOf();
    assert.equal(authCalls(), 2);
    assert.ok(calls.slice(0, 2).every((c) => !lists().includes(c)), 'проверка входа - раньше любых запросов');
    await (await svc.resolveSources('p1')).loginOf();
    assert.equal(authCalls(), 2);
  });

  it('warmAuth: выключенный трекер не проверяется; повтора по таймеру нет', async () => {
    const calls: string[] = [];
    const svc = new TrackersService({
      run: async (cmd) => (calls.push(cmd), ok('')),
      remotes: async () => [],
      projects: () => ({ projects: [{ ...project, trackers: { github: false, gitlab: true } }] }),
    });
    void svc.warmAuth();
    await tick();
    assert.deepEqual(calls, ['glab']);
  });

  it('warmAuth: проверяется источник, включённый хотя бы у одного проекта', async () => {
    const calls: string[] = [];
    const svc = new TrackersService({
      run: async (cmd) => (calls.push(cmd), ok('')),
      remotes: async () => [],
      projects: () => ({
        projects: [
          { ...project, trackers: { github: true, gitlab: false } },
          { ...other, trackers: { github: false, gitlab: true } },
        ],
      }),
    });
    void svc.warmAuth();
    await tick();
    assert.deepEqual(calls.sort(), ['gh', 'glab']);
  });

  it('warmAuth: ни у одного проекта нет включённых источников - процессов нет', async () => {
    const calls: string[] = [];
    const svc = new TrackersService({
      run: async (cmd) => (calls.push(cmd), ok('')),
      remotes: async () => [],
      projects: () => ({ projects: [{ ...project, trackers: { github: false, gitlab: false } }] }),
    });
    void svc.warmAuth();
    await tick();
    assert.deepEqual(calls, []);
  });

  it('без прежнего результата выборка ждёт проверку', async () => {
    let release!: (r: CliResult) => void;
    const { svc } = make(() => new Promise<CliResult>((r) => (release = r)));
    let done = false;
    const p = svc.resolveSources('p1').then((r) => ((done = true), r));
    await tick();
    assert.equal(done, false);
    release(ok('', statusOf('mmx')));
    assert.equal((await p).gitlabUsers.get('git.corp'), 'mmx');
  });

  it('«Обновить» с прежним результатом: источники берутся по прежней проверке, не дожидаясь новой; результат не изменился - перестройки нет', async () => {
    let n = 0;
    let release!: (r: CliResult) => void;
    const { svc } = make(() => (++n === 1 ? ok('', statusOf('mmx')) : new Promise<CliResult>((r) => (release = r))));
    await svc.resolveSources('p1');
    const refreshed = await svc.resolveSources('p1', true);
    assert.equal(refreshed.gitlabUsers.get('git.corp'), 'mmx');
    release(ok('', statusOf('mmx')));
    assert.equal(await refreshed.revise(), null);
  });

  it('новая проверка изменила пользователя GitLab: источники перестроены по ней', async () => {
    let n = 0;
    const { svc } = make(() => ok('', statusOf(++n === 1 ? 'old' : 'new')));
    await svc.resolveSources('p1');
    const refreshed = await svc.resolveSources('p1', true);
    assert.equal(refreshed.gitlabUsers.get('git.corp'), 'old');
    assert.equal((await refreshed.revise())?.gitlabUsers.get('git.corp'), 'new');
  });

  it('новая проверка изменила логин gh: источники перестроены по нему', async () => {
    let n = 0;
    const { svc } = make(() => ok('', statusOf('mmx')), () => ok(++n === 1 ? 'a\n' : 'b\n'));
    const first = await svc.resolveSources('p1');
    assert.equal(await first.loginOf(), 'a');
    const refreshed = await svc.resolveSources('p1', true);
    assert.equal(await refreshed.loginOf(), 'a');
    assert.ok(await refreshed.revise());
  });

  it('«Обновить»: у хоста без входа меняется только текст ошибки - перестройки нет', async () => {
    const down = (what: string) => `gitlab.com\n  x gitlab.com: api call failed: ${what}\n`;
    let n = 0;
    const { svc } = make(() => ok('', statusOf('mmx') + down(++n === 1 ? 'dial tcp: i/o timeout' : 'dial tcp: no route')));
    await svc.resolveSources('p1');
    assert.equal(await (await svc.resolveSources('p1', true)).revise(), null);
  });

  it('«Обновить»: хост без входа сменил состояние с ошибки на «не вошёл» - перестроено', async () => {
    let n = 0;
    const { svc } = make(() => ok('', statusOf('mmx') + (++n === 1 ? 'gitlab.com\n  x gitlab.com: api call failed: dial tcp: i/o timeout\n' : 'gitlab.com\n  x No token provided\n')));
    await svc.resolveSources('p1');
    assert.ok(await (await svc.resolveSources('p1', true)).revise());
  });

  it('вход пропал после «Обновить»: тексты отказа прежние, источник заблокирован', async () => {
    let n = 0;
    const { svc } = make(() => (++n === 1 ? ok('', statusOf('mmx')) : ok('', '')));
    await svc.resolveSources('p1');
    const next = await (await svc.resolveSources('p1', true)).revise();
    assert.ok(next?.preErrors.some((s) => s.error === 'вход glab не выполнен'));
  });

  it('FR-1007: хост glab без подтверждённого входа даёт отказ источника с причиной, а не «нет remote»; сбой проверки называется сбоем', async () => {
    const { svc } = make(() => ok('', 'git.corp\n  x No token provided\n'));
    const r = await svc.resolveSources('p1');
    assert.equal(r.sources.size, 1, 'остался только GitHub');
    const blocked = [...r.blocked.values()];
    assert.deepEqual(blocked.map((s) => [s.host, s.path]), [['git.corp', 'g/p']]);
    assert.match(blocked[0]?.error ?? '', /вход в git\.corp не выполнен: glab auth login --hostname git\.corp/);
    const { svc: broken } = make(() => ok('', 'git.corp\n  x git.corp: api call failed: dial tcp: i/o timeout\n'));
    assert.match([...(await broken.resolveSources('p1')).blocked.values()][0]?.error ?? '', /проверка входа в git\.corp не удалась: git\.corp: api call failed/);
  });

  it('FR-1002: источники - remote репозиториев проекта, оба трекера, одна задача через два remote - один источник; чужие хосты и алиасы ssh пропущены', async () => {
    const svc = new TrackersService({
      run: async (cmd, args) => (cmd === 'glab' && args[0] === 'auth' ? ok('', statusOf('mmx')) : ok('me\n')),
      remotes: async (repo) =>
        ({
          '/w/a': ['git@github.com:o/a.git', 'https://github.com/o/a.git', 'git@git.corp:g/p.git', 'git@bitbucket.org:x/y.git', 'git@gh-work:o/r.git'],
          '/w/b': ['git@github.com:o/a.git'],
          '/w/other': ['git@github.com:x/other.git'],
        })[repo] ?? [],
      projects: () => ({ projects: [project, other] }),
    });
    const r = await svc.resolveSources('p1');
    assert.deepEqual([...r.sources.values()].map((s) => [s.kind, s.path, s.repos]), [
      ['github', 'o/a', ['/w/a', '/w/b']],
      ['gitlab', 'g/p', ['/w/a']],
    ]);
  });

  it('FR-1010: включён только GitLab - remote GitHub не опрашиваются; выключены оба - источников нет, процессов нет', async () => {
    const calls: Call[] = [];
    const svc = new TrackersService({
      run: async (cmd, args) => (calls.push({ cmd, args }), cmd === 'glab' ? ok('', statusOf('mmx')) : ok('me\n')),
      remotes: async () => ['git@github.com:o/a.git', 'git@git.corp:g/p.git'],
      projects: () => ({ projects: [{ ...project, trackers: { github: false, gitlab: true } }, { ...other, trackers: { github: false, gitlab: false } }] }),
    });
    assert.deepEqual([...(await svc.resolveSources('p1')).sources.values()].map((s) => s.kind), ['gitlab']);
    const none = await svc.resolveSources('p2');
    assert.deepEqual([none.sources.size, none.enabled], [0, { github: false, gitlab: false }]);
    assert.ok(calls.every((c) => c.cmd === 'glab'));
  });
});
