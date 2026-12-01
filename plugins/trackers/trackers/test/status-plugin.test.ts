// «Статус» в плагине на настоящем ядре (FR-11002, FR-11003, FR-11004, FR-11007, FR-11009, FR-11010, NFR-1001): кнопка и карточка читают одну выборку M-13 - M-15, а не свои вызовы gh, glab и jira.
// gh, glab, jira - подставные программы из `@cyborg-plugins/fixtures`; живые трекеры и сеть не используются. Окно и фреймы видов проверяет окно приложения (README, «Что не проверено»).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { checkPlugin } from '@cyborg-harness/core/plugin-check';
import { claudeHome } from '@cyborg-plugins/fixtures';
import { AGENT_DIR, PLUGIN_DIR as SESSIONS_DIR } from '../../../sessions/sessions/test/kit.ts';
import { STATUS_COMMANDS, type CardState } from '../status-activate.ts';
import { cardText, type MrSection } from '../status-card.ts';
import { PLUGIN_DIR, pause, repo, rig, until, type Rig } from './kit.ts';

const manifest = JSON.parse(readFileSync(path.join(PLUGIN_DIR, 'manifest.json'), 'utf8')) as {
  commands?: Record<string, { args?: string[]; callers?: string }>;
  ui?: { views?: Record<string, { module: string; area?: string }> };
};

const REMOTE = 'git@github.com:acme/demo.git';

/** Проект с GitHub и Jira (проект SMK); выбранный. */
async function setup(t: Rig, dir: string, gitlab = false): Promise<void> {
  await t.run('projects.save', {
    projects: [{ id: 'p1', name: 'Smoke', description: '', repos: [dir] }],
    lastProjectId: 'p1',
    settings: { p1: { trackers: { github: true, gitlab, jira: true, jiraProjects: ['SMK'] } } },
  });
}

const card = (t: Rig): Promise<CardState> => t.own(STATUS_COMMANDS.card) as Promise<CardState>;
/** Ждёт, пока выборка проекта придёт и загрузка кончится. */
const loaded = (t: Rig): Promise<CardState> => until('карточка загружена', async () => {
  const s = await card(t);
  return !s.card.loading && !s.card.pending && s.card.sections.length > 0 ? s : null;
});
const programs = (t: Rig): { gh: number; glab: number; jira: number; all: number } => {
  const [gh, glab, jira] = [t.box.log('gh').length, t.box.log('glab').length, t.box.log('jira').length];
  return { gh, glab, jira, all: gh + glab + jira };
};

describe('Статус: права, команды и виды', () => {
  it('проверка состава ядром; команды и виды объявлены, команды закрыты чужим плагинам, карточка - окно, кнопка - панель инструментов', async () => {
    const report = await checkPlugin(PLUGIN_DIR, { ignore: ['dist'], declarationPackages: ['@cyborg-plugins/contracts'] });
    assert.deepEqual(report.problems, []);
    for (const command of Object.values(STATUS_COMMANDS)) {
      assert.ok(manifest.commands?.[command], command);
      assert.notEqual(manifest.commands?.[command]?.callers, 'plugins', `${command} открыта плагинам`);
    }
    assert.deepEqual([manifest.ui?.views?.status?.area, manifest.ui?.views?.['status-card']?.area], ['toolbar', 'modal']);
  });

  it('FR-11010: у «Статуса» своих прав нет - ни одной новой программы сверх выборок M-13 - M-15', () => {
    const rules = (JSON.parse(readFileSync(path.join(PLUGIN_DIR, 'manifest.json'), 'utf8')) as { permissions: { process: { program: string }[] } }).permissions.process;
    assert.deepEqual([...new Set(rules.map((r) => r.program))].sort(), ['gh', 'glab', 'jira']);
  });
});

describe('Статус: данные на подставных gh и jira (эталон S8, критерии «худшее состояние» и «один результат на все выборки»)', () => {
  it('FR-11002, FR-11003, FR-11004, FR-11007: карточка после выбора проекта: Jira, мои MR и MR на ревью; индикатор по худшему состоянию', async () => {
    using r = repo({ remote: REMOTE });
    await using t = await rig({ tools: { gh: { items: 4 }, glab: false } });
    await setup(t, r.dir);
    const s = await loaded(t);
    assert.equal(s.indicator.visible, true);
    assert.equal(s.card.project, 'Smoke');
    const titles = s.card.sections.map((x) => x.title);
    assert.deepEqual(titles, ['Jira · на мне: 1', 'Мои MR/PR: 2', 'Ждут моего ревью: 2']);
    const text = cardText(s.card);
    assert.match(text, /SMK-1 Задача из Jira In Progress/);
    // Свои PR у подставного gh - нечётные, на ревью - чётные: ждут ревью двое, значит уровень не ниже «что-то ждёт вас».
    assert.ok(['attention', 'bad'].includes(s.indicator.level), s.indicator.level);
    assert.ok(s.indicator.count >= 2);
    t.clean();
  });

  it('без вида «Статус» трекеры не опрашивает: проект выбран, а вызовов gh и jira нет; первый запрос состояния начинает сбор', async () => {
    using r = repo({ remote: REMOTE });
    await using t = await rig({ tools: { gh: { items: 4 }, glab: false } });
    await setup(t, r.dir);
    await pause(500);
    // Проверка входа при старте (M-13) идёт всегда; выборок - списка Jira и списков PR - нет.
    const fetched = (): { jira: string[]; gh: string[] } => ({ jira: t.box.log('jira').filter((l) => l.startsWith('issue')), gh: t.box.log('gh').filter((l) => /pulls|search/.test(l)) });
    assert.deepEqual(fetched(), { jira: [], gh: [] });
    await loaded(t);
    assert.ok(fetched().jira.length > 0 && fetched().gh.length > 0, JSON.stringify(fetched()));
  });

  it('один результат на все выборки: чтения индикатора и карточки, открытие карточки не вызывают gh, glab и jira повторно', async () => {
    using r = repo({ remote: REMOTE });
    await using t = await rig({ tools: { gh: { items: 4 }, glab: false } });
    await setup(t, r.dir);
    await loaded(t);
    const before = programs(t);
    assert.ok(before.gh > 0 && before.jira > 0, 'выборки шли');
    for (let i = 0; i < 6; i++) await card(t);
    await t.own(STATUS_COMMANDS.open);
    await t.own(STATUS_COMMANDS.open);
    await pause(400); // повторная выборка, будь она, успела бы дойти до программ
    assert.deepEqual(programs(t), before);
    t.clean();
  });

  it('«Обновить» перепроверяет вход: те же выборки идут заново один раз, `glab auth status` повторяется', async () => {
    using r = repo({ remote: REMOTE });
    await using t = await rig({ tools: { gh: { items: 4 }, glab: true } });
    await setup(t, r.dir, true);
    await loaded(t);
    const before = programs(t);
    await t.own(STATUS_COMMANDS.reload);
    const after = programs(t);
    assert.ok(after.gh > before.gh && after.jira > before.jira, JSON.stringify({ before, after }));
    assert.ok(t.box.log('glab').filter((l) => l.startsWith('auth status')).length >= 2, t.box.log('glab').join('\n'));
    // Один «Обновить» - одна выборка Jira (список и ключи «в работе»): не больше двух вызовов issue list.
    assert.ok(after.jira - before.jira <= 2, `jira: ${before.jira} -> ${after.jira}`);
  });

  it('FR-11006: детали задачи - только по ключу из списка; чужой ключ до jira не доходит', async () => {
    using r = repo({ remote: REMOTE });
    await using t = await rig({ tools: { gh: { items: 2 }, glab: false } });
    await setup(t, r.dir);
    await loaded(t);
    const ok = (await t.own(STATUS_COMMANDS.details, 'SMK-1')) as { view?: { description: string; facts: string[] } };
    assert.equal(ok.view?.description, 'Описание из Jira');
    const log = t.box.log('jira').length;
    for (const key of ['OTHER-1', '--raw', 'SMK-1; ls']) assert.ok('error' in ((await t.own(STATUS_COMMANDS.details, key)) as object), key);
    assert.equal(t.box.log('jira').length, log, 'jira для чужих ключей не вызывалась');
  });

  it('FR-11009, FR-11010: команда запуска отклоняет ключи не из списка и неизвестные намерения; без сессий плагина сессию открыть нечем и это сообщается', async () => {
    using r = repo({ remote: REMOTE });
    await using t = await rig({ tools: { gh: { items: 2 }, glab: false } });
    await setup(t, r.dir);
    await loaded(t);
    await assert.rejects(t.own(STATUS_COMMANDS.start, 'mr', 'github:github.com/x/y!1', 'ci'), /нет в последнем списке/);
    await assert.rejects(t.own(STATUS_COMMANDS.start, 'jira', 'OTHER-1'), /нет в последнем списке/);
    await assert.rejects(t.own(STATUS_COMMANDS.start, 'jira', 'SMK-1'), /sessions|Сессий нет/, 'поставщика cyborg.sessions в этом стенде нет');
  });

  it('NFR-1001: секрет окружения не попадает в журнал, config, state и журнал плагина', async () => {
    const SECRET = 'ghp_SECRETSECRETSECRETSECRET0123456789';
    using r = repo({ remote: REMOTE });
    await using t = await rig({ tools: { gh: { items: 2 }, glab: false }, env: { GH_TOKEN: SECRET, JIRA_API_TOKEN: SECRET } });
    await setup(t, r.dir);
    const s = await loaded(t);
    const everything = JSON.stringify([t.kernel.journal, [...t.config.docs], [...t.state.docs], t.logs, t.box.log('gh'), t.box.log('jira'), s]);
    assert.ok(!everything.includes(SECRET));
    t.clean();
  });
});

describe('Статус: сессии из карточки на настоящих sessions и подставном claude (FR-11008, FR-11009)', () => {
  it('«Разобрать пайплайн» и «Начать» открывают сессии с первым сообщением из ссылки и ключа; после этого у записей одна кнопка «К сессии», повторное действие новую сессию не открывает', async () => {
    using r = repo({ remote: REMOTE });
    using home = claudeHome();
    await using t = await rig({
      tools: { gh: { items: 4 }, glab: false },
      extra: [AGENT_DIR, SESSIONS_DIR],
      os: { home: home.dir, dataDir: mkdtempSync(path.join(tmpdir(), 'cyborg-status-data-')) },
    });
    await t.kernel.waitForJournal({ kind: 'activated', pluginId: 'sessions' });
    await setup(t, r.dir);
    const s = await loaded(t);
    const mine = s.card.sections.find((x): x is MrSection => x.kind === 'mrs' && x.id === 'mine');
    const row = mine?.rows[0];
    assert.ok(row);
    const prompts = (): string[] => t.kernel.pty.procs.map((p) => p.args.join(' '));

    await t.own(STATUS_COMMANDS.start, 'mr', row.key, 'ci');
    assert.equal(t.kernel.pty.procs.length, 1);
    assert.match(prompts()[0] ?? '', new RegExp(`Пайплайн MR ${row.ref.kind === 'github' ? 'https://github.com/acme/demo/pull/' : ''}${row.ref.number} упал`));
    await t.own(STATUS_COMMANDS.start, 'jira', 'SMK-1');
    assert.equal(t.kernel.pty.procs.length, 2);
    assert.match(prompts()[1] ?? '', /Задача Jira SMK-1: прочитай её \(jira issue view SMK-1 --comments 5\)/);

    const after = await card(t);
    const doneRow = (after.card.sections.find((x): x is MrSection => x.kind === 'mrs' && x.id === 'mine') as MrSection).rows.find((x) => x.key === row.key);
    assert.deepEqual(doneRow?.actions.map((a) => a.label), ['К сессии']);
    assert.match(cardText(after.card), /SMK-1 .* К сессии/);

    await t.own(STATUS_COMMANDS.start, 'mr', row.key, 'ci');
    await t.own(STATUS_COMMANDS.start, 'jira', 'SMK-1');
    assert.equal(t.kernel.pty.procs.length, 2, 'повторное действие возвращает к открытой сессии');
    t.clean();
  });
});
