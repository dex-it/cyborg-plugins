import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { agentText, checkRowPath, resolveValues, staticReason, treeValues, type SessionInfo, type ValueCtx, type ValuePorts } from '../action-values.ts';
import { taskValue } from '../values.ts';
import { BUILTIN_LABELS, BUILTIN_TREE, type ActionRecord, type RowRef } from '../actions.ts';

const ROOT = '/w/proj';
// Выборку PR ветки отдаёт `cyborg.pr-lookup` (трекеры): поддельный поставщик берёт открытый PR ветки репозитория из того же списка.
type Mr = { sourceBranch: string; repos: string[]; url: string };
const fakePorts = (over: { allows?: (p: string) => boolean; branches?: Record<string, string | null>; list?: unknown } = {}) => {
  const calls: string[] = [];
  const ports: ValuePorts & { calls: string[] } = {
    calls,
    branch: async (root: string) => { calls.push(`branch:${root}`); return over.branches && root in over.branches ? over.branches[root] : 'main'; },
    pr: async (repo: string, branch: string) => {
      calls.push('prs');
      const found = ((over.list as { mrs: Mr[] } | undefined)?.mrs ?? []).find((m) => m.sourceBranch === branch && m.repos.includes(repo));
      return found ? { url: found.url } : { reason: `нет открытого PR/MR у ветки ${branch}` };
    },
    allows: async (p: string) => { calls.push(`allows:${p}`); return over.allows ? over.allows(p) : true; },
    exists: async () => true,
  };
  return ports;
};
const session = (over: Partial<SessionInfo> = {}): SessionInfo => ({ id: 's7', remote: false, exited: false, cwd: ROOT, task: null, mr: null, ...over });
const ctxOf = (place: 'tree' | 'bar', row: RowRef | undefined, s?: SessionInfo, roots = [ROOT]): ValueCtx => ({ place, row, roots, session: s });
const file = (rel: string, root = ROOT): RowRef => ({ root, rel, kind: 'file' });
const dir = (rel: string, root = ROOT): RowRef => ({ root, rel, kind: 'dir' });
const rootRow = (root = ROOT): RowRef => ({ root, rel: '.', kind: 'root' });
const agent = (text: string, extra: Partial<ActionRecord> = {}): ActionRecord => ({ place: 'tree', label: 'Пункт', kind: 'agent', text, submit: true, applies: 'any', from: 'workspace', disabled: false, ...extra });
const mr = (number: number, branch: string, repo: string, url: string): Mr => ({ kind: 'github', host: 'github.com', path: 'o/r', number, state: 'open', sourceBranch: branch, targetBranch: 'main', repos: [repo], own: true, url } as unknown as Mr);

describe('Значения подстановок дерева', () => {
  it('ST-22003 AC-1: «Объясни {rel}» для «src/a b.ts» - текст с путём в одинарных кавычках', async () => {
    const ports = fakePorts();
    const ctx = ctxOf('tree', file('src/a b.ts'));
    const r = await resolveValues(['rel'], ctx, ports, false);
    assert.ok('values' in r);
    assert.equal(agentText(agent('Объясни {rel}'), r.values), "Объясни 'src/a b.ts'");
  });

  it('ST-22003 AC-3: строка - корень: {rel} «.», {name} - имя каталога корня, {root} и {dir} - сам корень', async () => {
    const r = await resolveValues(['rel', 'name', 'root', 'dir'], ctxOf('tree', rootRow()), fakePorts(), false);
    assert.ok('values' in r);
    assert.deepEqual(r.values, { rel: '.', name: 'proj', root: ROOT, dir: ROOT });
  });

  it('ST-22003 AC-3 (ответ оператора, цель п.6.5): строка - каталог {dir} = сам каталог, а не родитель', async () => {
    const r = await resolveValues(['dir'], ctxOf('tree', dir('src')), fakePorts(), false);
    assert.deepEqual('values' in r ? r.values : null, { dir: `${ROOT}/src` });
  });

  it('ST-22003 AC-3 (ответ оператора, цель п.6.5): строка - файл {dir} = его каталог', async () => {
    const r = await resolveValues(['dir'], ctxOf('tree', file('src/a.ts')), fakePorts(), false);
    assert.deepEqual('values' in r ? r.values : null, { dir: `${ROOT}/src` });
  });

  it('ST-22003 AC-4: {task} без задачи в сессии - отказ, названа подстановка и причина', async () => {
    const r = await resolveValues(['task'], ctxOf('tree', file('a.ts'), session({ task: null })), fakePorts(), false);
    assert.ok('refuse' in r);
    assert.ok(r.refuse.includes('{task}') && r.refuse.includes('сессия начата не из задачи'));
  });

  it('ST-22003 AC-5: имя с переводом строки - отказ «в пути управляющий знак», в сессию ничего не уходит', async () => {
    const row = file('a\nb.ts');
    const r = await resolveValues(['path'], ctxOf('tree', row, session()), fakePorts(), false);
    assert.deepEqual(r, { refuse: 'в пути управляющий знак' });
    assert.equal(await checkRowPath(row, [ROOT], false, fakePorts()), 'в пути управляющий знак');
  });

  it('ST-22003 AC-12: путь вне корней проекта - отказ «путь вне корней проекта»', async () => {
    const outside: RowRef = { root: '/other', rel: 'a.ts', kind: 'file' };
    assert.equal(await checkRowPath(outside, [ROOT], false, fakePorts({ allows: () => false })), 'путь вне корней проекта');
  });

  it('ST-22003 AC-13: {pr} по ветке корня строки - PR этого корня, без открытого PR - отказ с названной подстановкой', async () => {
    const list = { mrs: [mr(11, 'feat-a', ROOT, 'https://github.com/o/r/pull/11')], enabled: { github: true, gitlab: false } };
    const ok = await resolveValues(['pr'], ctxOf('tree', file('a.ts'), undefined), fakePorts({ branches: { [ROOT]: 'feat-a' }, list }), false);
    assert.deepEqual('values' in ok ? ok.values : null, { pr: 'https://github.com/o/r/pull/11' });
    const none = await resolveValues(['pr'], ctxOf('tree', file('a.ts'), undefined), fakePorts({ branches: { [ROOT]: 'feat-z' }, list }), false);
    assert.ok('refuse' in none && none.refuse.includes('{pr}') && none.refuse.includes('feat-z'));
  });

  it('цель п.3.2: {pr} по строке второго корня - PR ветки этого корня, а не первого', async () => {
    const A = '/w/a';
    const B = '/w/b';
    const list = {
      mrs: [mr(1, 'feat-a', A, 'https://github.com/o/r/pull/1'), mr(2, 'feat-b', B, 'https://github.com/o/r/pull/2')],
      enabled: { github: true, gitlab: false },
    };
    const ports = fakePorts({ branches: { [A]: 'feat-a', [B]: 'feat-b' }, list });
    const r = await resolveValues(['pr'], ctxOf('tree', file('x.ts', B), undefined, [A, B]), ports, false);
    assert.deepEqual('values' in r ? r.values : null, { pr: 'https://github.com/o/r/pull/2' });
  });

  it('цель п.6.5: {dir} строки каталога совпадает с {path}, у файла - каталог файла, у корня - корень', () => {
    assert.equal(treeValues(dir('src')).dir, treeValues(dir('src')).path);
    assert.equal(treeValues(file('src/a.ts')).dir, `${ROOT}/src`);
    assert.equal(treeValues(rootRow()).dir, ROOT);
  });

  it('цель п.7.3: корень строки - тот, под которым она показана, даже когда дерево внутри другого корня', async () => {
    const outer = '/w/a';
    const inner = '/w/a/sub';
    const ports = fakePorts({ branches: { [inner]: 'inner-branch', [outer]: 'outer-branch' } });
    const row = file('x.ts', inner);
    const r = await resolveValues(['root', 'rel', 'branch'], ctxOf('tree', row, undefined, [outer, inner]), ports, false);
    assert.deepEqual('values' in r ? r.values : null, { root: inner, rel: 'x.ts', branch: 'inner-branch' });
    assert.deepEqual(ports.calls.filter((c) => c.startsWith('branch:')), [`branch:${inner}`]);
  });

  it('цель п.7.6: значение с управляющим знаком - отказ «в пути управляющий знак»', async () => {
    const r = await resolveValues(['branch'], ctxOf('bar', undefined, session()), fakePorts({ branches: { [ROOT]: 'a\tb' } }), false);
    assert.deepEqual(r, { refuse: 'в пути управляющий знак' });
  });

  it('цель п.7.8: путь в строковых корнях принят без физической проверки', async () => {
    const ports = fakePorts({ allows: () => false });
    assert.equal(await checkRowPath(file('src/a.ts'), [ROOT], false, ports), null);
    assert.deepEqual(ports.calls, []);
  });

  it('NFR-22002: корень строки не из корней дерева - отказ, allows для корня не спрашивается; вложенный каталог корня - не корень', async () => {
    const ports = fakePorts();
    assert.equal(await checkRowPath({ root: '/link/r', rel: 'a.ts', kind: 'file' }, [ROOT], false, ports), 'путь вне корней проекта');
    assert.equal(await checkRowPath({ root: `${ROOT}/src`, rel: 'a.ts', kind: 'file' }, [ROOT], false, ports), 'путь вне корней проекта');
    assert.equal(await checkRowPath({ root: '/r', rel: 'x', kind: 'file' }, ['/r/sub'], true, ports), 'путь вне корней проекта');
    assert.deepEqual(ports.calls, []);
  });

  it('цель п.7.8: корень строки - ссылка на корень проекта - принят по realpath; вложенный каталог ссылки, удалённая сессия и нет порта - отказ', async () => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cyborg-rowroot-')));
    after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const real = path.join(tmp, 'proj');
    fs.mkdirSync(path.join(real, 'sub'), { recursive: true });
    const link = path.join(tmp, 'link');
    fs.symlinkSync(real, link);
    const ports = { ...fakePorts({ allows: () => true }), exists: async (p: string) => fs.existsSync(p), realpath: (p: string) => fs.promises.realpath(p) };
    assert.equal(await checkRowPath({ root: link, rel: 'a.ts', kind: 'file' }, [real], false, ports), null);
    assert.equal(await checkRowPath({ root: path.join(link, 'sub'), rel: 'a.ts', kind: 'file' }, [real], false, ports), 'путь вне корней проекта');
    assert.equal(await checkRowPath({ root: link, rel: 'a.ts', kind: 'file' }, [real], true, ports), 'путь вне корней проекта');
    const { realpath: _none, ...noPort } = ports;
    assert.equal(await checkRowPath({ root: link, rel: 'a.ts', kind: 'file' }, [real], false, noPort), 'путь вне корней проекта');
    const failing = { ...ports, realpath: async () => { throw new Error('ENOENT'); } };
    assert.equal(await checkRowPath({ root: link, rel: 'a.ts', kind: 'file' }, [real], false, failing), 'путь вне корней проекта');
  });

  it('цель п.7.8: путь строки вне её корня строкой - физическая сверка allows только для пути', async () => {
    const ports = fakePorts();
    assert.equal(await checkRowPath(file('../x'), [ROOT], false, ports), null);
    assert.deepEqual(ports.calls, ['allows:/w/x']);
    assert.equal(await checkRowPath(file('../x'), [ROOT], false, fakePorts({ allows: () => false })), 'путь вне корней проекта');
  });

  it('цель п.7.36: удалённая сессия - путь сверяется с корнем строкой, без allows и раскрытия ссылок', async () => {
    const ports = fakePorts({ allows: () => false });
    const row: RowRef = { root: '/r', rel: 'link/x', kind: 'file' };
    assert.equal(await checkRowPath(row, ['/r'], true, ports), null);
    assert.deepEqual(ports.calls, []);
    assert.equal(await checkRowPath({ root: '/r', rel: '../x', kind: 'file' }, ['/r'], true, ports), 'путь вне корней проекта');
  });
});

describe('Значения действий: отказы без сети и текст агенту', () => {
  it('FR-22008: {pr} при offline не запрашивается и отказа не даёт (D-64)', async () => {
    const ports = fakePorts();
    const r = await resolveValues(['pr', 'branch'], ctxOf('bar', undefined, session()), ports, true);
    assert.deepEqual(r, { values: { branch: 'main' } });
    assert.ok(!ports.calls.includes('prs'));
  });

  it('FR-22009: путь с пробелом и кавычкой в тексте агенту - в shellQuote, прочее как есть', () => {
    const text = agentText(agent('Проверь {name} и {branch}'), { name: "it's a b.ts", branch: 'main' });
    assert.equal(text, "Проверь 'it'\\''s a b.ts' и main");
  });

  it('FR-22005: вставка без Enter в дереве без сессии - недоступна, с сессией - нет', async () => {
    const row = file('a.ts');
    assert.equal(await staticReason(agent('x {rel}', { submit: false }), ctxOf('tree', row), fakePorts()), 'вставка без Enter: нужна открытая сессия');
    assert.equal(await staticReason(agent('/review {rel}'), ctxOf('tree', row), fakePorts()), 'вставка без Enter: нужна открытая сессия');
    assert.equal(await staticReason(agent('x {rel}'), ctxOf('tree', row), fakePorts()), null);
    assert.equal(await staticReason(agent('x {rel}', { submit: false }), ctxOf('tree', row, session()), fakePorts()), null);
  });

  it('FR-22009: завершённая сессия - «сессия завершена», удалённая - текст агенту работает', async () => {
    const row = file('a.ts');
    assert.equal(await staticReason(agent('x {rel}'), ctxOf('tree', row, session({ exited: true })), fakePorts()), 'сессия завершена');
    assert.equal(await staticReason(agent('x {rel}'), ctxOf('tree', row, session({ remote: true })), fakePorts()), null);
  });

  it('FR-22005: консольный пункт в удалённой сессии - «в удалённой сессии консольных команд нет»; открыть - «в удалённой сессии недоступно»', async () => {
    const row = file('a.ts');
    const remote = session({ remote: true });
    const console: ActionRecord = agent('go', { kind: 'console', mode: 'background' });
    assert.equal(await staticReason(console, ctxOf('tree', row, remote), fakePorts()), 'в удалённой сессии консольных команд нет');
    const open = BUILTIN_TREE.find((r) => r.label === BUILTIN_LABELS.open) as ActionRecord;
    assert.equal(await staticReason(open, ctxOf('tree', row, remote), fakePorts()), 'в удалённой сессии недоступно');
  });

  it('FR-22003: вставка в сессию без открытой сессии - «нет открытой сессии»', async () => {
    const paste = BUILTIN_TREE.find((r) => r.label === BUILTIN_LABELS.paste) as ActionRecord;
    assert.equal(await staticReason(paste, ctxOf('tree', file('a.ts')), fakePorts()), 'нет открытой сессии');
    assert.equal(await staticReason(paste, ctxOf('tree', file('a.ts'), session({ exited: true })), fakePorts()), 'сессия завершена');
  });

  it('D-58: файла нет на диске - «файла нет на диске» у открытия', async () => {
    const open = BUILTIN_TREE.find((r) => r.label === BUILTIN_LABELS.open) as ActionRecord;
    const ports = { ...fakePorts(), exists: async () => false };
    assert.equal(await staticReason(open, ctxOf('tree', file('a.ts'), session()), ports), 'файла нет на диске');
  });

  it('FR-22008: {branch} без ветки - пункт выключен причиной, названа подстановка', async () => {
    const r = await staticReason(agent('ветка {branch}'), ctxOf('tree', file('a.ts'), session()), fakePorts({ branches: { [ROOT]: null } }));
    assert.ok(r?.includes('{branch}'));
  });

  it('FR-22008: ссылки сессии - jira ключ, url задачи', () => {
    // Ссылки сессии держит `sessions` метками (`cyborg.sessions.labels`), {task} берётся из них; url MR - `labels.mr.url`.
    assert.equal(taskValue({ task: { key: 'p\0jira:PROJ-2', title: 'PROJ-2' } }), 'PROJ-2');
    assert.equal(taskValue({ task: { key: 'p\0github:o/r#7', title: '#7', url: 'https://github.com/o/r/issues/7' } }), 'https://github.com/o/r/issues/7');
    assert.equal(taskValue({}), null);
    assert.equal(taskValue(null), null);
  });
});
