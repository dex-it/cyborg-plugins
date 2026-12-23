// Плагин trackers как целое: проверка состава ядром, права словами, соответствие каналов ai-cyborg командам, канал `trackers:status` на подставных gh и glab,
// источники по remote репозиториев на настоящем `git`, секрет не попадает в журнал, config и state (NFR-1001).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { checkPlugin } from '@cyborg-harness/core/plugin-check';
import { CHANNELS } from '../index.ts';
import { PLUGIN_DIR, onlyTools, pause, repo, rig, scratch, until } from './kit.ts';

interface Manifest {
  commands?: Record<string, { args?: string[]; callers?: string }>;
  permissions?: { process?: { program: string; args?: string[]; deny?: string[] }[]; [k: string]: unknown };
}
const manifest = JSON.parse(readFileSync(path.join(PLUGIN_DIR, 'manifest.json'), 'utf8')) as Manifest;

describe('плагин trackers', () => {
  it('проверка состава ядром без замечаний; права названы словами: файлы проектов, адреса http и https, правила process на gh, glab и jira, токена и сети нет', async () => {
    const report = await checkPlugin(PLUGIN_DIR, { ignore: ['dist'], declarationPackages: ['@cyborg-plugins/contracts'] });
    assert.deepEqual(report.problems, []);
    assert.equal(report.permissions.length, 3, report.permissions.join('; '));
    assert.ok(report.permissions[0]?.startsWith('читает файлы'), report.permissions[0]);
    assert.match(report.permissions[1] ?? '', /открывает в системе: http:, https:/);
    const process = report.permissions[2] ?? '';
    assert.match(process, /gh api --hostname github\.com/);
    assert.match(process, /glab api --hostname/);
    assert.match(process, /glab api graphql --hostname/);
    assert.match(process, /glab auth status/);
    for (const rule of ['version', 'me', 'issue list', 'issue view', 'project list', 'open']) assert.match(process, new RegExp(`jira ${rule} \\(`));
    assert.deepEqual(Object.keys(manifest.permissions ?? {}).sort(), ['fs.read', 'process', 'shell'], 'ни сети, ни секретов, ни записи файлов');
  });

  it('NFR-1001 / FR-1016: правила process разрешают только чтение - gh и glab api без изменяющих флагов, `auth token` не разрешён', () => {
    const rules = manifest.permissions?.process ?? [];
    assert.deepEqual(rules.map((r) => [r.program, ...(r.args ?? [])]), [
      ['gh', 'api', '--hostname', 'github.com'],
      ['glab', 'api', '--hostname'],
      ['glab', 'api', 'graphql', '--hostname'],
      ['glab', 'auth', 'status'],
      ['jira', 'version'],
      ['jira', 'me'],
      ['jira', 'issue', 'list'],
      ['jira', 'issue', 'view'],
      ['jira', 'project', 'list'],
      ['jira', 'open'],
    ]);
    for (const rule of rules.filter((r) => r.args?.[0] === 'api' && r.args[1] !== 'graphql')) for (const flag of ['-X', '--method', '-f', '-F', '--field', '--raw-field', '--input']) assert.ok(rule.deny?.includes(flag), `${rule.program} ${flag}`);
    assert.ok(!rules.some((r) => r.args?.includes('token')), 'вызова `auth token` в правилах нет');
  });

  it('каналы ai-cyborg заменены командами: каждая объявлена, команды вида закрыты чужим плагинам, кроме возврата к строке списка', () => {
    assert.deepEqual(CHANNELS, { 'trackers:status': 'trackers.status' });
    for (const command of Object.values(CHANNELS)) assert.ok(manifest.commands?.[command], command);
    // Единственная команда, открытая плагинам, - возврат из сессии к строке списка: её зовёт `sessions` (кнопка «К #N в списке», FR-1031).
    const open = Object.entries(manifest.commands ?? {}).filter(([, spec]) => spec.callers === 'plugins').map(([name]) => name);
    assert.deepEqual(open, ['trackers.tasks.reveal', 'trackers.mrs.reveal']);
  });

  it('FR-1007: trackers.status - вход gh и glab, по хостам; без входа и без программ - состояния, а не падение', async () => {
    await using t = await rig({ tools: { gh: true, glab: { host: 'git.corp' } } });
    const status = await t.status();
    assert.deepEqual(status.github, { state: 'logged-in', user: 'fake-user' });
    assert.deepEqual(status.gitlab, { state: 'hosts', hosts: [{ host: 'git.corp', auth: { state: 'logged-in', user: 'fake-user' } }] });
    t.clean();
    await using out = await rig({ tools: { gh: false, glab: false } });
    const none = await out.status();
    assert.equal(none.github.state, 'error', 'подставной gh без входа выходит с кодом 1 (настоящий - 4: logged-out)');
    assert.deepEqual(none.gitlab, { state: 'hosts', hosts: [{ host: 'gitlab.example.com', auth: { state: 'logged-out' } }] });
    out.clean();
  });

  it('NFR-1003 / FR-1007: программы нет в PATH - состояние missing, а не падение', async () => {
    using files = scratch();
    await using t = await rig({ os: { env: { PATH: onlyTools(files.dir, ['git']), HOME: '/' } } });
    assert.deepEqual(await t.status(), { github: { state: 'missing' }, gitlab: { state: 'missing' } });
    t.clean();
  });

  it('FR-1019: проверка входа при старте - один раз, не дожидаясь панели, и только для источников, включённых хотя бы у одного проекта', async () => {
    using r = repo({ remote: 'git@github.com:acme/demo.git' });
    await using t = await rig({ saved: [{ id: 'p1', repos: [r.dir], trackers: { github: true, gitlab: false } }] });
    await until('проверка gh', () => t.box.log('gh').length > 0);
    await pause(300);
    assert.deepEqual(t.box.log('gh'), ['api --hostname github.com user --jq .login']);
    assert.deepEqual(t.box.log('glab'), [], 'GitLab ни у одного проекта не включён');
    t.clean();
    await using idle = await rig({ saved: [{ id: 'p1', repos: [r.dir] }] });
    await pause(300);
    assert.deepEqual([idle.box.log('gh'), idle.box.log('glab')], [[], []], 'источников нет - процессов нет');
  });

  it('FR-1002: remote репозитория читает `cyborg.git`, а не сам плагин: у trackers нет права process на git', () => {
    assert.ok(!(manifest.permissions?.process ?? []).some((r) => r.program === 'git'));
  });
});

describe('NFR-1001: токен трекера не проходит через Cyborg', () => {
  it('токен GitHub доходит до gh, токен GitLab до glab не идёт, ничего не попадает в журнал, config, state, журнал плагина; `auth token` не вызывается', async () => {
    const SECRET = 'ghp_SECRETSECRETSECRETSECRET0123456789';
    using files = scratch();
    using r = repo({ remote: 'git@github.com:acme/demo.git' });
    // gh и glab записывают своё окружение и аргументы, затем отвечают как подставные из fixtures.
    await using probe = await rig({ tools: { gh: true, glab: true } });
    const real = probe.box.bin;
    for (const tool of ['gh', 'glab']) files.file(`bin/${tool}`, `#!/bin/sh\nenv >> '${files.dir}/env-${tool}.log'\necho "$*" >> '${files.dir}/args.log'\nexec '${real}/${tool}' "$@"\n`, 0o755);
    await using t = await rig({
      tools: { gh: true, glab: true },
      env: { PATH: `${files.dir}/bin:${probe.box.env.PATH ?? ''}`, GH_TOKEN: SECRET, GITHUB_TOKEN: SECRET, GITLAB_TOKEN: SECRET, GLAB_TOKEN: SECRET },
      projects: [{ id: 'p1', repos: [r.dir], trackers: { github: true, gitlab: true } }],
    });
    await t.status();
    await t.run('projects.form', 'p1');
    await until('программы вызваны', () => files.read('args.log').includes('auth status'));
    const everything = JSON.stringify([t.kernel.journal, [...t.config.docs], [...t.state.docs], t.logs]);
    assert.ok(!everything.includes(SECRET));
    const [gh, glab] = [files.read('env-gh.log'), files.read('env-glab.log')];
    for (const env of [gh, glab]) assert.ok(env.includes('NO_COLOR=1') && env.includes('GH_PROMPT_DISABLED=1'));
    assert.deepEqual([...new Set(gh.match(/^\w*TOKEN\w*/gm))].toSorted(), ['GH_TOKEN', 'GITHUB_TOKEN'], 'gh получает только свои токены');
    // Адрес сервера у glab правилом не закреплён, а токен из переменной он отдал бы любому хосту.
    assert.ok(!glab.includes(SECRET) && !/TOKEN/.test(glab), 'glab берёт вход из своей настройки, переменные токенов ему не идут');
    assert.ok(!files.read('args.log').split('\n').some((l) => /(^| )auth token\b|--show-token/.test(l)));
    t.clean();
  });
});
