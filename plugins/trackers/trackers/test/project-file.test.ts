// Источники и Jira в файле проекта `.cyborg/project.json` (T-20): настоящие `trackers`, `projects` и `git`. Сам файл и правила записи - у `projects`
// (plugins/code/projects/test/project-config.test.ts); здесь - что значения файла перекрывают запись воркспейса и уходят в него из формы свойств.

import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileFields, readTrackers } from '../settings.ts';
import { repo, rig, type Rig } from './kit.ts';

const fileOf = (dir: string): string => path.join(dir, '.cyborg', 'project.json');
const read = (dir: string): Record<string, unknown> => JSON.parse(readFileSync(fileOf(dir), 'utf8')) as Record<string, unknown>;
const formValues = async (t: Rig, id: string): Promise<unknown> => {
  const form = (await t.run('projects.form', id)) as { sections: { provider: string; values: unknown }[] };
  return form.sections.find((s) => s.provider === 'trackers')?.values;
};

describe('источники задач в файле проекта', () => {
  it('значения секции в ключах файла: выключенная пустая Jira ключ убирает, без полей Jira его не трогает, негодное не пишется', () => {
    assert.deepEqual(fileFields({ github: true, gitlab: false, jira: true, jiraProjects: ['dex'] }), { trackers: { github: true, gitlab: false }, jira: { enabled: true, projects: ['DEX'] } });
    assert.deepEqual(fileFields({ github: false, gitlab: false, jira: false, jiraProjects: [] }), { trackers: { github: false, gitlab: false }, jira: null });
    assert.deepEqual(fileFields({ github: false, gitlab: true }), { trackers: { github: false, gitlab: true } });
    assert.deepEqual(fileFields({ github: 'да', gitlab: true }), {});
    assert.deepEqual(readTrackers({ github: true, gitlab: 'да' }), { github: true, gitlab: false });
    assert.equal(readTrackers([true]), null);
  });

  it('форма свойств пишет источники в файл проекта, а правка файла (git pull) перекрывает запись воркспейса', async () => {
    using r = repo();
    await using t = await rig({ projects: [{ id: 'p1', repos: [r.dir], trackers: { github: true, gitlab: false } }] });
    assert.deepEqual(read(r.dir).trackers, { github: true, gitlab: false });

    writeFileSync(fileOf(r.dir), JSON.stringify({ version: 1, name: 'Команда', trackers: { github: false, gitlab: true }, jira: { enabled: true, projects: ['ab'] } }));
    assert.deepEqual(await formValues(t, 'p1'), { github: false, gitlab: true, jira: true, jiraProjects: ['AB'] });
    const sources = (await t.own('trackers.sources', 'p1')) as { enabled: unknown };
    assert.deepEqual(sources.enabled, { github: false, gitlab: true });
    t.clean();
  });

  it('проект без репозитория и негодный раздел файла берут запись воркспейса; файл при выборе проекта не создаётся', async () => {
    using r = repo();
    using other = repo();
    await using t = await rig({ projects: [{ id: 'p1', repos: [r.dir], trackers: { github: true, gitlab: false } }, { id: 'p2', repos: [], trackers: { github: false, gitlab: true } }] });
    writeFileSync(fileOf(r.dir), JSON.stringify({ version: 1, trackers: 'негодно' }));
    assert.deepEqual(await formValues(t, 'p1'), { github: true, gitlab: false, jira: false, jiraProjects: [] });
    assert.deepEqual(await formValues(t, 'p2'), { github: false, gitlab: true, jira: false, jiraProjects: [] });
    await t.run('projects.select', 'p2');
    assert.equal(existsSync(path.join(other.dir, '.cyborg')), false);
    assert.equal(readFileSync(fileOf(r.dir), 'utf8'), JSON.stringify({ version: 1, trackers: 'негодно' }));
    t.clean();
  });
});
