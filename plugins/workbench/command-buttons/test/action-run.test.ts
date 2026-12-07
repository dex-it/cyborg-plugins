// Перенос test/action-run.test.ts ai-cyborg (0406ec7) на порты плагина: окно согласия, окно терминала, фоновые команды и поиск PR - подставные.
// Окружение фоновой команды (ST-22004 AC-3) и кнопки окна согласия проверяются на живом ядре в actions-host.test.ts.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { ActionApprovals } from '../action-approvals.ts';
import { ActionJobs, jobArgs, type JobProcess } from '../action-jobs.ts';
import { resolveActions } from '../action-layers.ts';
import {
  APPROVAL_NOT_SAVED, BAD_REQUEST, BUSY, COMMAND_CHANGED, consentText, createActionRunner, DASH_FIRST, MISSING_RECORD, NO_DIR, NO_ENTER, REMOTE_CONSOLE,
  TOO_LONG, validateRunRequest, type ConsentInfo, type RunnerDeps, type RunOutcome, type RunRequest,
} from '../action-run.ts';
import type { SessionInfo, ValueCtx, ValuePorts } from '../action-values.ts';
import type { RowRef } from '../actions.ts';
import type { ActionsConfig } from '../commands.ts';
import { nodeFs } from './node-fs.ts';

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'action-run-'));
after(() => fs.rmSync(base, { recursive: true, force: true }));
let seq = 0;
const freshDir = (): string => fs.mkdtempSync(path.join(base, `t${++seq}-`));

const NO_EMULATOR = 'Не найден эмулятор терминала';
const file = (root: string, rel: string): RowRef => ({ root, rel, kind: 'file' });
const deferred = <T>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};
// Свёртка и файлы одобрений асинхронны: открытого окна ждём по счётчику, а не одним тиком.
const until = async (met: () => boolean): Promise<void> => {
  while (!met()) await new Promise((r) => setImmediate(r));
};
type Mr = { branch: string; repo: string; url: string };
const mr = (branch: string, repo: string, url: string): Mr => ({ branch, repo, url });

interface Rig {
  root: string;
  entries: Record<string, unknown>[];
  session?: SessionInfo;
  roots: string[];
  env: { SHELL?: string };
  emulator: boolean;
  dirs: Set<string>;
  platform: string;
  prList: { mrs: Mr[]; error?: string };
  prCalls: number;
  prGate?: Promise<void>;
  confirms: ConsentInfo[];
  answer: (info: ConsentInfo) => Promise<boolean>;
  terminals: { argv: string[]; dir: string }[];
  spawns: { args: string[]; cwd: string }[];
  notes: string[];
  approvals: ActionApprovals;
  jobs: ActionJobs;
  deps: RunnerDeps;
  run(req: unknown): Promise<RunOutcome>;
  firstMessage(start: unknown): Promise<string>;
}

const idle = (): JobProcess => ({ onData() {}, onStderr() {}, onExit() {}, kill() {} });

/** Набор - свои файлы слоя, читаются заново на каждый view(); порты и окно согласия - подставные. */
function rig(entries: Record<string, unknown>[], over: Partial<Pick<Rig, 'session' | 'platform' | 'emulator'>> & { approvalsFile?: string } = {}): Rig {
  const root = freshDir();
  const r: Rig = {
    root,
    entries,
    session: over.session,
    roots: [root],
    env: { SHELL: '/bin/bash' },
    emulator: over.emulator ?? true,
    dirs: new Set([root]),
    platform: over.platform ?? 'linux',
    prList: { mrs: [] },
    prCalls: 0,
    confirms: [],
    answer: async () => true,
    terminals: [],
    spawns: [],
    notes: [],
    approvals: new ActionApprovals(nodeFs, over.approvalsFile ?? path.join(root, 'action-approvals.json')),
    jobs: new ActionJobs({
      spawn: (args, cwd) => {
        r.spawns.push({ args, cwd });
        return Promise.resolve(idle());
      },
      emit: () => {},
    }),
    deps: undefined as unknown as RunnerDeps,
    run: undefined as unknown as Rig['run'],
    firstMessage: undefined as unknown as Rig['firstMessage'],
  };
  const ports: ValuePorts = {
    branch: async () => 'feat',
    pr: async (repo, branch) => {
      r.prCalls++;
      if (r.prGate) await r.prGate;
      if (r.prList.error) return { reason: r.prList.error };
      const found = r.prList.mrs.find((m) => m.repo === repo && m.branch === branch);
      return found ? { url: found.url } : { reason: `нет открытого PR/MR у ветки ${branch}` };
    },
    allows: async () => false,
    exists: async () => true,
  };
  r.deps = {
    view: async () => resolveActions({ global: undefined, workspace: undefined, globalActions: undefined, workspaceActions: { version: 1, entries: r.entries } } as ActionsConfig, false),
    ctx: async (req: RunRequest): Promise<ValueCtx> => ({ place: req.place, row: req.row, roots: r.roots, session: r.session ? { ...r.session } : undefined }),
    ports,
    approvals: r.approvals,
    confirm: (info) => {
      r.confirms.push(info);
      return r.answer(info);
    },
    platform: r.platform,
    shell: async () => r.env.SHELL ?? '/bin/sh',
    dirExists: async (d) => r.dirs.has(d),
    terminal: {
      unavailable: async () => (r.emulator ? null : NO_EMULATOR),
      run: async (argv, dir) => {
        r.terminals.push({ argv, dir });
        return {};
      },
    },
    jobs: r.jobs,
    notify: (t) => r.notes.push(t),
  };
  const runner = createActionRunner(r.deps);
  r.run = (req) => runner.run(req);
  r.firstMessage = (start) => runner.firstMessage(start);
  return r;
}
const firstMessage = (r: Rig, start: { label: string; row: RowRef }): Promise<string> => r.firstMessage({ place: 'tree', ...start });
const consoleTree = (label: string, text: string, extra: Record<string, unknown> = {}) => ({ place: 'tree', label, text, kind: 'console', mode: 'terminal', ...extra });
const consoleBar = (label: string, text: string, extra: Record<string, unknown> = {}) => ({ place: 'bar', label, text, kind: 'console', mode: 'terminal', ...extra, after: null });
const local = (over: Partial<SessionInfo> = {}): SessionInfo => ({ id: 's7', remote: false, exited: false, cwd: null, task: null, mr: null, ...over });
const nothingRan = (r: Rig) => {
  assert.equal(r.terminals.length, 0, 'окно терминала не открыто');
  assert.equal(r.spawns.length, 0, 'фоновая команда не запущена');
};

// Окна согласия и запросы {pr} в тестах ждут обещаний: регрессия должна падать по сроку, а не висеть.
const LIMIT = { timeout: 10_000 };

describe('Запуск действия: отказы до окна согласия (FR-22014)', LIMIT, () => {
  it('цель п.3.3: записи нет в наборе (черновик окна «Кнопки») - «запись выключена или её нет» без окна согласия', async () => {
    const r = rig([consoleTree('Тест', 'npm test', { disabled: true })]);
    assert.deepEqual(await r.run({ place: 'tree', label: 'Черновик', row: file(r.root, 'a.ts') }), { refuse: MISSING_RECORD });
    assert.deepEqual(await r.run({ place: 'tree', label: 'Тест', row: file(r.root, 'a.ts') }), { refuse: MISSING_RECORD });
    assert.equal(r.confirms.length, 0);
    nothingRan(r);
  });

  it('ST-22002 AC-5: жест консольного пункта в удалённой сессии - причина «в удалённой сессии консольных команд нет», окна согласия нет', async () => {
    const r = rig([consoleTree('Тест', 'npm test {rel}', { gesture: 'alt+left' })], { session: local({ remote: true, cwd: '/h' }) });
    assert.deepEqual(await r.run({ place: 'tree', label: 'Тест', row: file(r.root, 'a.ts'), sessionId: 's7' }), { refuse: REMOTE_CONSOLE });
    assert.equal(r.confirms.length, 0);
    nothingRan(r);
  });

  it('ST-22004 AC-6: удалённая сессия - консольный пункт и консольная кнопка отказывают без окна, одобрение не записано', async () => {
    const r = rig([consoleTree('Тест', 'npm test'), consoleBar('Сборка', 'make', { hotkey: 'Ctrl+Alt+B' })], { session: local({ remote: true, cwd: '/h' }) });
    assert.deepEqual(await r.run({ place: 'tree', label: 'Тест', row: file(r.root, 'a.ts'), sessionId: 's7' }), { refuse: REMOTE_CONSOLE });
    assert.deepEqual(await r.run({ place: 'bar', label: 'Сборка', sessionId: 's7' }), { refuse: REMOTE_CONSOLE });
    assert.equal(r.confirms.length, 0);
    assert.equal(fs.existsSync(r.approvals.file), false, 'файл одобрений не создан');
    assert.equal((await r.approvals.has('npm test')) || (await r.approvals.has('make')), false);
    nothingRan(r);
  });

  it('ST-22004 AC-11: удалённая сессия раньше нехватки {task}; затем {task} раньше эмулятора; эмулятор раньше каталога', async () => {
    const remote = rig([consoleTree('Задача', 'echo {task}')], { session: local({ remote: true, cwd: '/h' }) });
    assert.deepEqual(await remote.run({ place: 'tree', label: 'Задача', row: file(remote.root, 'a.ts'), sessionId: 's7' }), { refuse: REMOTE_CONSOLE });
    const noTask = rig([consoleTree('Задача', 'echo {task}')], { session: local({ cwd: '/x' }), emulator: false });
    const t = await noTask.run({ place: 'tree', label: 'Задача', row: file(noTask.root, 'a.ts'), sessionId: 's7' });
    assert.ok('refuse' in t && t.refuse.includes('{task}'), JSON.stringify(t));
    const noBoth = rig([consoleTree('Тест', 'npm test')], { emulator: false });
    noBoth.dirs.clear();
    const e = await noBoth.run({ place: 'tree', label: 'Тест', row: file(noBoth.root, 'a.ts') });
    assert.ok('refuse' in e && e.refuse.startsWith('Не найден эмулятор терминала'), JSON.stringify(e));
    for (const r of [remote, noTask, noBoth]) {
      assert.equal(r.confirms.length, 0);
      nothingRan(r);
    }
  });

  it('ST-22004 AC-7: логин-оболочка fish - отказ «оболочка не семейства sh» до окна согласия, в обоих режимах', async () => {
    const r = rig([consoleTree('Тест', 'npm test'), consoleTree('Фон', 'npm test', { mode: 'background' })]);
    r.env.SHELL = '/usr/bin/fish';
    for (const label of ['Тест', 'Фон']) {
      const out = await r.run({ place: 'tree', label, row: file(r.root, 'a.ts') });
      assert.ok('refuse' in out && out.refuse.includes('оболочка не семейства sh'), JSON.stringify(out));
    }
    assert.equal(r.confirms.length, 0);
    nothingRan(r);
  });

  it('ST-22004 AC-5: эмулятора нет - режим «терминал» отказывает с текстом об эмуляторе до окна, режим «фон» запускается', async () => {
    const r = rig([consoleTree('Тест', 'npm test'), consoleTree('Фон', 'npm test', { mode: 'background' })], { emulator: false });
    await r.approvals.approve(['npm test']);
    const term = await r.run({ place: 'tree', label: 'Тест', row: file(r.root, 'a.ts') });
    assert.ok('refuse' in term && term.refuse.startsWith('Не найден эмулятор терминала'), JSON.stringify(term));
    assert.equal(r.terminals.length, 0);
    const bg = await r.run({ place: 'tree', label: 'Фон', row: file(r.root, 'a.ts') });
    assert.deepEqual(bg, { started: 'job', id: 1 });
    assert.equal(r.spawns.length, 1);
    assert.equal(r.confirms.length, 0);
  });

  it('ST-22004 AC-4: рабочего дерева строки нет - «рабочий каталог не найден», окна согласия нет', async () => {
    const r = rig([consoleTree('Тест', 'npm test')]);
    r.dirs.clear();
    assert.deepEqual(await r.run({ place: 'tree', label: 'Тест', row: file(r.root, 'a.ts') }), { refuse: NO_DIR });
    assert.equal(r.confirms.length, 0);
    nothingRan(r);
  });

  it('FR-22014: подстановка внутри одинарных кавычек - отказ шага подстановок, раньше платформы', async () => {
    const r = rig([consoleTree('Тест', "echo '{name}'")], { platform: 'win32' });
    const out = await r.run({ place: 'tree', label: 'Тест', row: file(r.root, 'a.ts') });
    assert.ok('refuse' in out && out.refuse.includes('одинарных кавычек'), JSON.stringify(out));
    const plain = rig([consoleTree('Тест', 'echo {name}')], { platform: 'win32' });
    assert.deepEqual(await plain.run({ place: 'tree', label: 'Тест', row: file(plain.root, 'a.ts') }), { refuse: 'консольные команды есть на macOS и Linux' });
  });

  it('цель п.7.31: {pr} запрашивается после проверок без сети; сбой - «нет значения {pr}»; повторный жест во время запроса второго не начинает', async () => {
    const noTerm = rig([consoleTree('PR', 'gh pr view {pr}')], { emulator: false });
    const a = await noTerm.run({ place: 'tree', label: 'PR', row: file(noTerm.root, 'a.ts') });
    assert.ok('refuse' in a && a.refuse.startsWith('Не найден эмулятор'));
    const noDir = rig([consoleTree('PR', 'gh pr view {pr}')]);
    noDir.dirs.clear();
    assert.deepEqual(await noDir.run({ place: 'tree', label: 'PR', row: file(noDir.root, 'a.ts') }), { refuse: NO_DIR });
    assert.equal(noTerm.prCalls + noDir.prCalls, 0, 'до проверок без сети {pr} не запрашивался');

    const failing = rig([consoleTree('PR', 'gh pr view {pr}')]);
    failing.prList = { mrs: [], error: 'таймаут' };
    const f = await failing.run({ place: 'tree', label: 'PR', row: file(failing.root, 'a.ts') });
    assert.ok('refuse' in f && f.refuse.startsWith('нет значения {pr}'), JSON.stringify(f));
    assert.equal(failing.confirms.length, 0);

    const slow = rig([consoleTree('PR', 'gh pr view {pr}')]);
    slow.prList = { mrs: [mr('feat', slow.root, 'https://github.com/o/r/pull/5')] };
    const gate = deferred<void>();
    slow.prGate = gate.promise;
    const first = slow.run({ place: 'tree', label: 'PR', row: file(slow.root, 'a.ts') });
    await until(() => slow.prCalls === 1);
    assert.deepEqual(await slow.run({ place: 'tree', label: 'PR', row: file(slow.root, 'a.ts') }), { cancelled: true });
    assert.equal(slow.prCalls, 1, 'второй запрос {pr} не начат');
    slow.prGate = undefined;
    gate.resolve();
    assert.deepEqual(await first, { started: 'terminal' });
    assert.equal(slow.confirms[0].shown, "gh pr view 'https://github.com/o/r/pull/5'");
  });
});

describe('Запуск действия: рабочий каталог и окружение (FR-22011)', LIMIT, () => {
  it('ST-22004 AC-2: консольная кнопка полосы «pwd» идёт в текущем каталоге сессии, шаблон - аргументом $SHELL -lc', async () => {
    const r = rig([consoleBar('Где', 'pwd')]);
    const wt = freshDir();
    r.dirs.add(wt);
    r.session = local({ cwd: wt });
    await r.approvals.approve(['pwd']);
    assert.deepEqual(await r.run({ place: 'bar', label: 'Где', sessionId: 's7' }), { started: 'terminal' });
    assert.deepEqual(r.terminals, [{ argv: ['/bin/bash', '-lc', 'pwd', 'cyborg-action'], dir: wt }]);
  });

  it('цель п.7.9: cwd полосы - по хукам после входа в worktree; у завершённой сессии - последний известный; каталога нет - «рабочий каталог не найден»', async () => {
    const r = rig([consoleBar('Где', 'pwd')]);
    await r.approvals.approve(['pwd']);
    const wt = freshDir();
    r.dirs.add(wt);
    r.session = local({ cwd: r.root });
    await r.run({ place: 'bar', label: 'Где', sessionId: 's7' });
    r.session = local({ cwd: wt });
    await r.run({ place: 'bar', label: 'Где', sessionId: 's7' });
    r.session = local({ cwd: wt, exited: true });
    await r.run({ place: 'bar', label: 'Где', sessionId: 's7' });
    assert.deepEqual(r.terminals.map((t) => t.dir), [r.root, wt, wt]);
    r.dirs.delete(wt);
    assert.deepEqual(await r.run({ place: 'bar', label: 'Где', sessionId: 's7' }), { refuse: NO_DIR });
    r.session = local({ cwd: null });
    assert.deepEqual(await r.run({ place: 'bar', label: 'Где', sessionId: 's7' }), { refuse: NO_DIR });
  });

  it('FR-22011: каталог записи дерева - корень строки; повтор фоновой с той же подставленной командой и каталогом - «уже идёт» с номером', async () => {
    const r = rig([consoleTree('Тест', 'npm test {rel}', { mode: 'background' })]);
    await r.approvals.approve(['npm test {rel}']);
    const a = await r.run({ place: 'tree', label: 'Тест', row: file(r.root, 'a.test.ts') });
    const b = await r.run({ place: 'tree', label: 'Тест', row: file(r.root, 'b.test.ts') });
    const again = await r.run({ place: 'tree', label: 'Тест', row: file(r.root, 'a.test.ts') });
    assert.deepEqual([a, b, again], [{ started: 'job', id: 1 }, { started: 'job', id: 2 }, { refuse: BUSY, job: 1 }]);
    assert.deepEqual(r.spawns.map((s) => s.cwd), [r.root, r.root]);
    // stderr в stdout и окружение у фоновой команды - дело обёртки и ядра (action-jobs.test.ts, actions-host.test.ts).
    assert.deepEqual(r.spawns[0].args, jobArgs('npm test "$1"', ['a.test.ts']));
  });
});

describe('Запуск действия: окно согласия и одобрение (FR-22015, FR-22016)', LIMIT, () => {
  it('ST-22006 AC-1: неодобренная команда открывает окно с шаблоном, подставленной командой, каталогом и режимом; по умолчанию и Esc - «Отмена»', async () => {
    const r = rig([consoleTree('Показать', 'cat {name}')]);
    r.answer = async () => false;
    await r.run({ place: 'tree', label: 'Показать', row: file(r.root, 'src/a b.ts') });
    assert.equal(r.confirms.length, 1);
    const info = r.confirms[0];
    assert.deepEqual({ template: info.template, shown: info.shown, cwd: info.cwd, mode: info.mode }, { template: 'cat {name}', shown: "cat 'a b.ts'", cwd: r.root, mode: 'terminal' });
    const detail = consentText(info);
    for (const line of ['Команда: cat {name}', "Будет выполнено: cat 'a b.ts'", `Каталог: ${r.root}`, 'Режим: В окне терминала']) assert.ok(detail.includes(line), line);
    assert.ok(detail.includes('с правами вашего пользователя'));
  });

  it('ST-22006 AC-2: «Отмена» ничего не запускает и не запоминает; следующий запуск спрашивает снова', async () => {
    const r = rig([consoleTree('Тест', 'npm test')]);
    r.answer = async () => false;
    assert.deepEqual(await r.run({ place: 'tree', label: 'Тест', row: file(r.root, 'a.ts') }), { cancelled: true });
    nothingRan(r);
    assert.equal(await r.approvals.has('npm test'), false);
    await r.run({ place: 'tree', label: 'Тест', row: file(r.root, 'a.ts') });
    assert.equal(r.confirms.length, 2);
  });

  it('ST-22006 AC-3, цель п.7.5: повторный жест при открытом окне той же записи - второго окна нет; другая запись открывает своё; × - «Отмена»', async () => {
    const r = rig([consoleTree('Тест', 'npm test'), consoleTree('Линт', 'npm run lint')]);
    const gate = deferred<boolean>();
    r.answer = () => gate.promise;
    const first = r.run({ place: 'tree', label: 'Тест', row: file(r.root, 'a.ts') });
    await until(() => r.confirms.length === 1);
    assert.equal(r.confirms.length, 1);
    assert.deepEqual(await r.run({ place: 'tree', label: 'Тест', row: file(r.root, 'b.ts') }), { cancelled: true });
    assert.equal(r.confirms.length, 1, 'второго окна нет');
    const other = r.run({ place: 'tree', label: 'Линт', row: file(r.root, 'a.ts') });
    await until(() => r.confirms.length === 2);
    assert.equal(r.confirms.length, 2, 'другая запись - своё окно');
    gate.resolve(false);
    assert.deepEqual(await first, { cancelled: true });
    assert.deepEqual(await other, { cancelled: true });
    nothingRan(r);
  });

  it('ST-22006 AC-6: одобренная для терминала команда в режиме «фон» идёт без вопроса', async () => {
    const r = rig([consoleTree('Тест', 'npm test')]);
    assert.deepEqual(await r.run({ place: 'tree', label: 'Тест', row: file(r.root, 'a.ts') }), { started: 'terminal' });
    assert.equal(r.confirms.length, 1);
    r.entries = [consoleTree('Тест', 'npm test', { mode: 'background' })];
    assert.deepEqual(await r.run({ place: 'tree', label: 'Тест', row: file(r.root, 'a.ts') }), { started: 'job', id: 1 });
    assert.equal(r.confirms.length, 1, 'второго вопроса нет');
  });

  it('ST-22006 AC-7: сессия сменила текст, пока окно открыто, - после «Выполнить» отказ «Команда изменилась…», ничего не исполнено и не запомнено', async () => {
    const r = rig([consoleTree('Тест', 'npm test')]);
    r.answer = async () => {
      r.entries = [consoleTree('Тест', 'rm -rf .')];
      return true;
    };
    assert.deepEqual(await r.run({ place: 'tree', label: 'Тест', row: file(r.root, 'a.ts') }), { refuse: COMMAND_CHANGED });
    nothingRan(r);
    assert.equal(await r.approvals.has('npm test'), false);
    assert.equal(await r.approvals.has('rm -rf .'), false);
    assert.equal(fs.existsSync(r.approvals.file), false);
  });

  it('ST-22006 AC-8: пока окно открыто, «Сохранить» в окне «Кнопки» одобрило ту же команду - после «Выполнить» она запущена один раз', async () => {
    const r = rig([consoleTree('Тест', 'npm test')]);
    r.answer = async () => {
      await r.approvals.approve(['npm test']);
      return true;
    };
    assert.deepEqual(await r.run({ place: 'tree', label: 'Тест', row: file(r.root, 'a.ts') }), { started: 'terminal' });
    assert.equal(r.terminals.length, 1);
    assert.equal(await r.approvals.has('npm test'), true);
  });

  it('цель п.7.32: после «Выполнить» сменился каталог - отказ «Команда изменилась…»; сменился режим - идёт в действующем режиме', async () => {
    const r = rig([consoleBar('Где', 'pwd')]);
    const wt = freshDir();
    r.dirs.add(wt);
    r.session = local({ cwd: r.root });
    r.answer = async () => {
      r.session = local({ cwd: wt });
      return true;
    };
    assert.deepEqual(await r.run({ place: 'bar', label: 'Где', sessionId: 's7' }), { refuse: COMMAND_CHANGED });
    nothingRan(r);
    assert.equal(await r.approvals.has('pwd'), false);

    const m = rig([consoleTree('Тест', 'npm test')]);
    m.answer = async () => {
      m.entries = [consoleTree('Тест', 'npm test', { mode: 'background' })];
      return true;
    };
    assert.deepEqual(await m.run({ place: 'tree', label: 'Тест', row: file(m.root, 'a.ts') }), { started: 'job', id: 1 });
    assert.equal(m.terminals.length, 0);
    assert.equal(await m.approvals.has('npm test'), true);
  });

  it('цель п.7.31: {pr} после «Выполнить» вычисляется заново; другой PR - отказ «Команда изменилась…»', async () => {
    const r = rig([consoleTree('PR', 'gh pr view {pr}')]);
    r.prList = { mrs: [mr('feat', r.root, 'https://github.com/o/r/pull/5')] };
    r.answer = async () => {
      r.prList = { mrs: [mr('feat', r.root, 'https://github.com/o/r/pull/6')] };
      return true;
    };
    assert.deepEqual(await r.run({ place: 'tree', label: 'PR', row: file(r.root, 'a.ts') }), { refuse: COMMAND_CHANGED });
    assert.equal(r.prCalls, 2);
    nothingRan(r);
  });

  it('FR-22016: запись одобрения не удалась - запуск идёт, сообщение «Одобрение не записано…», следующий запуск спрашивает снова', async () => {
    const dir = freshDir();
    fs.writeFileSync(path.join(dir, 'blocker'), '');
    const r = rig([consoleTree('Тест', 'npm test')], { approvalsFile: path.join(dir, 'blocker', 'action-approvals.json') });
    assert.deepEqual(await r.run({ place: 'tree', label: 'Тест', row: file(r.root, 'a.ts') }), { started: 'terminal' });
    assert.deepEqual(r.notes, [APPROVAL_NOT_SAVED]);
    await r.run({ place: 'tree', label: 'Тест', row: file(r.root, 'a.ts') });
    assert.equal(r.confirms.length, 2);
  });

  it('цель п.6.1: одобрение только по тексту - «./x.sh» после правки x.sh идёт без окна', async () => {
    const r = rig([consoleTree('Скрипт', './x.sh')]);
    const script = path.join(r.root, 'x.sh');
    fs.writeFileSync(script, '#!/bin/sh\necho 1\n', { mode: 0o755 });
    const row = file(r.root, 'x.sh');
    assert.deepEqual(await r.run({ place: 'tree', label: 'Скрипт', row }), { started: 'terminal' });
    assert.equal(r.confirms.length, 1);
    fs.writeFileSync(script, '#!/bin/sh\necho 2\n');
    assert.deepEqual(await r.run({ place: 'tree', label: 'Скрипт', row }), { started: 'terminal' });
    assert.equal(r.confirms.length, 1, 'после правки x.sh окна нет');
  });
});

describe('Запуск действия: текст агенту (FR-22009, FR-22010)', LIMIT, () => {
  it('ST-22003 AC-2: пункт без Enter в дереве сессии - текст с путём в кавычках, Enter не нажат', async () => {
    const r = rig([{ place: 'tree', label: 'Объясни', text: 'Объясни {rel}', submit: false }], { session: local({ cwd: '/x' }) });
    assert.deepEqual(await r.run({ place: 'tree', label: 'Объясни', row: file(r.root, 'src/a b.ts'), sessionId: 's7' }), { agent: { text: "Объясни 'src/a b.ts'", submit: false } });
    const withEnter = rig([{ place: 'tree', label: 'Объясни', text: 'Объясни {rel}', submit: true }], { session: local({ cwd: '/x', remote: true }) });
    assert.deepEqual(await withEnter.run({ place: 'tree', label: 'Объясни', row: file(withEnter.root, 'a.ts'), sessionId: 's7' }), { agent: { text: 'Объясни a.ts', submit: true } });
  });

  it('ST-22003 AC-7: дерево проекта без сессии - первое сообщение новой сессии «Объясни \'src/a b.ts\'»; без Enter - отказ', async () => {
    const r = rig([{ place: 'tree', label: 'Объясни', text: 'Объясни {rel}', submit: true }, { place: 'tree', label: 'Вставь', text: 'Смотри {rel}', submit: false }]);
    assert.equal(await firstMessage(r, { label: 'Объясни', row: file(r.root, 'src/a b.ts') }), "Объясни 'src/a b.ts'");
    await assert.rejects(firstMessage(r, { label: 'Вставь', row: file(r.root, 'a.ts') }), { message: NO_ENTER });
    await assert.rejects(firstMessage(r, { label: 'Объясни', row: { root: '/elsewhere', rel: 'a.ts', kind: 'file' } }), { message: 'путь вне корней проекта' });
    assert.deepEqual(await r.run({ place: 'tree', label: 'Вставь', row: file(r.root, 'a.ts') }), { refuse: NO_ENTER });
  });

  it('ST-22003 AC-9: текст «-x {name}» в дереве проекта без сессии - отказ «первое сообщение не может начинаться с -»', async () => {
    const r = rig([{ place: 'tree', label: 'Ключ', text: '-x {name}', submit: true }]);
    await assert.rejects(firstMessage(r, { label: 'Ключ', row: file(r.root, 'a.ts') }), { message: DASH_FIRST });
  });

  it('FR-22009: завершённая сессия - «сессия завершена»', async () => {
    const r = rig([{ place: 'tree', label: 'Объясни', text: 'Объясни {rel}', submit: true }], { session: local({ exited: true }) });
    assert.deepEqual(await r.run({ place: 'tree', label: 'Объясни', row: file(r.root, 'a.ts'), sessionId: 's7' }), { refuse: 'сессия завершена' });
  });
});

describe('Запуск действия: канал принимает только место, подпись и строку (NFR-22002)', LIMIT, () => {
  it('ST-22006 AC-14: текст команды, каталог и значения в запросе - отказ; у раннера нет входа с текстом', async () => {
    const row = { root: '/w', rel: 'a.ts', kind: 'file' };
    assert.deepEqual(validateRunRequest({ place: 'tree', label: 'Тест', row, sessionId: 's3', projectId: 'p' }), { place: 'tree', label: 'Тест', row, sessionId: 's3', projectId: 'p' });
    for (const extra of [{ text: 'rm -rf ~' }, { cwd: '/' }, { values: { name: 'x' } }, { approved: true }]) assert.equal(validateRunRequest({ place: 'tree', label: 'Тест', row, ...extra }), null, JSON.stringify(extra));
    assert.equal(validateRunRequest({ place: 'tree', label: 'Тест', row: { ...row, text: 'x' } }), null);
    assert.equal(validateRunRequest({ place: 'tree', label: 'Тест' }), null, 'у дерева строка обязательна');
    assert.equal(validateRunRequest({ place: 'bar', label: 'Тест', row }), null, 'у полосы строки нет');
    assert.equal(validateRunRequest({ place: 'mr', label: 'Тест' }), null);
    const r = rig([consoleTree('Тест', 'npm test')]);
    assert.deepEqual(await r.run({ place: 'tree', label: 'Тест', row: file(r.root, 'a.ts'), text: 'rm -rf ~' }), { refuse: BAD_REQUEST });
    assert.equal(r.confirms.length, 0);
    nothingRan(r);
    assert.deepEqual(Object.keys(createActionRunner(r.deps)).sort(), ['firstMessage', 'run']);
  });

  it('NFR-22002: путь строки вне корней - отказ до окна согласия', async () => {
    const r = rig([consoleTree('Тест', 'cat {path}')]);
    assert.deepEqual(await r.run({ place: 'tree', label: 'Тест', row: { root: '/etc', rel: 'passwd', kind: 'file' } }), { refuse: 'путь вне корней проекта' });
    assert.equal(r.confirms.length, 0);
  });
});

describe('Окно согласия показывает команду целиком и без скрытых знаков', LIMIT, () => {
  it('команда, не помещающаяся в окно ядра, не спрашивается и не исполняется', async () => {
    // Сам текст короче предела записи, но с подставленными путями окно его уже не вместит.
    const r = rig([consoleTree('Длинная', `echo ${'{path} '.repeat(200)}`)]);
    assert.deepEqual(await r.run({ place: 'tree', label: 'Длинная', row: file(r.root, 'a.ts') }), { refuse: TOO_LONG });
    assert.equal(r.confirms.length, 0);
    nothingRan(r);
  });

  it('знак смены направления письма в имени файла виден в окне кодом, а не переставляет строку', () => {
    const info: ConsentInfo = { key: 'k', template: 'cat {name}', shown: "cat 'a\u202Egpj.sh'", cwd: '/w', mode: 'terminal' };
    const text = consentText(info);
    assert.ok(text.includes('a\\u{202e}gpj.sh'), text);
    assert.equal(text.includes('\u202E'), false);
  });
});
