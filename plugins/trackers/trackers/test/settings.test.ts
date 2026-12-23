// Секция «Источники задач» формы свойств проекта (FR-1009, FR-1010) и сброс кэша входа при смене источников (FR-1019).
// Перенос saveProjectsState / validateProjectsState из test/trackers.test.ts ai-cyborg: файл проектов и ProjectStore теперь у `projects`, источники - раздел config `settings.trackers.byProject`
// у `trackers`; утверждения о том, когда кэш входа сбрасывается и какие значения годны, прежние.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { TrackerSettings } from '../refs.ts';
import { OFF, SourceSettings, authLines, readByProject, type SettingsStore } from '../settings.ts';
import { repo, rig, until, type Rig } from './kit.ts';

/** Раздел config слоя воркспейса: в файле воркспейса он лежит под `settings.trackers` (так же, как `settings.projects` у `projects`). */
const byProject = (t: Rig): Record<string, unknown> => ((t.config.docs.get('workspace')?.trackers ?? {}) as { byProject?: Record<string, unknown> }).byProject ?? {};

const gh: TrackerSettings = { github: true, gitlab: false };
const off = OFF;

function memory(initial: Record<string, TrackerSettings> = {}) {
  const events: string[] = [];
  let data = { ...initial };
  const store: SettingsStore = {
    read: () => ({ ...data }),
    write: async (next) => {
      data = { ...next };
      events.push('save');
    },
  };
  const settings = new SourceSettings(store, () => void events.push('reset'));
  return { settings, events, data: () => data };
}

describe('FR-1019 / FR-1010: SourceSettings.save (прежний saveProjectsState)', () => {
  it('источники одного проекта изменились - сохранение и сброс кэша входа', async () => {
    const t = memory({ p1: gh });
    await t.settings.save('p1', { github: false, gitlab: true });
    assert.deepEqual(t.events, ['save', 'reset']);
    assert.deepEqual(t.data(), { p1: { github: false, gitlab: true } });
  });
  it('те же источники (смена имени, выбранного проекта и прочее) - кэш входа не сбрасывается', async () => {
    const t = memory({ p0: gh });
    await t.settings.save('p0', { ...gh });
    assert.deepEqual(t.events, ['save']);
  });
  it('новый проект: с выключенными источниками кэш не сбрасывается, с включённым - сбрасывается; удаление включённого - сбрасывается', async () => {
    const a = memory({ p0: gh });
    await a.settings.save('p1', { ...off });
    assert.deepEqual(a.events, ['save']);
    const b = memory({ p0: gh });
    await b.settings.save('p1', { ...gh });
    assert.deepEqual(b.events, ['save', 'reset']);
    const c = memory({ p0: gh, p1: gh });
    await c.settings.forget('p1');
    assert.deepEqual(c.events, ['save', 'reset']);
    const d = memory({});
    await d.settings.forget('p1');
    assert.deepEqual(d.events, [], 'проекта без источников в разделе нет: писать нечего');
  });
  it('поле источников не из двух boolean - ошибка, раздел не пишется, кэш не сбрасывается', async () => {
    for (const bad of [{ github: 'true', gitlab: false }, { github: true }, {}, { github: 1, gitlab: 0 }]) {
      const t = memory();
      await assert.rejects(t.settings.save('p0', bad), /«GitHub» и «GitLab» - да или нет/);
      assert.deepEqual(t.events, []);
    }
  });
  it('лишние ключи поля источников в раздел не попадают', async () => {
    const t = memory();
    await t.settings.save('p0', { github: true, gitlab: false, token: 'x' });
    assert.deepEqual(t.data(), { p0: gh });
  });
  it('выключенные оба источника не оставляют записи в разделе', async () => {
    const t = memory({ p0: gh });
    await t.settings.save('p0', { ...off });
    assert.deepEqual(t.data(), {});
  });
});

describe('запись раздела byProject (прежние TrackerSettingsStore и ProjectStore)', () => {
  /** Действующие источники проекта p1 при таком содержимом раздела: раздел читается тем же разбором, что у плагина. */
  const stored = (raw: unknown) => new SourceSettings({ read: () => readByProject(raw), write: async () => {} }, () => {}).of('p1');

  it('первый запуск и битый файл - обе галочки выключены', async () => {
    assert.deepEqual(await stored(undefined), { github: false, gitlab: false });
    assert.deepEqual(await stored('{oops'), { github: false, gitlab: false });
  });
  it('нестрогие значения в файле не включают источник', async () => {
    assert.deepEqual(await stored({ p1: { github: 'true', gitlab: 1 } }), { github: false, gitlab: false });
  });
  it('состояние переживает «перезапуск» с флагами источников у каждого проекта', async () => {
    using r = repo();
    const projects = [{ id: '1', repos: [r.dir], trackers: { github: true, gitlab: false } }, { id: '2', repos: [r.dir], trackers: { github: false, gitlab: true } }];
    await using first = await rig({ projects });
    assert.deepEqual(byProject(first), { '1': projects[0]?.trackers, '2': projects[1]?.trackers });
    await using second = await rig({ saved: projects });
    const flags: unknown[] = [];
    for (const id of ['1', '2']) {
      const form = (await second.run('projects.form', id)) as { sections: { provider: string; values: { github: boolean; gitlab: boolean } }[] };
      const values = form.sections.find((s) => s.provider === 'trackers')?.values;
      flags.push({ github: values?.github, gitlab: values?.gitlab });
    }
    assert.deepEqual(flags, projects.map((p) => p.trackers));
  });
});

describe('FR-1009: строки состояния входа в секции', () => {
  const status = (over: Record<string, unknown>) => ({ github: { state: 'logged-out' }, gitlab: { state: 'logged-out' }, ...over }) as never;
  it('GitHub: одна строка; вход, команда входа, отсутствие gh, сбой проверки', () => {
    assert.deepEqual(authLines('github', true, status({ github: { state: 'logged-in', user: 'me' } })), ['включён · вход выполнен: me']);
    assert.deepEqual(authLines('github', null, status({ github: { state: 'logged-in', user: 'me' } })), ['вход выполнен: me']);
    assert.match(authLines('github', false, status({}))[0] ?? '', /^выключен/);
    assert.match(authLines('github', true, status({}))[0] ?? '', /gh auth login/);
    assert.match(authLines('github', true, status({ github: { state: 'missing' } }))[0] ?? '', /gh не установлен/);
    assert.ok(!/auth login/.test(authLines('github', true, status({ github: { state: 'missing' } }))[0] ?? ''));
    assert.match(authLines('github', true, status({ github: { state: 'error', message: 'нет сети' } }))[0] ?? '', /Проверка не удалась: нет сети/);
    assert.ok(!/auth login/.test(authLines('github', true, status({ github: { state: 'error', message: 'нет сети' } }))[0] ?? ''));
  });
  it('GitLab: строка на хост, хосты без входа - шум; если входа нет нигде - одна строка с командой', () => {
    assert.match(authLines('gitlab', true, status({}))[0] ?? '', /glab auth login$/);
    const hosts = authLines('gitlab', true, status({ gitlab: { state: 'hosts', hosts: [{ host: 'gitlab.com', auth: { state: 'logged-out' } }, { host: 'h2', auth: { state: 'logged-in', user: 'u' } }] } }));
    assert.deepEqual(hosts, ['h2: включён · вход выполнен: u']);
    const none = authLines('gitlab', true, status({ gitlab: { state: 'hosts', hosts: [{ host: 'gitlab.com', auth: { state: 'logged-out' } }] } }));
    assert.equal(none.length, 1);
    assert.match(none[0] ?? '', /glab auth login$/);
  });
});

describe('секция проекта на настоящих projects и trackers', () => {
  it('FR-1009: форма свойств проекта получает секцию «Источники задач» с полями GitHub и GitLab и состоянием входа, значения по умолчанию выключены', async () => {
    using r = repo();
    await using t = await rig({ projects: [{ id: 'p1', repos: [r.dir] }] });
    const form = (await t.run('projects.form', 'p1')) as { sections: { provider: string; section: { id: string; title: string; fields: { id: string; kind: string; label: string; hint?: string }[] }; values: unknown }[] };
    const mine = form.sections.find((s) => s.provider === 'trackers');
    assert.ok(mine);
    assert.equal(mine.section.id, 'trackers');
    assert.equal(mine.section.title, 'Источники задач');
    assert.deepEqual(mine.section.fields.map((f) => [f.id, f.kind, f.label]), [['github', 'boolean', 'GitHub (gh)'], ['gitlab', 'boolean', 'GitLab (glab)'], ['jira', 'boolean', 'Jira (jira-cli)'], ['jiraProjects', 'list', 'Проекты Jira']]);
    assert.match(mine.section.fields[2]?.hint ?? '', /вход выполнен: smoke@example\.com/, 'Jira: вход проверяется jira me (подставной jira)');
    assert.match(mine.section.fields[0]?.hint ?? '', /вход выполнен: fake-user/);
    assert.match(mine.section.fields[1]?.hint ?? '', /gitlab\.example\.com: вход выполнен: fake-user/);
    assert.deepEqual(mine.values, { github: false, gitlab: false, jira: false, jiraProjects: [] });
    const fresh = (await t.run('projects.form')) as typeof form;
    assert.deepEqual(fresh.sections.find((s) => s.provider === 'trackers')?.values, { github: false, gitlab: false, jira: false, jiraProjects: [] });
    t.clean();
  });

  it('FR-1009: вход проверяется заново при каждом открытии формы; при выходе из gh подсказка называет команду входа; нет gh - «не установлен»', async () => {
    using r = repo();
    await using t = await rig({ projects: [{ id: 'p1', repos: [r.dir] }], tools: { gh: false, glab: false } });
    const open = async () => ((await t.run('projects.form', 'p1')) as { sections: { provider: string; section: { fields: { hint?: string }[] } }[] }).sections.find((s) => s.provider === 'trackers')?.section.fields;
    const first = await open();
    assert.match(first?.[0]?.hint ?? '', /^Проверка не удалась|gh не установлен|gh auth login/);
    assert.match(first?.[0]?.hint ?? '', /Проверка не удалась: You are not logged in/, 'подставной gh без входа выходит с кодом 1 (настоящий - 4: тогда подсказка называет gh auth login)');
    assert.match(first?.[1]?.hint ?? '', /glab auth login/);
    const before = t.box.log('gh').length;
    await open();
    assert.ok(t.box.log('gh').length > before, 'каждое открытие проверяет вход заново');
  });

  it('FR-1010: флаги, отправленные формой, проверяются и ложатся в config `settings.trackers.byProject`; выключенные источники записи не оставляют', async () => {
    using r = repo();
    await using t = await rig({ projects: [{ id: 'p1', repos: [r.dir], trackers: { github: true, gitlab: false } }, { id: 'p2', repos: [], trackers: off }] });
    assert.deepEqual(byProject(t), { p1: { github: true, gitlab: false } });
    const form = (await t.run('projects.form', 'p1')) as { sections: { provider: string; values: unknown }[] };
    assert.deepEqual(form.sections.find((s) => s.provider === 'trackers')?.values, { github: true, gitlab: false, jira: false, jiraProjects: [] });
    await assert.rejects(t.save([{ id: 'p1', repos: [r.dir], trackers: { github: 'yes', gitlab: false } as unknown as TrackerSettings }]), /Источники задач: .*да или нет/);
    assert.deepEqual(byProject(t), { p1: { github: true, gitlab: false } }, 'отказ проверки ничего не записал');
    t.clean();
  });

  it('удалённый проект уносит свои источники из раздела', async () => {
    using r = repo();
    await using t = await rig({ projects: [{ id: 'p1', repos: [r.dir], trackers: gh }, { id: 'p2', repos: [r.dir], trackers: gh }] });
    await t.save([{ id: 'p1', repos: [r.dir], trackers: gh }]);
    await until('источники p2 убраны', () => !('p2' in byProject(t)));
    t.clean();
  });
});
