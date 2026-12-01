// Шесть каналов `jira:*` как команды: проверка аргументов (как в main.ts ai-cyborg), ветки для подсказок только у репозиториев проектов, открытие адреса, отказ открытия. Сервис - на подставном раннере.
// Ключи критериев: FR-11005, FR-11006, FR-11011, FR-11012.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { JiraCliResult } from '../jira-cli.ts';
import { jiraCommands, JIRA_CHANNELS, registerJira } from '../jira-commands.ts';
import { JiraService } from '../jira-service.ts';

const ok = (stdout: string): JiraCliResult => ({ code: 0, stdout, stderr: '', missing: false });
const listed = (key: string) => ({ key, fields: { summary: `Задача ${key}`, status: { name: 'To Do' }, issueType: { name: 'Bug' }, updated: '2026-10-25T12:30:00.000+0300' } });

function kit(opts: { open?: (url: string) => Promise<void> } = {}) {
  const calls: string[][] = [];
  const opened: string[] = [];
  const read: string[] = [];
  const service = new JiraService({
    run: async (_cmd, args) => {
      calls.push([...args]);
      if (args[0] === 'issue' && args[1] === 'list') return ok(args.includes('--plain') ? 'DEX-1\n' : JSON.stringify([listed('DEX-1')]));
      if (args[0] === 'open') return ok('https://jira.example/browse/DEX-1\n');
      if (args[0] === 'project') return ok('KEY\tNAME\nDEX\tDex\nSUP\tSupport\n');
      return ok('');
    },
    settings: (id) => (id === 'p1' ? { enabled: true, projects: ['DEX'] } : undefined),
  });
  const commands = jiraCommands({
    service,
    projectRepos: async () => ['/w/a', '/w/b'],
    branches: async (repo) => {
      read.push(repo);
      return { local: ['main', 'feature/dex-12-csv'], remote: ['fix/SUP-7'] };
    },
    openExternal: opts.open ?? (async (url) => void opened.push(url)),
  });
  return { commands, service, calls, opened, read };
}

describe('Jira: команды вместо каналов', () => {
  it('FR-11005: шесть каналов ai-cyborg - шесть команд плагина', () => {
    assert.deepEqual(Object.keys(JIRA_CHANNELS), ['jira:status', 'jira:list', 'jira:projects', 'jira:suggest', 'jira:details', 'jira:open']);
    assert.deepEqual(Object.values(JIRA_CHANNELS).sort(), Object.keys(kit().commands).sort());
  });

  it('FR-11011: неверные аргументы - исключение до запуска jira', async () => {
    const { commands, calls } = kit();
    assert.throws(() => commands['jira.list'](7, false), /jira:list/);
    assert.throws(() => commands['jira.list']('p1', 'yes'), /jira:list/);
    assert.throws(() => commands['jira.projects']('yes'), /jira:projects/);
    await assert.rejects(commands['jira.suggest']('/w/a'), /jira:suggest/);
    assert.throws(() => commands['jira.details'](7, 'DEX-1'), /jira:details/);
    await assert.rejects(commands['jira.open'](7, 'DEX-1'), /jira:open/);
    assert.equal(calls.length, 0);
  });

  it('FR-11005, FR-11006: список, детали и открытие по задаче последнего списка', async () => {
    const { commands, opened } = kit();
    const list = await commands['jira.list']('p1', false);
    assert.deepEqual(list.issues.map((i) => i.key), ['DEX-1']);
    assert.deepEqual(await commands['jira.open']('p1', 'DEX-1'), {});
    assert.deepEqual(opened, ['https://jira.example/browse/DEX-1']);
    assert.deepEqual(await commands['jira.open']('p1', 'OTHER-1'), { error: 'Задачи нет в списке проекта: обновите список' });
    assert.deepEqual(opened.length, 1, 'чужая задача браузер не открывает');
  });

  it('FR-11006: браузер не открылся - причина в ответе, а не исключение', async () => {
    const { commands } = kit({ open: async () => Promise.reject(new Error('нет браузера')) });
    await commands['jira.list']('p1', false);
    assert.deepEqual(await commands['jira.open']('p1', 'DEX-1'), { error: 'нет браузера' });
  });

  it('FR-11012: подсказки - ветки читаются только у репозиториев проектов', async () => {
    const { commands, read } = kit();
    assert.deepEqual(await commands['jira.suggest'](['/w/a', '/etc', 7]), [
      { key: 'DEX', count: 1 },
      { key: 'SUP', count: 1 },
    ]);
    assert.deepEqual(read, ['/w/a']);
  });

  it('registerJira вешает все шесть команд и отдаёт снятие каждой', () => {
    const names: string[] = [];
    const disposed: string[] = [];
    registerJira((name) => {
      names.push(name);
      return { dispose: () => void disposed.push(name) };
    }, { service: kit().service, projectRepos: async () => [], branches: async () => ({ local: [], remote: [] }), openExternal: async () => undefined }).forEach((d) => d.dispose());
    assert.deepEqual(names.sort(), Object.values(JIRA_CHANNELS).sort());
    assert.deepEqual(disposed.sort(), names.sort());
  });
});
