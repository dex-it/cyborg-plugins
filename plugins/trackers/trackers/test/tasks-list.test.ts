// Список задач GitHub и GitLab на подставных gh и glab (ai-cyborg: test/trackers.test.ts - TrackersService.list, метки, splitJsonValues, normalizeColor, validateListArgs).
// Утверждения прежние; меняются способ вызова (`listTasks(service, ...)` вместо `service.list(...)`), тип проекта и путь импорта. Службе подставлены run, remotes и projects, как в ai-cyborg.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { CliResult } from '../cli.ts';
import type { TaskRef, TrackedProject, TrackerSettings } from '../refs.ts';
import { TrackersService } from '../service.ts';
import { listTasks } from '../tasks-fetch.ts';
import { normalizeColor, splitJsonValues, validateListArgs } from '../tasks-list.ts';
import { emptyView } from '../tasks-model.ts';

const ok = (stdout: string, stderr = ''): CliResult => ({ code: 0, stdout, stderr, missing: false });
const fail = (code: number, stderr: string): CliResult => ({ code, stdout: '', stderr, missing: false });
const GLAB_STATUS = `gitlab.com
  x gitlab.com: api call failed: GET https://gitlab.com/api/v4/user: 401 {message: 401 Unauthorized}
  ✓ Git operations for gitlab.com configured to use ssh protocol.
  x No token provided
git.corp
  ✓ Logged in to git.corp as mmx003 (/home/mmx/.config/glab-cli/config.yml)
  ✓ Token: **************************
`;
const BOTH: TrackerSettings = { github: true, gitlab: true };

describe('FR-1003: splitJsonValues', () => {
  it('объекты по строке (gh --jq)', () => {
    assert.deepEqual(splitJsonValues('{"a":1}\n{"a":2}\n'), [{ a: 1 }, { a: 2 }]);
  });
  it('склеенные страницы glab: все страницы, а не первая', () => {
    assert.deepEqual(splitJsonValues('[{"a":1}][{"a":2},{"a":3}]'), [[{ a: 1 }], [{ a: 2 }, { a: 3 }]]);
  });
  it('скобки и кавычки внутри строк не режут значение', () => {
    assert.deepEqual(splitJsonValues('[{"t":"x][y \\" }{"}]'), [[{ t: 'x][y " }{' }]]);
    assert.deepEqual(splitJsonValues('[{"t":"a]"}][{"t":"b"}]'), [[{ t: 'a]' }], [{ t: 'b' }]]);
  });
  it('пусто - пустой массив, обрезанный вывод - ошибка', () => {
    assert.deepEqual(splitJsonValues(''), []);
    assert.throws(() => splitJsonValues('[{"a":1}'));
  });
});

describe('FR-1017: проверка аргументов tasks.list', () => {
  const ref = { kind: 'github', host: 'github.com', path: 'o/r', number: 5 };
  it('validateListArgs: типы, лимит 200, плохой ref отклоняет вызов', () => {
    assert.ok(validateListArgs('p', true, [ref], false));
    assert.equal(validateListArgs('p', 'true', [], false), null);
    for (const bad of [undefined, 'x', 1, null]) assert.equal(validateListArgs('p', true, [], bad), null);
    assert.equal(validateListArgs(1, true, [], false), null);
    assert.equal(validateListArgs('p', true, Array(201).fill(ref), false), null);
    assert.ok(validateListArgs('p', true, Array(200).fill(ref), false));
    assert.equal(validateListArgs('p', true, [{ ...ref, path: '../x' }], false), null);
  });
});


const repoA = '/w/a';
const repoB = '/w/b';
const project: TrackedProject = { id: 'p1', name: 'P', repos: [repoA, repoB], trackers: BOTH };
const other: TrackedProject = { id: 'p2', name: 'Q', repos: ['/w/other'], trackers: BOTH };

interface Call {
  cmd: string;
  args: readonly string[];
}

function service(opts: {
  remotes: Record<string, string[]>;
  settings?: TrackerSettings;
  otherSettings?: TrackerSettings;
  respond: (call: Call) => CliResult | undefined;
}) {
  const calls: Call[] = [];
  const svc = new TrackersService({
    run: async (cmd, args) => {
      const call = { cmd, args };
      calls.push(call);
      if (cmd === 'glab' && args[0] === 'auth') return ok('', GLAB_STATUS);
      if (cmd === 'gh' && args[1] === '--hostname' && args.includes('user')) return ok('me\n');
      return opts.respond(call) ?? ok('');
    },
    remotes: async (repo) => opts.remotes[repo] ?? [],
    projects: () => ({ projects: [{ ...project, trackers: opts.settings ?? BOTH }, { ...other, trackers: opts.otherSettings ?? BOTH }] }),
  });
  return { svc, calls };
}

const ghIssue = (n: number, extra = {}) => JSON.stringify({ number: n, title: `T${n}`, state: 'open', html_url: 'x', created_at: '2026-01-0' + n, updated_at: '2026-02-0' + n, ...extra });
const listCalls = (calls: Call[]) => calls.filter((c) => c.args.some((a) => a.includes('/issues?')));

describe('FR-1003: список задач по источникам проекта (listTasks)', () => {
  it('показывает только задачи remote репозиториев проекта и не лезет в чужие', async () => {
    const { svc, calls } = service({
      remotes: { [repoA]: ['git@github.com:o/a.git'], '/w/other': ['git@github.com:x/other.git'] },
      respond: (c) => (c.args.some((a) => a.startsWith('repos/o/a/issues?')) ? ok(ghIssue(1) + '\n' + ghIssue(2)) : undefined),
    });
    const r = await listTasks(svc, 'p1', false, []);
    assert.deepEqual(r.tasks.map((t) => t.key), ['github:github.com/o/a#1', 'github:github.com/o/a#2']);
    assert.ok(listCalls(calls).every((c) => c.args.some((a) => a.startsWith('repos/o/a/'))));
  });

  it('запрашивает issues без PR: фильтр pull_request в jq и эндпоинт issues', async () => {
    const { svc, calls } = service({ remotes: { [repoA]: ['git@github.com:o/a.git'] }, respond: () => ok('') });
    await listTasks(svc, 'p1', false, []);
    const call = listCalls(calls)[0]!;
    assert.ok(call.args.includes('--paginate'));
    assert.ok(call.args.some((a) => a.includes('select(.pull_request == null)')));
    assert.ok(call.args.some((a) => a.startsWith('repos/o/a/issues?state=open&per_page=100')));
  });

  it('берёт все remote, не только origin; одна задача через два remote - один раз', async () => {
    const { svc, calls } = service({
      remotes: {
        [repoA]: ['git@github.com:o/a.git', 'https://github.com/o/a', 'https://github.com/fork/a.git'],
        [repoB]: ['https://github.com/O/A.git'],
      },
      respond: (c) => (c.args.some((a) => a.startsWith('repos/o/a/issues?')) ? ok(ghIssue(1)) : c.args.some((a) => a.startsWith('repos/fork/a/issues?')) ? ok(ghIssue(1)) : undefined),
    });
    const r = await listTasks(svc, 'p1', false, []);
    assert.equal(listCalls(calls).length, 2);
    assert.equal(r.tasks.length, 2);
    const main = r.tasks.find((t) => t.path === 'o/a')!;
    assert.deepEqual(main.repos.sort(), [repoA, repoB]);
  });

  it('пропускает чужие хосты, алиасы ssh и репозитории без remote', async () => {
    const { svc, calls } = service({
      remotes: { [repoA]: ['git@bitbucket.org:o/r.git', 'git@gh-work:o/r.git'], [repoB]: [] },
      respond: () => ok(''),
    });
    const r = await listTasks(svc, 'p1', false, []);
    assert.equal(listCalls(calls).length, 0);
    assert.deepEqual(r.sources.filter((s) => s.path), []);
  });

  it('хост glab без подтверждённого входа даёт отказ источника с причиной, а не «нет remote»', async () => {
    const { svc, calls } = service({ remotes: { [repoA]: ['git@gitlab.com:g/p.git'] }, respond: () => ok('') });
    const r = await listTasks(svc, 'p1', false, []);
    assert.equal(listCalls(calls).length, 0);
    const src = r.sources.filter((s) => s.path);
    assert.equal(src.length, 1);
    assert.deepEqual([src[0]!.host, src[0]!.path], ['gitlab.com', 'g/p']);
    assert.match(src[0]!.error ?? '', /glab auth login --hostname gitlab\.com/);
  });

  it('хост glab, проверка которого сорвалась (api call failed), называет сбой проверки', async () => {
    const down = `git.corp\n  x git.corp: api call failed: dial tcp: i/o timeout\n`;
    const svc2 = new TrackersService({
      run: async (cmd) => (cmd === 'glab' ? ok('', down) : ok('me\n')),
      remotes: async () => ['git@git.corp:g/p.git'],
      projects: () => ({ projects: [{ ...project, trackers: { github: true, gitlab: true } }] }),
    });
    const r = await listTasks(svc2, 'p1', false, []);
    const src = r.sources.filter((s) => s.path);
    assert.match(src[0]!.error ?? '', /проверка входа в git\.corp не удалась: .*api call failed/);
    assert.equal(emptyView(r), null);
  });

  it('GitLab: самохостный, все страницы, workflow-метки, состояние opened -> open', async () => {
    const page = (iid: number) => ({ iid, title: `G${iid}`, state: 'opened', labels: ['bug', 'workflow::in review'], created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-02T00:00:00Z' });
    const { svc, calls } = service({
      remotes: { [repoA]: ['ssh://git@git.corp:2222/g/sub/p.git'] },
      respond: (c) => (c.cmd === 'glab' && c.args.includes('--paginate') ? ok(JSON.stringify([page(1)]) + JSON.stringify([page(2)])) : undefined),
    });
    const r = await listTasks(svc, 'p1', false, []);
    assert.deepEqual(r.tasks.map((t) => t.number), [1, 2]);
    assert.equal(r.tasks[0]!.state, 'open');
    assert.deepEqual(r.tasks[0]!.workflow, ['workflow::in review']);
    assert.equal(r.tasks[0]!.url, 'https://git.corp/g/sub/p/-/issues/1');
    const call = listCalls(calls)[0]!;
    assert.ok(call.args.includes('git.corp'));
    assert.ok(call.args.some((a) => a.startsWith('projects/g%2Fsub%2Fp/issues?state=opened')));
  });

  it('источник с задачами сверх одной страницы отдаёт все (вывод нескольких страниц gh)', async () => {
    const lines = Array.from({ length: 250 }, (_, i) => ghIssue(i + 1)).join('\n');
    const { svc } = service({ remotes: { [repoA]: ['git@github.com:o/a.git'] }, respond: (c) => (c.args.includes('--paginate') ? ok(lines) : undefined) });
    assert.equal((await listTasks(svc, 'p1', false, [])).tasks.length, 250);
  });

  it('фильтр «назначено мне»: assignee добавляется только при включённом', async () => {
    const remotes = { [repoA]: ['git@github.com:o/a.git', 'git@git.corp:g/p.git'] };
    const on = service({ remotes, respond: () => ok('') });
    await listTasks(on.svc, 'p1', true, []);
    const urls = listCalls(on.calls).map((c) => c.args.at(-1)!);
    assert.ok(urls.some((u) => u.includes('assignee=me')));
    assert.ok(urls.some((u) => u.includes('assignee_username=mmx003')));
    const off = service({ remotes, respond: () => ok('') });
    await listTasks(off.svc, 'p1', false, []);
    assert.ok(listCalls(off.calls).every((c) => !c.args.at(-1)!.includes('assignee')));
  });

  it('без залогиненного gh фильтр не применяется вслепую: ошибка источника', async () => {
    const calls: Call[] = [];
    const svc = new TrackersService({
      run: async (cmd, args) => {
        calls.push({ cmd, args });
        return fail(4, 'To get started with GitHub CLI, please run: gh auth login');
      },
      remotes: async () => ['git@github.com:o/a.git'],
      projects: () => ({ projects: [{ ...project, trackers: { github: true, gitlab: false } }] }),
    });
    const r = await listTasks(svc, 'p1', true, []);
    assert.equal(r.sources[0]!.error, 'gh не залогинен');
    assert.equal(listCalls(calls).length, 0);
  });

  it('выключенные источники: запросов к трекерам нет, флаги возвращаются', async () => {
    const { svc, calls } = service({ remotes: { [repoA]: ['git@github.com:o/a.git'] }, settings: { github: false, gitlab: false }, respond: () => ok('') });
    const r = await listTasks(svc, 'p1', false, []);
    assert.equal(calls.length, 0);
    assert.deepEqual(r.enabled, { github: false, gitlab: false });
  });

  it('у второго проекта другие источники: каждый опрашивается по своим', async () => {
    const remotes = { [repoA]: ['git@github.com:o/a.git'], '/w/other': ['git@github.com:x/other.git'] };
    const one = service({ remotes, settings: { github: true, gitlab: false }, otherSettings: { github: false, gitlab: true }, respond: () => ok('') });
    assert.deepEqual((await listTasks(one.svc, 'p1', false, [])).enabled, { github: true, gitlab: false });
    assert.ok(one.calls.some((c) => c.cmd === 'gh'));
    const two = service({ remotes, settings: { github: true, gitlab: false }, otherSettings: { github: false, gitlab: true }, respond: () => ok('') });
    assert.deepEqual((await listTasks(two.svc, 'p2', false, [])).enabled, { github: false, gitlab: true });
    assert.equal(two.calls.filter((c) => c.cmd === 'gh').length, 0);
  });

  it('включён только GitLab - remote GitHub не опрашиваются', async () => {
    const { svc, calls } = service({ remotes: { [repoA]: ['git@github.com:o/a.git'] }, settings: { github: false, gitlab: true }, respond: () => ok('') });
    await listTasks(svc, 'p1', false, []);
    assert.equal(calls.filter((c) => c.cmd === 'gh').length, 0);
  });

  it('отказ одного источника показан его сообщением, задачи других остаются', async () => {
    const { svc } = service({
      remotes: { [repoA]: ['git@github.com:o/a.git', 'git@git.corp:g/p.git'] },
      respond: (c) =>
        c.cmd === 'gh' ? fail(1, 'gh: API rate limit exceeded (HTTP 403)\nподробности') : ok(JSON.stringify([{ iid: 4, title: 'ok', state: 'opened', labels: [] }])),
    });
    const r = await listTasks(svc, 'p1', false, []);
    assert.deepEqual(r.tasks.map((t) => t.number), [4]);
    assert.equal(r.sources.find((s) => s.kind === 'github')!.error, 'gh: API rate limit exceeded (HTTP 403)');
  });

  it('glab: HTTP-ошибка при коде 0 и объект с message - ошибка источника', async () => {
    const a = service({ remotes: { [repoA]: ['git@git.corp:g/p.git'] }, respond: () => ok('{"message":"404 Project Not Found"}', 'glab: 404 Project Not Found (HTTP 404)') });
    assert.equal((await listTasks(a.svc, 'p1', false, [])).sources[0]!.error, 'glab: 404 Project Not Found (HTTP 404)');
    const b = service({ remotes: { [repoA]: ['git@git.corp:g/p.git'] }, respond: () => ok('{"message":"403 Forbidden"}') });
    assert.equal((await listTasks(b.svc, 'p1', false, [])).sources[0]!.error, '403 Forbidden');
  });

  it('HTTP 410 у GitHub - пометка, не ошибка; таймаут и переполнение - ошибки', async () => {
    const gone = service({ remotes: { [repoA]: ['git@github.com:o/a.git'] }, respond: () => fail(1, 'gh: Issues are disabled (HTTP 410)') });
    const s = (await listTasks(gone.svc, 'p1', false, [])).sources[0]!;
    assert.equal(s.error, undefined);
    assert.match(s.note!, /отключены/);
    const slow = service({ remotes: { [repoA]: ['git@github.com:o/a.git'] }, respond: () => ({ code: null, stdout: '', stderr: '', missing: false, failure: 'timeout' }) });
    assert.match((await listTasks(slow.svc, 'p1', false, [])).sources[0]!.error!, /120 с/);
    const big = service({ remotes: { [repoA]: ['git@github.com:o/a.git'] }, respond: () => ({ code: null, stdout: '', stderr: '', missing: false, failure: 'overflow' }) });
    assert.match((await listTasks(big.svc, 'p1', false, [])).sources[0]!.error!, /64 МБ/);
  });

  it('неизвестный проект - ошибка без запросов', async () => {
    const { svc, calls } = service({ remotes: {}, respond: () => ok('') });
    const r = await listTasks(svc, 'nope', false, []);
    assert.equal(r.error, 'Проект не найден');
    assert.equal(calls.length, 0);
  });

  it('tracked: одиночный запрос для задач вне списка; чужой источник и дубль списка не запрашиваются', async () => {
    const mine: TaskRef = { kind: 'github', host: 'github.com', path: 'o/a', number: 99 };
    const inList: TaskRef = { kind: 'github', host: 'github.com', path: 'o/a', number: 1 };
    const foreign: TaskRef = { kind: 'github', host: 'github.com', path: 'x/other', number: 5 };
    const { svc, calls } = service({
      remotes: { [repoA]: ['git@github.com:o/a.git'] },
      respond: (c) => {
        const url = c.args.at(-1)!;
        if (url.startsWith('repos/o/a/issues?')) return ok(ghIssue(1));
        if (url === 'repos/o/a/issues/99') return ok(ghIssue(99, { state: 'closed' }));
        return undefined;
      },
    });
    const r = await listTasks(svc, 'p1', false, [mine, inList, foreign]);
    assert.deepEqual(r.tracked.map((t) => [t.number, t.state]), [[99, 'closed']]);
    assert.ok(!calls.some((c) => c.args.at(-1)!.includes('x/other')));
    assert.ok(!calls.some((c) => c.args.at(-1) === 'repos/o/a/issues/1'));
  });

  it('tracked: у источника, который не ответил, одиночных запросов нет', async () => {
    const ref: TaskRef = { kind: 'github', host: 'github.com', path: 'o/a', number: 9 };
    const { svc, calls } = service({ remotes: { [repoA]: ['git@github.com:o/a.git'] }, respond: () => fail(1, 'gh: boom') });
    const r = await listTasks(svc, 'p1', false, [ref]);
    assert.deepEqual(r.tracked, []);
    assert.ok(!calls.some((c) => c.args.at(-1) === 'repos/o/a/issues/9'));
  });

  it('GitLab tracked: эндпоинт одной задачи, закрытая задача нормализуется в closed', async () => {
    const ref: TaskRef = { kind: 'gitlab', host: 'git.corp', path: 'g/p', number: 8 };
    const { svc } = service({
      remotes: { [repoA]: ['git@git.corp:g/p.git'] },
      respond: (c) => (c.args.at(-1) === 'projects/g%2Fp/issues/8' ? ok(JSON.stringify({ iid: 8, title: 'x', state: 'closed', labels: [] })) : ok('[]')),
    });
    const r = await listTasks(svc, 'p1', false, [ref]);
    assert.equal(r.tracked[0]!.state, 'closed');
  });

  it('ни одного изменяющего запроса и ни одного обращения к токену', async () => {
    const { svc, calls } = service({
      remotes: { [repoA]: ['git@github.com:o/a.git', 'git@git.corp:g/p.git'] },
      respond: () => ok(''),
    });
    await listTasks(svc, 'p1', true, [{ kind: 'github', host: 'github.com', path: 'o/a', number: 3 }]);
    await svc.status();
    for (const { args } of calls) {
      assert.ok(!args.some((a) => /^(-X|--method|-f|-F|--raw-field|--field|--input|--show-token|-t)$/.test(a)), args.join(' '));
      assert.ok(!(args[0] === 'auth' && args[1] === 'token'));
    }
  });
});

describe('FR-1020: метки, автор и исполнители в запросе списка', () => {
  const gh = { remotes: { [repoA]: ['git@github.com:o/a.git'] } };
  it('GitHub: цвет без # нормализуется, метки-строки получают color null, автор и исполнители из jq', async () => {
    const { svc, calls } = service({
      ...gh,
      respond: (c) =>
        c.args.some((a) => a.startsWith('repos/o/a/issues?'))
          ? ok(ghIssue(1, { user: 'u', assignees: ['a', 'b'], labels: [{ name: 'bug', color: 'D73A4A' }, { name: 'x', color: null }, { name: 'bug', color: 'fff' }, 'plain', 7] }))
          : undefined,
    });
    const r = await listTasks(svc, 'p1', false, []);
    assert.deepEqual(r.tasks[0]!.labels, [{ name: 'bug', color: '#d73a4a' }, { name: 'x', color: null }, { name: 'plain', color: null }]);
    assert.equal(r.tasks[0]!.author, 'u');
    assert.deepEqual(r.tasks[0]!.assignees, ['a', 'b']);
    const jq = listCalls(calls)[0]!.args[listCalls(calls)[0]!.args.indexOf('--jq') + 1]!;
    assert.ok(jq.includes('labels') && jq.includes('assignees') && jq.includes('user'));
  });
  it('GitLab: запрос списка с with_labels_details, метки объектами, workflow из имён, автор и исполнители', async () => {
    const { svc, calls } = service({
      remotes: { [repoA]: ['git@git.corp:g/p.git'] },
      respond: (c) =>
        c.args.some((a) => a.startsWith('projects/g%2Fp/issues?'))
          ? ok(JSON.stringify([{ iid: 1, title: 'x', state: 'opened', labels: [{ name: 'bug', color: '#FF0000' }, { name: 'workflow::in review', color: 'red' }, { name: 'nocolor' }], author: { username: 'au' }, assignees: [{ username: 'as' }] }]))
          : undefined,
    });
    const r = await listTasks(svc, 'p1', false, []);
    assert.ok(listCalls(calls)[0]!.args.some((a) => a.includes('with_labels_details=true')));
    const t = r.tasks[0]!;
    assert.deepEqual(t.labels, [{ name: 'bug', color: '#ff0000' }, { name: 'workflow::in review', color: null }, { name: 'nocolor', color: null }]);
    assert.deepEqual(t.workflow, ['workflow::in review']);
    assert.equal(t.author, 'au');
    assert.deepEqual(t.assignees, ['as']);
  });
  it('GitLab tracked: метки строками, цвет null', async () => {
    const ref: TaskRef = { kind: 'gitlab', host: 'git.corp', path: 'g/p', number: 8 };
    const { svc } = service({
      remotes: { [repoA]: ['git@git.corp:g/p.git'] },
      respond: (c) => (c.args.at(-1) === 'projects/g%2Fp/issues/8' ? ok(JSON.stringify({ iid: 8, title: 'x', state: 'opened', labels: ['bug', 'workflow::a'] })) : ok('[]')),
    });
    const r = await listTasks(svc, 'p1', false, [ref]);
    assert.deepEqual(r.tracked[0]!.labels, [{ name: 'bug', color: null }, { name: 'workflow::a', color: null }]);
    assert.deepEqual(r.tracked[0]!.workflow, ['workflow::a']);
  });
});

describe('FR-1021: normalizeColor', () => {
  it('принимает 3 и 6 hex с # и без, остальное - null', () => {
    assert.equal(normalizeColor('d73a4a'), '#d73a4a');
    assert.equal(normalizeColor('#FFF'), '#ffffff');
    for (const bad of ['red', '', null, 'zzzzzz', 7, '#12345', undefined]) assert.equal(normalizeColor(bad), null);
  });
});
describe('TrackersService: проверка входа и выборка списка (listTasks)', () => {
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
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
      projects: () => ({ projects: [{ ...project, trackers: BOTH }] }),
    });
    const isAuth = (c: Call) => (c.cmd === 'glab' && c.args[0] === 'auth') || (c.cmd === 'gh' && c.args.includes('user'));
    return { svc, listCalls: () => calls.filter((c) => !isAuth(c)) };
  };

  it('«Обновить» с прежним результатом: список стартует до завершения новой auth status; результат не изменился - выборка одна', async () => {
    let n = 0;
    let release!: (r: CliResult) => void;
    const { svc, listCalls } = make(() => (++n === 1 ? ok('', statusOf('mmx')) : new Promise<CliResult>((r) => (release = r))));
    await listTasks(svc, 'p1', true, []);
    const before = listCalls().length;
    const p = listTasks(svc, 'p1', true, [], true);
    await tick();
    assert.ok(listCalls().length > before, 'список не стартовал до новой проверки');
    release(ok('', statusOf('mmx')));
    await p;
    assert.equal(listCalls().length - before, before);
  });

  it('новая проверка изменила пользователя GitLab: выборка перестроена по ней', async () => {
    let n = 0;
    const { svc, listCalls } = make(() => ok('', statusOf(++n === 1 ? 'old' : 'new')));
    await listTasks(svc, 'p1', true, []);
    await listTasks(svc, 'p1', true, [], true);
    const assignees = listCalls().map((c) => c.args.at(-1) ?? '').filter((u) => u.includes('assignee_username'));
    assert.deepEqual(assignees.map((u) => /assignee_username=(\w+)/.exec(u)?.[1]), ['old', 'old', 'new']);
  });

  it('новая проверка изменила логин gh: выборка перестроена по нему', async () => {
    let n = 0;
    const { svc, listCalls } = make(() => ok('', statusOf('mmx')), () => ok(++n === 1 ? 'a\n' : 'b\n'));
    await listTasks(svc, 'p1', true, []);
    await listTasks(svc, 'p1', true, [], true);
    const assignees = listCalls().map((c) => c.args.at(-1) ?? '').filter((u) => u.includes('repos/o/a/issues')).map((u) => /assignee=(\w+)/.exec(u)?.[1]);
    assert.deepEqual(assignees, ['a', 'a', 'b']);
  });

  it('«Обновить»: у хоста без входа меняется только текст ошибки - выборка не перестраивается', async () => {
    const down = (what: string) => `gitlab.com\n  x gitlab.com: api call failed: ${what}\n`;
    let n = 0;
    const { svc, listCalls } = make(() => ok('', statusOf('mmx') + down(++n === 1 ? 'dial tcp: i/o timeout' : 'dial tcp: no route')));
    await listTasks(svc, 'p1', true, []);
    const once = listCalls().length;
    await listTasks(svc, 'p1', true, [], true);
    assert.equal(listCalls().length, once * 2);
  });

  it('«Обновить»: хост без входа сменил состояние с ошибки на «не вошёл» - выборка перестроена', async () => {
    let n = 0;
    const { svc, listCalls } = make(() => ok('', statusOf('mmx') + (++n === 1 ? 'gitlab.com\n  x gitlab.com: api call failed: dial tcp: i/o timeout\n' : 'gitlab.com\n  x No token provided\n')));
    await listTasks(svc, 'p1', true, []);
    const once = listCalls().length;
    await listTasks(svc, 'p1', true, [], true);
    assert.equal(listCalls().length, once * 3);
  });

  it('сохранение проектов, изменившее источники: следующая выборка идёт по прежнему результату параллельно с новой проверкой', async () => {
    let n = 0;
    let release!: (r: CliResult) => void;
    const { svc, listCalls } = make(() => (++n === 1 ? ok('', statusOf('mmx')) : new Promise<CliResult>((r) => (release = r))));
    await listTasks(svc, 'p1', false, []);
    const before = listCalls().length;
    svc.resetAuth();
    const p = listTasks(svc, 'p1', false, []);
    await tick();
    assert.ok(listCalls().length > before);
    release(ok('', statusOf('mmx')));
    await p;
  });
});
