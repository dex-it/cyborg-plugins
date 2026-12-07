// Сквозная проверка на настоящих `projects`, `sessions` и `agent-claude-code`: вкладки открывает паспорт, агент (подставной claude) говорит с сервером MCP
// сессий по HTTP. Паспортные инструменты видит только своя вкладка, повторное «Исправить» переходит на живую, дерево сессии идёт за её рабочим каталогом.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { memoryStore, startKernel } from '@cyborg-harness/testing';
import { claudeHome, toolbox } from '@cyborg-plugins/fixtures';
import { mcpOf } from '../../../sessions/sessions/test/mcp-kit.ts';
import { DOC, HOME, PROJECTS } from './kit.ts';

const PLUGINS = path.resolve(HOME, '..', '..');
const SESSIONS = path.join(PLUGINS, 'sessions', 'sessions');
const AGENT = path.join(PLUGINS, 'agents', 'agent-claude-code');

async function app(options: { noClaude?: boolean } = {}) {
  const box = toolbox();
  const claude = claudeHome();
  const dataDir = await mkdtemp(path.join(tmpdir(), 'cyborg-passport-data-'));
  await mkdir(path.join(claude.dir, 'work', 'repo', 'docs'), { recursive: true });
  const repo = await realpath(path.join(claude.dir, 'work', 'repo'));
  await writeFile(path.join(repo, 'docs', 'a.md'), 'one\ntwo\n');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  execFileSync('git', ['-C', repo, 'add', '.']);
  execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init']);
  const config = memoryStore({ user: { projects: { $version: 1, items: [{ id: 'p', name: 'P', description: '', repos: [repo] }] } } });
  const kernel = await startKernel({
    plugins: [PROJECTS, AGENT, SESSIONS, HOME],
    config: config.store,
    state: memoryStore().store,
    os: {
      home: claude.dir,
      dataDir,
      env: { PATH: options.noClaude ? '/usr/bin:/bin' : (box.env.PATH ?? ''), HOME: claude.dir, SHELL: options.noClaude ? '/bin/sh' : path.join(box.bin, 'shell') },
    },
  });
  for (const id of ['projects', 'sessions', 'project-passport']) await kernel.waitForJournal({ kind: 'activated', pluginId: id });
  const last = () => {
    const proc = kernel.pty.procs.at(-1);
    assert.ok(proc, 'процесс не запущен');
    return proc;
  };
  return {
    kernel,
    repo,
    last,
    run: (command: string, ...args: unknown[]) => kernel.run(command, ...args),
    [Symbol.asyncDispose]: async () => {
      await kernel[Symbol.asyncDispose]();
      box[Symbol.dispose]();
      claude[Symbol.dispose]();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

const PASSPORT = ['report_passport', 'list_passport_items', 'close_passport_item'];
const passportTools = async (mcp: Awaited<ReturnType<typeof mcpOf>>) => (await mcp.tools()).map((t) => t.name as string).filter((n) => PASSPORT.includes(n));

async function until(what: string, cond: () => Promise<boolean>): Promise<void> {
  const end = Date.now() + 8000;
  while (!(await cond())) {
    if (Date.now() > end) assert.fail(`не дождались: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('паспорт на настоящих sessions и agent-claude-code', () => {
  it('проба и настройка: инструменты только своим вкладкам, итог пишется, повторное «Исправить» переходит на живую вкладку', async () => {
    await using a = await app();
    await mkdir(path.join(a.repo, '.cyborg', 'passport'), { recursive: true });
    await writeFile(path.join(a.repo, '.cyborg', 'passport', 'why.md'), DOC);

    const probeId = (await a.run('project-passport.probe', 'p')) as string;
    const probeProc = a.last();
    assert.ok(probeProc.args.some((arg) => arg.includes('Проба паспорта проекта')), 'поручение идёт начальным промптом');
    const probe = await mcpOf(probeProc);
    assert.deepEqual(await passportTools(probe), ['report_passport']);

    const own = (await a.run('sessions.create', { cwd: a.repo, addDirs: [] })) as { sessionId: string };
    assert.ok(own.sessionId !== probeId);
    const stranger = await mcpOf(a.last());
    assert.deepEqual(await passportTools(stranger), [], 'вкладка человека паспортных инструментов не видит');
    const refused = await stranger.rpc('tools/call', { name: 'report_passport', arguments: {} });
    assert.match(refused.error.message, /Unknown tool/);

    const ids = ['why', 'behavior', 'done', 'domain', 'architecture', 'code-principles', 'decisions', 'autonomy', 'delivery', 'environment', 'escalation', 'upkeep'];
    const answer = await probe.tool('report_passport', { capabilities: ids.map((id) => ({ id, outcome: 'unknown' })) });
    assert.equal(answer.isError, false, answer.text);
    assert.match(answer.text, /не знает 12/);
    assert.deepEqual(await passportTools(probe), [], 'итог сдан: инструмента больше нет');

    const fixId = (await a.run('project-passport.fix', 'p', 'why', a.repo)) as string;
    const fixProc = a.last();
    assert.ok(fixProc.args.some((arg) => arg.includes('Настройка паспорта проекта')));
    const fix = await mcpOf(fixProc);
    assert.deepEqual(await passportTools(fix), ['list_passport_items', 'close_passport_item']);
    assert.deepEqual(await passportTools(stranger), []);

    const started = a.kernel.pty.procs.length;
    assert.equal(await a.run('project-passport.fix', 'p', 'done', a.repo), fixId);
    assert.equal(a.kernel.pty.procs.length, started, 'вторая вкладка настройки не открыта');

    const list = JSON.parse((await fix.tool('list_passport_items')).text);
    assert.equal(list.tree, a.repo);
    assert.equal(list.items.length, 12);
    const closed = await fix.tool('close_passport_item', { id: 'why', repo: a.repo, answer: 'в docs/a.md', source: 'docs/a.md:1' });
    assert.equal(closed.isError, false, closed.text);
    assert.match(closed.text, /Открытых пунктов: 11\./);
    const again = await fix.tool('close_passport_item', { id: 'why', repo: a.repo, answer: 'в docs/a.md', source: 'docs/a.md:1' });
    assert.equal(again.isError, true);
    assert.match(again.text, /уже закрыт/);

    // Агент ушёл в worktree: хук сообщает новый каталог, и пункты проверяются там.
    const tree = path.join(a.repo, '.claude', 'worktrees', 'fix');
    execFileSync('git', ['-C', a.repo, 'worktree', 'add', '-q', tree]);
    const events = fixProc.options.env.CYBORG_EVENTS;
    assert.ok(events);
    await until('дерево сессии - worktree', async () => {
      await appendFile(events, `${JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'EnterWorktree', cwd: tree })}\n`);
      return (JSON.parse((await fix.tool('list_passport_items')).text) as { tree: string }).tree === tree;
    });

    fixProc.exit(0);
    await until('вышедшая вкладка отпускает проект', async () => ((await a.run('project-passport.view', 'p')) as { fixSession: string | null }).fixSession === null);
    assert.notEqual(await a.run('project-passport.fix', 'p', 'done', a.repo), fixId);
  });

  it('без claude проба и исправление отказывают с причиной, точка по файлам считается', async () => {
    await using a = await app({ noClaude: true });
    const view = (await a.run('project-passport.view', 'p')) as { count: number; agentUnavailable: string | null };
    assert.equal(view.count, 12);
    assert.equal(view.agentUnavailable, 'Нет CLI claude: проба и исправление недоступны');
    await assert.rejects(a.run('project-passport.probe', 'p'), /Нет CLI claude/);
    await assert.rejects(a.run('project-passport.fix', 'p', 'why', a.repo), /Нет CLI claude/);
    assert.equal(a.kernel.pty.procs.length, 0);
  });
});
