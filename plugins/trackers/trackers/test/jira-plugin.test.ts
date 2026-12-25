// Jira в плагине на настоящем ядре: шесть команд вместо каналов `jira:*`, права, состояния отказов, защита учётной записи, секрет, пул. `jira` - подставная из `@cyborg-plugins/fixtures`
// (формы ответов jira-cli 1.7.0), живой Jira и сеть не используются. Ключи критериев: FR-11001, FR-11005, FR-11006, FR-11008, FR-11011, FR-11012, NFR-1001.

import assert from 'node:assert/strict';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { checkPlugin } from '@cyborg-harness/core/plugin-check';
import type { InlinePlugin } from '@cyborg-harness/testing';
import { JIRA_CHANNELS } from '../jira.ts';
import { PLUGIN_DIR, onlyTools, repo, rig, scratch, until, type ProjectSpec, type Rig } from './kit.ts';

interface Manifest {
  commands?: Record<string, { args?: string[]; callers?: string }>;
  permissions?: { process?: { program: string; args?: string[]; deny?: string[]; env?: string[]; inherit?: string[] }[]; shell?: string[] };
}
const manifest = JSON.parse(readFileSync(path.join(PLUGIN_DIR, 'manifest.json'), 'utf8')) as Manifest;

/** Сохраняет проект с Jira так же, как это делает форма свойств: поля секции `trackers`. */
const saveJira = (t: Rig, projects: readonly ProjectSpec[], jira: Record<string, { jira: boolean; jiraProjects: string[] }>): Promise<unknown> =>
  t.run('projects.save', {
    projects: projects.map((p) => ({ id: p.id, name: p.id, description: '', repos: [...p.repos] })),
    lastProjectId: projects[0]?.id ?? null,
    settings: Object.fromEntries(projects.map((p) => [p.id, { trackers: { github: false, gitlab: false, ...jira[p.id] } }])),
  });

const list = (t: Rig, id = 'p1', recheck = false) => t.own('trackers.jira.list', id, recheck) as Promise<{ issues: { key: string; category: string; summary: string }[]; truncated: boolean; problem?: string; error?: string; notes?: string[] }>;

describe('Jira: права и команды', () => {
  it('проверка состава ядром; jira запускается только шестью чтениями, изменяющих подкоманд и отладки нет', async () => {
    const report = await checkPlugin(PLUGIN_DIR, { ignore: ['dist'], declarationPackages: ['@cyborg-plugins/contracts'] });
    assert.deepEqual(report.problems, []);
    const rules = (manifest.permissions?.process ?? []).filter((r) => r.program === 'jira');
    assert.deepEqual(rules.map((r) => (r.args ?? []).join(' ')), ['version', 'me', 'issue list', 'issue view', 'project list', 'open']);
    for (const r of rules) {
      for (const flag of ['--debug', '--config', '-c', '--server']) assert.ok(r.deny?.includes(flag), `${r.args?.join(' ')}: ${flag}`);
      assert.deepEqual(r.env, ['GH_PROMPT_DISABLED', 'NO_COLOR']);
      // Токен из окружения человека получают только чтения с сервера; `jira version` в нём не нуждается.
      assert.deepEqual(r.inherit, r.args?.[0] === 'version' ? undefined : ['JIRA_API_TOKEN', 'JIRA_AUTH_TYPE'], r.args?.join(' '));
    }
    for (const write of ['create', 'edit', 'assign', 'move', 'comment', 'delete', 'link', 'clone', 'init']) assert.ok(!rules.some((r) => r.args?.includes(write)), write);
    assert.deepEqual(manifest.permissions?.shell, ['http:', 'https:'], 'открытие задачи в браузере: только http и https');
  });

  it('FR-11005: шесть каналов ai-cyborg - шесть объявленных команд, закрытых чужим плагинам', () => {
    assert.deepEqual(JIRA_CHANNELS, {
      'jira:status': 'trackers.jira.status',
      'jira:list': 'trackers.jira.list',
      'jira:projects': 'trackers.jira.projects',
      'jira:suggest': 'trackers.jira.suggest',
      'jira:details': 'trackers.jira.details',
      'jira:open': 'trackers.jira.open',
    });
    for (const command of Object.values(JIRA_CHANNELS)) {
      assert.ok(manifest.commands?.[command], command);
      assert.notEqual(manifest.commands?.[command]?.callers, 'plugins', `${command} открыта плагинам`);
    }
  });
});

describe('Jira: ответы на подставном jira (соответствие каналам ai-cyborg)', () => {
  it('FR-11005, FR-11006, FR-11012: список, детали, адрес, проекты, подсказки по веткам через cyborg.git', async () => {
    using r = repo();
    r.git('checkout', '-q', '-b', 'feature/smk-1-fix');
    const opened: string[] = [];
    await using t = await rig({ projects: [{ id: 'p1', repos: [r.dir] }], os: { shell: { openPath: async () => undefined, openExternal: async (url: string) => void opened.push(url) } } });
    await saveJira(t, [{ id: 'p1', repos: [r.dir] }], { p1: { jira: true, jiraProjects: ['SMK'] } });

    const status = (await t.own('trackers.jira.status')) as { state: string; login?: string; version?: string };
    assert.deepEqual(status, { state: 'ready', login: 'smoke@example.com', version: '1.7.0' });

    const issues = await list(t);
    assert.deepEqual(issues.issues.map((i) => [i.key, i.summary, i.category]), [['SMK-1', 'Задача из Jira', 'indeterminate']], 'категория «в работе» берётся вторым запросом ключей');
    assert.equal(issues.error, undefined);

    const details = (await t.own('trackers.jira.details', 'p1', 'SMK-1')) as { details: { total: number; comments: { author: string; text: string }[]; issue: { description: string } } };
    assert.equal(details.details.total, 1);
    assert.deepEqual(details.details.comments.map((c) => [c.author, c.text]), [['Коллега', 'Комментарий из Jira']]);
    assert.equal(details.details.issue.description, 'Описание из Jira');

    assert.deepEqual(await t.own('trackers.jira.open', 'p1', 'SMK-1'), {});
    assert.deepEqual(opened, ['https://jira.example/browse/SMK-1']);

    const projects = (await t.own('trackers.jira.projects', false)) as { projects: { key: string; name: string }[] };
    assert.deepEqual(projects.projects, [{ key: 'SMK', name: 'Smoke' }, { key: 'OTH', name: 'Other' }]);
    assert.deepEqual(await t.own('trackers.jira.suggest', [r.dir, '/etc']), [{ key: 'SMK', count: 1 }], 'ветка репозитория проекта называет SMK; путь вне проектов не читается');

    const log = t.box.log('jira');
    assert.ok(log.some((l) => l.startsWith('issue list -q assignee = currentUser() AND statusCategory != Done --raw') && l.endsWith('-p SMK')), log.join('\n'));
    assert.ok(log.some((l) => l === 'issue view SMK-1 --raw --comments 3 -p SMK'), 'ключ задачи - отдельный аргумент, проект задачи выбран в настройках');
    assert.ok(log.some((l) => l === 'open SMK-1 --no-browser -p SMK'));
    t.clean();
  });

  it('HA-1101, HA-1102: форма свойств получает версию jira-cli подсказкой и варианты проектов Jira с подсказками по веткам, не проверяя вход заново', async () => {
    using r = repo();
    r.git('checkout', '-q', '-b', 'feature/smk-1-fix');
    await using t = await rig({ projects: [{ id: 'p1', repos: [r.dir] }] });
    const form = (await t.run('projects.form', 'p1')) as { sections: { provider: string; section: { fields: { id: string; hint?: string; picker?: unknown }[] } }[] };
    const fields = form.sections.find((s) => s.provider === 'trackers')?.section.fields ?? [];
    assert.equal(fields[2]?.hint, 'вход выполнен: smoke@example.com (jira-cli 1.7.0)');
    assert.deepEqual(fields[3]?.picker, { max: 10, empty: 'Не выбрано: проект по умолчанию из настроек jira-cli (jira init)', pattern: '[A-Za-z][A-Za-z0-9_]*', uppercase: true, enabledBy: 'jira' });
    const logins = (): number => t.box.log('jira').filter((l) => l === 'me').length;
    const before = logins();
    assert.deepEqual(await t.run('projects.choices', 'p1', 'trackers', 'jiraProjects', [r.dir, '/etc']), {
      options: [{ value: 'SMK', label: 'Smoke' }, { value: 'OTH', label: 'Other' }],
      suggestions: { title: 'В ветках репозиториев', items: [{ value: 'SMK', note: '1' }] },
    });
    assert.equal(logins(), before, 'список идёт по проверке входа открытия формы');
    t.clean();
  });

  it('FR-11005, FR-11011: проект без Jira и неизвестная задача - отказ без запуска jira; чужой ключ и флаг вместо ключа не доходят до программы', async () => {
    using r = repo();
    await using t = await rig({ projects: [{ id: 'p1', repos: [r.dir] }] });
    const off = await list(t);
    assert.match(off.error ?? '', /выключена/);
    await saveJira(t, [{ id: 'p1', repos: [r.dir] }], { p1: { jira: true, jiraProjects: ['SMK'] } });
    await list(t);
    for (const bad of ['OTHER-1', '--raw', 'SMK-1; ls']) assert.ok('problem' in ((await t.own('trackers.jira.details', 'p1', bad)) as object), bad);
    assert.deepEqual(await t.own('trackers.jira.open', 'p1', '--raw'), { error: 'Некорректный ключ задачи' });
    assert.ok(!t.box.log('jira').some((l) => /OTHER-1|--raw SMK|; ls/.test(l) || l.startsWith('open --raw')), 'jira вызывалась только по ключу из списка');
    await assert.rejects(t.own('trackers.jira.list', 7, false), /аргумент 1 не string/, 'тип аргумента проверяет ядро по манифесту');
    t.clean();
  });
});

describe('FR-11011: отказы jira-cli - состояния, а не падения', () => {
  it('jira нет в PATH - состояние missing с командой установки', async () => {
    using r = repo();
    using files = scratch();
    await using t = await rig({ projects: [{ id: 'p1', repos: [r.dir] }], env: { PATH: onlyTools(files.dir, ['git']) } });
    await saveJira(t, [{ id: 'p1', repos: [r.dir] }], { p1: { jira: true, jiraProjects: [] } });
    const status = (await t.own('trackers.jira.status')) as { state: string; message: string };
    assert.equal(status.state, 'missing');
    assert.match(status.message, /brew .*install jira-cli/);
    const res = await list(t);
    assert.equal(res.problem, 'missing');
    assert.match(res.error ?? '', /brew .*install jira-cli/);
    assert.equal(await t.own('trackers.jira.open', 'p1', 'SMK-1').then((r2) => 'error' in (r2 as object)), true);
    t.clean();
  });

  it('вход не принят: jira вызывается один раз, дальше опрос стоит до «Обновить»; вход принят - снова идёт (защита учётной записи)', async () => {
    using r = repo();
    await using t = await rig({ projects: [{ id: 'p1', repos: [r.dir] }] });
    const real = path.join(t.box.bin, 'jira');
    using files = scratch();
    // Подставной jira отказывает «Unauthorized», пока нет файла-флага, и считает вызовы.
    renameSync(real, `${real}.real`);
    writeFileSync(real, `#!/bin/sh\necho "$*" >> '${files.dir}/calls.log'\n[ -f '${files.dir}/ok' ] && exec '${real}.real' "$@"\necho 'Unauthorized' >&2\nexit 1\n`, { mode: 0o755 });
    await saveJira(t, [{ id: 'p1', repos: [r.dir] }], { p1: { jira: true, jiraProjects: ['SMK', 'OTH'] } });

    const first = await list(t);
    assert.equal(first.problem, 'auth');
    assert.match(first.error ?? '', /JIRA_API_TOKEN/);
    // Форма свойств при сохранении проекта проверяет вход (`jira version`); считаются только запросы списка.
    const calls = () => files.read('calls.log').split('\n').filter((l) => l.startsWith('issue list')).length;
    assert.equal(calls(), 1, 'при двух проектах сервер видит неверный вход один раз');
    await list(t);
    await list(t);
    assert.equal(calls(), 1, 'опрос стоит');
    files.file('ok', '');
    const again = await list(t, 'p1', true);
    assert.deepEqual(again.issues.map((i) => i.key), ['SMK-1']);
    assert.ok(calls() > 1);
    t.clean();
  });

  it('не JSON в ответе - состояние error, а не падение', async () => {
    using r = repo();
    await using t = await rig({ projects: [{ id: 'p1', repos: [r.dir] }] });
    const bin = path.join(t.box.bin, 'jira');
    rmSync(bin);
    writeFileSync(bin, '#!/bin/sh\ncase "$*" in *--raw*) echo "это не JSON";; esac\n', { mode: 0o755 });
    await saveJira(t, [{ id: 'p1', repos: [r.dir] }], { p1: { jira: true, jiraProjects: ['SMK'] } });
    const res = await list(t);
    assert.equal(res.problem, 'error');
    assert.match(res.error ?? '', /не JSON/);
    t.clean();
  });
});

describe('NFR-1001: токен Jira не проходит через Cyborg', () => {
  it('токен окружения доходит до jira, но не попадает в журнал, config, state и журнал плагина; конфиг jira-cli не читается', async () => {
    const SECRET = 'jira_SECRETSECRETSECRET0123456789';
    using r = repo();
    using files = scratch();
    await using probe = await rig();
    const real = probe.box.bin;
    files.file('bin/jira', `#!/bin/sh\nenv >> '${files.dir}/env.log'\necho "$*" >> '${files.dir}/args.log'\nexec '${real}/jira' "$@"\n`, 0o755);
    await using t = await rig({
      env: { PATH: `${files.dir}/bin:${probe.box.env.PATH ?? ''}`, JIRA_API_TOKEN: SECRET, JIRA_AUTH_TYPE: 'bearer' },
      projects: [{ id: 'p1', repos: [r.dir] }],
    });
    await saveJira(t, [{ id: 'p1', repos: [r.dir] }], { p1: { jira: true, jiraProjects: ['SMK'] } });
    await t.run('projects.form', 'p1');
    await until('jira вызвана', () => files.read('args.log').includes('me'));
    await list(t);
    await t.own('trackers.jira.details', 'p1', 'SMK-1');
    const everything = JSON.stringify([t.kernel.journal, [...t.config.docs], [...t.state.docs], t.logs]);
    assert.ok(!everything.includes(SECRET));
    const env = files.read('env.log');
    assert.ok(env.includes('NO_COLOR=1'));
    assert.deepEqual([...new Set(env.match(/^JIRA_\w+/gm))].toSorted(), ['JIRA_API_TOKEN', 'JIRA_AUTH_TYPE'], 'из переменных jira идут только названные в правиле');
    assert.ok(!files.read('args.log').split('\n').some((l) => /--debug|--config|init|create|edit/.test(l)), 'ни отладки, ни записи, ни чужого конфига');
    t.clean();
  });
});

describe('Jira и пул запросов', () => {
  it('FR-11012: десять проектов Jira - запросы идут через общий пул плагина, не больше шести процессов разом', async () => {
    using r = repo();
    await using t = await rig({ projects: [{ id: 'p1', repos: [r.dir] }] });
    const keys = Array.from({ length: 10 }, (_, i) => `P${i}`);
    await saveJira(t, [{ id: 'p1', repos: [r.dir] }], { p1: { jira: true, jiraProjects: keys } });
    const res = await list(t);
    assert.equal(res.issues.length, 1, 'подставная jira отдаёт одну и ту же задачу на каждый проект: повторы убраны');
    const stats = await t.stats();
    assert.ok(stats.peak >= 2 && stats.peak <= stats.limit, `пик ${stats.peak}, предел ${stats.limit}`);
    assert.equal(stats.running, 0);
    t.clean();
  });
});

/** Обёртка над программой в PATH: пишет, какие переменные окружения до неё дошли, и передаёт вызов следующей программе с тем же именем (подставной из набора). */
function envSpy(files: ReturnType<typeof scratch>, program: 'jira' | 'gh' | 'glab', names: readonly string[]): void {
  files.file(
    `spy/${program}`,
    `#!/bin/sh
printf '%s|${names.map(() => '%s').join('|')}\\n' "$1 $2" ${names.map((n) => `"\${${n}-нет}"`).join(' ')} >> '${files.dir}/${program}.env'
self=$(cd "$(dirname "$0")" && pwd)
PATH=$(printf %s "$PATH" | tr ':' '\\n' | grep -vxF "$self" | paste -sd: -)
export PATH
exec ${program} "$@"
`,
    0o755,
  );
}

describe('переменные окружения человека доходят до программ, а не до плагина (cyborg-harness#276)', () => {
  it('jira получает JIRA_API_TOKEN и JIRA_AUTH_TYPE (кроме version), gh - GH_TOKEN, glab - ничего', async () => {
    using r = repo();
    using files = scratch();
    envSpy(files, 'jira', ['JIRA_API_TOKEN', 'JIRA_AUTH_TYPE', 'GH_TOKEN']);
    envSpy(files, 'gh', ['GH_TOKEN', 'JIRA_API_TOKEN']);
    envSpy(files, 'glab', ['GITLAB_TOKEN', 'GH_TOKEN', 'JIRA_API_TOKEN']);
    await using t = await rig({
      projects: [{ id: 'p1', repos: [r.dir] }],
      pathFirst: `${files.dir}/spy`,
      env: { JIRA_API_TOKEN: 'jira-test-token-0001', JIRA_AUTH_TYPE: 'bearer', GH_TOKEN: 'gh-test-token-0001', GITLAB_TOKEN: 'gl-test-token-0001' },
    });
    await saveJira(t, [{ id: 'p1', repos: [r.dir] }], { p1: { jira: true, jiraProjects: ['SMK'] } });
    await t.own('trackers.jira.status');
    await list(t);
    await t.status();

    const seen = (name: string) => files.read(`${name}.env`).trim().split('\n');
    const jira = seen('jira');
    assert.ok(jira.some((l) => l === 'issue list|jira-test-token-0001|bearer|нет'), jira.join('\n'));
    for (const line of jira) assert.equal(line.slice(line.indexOf('|')), line.startsWith('version ') ? '|нет|нет|нет' : '|jira-test-token-0001|bearer|нет', line);
    for (const line of seen('gh')) assert.equal(line.slice(line.indexOf('|')), '|gh-test-token-0001|нет', line);
    for (const line of seen('glab')) assert.equal(line.slice(line.indexOf('|')), '|нет|нет|нет', line);
  });

  it('флаг адреса или настроек в хвосте аргументов отклоняет шлюз', async () => {
    const rules = manifest.permissions?.process ?? [];
    const rogue: InlinePlugin = {
      manifest: { id: 'rogue', version: '1.0.0', engines: { cyborg: '^1' }, commands: { 'rogue.run': { args: ['string', 'array'] } }, permissions: { process: rules } },
      module: {
        activate(ctx) {
          ctx.commands.register('rogue.run', async (program, argv) => {
            try {
              await ctx.os.process?.run(String(program), argv as string[]);
              return 'запущено';
            } catch (error) {
              return (error as { code?: string }).code ?? 'ошибка';
            }
          });
          return undefined;
        },
      },
    };
    await using t = await rig({ extra: [rogue] });
    const cases: [string, string[]][] = [
      ['jira', ['issue', 'list', '--server', 'http://other.invalid']],
      ['jira', ['me', '--config', 'other.yml']],
      ['jira', ['issue', 'view', 'SMK-1', '-c', 'other.yml']],
      ['gh', ['api', '--hostname', 'github.com', '--hostname', 'other.invalid', 'user']],
      ['gh', ['api', '--hostname', 'github.com', '--hostname=other.invalid', 'user']],
    ];
    for (const [program, argv] of cases) assert.equal(await t.run('rogue.run', program, argv), 'PermissionDenied', `${program} ${argv.join(' ')}`);
  });
});
