// Jira в свойствах проекта (FR-11001, FR-11012): поля `jira` и `jiraProjects` секции «Источники задач» и поле `jira` записи config. Перенос утверждений test/jira.test.ts ai-cyborg
// «состояние проектов: jira проходит, лишнее не переносится, неверное отклоняет всё» и «сохранение отклоняет неверный ключ проекта и ничего не пишет» на SourceSettings.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MAX_JIRA_PROJECTS } from '../jira-keys.ts';
import { jiraHint, OFF, parseJira, projectSettings, readByProject, SourceSettings, type SettingsStore, type StoredSettings } from '../settings.ts';

function memory(initial: Record<string, StoredSettings> = {}) {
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

const form = { github: false, gitlab: false };

describe('FR-11001 / FR-11012: Jira в записи проекта', () => {
  it('значения секции: jira проходит, ключи в верхнем регистре без повторов, лишнее (в том числе token) не переносится', async () => {
    const t = memory();
    await t.settings.save('p', { ...form, jira: true, jiraProjects: ['dex', 'SUP', 'DEX'], token: 'секрет' });
    assert.deepEqual(t.data(), { p: { github: false, gitlab: false, jira: { enabled: true, projects: ['DEX', 'SUP'] } } });
    assert.deepEqual(await t.settings.jiraOf('p'), { enabled: true, projects: ['DEX', 'SUP'] });
    assert.ok(!JSON.stringify(t.data()).includes('секрет'));
  });

  it('состояние проектов: jira проходит, лишнее не переносится, неверное отклоняет всё', async () => {
    const t = memory();
    await t.settings.save('p', { github: true, gitlab: false, jira: true, jiraProjects: ['DEX'], token: 'секрет' });
    assert.deepEqual(t.data().p?.jira, { enabled: true, projects: ['DEX'] });
    await t.settings.save('q', { github: true, gitlab: false });
    assert.equal('jira' in t.data().q!, false, 'нет поля - остаётся без него');
    await assert.rejects(t.settings.save('r', { github: true, gitlab: false, jira: true, jiraProjects: ['--raw'] }), /Jira: /, 'вместе с неверной Jira не пишутся и источники');
  });

  it('нет полей Jira - запись остаётся без неё, прежняя Jira не стирается формой без этих полей', async () => {
    const t = memory({ p: { github: true, gitlab: false } });
    await t.settings.save('p', { github: true, gitlab: false });
    assert.deepEqual(t.data(), { p: { github: true, gitlab: false } });
    const k = memory({ p: { github: true, gitlab: false, jira: { enabled: true, projects: ['DEX'] } } });
    await k.settings.save('p', { github: false, gitlab: true });
    assert.deepEqual(k.data().p?.jira, { enabled: true, projects: ['DEX'] });
  });

  it('неверный ключ проекта, не булево, больше предела - отказ, раздел не пишется, кэш входа не сбрасывается', async () => {
    const many = Array.from({ length: MAX_JIRA_PROJECTS + 1 }, (_, i) => `P${i}`);
    for (const bad of [{ jira: true, jiraProjects: ['a b'] }, { jira: true, jiraProjects: ['--raw'] }, { jira: 'yes', jiraProjects: [] }, { jira: true, jiraProjects: 'DEX' }, { jira: true, jiraProjects: [7] }, { jira: true, jiraProjects: many }]) {
      const t = memory();
      await assert.rejects(t.settings.save('p', { ...form, ...bad }), /Jira: /, JSON.stringify(bad));
      assert.deepEqual(t.events, [], JSON.stringify(bad));
    }
  });

  it('только Jira: запись хранится без источников и не сбрасывает вход gh и glab; выключенная пустая записи не оставляет', async () => {
    const t = memory();
    await t.settings.save('p', { ...form, jira: true, jiraProjects: [] });
    assert.deepEqual(t.data(), { p: { github: false, gitlab: false, jira: { enabled: true, projects: [] } } });
    assert.deepEqual(await t.settings.of('p'), OFF);
    assert.deepEqual(t.events, ['save'], 'вход gh и glab от Jira не зависит');
    await t.settings.save('p', { ...form, jira: false, jiraProjects: [] });
    assert.deepEqual(t.data(), {});
    await t.settings.save('p', { ...form, jira: false, jiraProjects: ['DEX'] });
    assert.deepEqual(t.data().p?.jira, { enabled: false, projects: ['DEX'] }, 'выбранные проекты сохраняются и при выключенной Jira, как в ai-cyborg');
  });

  it('parseJira: полей нет - undefined; признак берётся из прежней записи', () => {
    assert.equal(parseJira({ github: true, gitlab: false }), undefined);
    assert.deepEqual(parseJira({ jiraProjects: ['dex'] }, { enabled: true, projects: [] }), { enabled: true, projects: ['DEX'] });
    assert.deepEqual(parseJira({ jiraProjects: ['dex'] }), { enabled: false, projects: ['DEX'] });
  });

  it('чтение раздела config: негодная Jira отбрасывается, источники остаются; неверные ключи отбрасываются; выключенная пустая не читается', () => {
    const read = readByProject({
      a: { github: true, gitlab: false, jira: 'x' },
      b: { github: false, gitlab: false, jira: { enabled: true, projects: ['ok', '--raw', 7] } },
      c: { github: true, gitlab: false, jira: { enabled: false, projects: [] } },
      d: { jira: { enabled: true, projects: [] } },
    });
    assert.deepEqual(read, { a: { github: true, gitlab: false }, b: { github: false, gitlab: false, jira: { enabled: true, projects: ['OK'] } }, c: { github: true, gitlab: false } });
  });
});

describe('HA-1102: варианты поля «Проекты Jira»', () => {
  const trackers = async () => ({ github: { state: 'missing' }, gitlab: { state: 'missing' } }) as never;

  it('вход не принят - причина без запроса списка; отказ списка - его причина; чужое поле - пусто', async () => {
    const asked: string[] = [];
    let ready = false;
    const lists = {
      projects: async () => (asked.push('projects'), { problem: 'error' as const, error: 'jira не ответил вовремя' }),
      suggest: async () => (asked.push('suggest'), []),
    };
    const provider = projectSettings(memory().settings, trackers, 4000, async () => (ready ? { state: 'ready', login: 'me', version: '1' } : { state: 'auth', message: 'не вошёл' }), lists);
    assert.deepEqual(await provider.choices(null, 'jiraProjects', { repos: [] }), { options: [], error: 'не вошёл' });
    assert.deepEqual(asked, [], 'лишней попытки входа нет');
    ready = true;
    assert.deepEqual(await provider.choices(null, 'jiraProjects', { repos: [] }), { options: [], error: 'jira не ответил вовремя' });
    assert.deepEqual(await provider.choices(null, 'github', { repos: [] }), { options: [] });
  });

  it('HA-1101: подсказка поля называет пользователя и версию jira-cli', () => {
    assert.equal(jiraHint({ state: 'ready', login: 'me', version: '1.7.0' }), 'вход выполнен: me (jira-cli 1.7.0)');
    assert.equal(jiraHint({ state: 'ready', login: '', version: '' }), 'вход выполнен: jira-cli');
  });
});
