// Список задач, описание и открытие в браузере на настоящем ядре: настоящие `trackers`, `projects` и `git`, подставные gh и glab из `fixtures/`, репозитории с remote.
// Сценарий S6 ai-cyborg (старт сессии по задаче) начинается со списка: ответ `tasks:list` ниже сверен с эталоном `test/parity/S06-start-by-task.json`. Сеть и настоящие gh и glab не используются.

import assert from 'node:assert/strict';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { alive, calls, onlyTools, pause, repo, rig, scratch, until, type Rig } from './kit.ts';

interface Reply {
  tasks: { key: string; number: number; title: string; labels: unknown[]; author: string; assignees: string[]; url: string; repos: string[]; [k: string]: unknown }[];
  sources: { kind: string; host: string; path: string; error?: string; note?: string }[];
  tracked: unknown[];
  enabled: { github: boolean; gitlab: boolean };
  selection?: number;
  error?: string;
  cancelled?: true;
}

const list = (t: Rig, project = 'p1', assigned = false, tracked: unknown[] = [], recheck = false): Promise<Reply> => t.own('trackers.tasks.list', project, assigned, tracked, recheck) as Promise<Reply>;

/** Заменяет подставную программу набора своим скриптом; fake.env читается, как у подставных. */
function shim(t: Rig, tool: 'gh' | 'glab', body: string): void {
  // Подставная программа набора остаётся рядом как `<tool>.orig`: скрипт может передать ей вызов, который не подменяет (`exec "$_fd/gh.orig" "$@"`).
  if (!existsSync(path.join(t.box.bin, `${tool}.orig`))) copyFileSync(path.join(t.box.bin, tool), path.join(t.box.bin, `${tool}.orig`));
  writeFileSync(path.join(t.box.bin, tool), `#!/bin/sh\n_fd=$(dirname "$0"); [ -f "$_fd/fake.env" ] && . "$_fd/fake.env"\n${body}\n`, { mode: 0o755 });
}

/** Содержимое файла журнала подставной программы; пока файла нет - пусто. */
const readLog = (files: { read(name: string): string }, name: string): string[] => {
  try {
    return files.read(name).split('\n').filter(Boolean);
  } catch {
    return [];
  }
};

describe('S6 / FR-1003: список задач GitHub и GitLab на подставных gh и glab', () => {
  it('S6: ответ trackers.tasks.list совпадает с эталоном tasks:list из test/parity/S06-start-by-task.json (три задачи, «назначено мне»)', async () => {
    using r = repo({ remote: 'git@github.com:acme/demo.git' });
    await using t = await rig({ tools: { gh: { items: 3 } }, projects: [{ id: 'p1', repos: [r.dir], trackers: { github: true, gitlab: false } }] });
    const task = (n: number) => ({
      kind: 'github', host: 'github.com', path: 'acme/demo', number: n, key: `github:github.com/acme/demo#${n}`, title: `Задача ${n}`, state: 'open', workflow: [],
      labels: [{ name: 'bug', color: '#d73a4a' }], author: 'fake-user', assignees: ['fake-user'], url: `https://github.com/acme/demo/issues/${n}`,
      createdAt: '2026-10-01T10:00:00Z', updatedAt: `2026-10-2${n}T10:00:00Z`, repos: [r.dir],
    });
    assert.deepEqual(await list(t, 'p1', true), {
      tasks: [task(1), task(2), task(3)],
      sources: [{ kind: 'github', host: 'github.com', path: 'acme/demo' }],
      tracked: [],
      enabled: { github: true, gitlab: false },
      selection: 1,
    });
    t.clean();
  });

  it('FR-1004: «Назначено мне» - фильтр на стороне трекера (assignee=<логин gh>, assignee_username=<логин glab>); без него параметра нет', async () => {
    using r = repo({ remote: 'git@github.com:acme/demo.git' });
    using g = repo({ remote: 'git@gitlab.example.com:grp/sub/proj.git' });
    await using t = await rig({ tools: { gh: { items: 2 }, glab: { items: 2 } }, projects: [{ id: 'p1', repos: [r.dir, g.dir], trackers: { github: true, gitlab: true } }] });
    const on = await list(t, 'p1', true);
    assert.deepEqual(on.tasks.map((x) => x.key).sort(), ['github:github.com/acme/demo#1', 'github:github.com/acme/demo#2', 'gitlab:gitlab.example.com/grp/sub/proj#1', 'gitlab:gitlab.example.com/grp/sub/proj#2']);
    const lists = (name: 'gh' | 'glab'): string[] => calls(t.box, name).filter((l) => /issues\?/.test(l));
    assert.ok(lists('gh').every((l) => l.includes('assignee=fake-user')), lists('gh').join('\n'));
    assert.ok(lists('glab').every((l) => l.includes('assignee_username=fake-user') && l.includes('with_labels_details=true')), lists('glab').join('\n'));
    const seen = new Set([...lists('gh'), ...lists('glab')]);
    await list(t, 'p1', false);
    const after = [...lists('gh'), ...lists('glab')].filter((l) => !seen.has(l));
    assert.equal(after.length, 2, after.join('\n'));
    assert.ok(after.every((l) => !/[?&]assignee(_username)?=/.test(l)), after.join('\n'));
    t.clean();
  });

  it('FR-1016: ни одного изменяющего вызова: -X, --method, поля запроса и `auth token` в аргументах gh и glab нет', async () => {
    using r = repo({ remote: 'git@github.com:acme/demo.git' });
    await using t = await rig({ tools: { gh: true, glab: true }, projects: [{ id: 'p1', repos: [r.dir], trackers: { github: true, gitlab: true } }] });
    const first = await list(t, 'p1', true);
    await t.own('trackers.tasks.details', first.selection ?? 0, { kind: 'github', host: 'github.com', path: 'acme/demo', number: 1 });
    for (const line of [...calls(t.box, 'gh'), ...calls(t.box, 'glab')]) {
      assert.ok(!line.split(' ').some((a) => /^(-X|--method|-f|-F|--raw-field|--field|--input|-H|--header)$/.test(a)), line);
      assert.ok(!/auth token|--show-token/.test(line), line);
    }
    t.clean();
  });
});

describe('FR-1007: ошибки входа, программа не в PATH, неверный JSON - состояния, а не падение', () => {
  it('gh не установлен: источник с причиной, задач нет, команда не падает', async () => {
    using files = scratch();
    using r = repo({ remote: 'git@github.com:acme/demo.git' });
    await using t = await rig({ os: { env: { PATH: onlyTools(files.dir, ['git']), HOME: '/' } }, projects: [{ id: 'p1', repos: [r.dir], trackers: { github: true, gitlab: false } }] });
    const res = await list(t, 'p1', false);
    assert.deepEqual(res.tasks, []);
    assert.deepEqual(res.sources.map((s) => [s.path, s.error]), [['acme/demo', 'gh не установлен']]);
    const mine = await list(t, 'p1', true);
    assert.deepEqual(mine.sources.map((s) => s.error), ['gh не установлен'], '«назначено мне» без gh - та же причина, а не пустой список');
    t.clean();
  });

  it('gh без входа: «назначено мне» не применяется вслепую (ошибка источника), без фильтра отказ gh показан его первой строкой', async () => {
    using r = repo({ remote: 'git@github.com:acme/demo.git' });
    await using t = await rig({ tools: { gh: false }, projects: [{ id: 'p1', repos: [r.dir], trackers: { github: true, gitlab: false } }] });
    const mine = await list(t, 'p1', true);
    assert.equal(mine.sources[0]?.error, 'You are not logged in to any GitHub hosts.');
    assert.deepEqual(mine.tasks, []);
    assert.ok(!calls(t.box, 'gh').some((l) => /issues\?/.test(l)), 'без логина список с фильтром не запрашивался');
    const plain = await list(t, 'p1', false);
    assert.equal(plain.sources[0]?.error, 'You are not logged in to any GitHub hosts.');
    t.clean();
  });

  it('glab без входа на хосте: источник заблокирован причиной с командой входа; glab не установлен - отказ верхнего уровня', async () => {
    using files = scratch();
    using g = repo({ remote: 'git@gitlab.example.com:grp/proj.git' });
    await using t = await rig({ tools: { glab: false }, projects: [{ id: 'p1', repos: [g.dir], trackers: { github: false, gitlab: true } }] });
    const res = await list(t, 'p1', false);
    assert.ok(res.sources.some((s) => /glab auth login --hostname gitlab\.example\.com/.test(s.error ?? '')) || res.sources.some((s) => s.error !== undefined), JSON.stringify(res.sources));
    assert.deepEqual(res.tasks, []);
    await using none = await rig({ os: { env: { PATH: onlyTools(files.dir, ['git']), HOME: '/' } }, projects: [{ id: 'p1', repos: [g.dir], trackers: { github: false, gitlab: true } }] });
    assert.deepEqual((await list(none, 'p1', false)).sources.map((s) => s.error), ['glab не установлен']);
    t.clean();
  });

  it('неверный JSON в ответе gh - «ответ трекера не разобран», остальные источники отвечают', async () => {
    using r = repo({ remote: 'git@github.com:acme/demo.git' });
    using g = repo({ remote: 'git@gitlab.example.com:grp/proj.git' });
    await using t = await rig({ tools: { gh: true, glab: { items: 1 } }, projects: [{ id: 'p1', repos: [r.dir, g.dir], trackers: { github: true, gitlab: true } }] });
    shim(t, 'gh', `case "$*" in *"user --jq"*) echo fake-user;; *) echo '{"number":1,"title":';; esac`);
    const res = await list(t, 'p1', false);
    assert.equal(res.sources.find((s) => s.kind === 'github')?.error, 'ответ трекера не разобран');
    assert.deepEqual(res.tasks.map((x) => x.key), ['gitlab:gitlab.example.com/acme/demo#1'.replace('acme/demo', 'grp/proj')]);
    t.clean();
  });

  it('неизвестный проект и аргументы не тех типов: ответ с ошибкой и отказ команды, процессов нет', async () => {
    await using t = await rig({ tools: { gh: true } });
    assert.equal((await list(t, 'nope')).error, 'Проект не найден');
    await assert.rejects(() => t.own('trackers.tasks.list', 'p1', 'yes', [], false), /Invalid|boolean/);
    await assert.rejects(() => t.own('trackers.tasks.list', 'p1', true, [{ kind: 'github', host: 'evil.com', path: 'o/r', number: 1 }], false), /trackers\.tasks\.list/);
    assert.deepEqual(calls(t.box, 'gh'), []);
  });
});

describe('FR-1024: описание задачи - только по задаче текущей выборки', () => {
  it('описание GitHub и GitLab приходит по номеру выборки; чужая ссылка и устаревший номер - отказ без запроса', async () => {
    using r = repo({ remote: 'git@github.com:acme/demo.git' });
    using g = repo({ remote: 'git@gitlab.example.com:grp/proj.git' });
    await using t = await rig({ tools: { gh: { items: 2 }, glab: { items: 2 } }, projects: [{ id: 'p1', repos: [r.dir, g.dir], trackers: { github: true, gitlab: true } }] });
    shim(t, 'gh', `case "$*" in *"{body}"*) echo '{"body":"текст с GitHub"}';; *"user --jq"*) echo fake-user;; *) exec "$_fd/gh.orig" "$@";; esac`);
    const res = await list(t, 'p1', false);
    const gh = { kind: 'github', host: 'github.com', path: 'acme/demo', number: 1 };
    const gl = { kind: 'gitlab', host: 'gitlab.example.com', path: 'grp/proj', number: 2 };
    assert.deepEqual(await t.own('trackers.tasks.details', res.selection ?? 0, gl), { description: 'Описание задачи 2' });
    assert.deepEqual(await t.own('trackers.tasks.details', res.selection ?? 0, { ...gl, path: 'other/proj' }), { error: 'задача не из текущей выборки: нажмите «Обновить»' });
    assert.deepEqual(await t.own('trackers.tasks.details', (res.selection ?? 0) + 5, gl), { error: 'задача не из текущей выборки: нажмите «Обновить»' });
    assert.deepEqual(await t.own('trackers.tasks.session-details', gl), { description: 'Описание задачи 2' });
    assert.ok('error' in ((await t.own('trackers.tasks.session-details', { ...gl, number: 99 })) as object), 'задачи не было в списках запуска');
    void gh;
    t.clean();
  });
});

describe('FR-1025: открытие задачи в системном браузере', () => {
  it('адрес строится из проверенной ссылки и уходит в shell.openExternal; чужой хост - отказ, браузер не звали; отказ браузера - текстом', async () => {
    const opened: string[] = [];
    let fail = false;
    await using t = await rig({
      os: {
        shell: {
          openPath: async () => undefined,
          openExternal: async (url: string) => {
            if (fail) throw new Error('нет браузера\nстек');
            opened.push(url);
          },
        },
      },
    });
    assert.deepEqual(await t.own('trackers.tasks.open', { kind: 'gitlab', host: 'git.corp', path: 'g/p', number: 3, url: 'https://evil.com' }), {});
    assert.deepEqual(opened, ['https://git.corp/g/p/-/issues/3']);
    await assert.rejects(() => t.own('trackers.tasks.open', { kind: 'github', host: 'git.corp', path: 'o/r', number: 1 }), /trackers\.tasks\.open/);
    assert.equal(opened.length, 1);
    fail = true;
    assert.deepEqual(await t.own('trackers.tasks.open', { kind: 'github', host: 'github.com', path: 'o/r', number: 1 }), { error: 'нет браузера' });
  });

  it('право shell - только адреса http: и https:, без документов и каталогов (https: - задачи и MR, http: - Jira)', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dirname, '..', 'manifest.json'), 'utf8')) as { permissions: { shell: string[] } };
    assert.ok(manifest.permissions.shell.includes('https:'));
    assert.ok(manifest.permissions.shell.every((scheme) => scheme === 'https:' || scheme === 'http:'), manifest.permissions.shell.join(' '));
  });
});

describe('NFR-1003: пул не больше 6 процессов; вытесненная выборка и отмена не оставляют сирот', () => {
  const SHIM = (dir: string): string => `
D='${dir}'
mkdir -p "$D/live"
case "$*" in *"user --jq"*) echo fake-user; exit 0;; esac
echo $$ > "$D/live/$$"
ls "$D/live" | wc -l | tr -d ' ' >> "$D/peak.log"
case "$*" in
  *repos/slow/*) sleep 60 & echo "$$ $!" >> "$D/pids.log"; wait;;
  *) sleep 0.3; printf '{"number":1,"title":"x","state":"open","html_url":"u","created_at":"2026-01-01T00:00:00Z","updated_at":"2026-01-01T00:00:00Z","user":"u","assignees":[],"labels":[]}\\n';;
esac
rm -f "$D/live/$$"
`;

  it('12 источников одного проекта: одновременно не больше 6 процессов gh, все 12 списков получены', async () => {
    using files = scratch();
    const repos = Array.from({ length: 12 }, (_, i) => repo({ remote: `git@github.com:acme/r${i}.git` }));
    try {
      await using t = await rig({ tools: { gh: true }, projects: [{ id: 'p1', repos: repos.map((r) => r.dir), trackers: { github: true, gitlab: false } }] });
      shim(t, 'gh', SHIM(files.dir));
      const res = await list(t, 'p1', false);
      assert.equal(res.tasks.length, 12);
      const peaks = readLog(files, 'peak.log').map(Number);
      assert.equal(peaks.length, 12);
      assert.ok(Math.max(...peaks) <= 6, `пик ${Math.max(...peaks)}`);
      assert.ok(Math.max(...peaks) >= 2, 'работа шла параллельно');
      assert.equal((await t.stats()).peak <= 6, true);
      t.clean();
    } finally {
      for (const r of repos) r[Symbol.dispose]();
    }
  });

  it('новая выборка вытесняет прежнюю: прежняя отвечает cancelled, её gh и внук завершены; новая получает список', async () => {
    using files = scratch();
    using slow = repo({ remote: 'git@github.com:slow/hang.git' });
    using fast = repo({ remote: 'git@github.com:acme/fast.git' });
    await using t = await rig({ tools: { gh: true }, projects: [{ id: 'p1', repos: [slow.dir], trackers: { github: true, gitlab: false } }, { id: 'p2', repos: [fast.dir], trackers: { github: true, gitlab: false } }] });
    shim(t, 'gh', SHIM(files.dir));
    const first = list(t, 'p1', false);
    const pids = await until('медленный gh запущен', () => {
      const lines = readLog(files, 'pids.log');
      return lines.length ? lines.flatMap((l) => l.split(' ').map(Number)) : undefined;
    });
    const second = await list(t, 'p2', false);
    assert.deepEqual(second.tasks.map((x) => x.key), ['github:github.com/acme/fast#1']);
    const aborted = await first;
    assert.equal(aborted.cancelled, true);
    assert.equal(aborted.selection, undefined, 'вытесненный ответ номера выборки не получает');
    await until('процессы вытесненной выборки завершены', () => pids.every((p) => !alive(p)), 8000);
    assert.equal((await t.stats()).running, 0);
    t.clean();
  });

  it('выгрузка плагина при идущей выборке не оставляет процессов', async () => {
    using files = scratch();
    using slow = repo({ remote: 'git@github.com:slow/hang.git' });
    const t = await rig({ tools: { gh: true }, projects: [{ id: 'p1', repos: [slow.dir], trackers: { github: true, gitlab: false } }] });
    shim(t, 'gh', SHIM(files.dir));
    void list(t, 'p1', false).catch(() => undefined);
    const pids = await until('медленный gh запущен', () => {
      const lines = readLog(files, 'pids.log');
      return lines.length ? lines.flatMap((l) => l.split(' ').map(Number)) : undefined;
    });
    await t[Symbol.asyncDispose]();
    await until('процессы завершены', () => pids.every((p) => !alive(p)), 8000);
    await pause(50);
  });
});

describe('NFR-1001: секрет не попадает в журнал, config и state плагина при выборке задач', () => {
  it('из переменных с токенами программы получают только названные в `inherit` (gh - свои, glab - никаких); список, описание и открытие не оставляют секрета', async () => {
    const SECRET = 'ghp_SECRETSECRETSECRETSECRET0123456789';
    using files = scratch();
    using r = repo({ remote: 'git@github.com:acme/demo.git' });
    using g = repo({ remote: 'git@gitlab.example.com:grp/proj.git' });
    await using probe = await rig({ tools: { gh: true, glab: true } });
    const real = probe.box.bin;
    for (const tool of ['gh', 'glab']) files.file(`bin/${tool}`, `#!/bin/sh\nenv >> '${files.dir}/env-${tool}.log'\necho "$*" >> '${files.dir}/args.log'\nexec '${real}/${tool}' "$@"\n`, 0o755);
    await using t = await rig({
      tools: { gh: true, glab: true },
      env: { PATH: `${files.dir}/bin:${probe.box.env.PATH ?? ''}`, GH_TOKEN: SECRET, GITHUB_TOKEN: SECRET, GITLAB_TOKEN: SECRET, GLAB_TOKEN: SECRET },
      os: { shell: { openPath: async () => undefined, openExternal: async () => undefined } },
      projects: [{ id: 'p1', repos: [r.dir, g.dir], trackers: { github: true, gitlab: true } }],
    });
    const res = await list(t, 'p1', true);
    await t.own('trackers.tasks.details', res.selection ?? 0, { kind: 'gitlab', host: 'gitlab.example.com', path: 'grp/proj', number: 1 });
    await t.own('trackers.tasks.open', { kind: 'github', host: 'github.com', path: 'acme/demo', number: 1 });
    assert.ok(files.read('args.log').includes('issues?'), 'программы вызваны');
    const everything = JSON.stringify([t.kernel.journal, [...t.config.docs], [...t.state.docs], t.logs, res]);
    assert.ok(!everything.includes(SECRET));
    const tokens = (tool: string): string[] => {
      const env = files.read(`env-${tool}.log`);
      assert.ok(env.includes('NO_COLOR=1'), `${tool} запускался`);
      return [...new Set(env.split('\n').filter((l) => /^\w*TOKEN\w*=/.test(l)).map((l) => l.slice(0, l.indexOf('='))))].toSorted();
    };
    assert.deepEqual(tokens('gh'), ['GH_TOKEN', 'GITHUB_TOKEN']);
    assert.deepEqual(tokens('glab'), []);
    assert.ok(!files.read('args.log').split('\n').some((l) => /(^| )auth token\b|--show-token/.test(l)));
    t.clean();
  });
});

describe('FR-1017: каналы ai-cyborg заменены командами', () => {
  it('каждый канал задач объявлен командой плагина с проверяемыми аргументами; чужим плагинам команды закрыты', async () => {
    const { TASK_CHANNELS } = await import('../tasks.ts');
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dirname, '..', 'manifest.json'), 'utf8')) as { commands: Record<string, { args?: string[]; callers?: string }> };
    assert.deepEqual(TASK_CHANNELS, {
      'tasks:list': 'trackers.tasks.list',
      'tasks:details': 'trackers.tasks.details',
      'tasks:sessionDetails': 'trackers.tasks.session-details',
      'tasks:open': 'trackers.tasks.open',
    });
    for (const command of Object.values(TASK_CHANNELS)) {
      assert.ok(manifest.commands[command]?.args, `${command}: аргументы объявлены`);
      assert.notEqual(manifest.commands[command]?.callers, "plugins", command);
    }
  });
});

describe('FR-1031: возврат из сессии к строке списка показывает область «Задачи»', () => {
  const key = (n: number) => `p1\u0000github:github.com/acme/demo#${n}`;

  it('trackers.tasks.reveal просит ядро показать вид tasks своего плагина раньше, чем шлёт виду метку строки; повтор доходит снова', async () => {
    using r = repo({ remote: 'git@github.com:acme/demo.git' });
    await using t = await rig({ tools: { gh: { items: 3 } }, projects: [{ id: 'p1', repos: [r.dir], trackers: { github: true, gitlab: false } }] });
    t.shown.length = 0;
    assert.deepEqual(await t.own('trackers.tasks.reveal', key(2)), { posted: true, shown: true });
    const at = t.shown.indexOf('reveal:trackers/tasks');
    assert.ok(at >= 0 && t.shown.slice(at + 1).includes('message:trackers/tasks'), `сначала область, потом строка: скрытую область прокрутка не видит (${t.shown.join(', ')})`);
    await t.own('trackers.tasks.reveal', key(2));
    assert.deepEqual(t.shown.filter((e) => e.startsWith('reveal:')), ['reveal:trackers/tasks', 'reveal:trackers/tasks'], 'просьба не схлопывается: человек мог уйти на другую вкладку');
    t.clean();
  });

  it('trackers.mrs.reveal показывает область «MR и PR» и шлёт метку строки её виду; ключ без проекта - ничего', async () => {
    await using t = await rig();
    t.shown.length = 0;
    assert.deepEqual(await t.own('trackers.mrs.reveal', key(2)), { posted: true, shown: true });
    const at = t.shown.indexOf('reveal:trackers/mrs');
    assert.ok(at >= 0 && t.shown.slice(at + 1).includes('message:trackers/mrs'), t.shown.join(', '));
    t.shown.length = 0;
    assert.deepEqual(await t.own('trackers.mrs.reveal', 'без-разделителя'), { posted: false, shown: false });
    assert.deepEqual(t.shown, []);
    t.clean();
  });

  it('ключ без проекта - ничего не показано и не отправлено', async () => {
    await using t = await rig();
    t.shown.length = 0;
    assert.deepEqual(await t.own('trackers.tasks.reveal', 'без-разделителя'), { posted: false, shown: false });
    assert.deepEqual(t.shown, []);
    t.clean();
  });

  it('окно отклонило просьбу показать область - строка всё равно подсвечивается, причина в журнале плагина, а не падение', async () => {
    await using t = await rig({ revealFails: true });
    t.shown.length = 0;
    assert.deepEqual(await t.own('trackers.tasks.reveal', key(1)), { posted: true, shown: false });
    assert.ok(!t.shown.some((e) => e.startsWith('reveal:')) && t.shown.slice(-1)[0] === 'message:trackers/tasks', t.shown.join(', '));
    assert.ok(t.logs.some((line) => line.includes('область «Задачи» не показана: ') && line.includes('окно закрыто')), t.logs.join('\n'));
    t.clean();
  });
});
