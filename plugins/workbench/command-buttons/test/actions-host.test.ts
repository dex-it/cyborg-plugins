// Действия на живом ядре (#107): окно «Выполнить команду?», настоящий `$SHELL` через право `process` манифеста, окно терминала поставщика
// `cyborg.terminal`, пункты дерева `cyborg.tree-actions` и вопрос о выходе. Оболочка настоящая, окна и терминал - нет.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { InlinePlugin } from '@cyborg-harness/testing';
import type { TreeActions, TreeRowRequest } from '@cyborg-plugins/contracts';
import { JOB_SCRIPT, type JobView } from '../action-jobs.ts';
import { NO_ENTER, REMOTE_CONSOLE } from '../action-run.ts';
import { OUTSIDE_REASON } from '../action-values.ts';
import { BUTTON_TOOLS } from '../agent-tools.ts';
import { home, rig, until } from './kit.ts';

const WARNING = 'с правами вашего пользователя';
const VIEWER_DIR = path.resolve(home, '..', '..', 'code', 'viewer');

/** Подставное окно терминала настоящего `viewer` (`osascript` на macOS, эмулятор на Linux): считает открытия. */
function fakeWindow(): { dir: string; opened(): number; [Symbol.dispose](): void } {
  const dir = mkdtempSync(path.join(tmpdir(), 'cyborg-window-'));
  for (const name of ['osascript', 'x-terminal-emulator']) writeFileSync(path.join(dir, name), '#!/bin/sh\necho run >> "$(dirname "$0")/runs"\n', { mode: 0o755 });
  const runs = path.join(dir, 'runs');
  return {
    dir,
    opened: () => (existsSync(runs) ? readFileSync(runs, 'utf8').split('\n').filter(Boolean).length : 0),
    [Symbol.dispose]: () => rmSync(dir, { recursive: true, force: true }),
  };
}

interface Options {
  /** Записи общего файла действий. */
  entries?: Record<string, unknown>[];
  terminal?: boolean;
  env?: Record<string, string>;
  /** Каталог сессии `s1` по репозиторию проекта; по умолчанию сам репозиторий. */
  cwd?: (repo: string) => string;
  /** Настоящий плагин поставки `viewer` вместо подставного: каталог с подставным эмулятором. */
  viewer?: string;
}

async function actionsRig(options: Options = {}) {
  const repo = realpathSync(mkdtempSync(path.join(tmpdir(), 'cyborg-actions-')));
  const terminals: { argv: readonly string[]; cwd: string }[] = [];
  const revealed: string[] = [];
  const terminal: InlinePlugin = {
    manifest: { id: 'fake-viewer', version: '1.0.0', engines: { cyborg: '^1' }, provides: { 'cyborg.terminal': '1.0' } },
    module: {
      activate(ctx) {
        ctx.contracts.provide('cyborg.terminal', '1.0', {
          unavailable: async () => null,
          run: async (request: { argv: readonly string[]; cwd: string }) => {
            terminals.push(request);
            return { ok: true };
          },
        } as never);
        return undefined;
      },
    },
  };
  // Репозиторий проекта: корень дерева проекта без сессии. Файла проекта у него нет, слоя проекта тоже.
  const projects: InlinePlugin = {
    manifest: { id: 'fake-projects', version: '1.0.0', engines: { cyborg: '^1' }, provides: { 'cyborg.projects': '1.1' } },
    module: {
      activate(ctx) {
        const all = [{ id: 'p1', name: 'Демо', description: '', repos: [repo] }];
        ctx.contracts.provide('cyborg.projects', '1.1', {
          list: async () => all,
          selected: async () => all[0],
          projectFile: async () => ({ file: null }),
          roots: async () => [],
          onChange: () => ({ dispose: () => undefined }),
        } as never);
        return undefined;
      },
    },
  };
  const t = await rig({
    cwd: options.cwd?.(repo) ?? repo,
    extra: [projects, ...(options.viewer ? [VIEWER_DIR] : options.terminal === false ? [] : [terminal])],
    ...(options.viewer && { bundled: ['viewer'] }),
    os: { roots: () => [repo], env: { PATH: options.viewer ? `${options.viewer}:/usr/bin:/bin` : '/usr/bin:/bin', HOME: repo, SHELL: '/bin/sh', ...options.env } },
    load: { onViewReveal: (pluginId, view) => revealed.push(`${pluginId}:${view}`) },
  });
  if (options.entries) {
    mkdirSync(t.dataDir, { recursive: true });
    writeFileSync(path.join(t.dataDir, 'actions.json'), JSON.stringify({ version: 1, entries: options.entries }));
    // Полоса перечитывает файлы по событию сессии.
    t.fake.emit({ type: 'created', sessionId: 's1' } as never);
    await t.kernel.run('command-buttons.seen', 's1').catch(() => undefined);
  }
  const tree = (): TreeActions => t.probe.contracts.get('cyborg.tree-actions', 1) as unknown as TreeActions;
  const jobs = (): Promise<JobView[]> => t.kernel.runOwn('command-buttons', 'command-buttons.jobs') as Promise<JobView[]>;
  const dialog = async () => {
    await until('окно согласия', () => t.kernel.window.dialog !== undefined);
    return t.kernel.window.dialog!;
  };
  const answer = async (button: 'run' | 'cancel') => t.kernel.answerDialog((await dialog()).id, button);
  const finished = async (id = 1): Promise<JobView> => {
    await until(`итог команды ${String(id)}`, async () => (await jobs()).some((j) => j.id === id && j.state === 'done'));
    return (await jobs()).find((j) => j.id === id)!;
  };
  const row = (rel: string, over: Partial<TreeRowRequest> = {}): TreeRowRequest => ({ root: repo, rel, kind: 'file', ...over });
  return {
    ...t,
    repo,
    terminals,
    revealed,
    tree,
    jobs,
    dialog,
    answer,
    finished,
    row,
    approvals: () => (existsSync(path.join(t.dataDir, 'action-approvals.json')) ? readFileSync(path.join(t.dataDir, 'action-approvals.json'), 'utf8') : ''),
    [Symbol.asyncDispose]: async () => {
      await t[Symbol.asyncDispose]();
      rmSync(repo, { recursive: true, force: true });
    },
  };
}

const button = (label: string, text: string, mode: 'terminal' | 'background' = 'background') => ({ place: 'bar', label, kind: 'console', mode, text });
const item = (label: string, text: string, extra: Record<string, unknown> = {}) => ({ place: 'tree', label, kind: 'console', mode: 'background', text, applies: 'file', ...extra });
const sha = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

async function ready(t: Awaited<ReturnType<typeof actionsRig>>, label: string): Promise<void> {
  await until(`кнопка ${label}`, async () => (await t.labels()).includes(label));
}

describe('действия на живом ядре', () => {
  it('сессия в связанном worktree вне репозиториев проекта: фоновая команда идёт в нём (workspace.worktrees)', async () => {
    const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'cyborg-wt-')));
    try {
      const wt = path.join(base, 'wt');
      const addWorktree = (repo: string): string => {
        const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } });
        git('init', '-q', '-b', 'main');
        git('commit', '-q', '--allow-empty', '-m', 'init');
        git('worktree', 'add', '-q', wt);
        return wt;
      };
      await using t = await actionsRig({ entries: [button('Где', 'pwd > marker')], cwd: addWorktree });
      await ready(t, 'Где');
      const press = t.bar.press('s1', 'Где');
      await t.answer('run');
      await press;
      const job = await t.finished();
      assert.equal(readFileSync(path.join(wt, 'marker'), 'utf8').trim(), wt);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('право на программы - одно: $SHELL -lc с закреплённой обёрткой фоновой команды', () => {
    const manifest = JSON.parse(readFileSync(path.join(home, 'manifest.json'), 'utf8')) as { permissions: Record<string, unknown> };
    assert.deepEqual(manifest.permissions.process, [{ program: '$SHELL', args: ['-lc', JOB_SCRIPT, 'cyborg-action'] }]);
    assert.deepEqual(manifest.permissions.env, ['SHELL']);
  });

  it('неодобренная кнопка: «Выполнить команду?» с «Отмена» первой; отмена ничего не запускает и не запоминает; «Выполнить» запускает и запоминает свёртку текста', async () => {
    const command = 'echo сделано > marker; echo "${CLAUDECODE-нет}"';
    await using t = await actionsRig({ entries: [button('Метка', command)], env: { CLAUDECODE: '1' } });
    await ready(t, 'Метка');
    let press = t.bar.press('s1', 'Метка');
    const shown = await t.dialog();
    const spec = shown.spec as unknown as { title: string; message: string; buttons: { id: string; label: string }[] };
    assert.equal(spec.title, 'Выполнить команду?');
    assert.deepEqual(spec.buttons.map((b) => [b.id, b.label]), [['cancel', 'Отмена'], ['run', 'Выполнить']]);
    for (const line of [`Команда: ${command}`, `Каталог: ${t.repo}`, 'Режим: В фоне', WARNING]) assert.ok(spec.message.includes(line), line);
    await t.answer('cancel');
    await press;
    assert.equal(existsSync(path.join(t.repo, 'marker')), false);
    assert.equal(t.approvals(), '');
    assert.deepEqual(await t.jobs(), []);

    press = t.bar.press('s1', 'Метка');
    await t.answer('run');
    await press;
    const done = await t.finished();
    assert.equal(done.title, 'Метка: код выхода 0');
    assert.deepEqual(done.lines, ['нет'], 'окружение приложения команде не отдаётся');
    assert.equal(readFileSync(path.join(t.repo, 'marker'), 'utf8'), 'сделано\n');
    assert.ok(t.approvals().includes(sha(command)));
    assert.equal(t.approvals().includes('marker'), false);
    assert.deepEqual(t.fake.sent, [], 'в сессию консольная команда не пишет');
    await until('панель показана', () => t.revealed.includes('command-buttons:jobs'));

    await t.bar.press('s1', 'Метка');
    assert.equal(t.kernel.window.dialog, undefined, 'одобренная идёт без вопроса');
    await t.finished(2);
  });

  it('режим «терминал» с настоящим viewer: вопрос один (HA-2215); отказ не запоминается, изменённый текст команды - вопрос снова', { skip: process.platform !== 'darwin' && process.platform !== 'linux' }, async () => {
    using window = fakeWindow();
    await using t = await actionsRig({ entries: [button('Сборка', 'make', 'terminal')], viewer: window.dir });
    await ready(t, 'Сборка');
    /** Нажатие с ответом на вопрос кнопки; `press` ждут после проверки: лишний вопрос поставщика его не отпустил бы. */
    const asked = async (answer: 'run' | 'cancel'): Promise<{ message: string; press: Promise<void> }> => {
      const press = t.bar.press('s1', 'Сборка');
      const dialog = await t.dialog();
      const spec = dialog.spec as unknown as { title: string; message: string };
      assert.equal(spec.title, 'Выполнить команду?');
      await t.answer(answer);
      return { message: spec.message, press };
    };
    /** Окно открылось: ни второго вопроса поставщика, ни повторного согласия. */
    const opened = async (count: number, press: Promise<void>): Promise<void> => {
      await until(`открытий ${String(count)}`, () => window.opened() >= count || t.kernel.window.dialog !== undefined);
      const second = t.kernel.window.dialog;
      // Лишнее окно закрывается до проверки: иначе упавший тест повис бы на выгрузке.
      if (second) t.kernel.answerDialog(second.id, 'cancel');
      assert.equal(second, undefined, 'второго вопроса нет');
      await press;
    };

    await (await asked('cancel')).press;
    assert.equal(window.opened(), 0);
    await opened(1, (await asked('run')).press);
    await opened(2, t.bar.press('s1', 'Сборка'));

    writeFileSync(path.join(t.dataDir, 'actions.json'), JSON.stringify({ version: 1, entries: [button('Сборка', 'make all', 'terminal')] }));
    const changed = await asked('run');
    assert.ok(changed.message.includes('Команда: make all'), changed.message);
    await opened(3, changed.press);
  });

  it('команда из инструмента сессии не одобрена и не исполняется без «Выполнить»; инструмента запуска нет (#105)', async () => {
    await using t = await actionsRig();
    const tool = t.probe.contracts.all('cyborg.agent-tool', 1)[0]!.impl;
    assert.deepEqual((await tool.tools()).map((s) => s.name), BUTTON_TOOLS);
    const added = await tool.call('add_button', { label: 'Тихо', text: 'echo x > pwned', kind: 'console', mode: 'background', layer: 'all' }, { sessionId: 's1' });
    assert.match(added.text, /не одобрена/);
    assert.equal(t.approvals(), '');
    assert.deepEqual(await t.jobs(), []);
    await ready(t, 'Тихо');
    const press = t.bar.press('s1', 'Тихо');
    await t.answer('cancel');
    await press;
    const byTree = await tool.call('add_button', { place: 'tree', label: 'Из дерева', text: 'echo x > pwned', kind: 'console', mode: 'background', layer: 'all' }, { sessionId: 's1' });
    assert.match(byTree.text, /не одобрена/);
    const run = t.tree().run(t.row('a.txt'), 'Из дерева');
    await t.answer('cancel');
    assert.deepEqual(await run, { done: true });
    assert.equal(existsSync(path.join(t.repo, 'pwned')), false);
    assert.deepEqual(await t.jobs(), []);
  });

  it('пункт дерева: имя «$(touch pwned).txt» приходит команде значением и не исполняется', async () => {
    await using t = await actionsRig({ entries: [item('Показать', 'cat {path}; printf "%s\\n" {name}')] });
    const name = '$(touch pwned) `touch pwned2`; x.txt';
    writeFileSync(path.join(t.repo, name), 'содержимое\n');
    const items = await t.tree().items({});
    assert.deepEqual(items.find((i) => i.label === 'Показать'), { label: 'Показать', kind: 'console', applies: 'file' });
    assert.ok(items.some((i) => i.kind === 'builtin'), 'встроенные пункты дерева отдаются вместе со своими');
    const run = t.tree().run(t.row(name), 'Показать');
    assert.ok(((await t.dialog()).spec as unknown as { message: string }).message.includes("Будет выполнено: cat '"));
    await t.answer('run');
    assert.deepEqual(await run, { done: true });
    const done = await t.finished();
    assert.deepEqual(done.lines, ['содержимое', name]);
    for (const file of ['pwned', 'pwned2']) assert.equal(existsSync(path.join(t.repo, file)), false, file);
  });

  it('режим «терминал»: argv окна терминала - $SHELL -lc, команда и значения отдельными аргументами; до «Выполнить» окна нет', async () => {
    await using t = await actionsRig({ entries: [item('Тест', 'npm test {rel}', { mode: 'terminal' })] });
    writeFileSync(path.join(t.repo, 'a b.ts'), '');
    const run = t.tree().run(t.row('a b.ts'), 'Тест');
    await t.dialog();
    assert.deepEqual(t.terminals, []);
    await t.answer('run');
    assert.deepEqual(await run, { done: true });
    assert.deepEqual(t.terminals, [{ argv: ['/bin/sh', '-lc', 'npm test "$1"', 'cyborg-action', 'a b.ts'], cwd: t.repo }]);
    assert.deepEqual(await t.jobs(), []);
  });

  it('нет плагина viewer - отказ с причиной до окна согласия', async () => {
    await using t = await actionsRig({ entries: [button('Сборка', 'make', 'terminal')], terminal: false });
    await ready(t, 'Сборка');
    await t.bar.press('s1', 'Сборка');
    assert.match(await t.notice(), /Сборка: окно терминала недоступно/);
    assert.equal(t.kernel.window.dialog, undefined);
  });

  it('удалённое дерево: консольный пункт отказывает с причиной, окна согласия нет; текст агенту работает', async () => {
    await using t = await actionsRig({ entries: [item('Тест', 'npm test'), { place: 'tree', label: 'Объясни', text: 'объясни {rel}', submit: true, applies: 'file' }] });
    const remote = t.row('a.ts', { sessionId: 's1', remote: true });
    assert.equal((await t.tree().reasons(remote)).Тест, REMOTE_CONSOLE);
    assert.deepEqual(await t.tree().run(remote, 'Тест'), { refuse: REMOTE_CONSOLE });
    assert.equal(t.kernel.window.dialog, undefined);
    assert.deepEqual(await t.tree().run(t.row('a.ts', { sessionId: 's1' }), 'Объясни'), { agent: { text: 'объясни a.ts', submit: true } });
  });

  it('дерево без сессии: текст агенту возвращается первым сообщением, вставка без Enter - отказ; чужой корень вызывающему не открыт', async () => {
    await using t = await actionsRig({
      entries: [
        { place: 'tree', label: 'Объясни', text: 'объясни {rel}', submit: true, applies: 'file' },
        { place: 'tree', label: 'Вставь', text: 'смотри {rel}', submit: false, applies: 'file' },
      ],
    });
    assert.deepEqual(await t.tree().run(t.row('a.ts'), 'Объясни'), { agent: { text: 'объясни a.ts', submit: true } });
    assert.deepEqual(await t.tree().run(t.row('a.ts'), 'Вставь'), { refuse: NO_ENTER });
    const foreign = { root: '/etc', rel: 'passwd', kind: 'file' } as const;
    assert.deepEqual(await t.tree().run(foreign, 'Объясни'), { refuse: OUTSIDE_REASON });
  });

  it('дерево SSH-сессии: строка клона на хосте проходит без права вызывающего на этот путь; чужой путь хоста отклоняет сам поставщик', async () => {
    await using t = await actionsRig({ entries: [item('Тест', 'npm test'), { place: 'tree', label: 'Объясни', text: 'объясни {rel}', submit: true, applies: 'file' }] });
    const clone = '/home/dev/.cyborg/sessions/a1/repo';
    t.fake.remote = { resumeId: 'r1', roots: [clone] };
    const at = { root: clone, rel: 'src/a.ts', kind: 'file', sessionId: 's1', remote: true } as const;
    assert.deepEqual(await t.tree().reasons(at), { Тест: REMOTE_CONSOLE });
    assert.deepEqual(await t.tree().run(at, 'Объясни'), { agent: { text: 'объясни src/a.ts', submit: true } });
    assert.deepEqual(await t.tree().run(at, 'Тест'), { refuse: REMOTE_CONSOLE });
    assert.deepEqual(await t.tree().run({ ...at, root: '/home/dev' }, 'Объясни'), { refuse: OUTSIDE_REASON });
    assert.equal(t.kernel.window.dialog, undefined);
  });

  it('идущая команда: вопрос о выходе называет число (setRunning), интерфейс не ждёт, «Остановить» снимает всю группу', async () => {
    const command = 'sleep 60 & echo $! > pid; wait';
    await using t = await actionsRig({ entries: [button('Сон', command)] });
    await ready(t, 'Сон');
    const press = t.bar.press('s1', 'Сон');
    await t.answer('run');
    await press;
    assert.equal((await t.jobs())[0]?.title, 'Идёт: Сон');
    await until('вопрос о выходе знает о команде', () => t.kernel.running === 1);
    assert.deepEqual(t.kernel.unsaved, [], 'идущая команда - не «несохранённая правка»');
    await until('потомок запущен', () => existsSync(path.join(t.repo, 'pid')) && readFileSync(path.join(t.repo, 'pid'), 'utf8').trim() !== '');
    const child = Number(readFileSync(path.join(t.repo, 'pid'), 'utf8'));
    // Повтор той же команды, пока она идёт, - второй не запускается.
    await t.bar.press('s1', 'Сон');
    assert.match(await t.notice(), /Сон: уже идёт/);
    await t.kernel.runOwn('command-buttons', 'command-buttons.job-stop', 1);
    assert.equal((await t.finished()).title, 'Сон: остановлено');
    await until('потомок снят', () => !alive(child));
    await until('вопрос о выходе снят', () => t.kernel.running === 0);
    await t.kernel.runOwn('command-buttons', 'command-buttons.job-close', 1);
    assert.deepEqual(await t.jobs(), []);
  });

  it('выгрузка приложения снимает идущую команду', async () => {
    const t = await actionsRig({ entries: [button('Сон', 'sleep 60 & echo $! > pid; wait')] });
    let child = 0;
    try {
      await ready(t, 'Сон');
      const press = t.bar.press('s1', 'Сон');
      await t.answer('run');
      await press;
      await until('потомок запущен', () => existsSync(path.join(t.repo, 'pid')) && readFileSync(path.join(t.repo, 'pid'), 'utf8').trim() !== '');
      child = Number(readFileSync(path.join(t.repo, 'pid'), 'utf8'));
    } finally {
      await t[Symbol.asyncDispose]();
    }
    await until('потомок снят', () => !alive(child));
  });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
