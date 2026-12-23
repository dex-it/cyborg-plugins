// Перенос test/action-jobs.test.ts ai-cyborg (0406ec7). Группу процессов, SIGTERM и SIGKILL через 2 с даёт `ctx.os.process.spawn` ядра:
// на настоящей оболочке стенд повторяет это поведение (`kernelLike`), а остаток группы после выхода команды снимает обёртка `JOB_SCRIPT`.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { accessSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { ActionJobs, JOB_SCRIPT, jobArgs, type JobProcess, type JobsDeps, type JobView } from '../action-jobs.ts';
import { toShellScript } from '../action-shell.ts';
import { initJobs, type JobsApi } from '../ui/jobs.ts';

class FakeChild implements JobProcess {
  data: ((chunk: Uint8Array) => void)[] = [];
  errors: ((text: string) => void)[] = [];
  exits: ((exit: { code: number | null; signal: string | null }) => void)[] = [];
  kills = 0;
  onData(l: (chunk: Uint8Array) => void) { this.data.push(l); }
  onStderr(l: (text: string) => void) { this.errors.push(l); }
  onExit(l: (exit: { code: number | null; signal: string | null }) => void) { this.exits.push(l); }
  kill() { this.kills++; }
  out(text: string) { for (const l of this.data) l(Buffer.from(text)); }
  exit(code: number | null, signal: string | null = null) { for (const l of this.exits) l({ code, signal }); }
}

const settle = () => new Promise((r) => setImmediate(r));

function rig(opts: { failSpawn?: string } = {}) {
  const children: FakeChild[] = [];
  const spawns: { args: string[]; cwd: string }[] = [];
  const emits: JobView[][] = [];
  const jobs = new ActionJobs({
    spawn: async (args, cwd) => {
      if (opts.failSpawn) throw new Error(opts.failSpawn);
      spawns.push({ args, cwd });
      const child = new FakeChild();
      children.push(child);
      return child;
    },
    emit: (list) => emits.push(list),
  });
  /** Запуск и ожидание, пока обещание spawn отдаст процесс. */
  const start = async (label: string, key = label) => {
    const out = jobs.start({ key, label, script: 'true', values: [], cwd: '/tmp' });
    await settle();
    return out;
  };
  return { jobs, children, spawns, emits, start };
}

describe('ActionJobs на подставном spawn', () => {
  it('ST-22005 AC-1: запуск - «Идёт: <подпись>», start не ждёт команду', async () => {
    const r = rig();
    assert.deepEqual(r.jobs.start({ key: 'k', label: 'Сон', script: 'true', values: [], cwd: '/tmp' }), { id: 1 });
    assert.deepEqual(r.jobs.list(), [{ id: 1, label: 'Сон', state: 'running', title: 'Идёт: Сон', lines: [] }]);
    assert.deepEqual(r.emits.at(-1), r.jobs.list());
    assert.equal(r.jobs.count(), 1);
    assert.deepEqual(r.spawns, [{ args: ['-lc', JOB_SCRIPT, 'cyborg-action', 'true'], cwd: '/tmp' }]);
  });

  it('ST-22005 AC-1: stderr в stdout и пустой ввод задаёт обёртка первой строкой, значения - отдельными аргументами после команды', () => {
    assert.equal(JOB_SCRIPT.split('\n')[0], 'exec </dev/null 2>&1');
    assert.deepEqual(jobArgs('echo "$1"', ['v w', '$(x)']), ['-lc', JOB_SCRIPT, 'cyborg-action', 'echo "$1"', 'v w', '$(x)']);
  });

  it('ST-22005 AC-2: «Остановить» - снятие группы один раз, итог «остановлено» по выходу', async () => {
    const r = rig();
    await r.start('Сон');
    r.jobs.stop(1);
    assert.equal(r.children[0].kills, 1);
    assert.equal(r.jobs.list()[0].state, 'running');
    r.children[0].exit(null, 'SIGKILL');
    assert.equal(r.jobs.list()[0].title, 'Сон: остановлено');
    assert.equal(r.jobs.count(), 0);
  });

  it('«Остановить», пока процесс ещё запускается, снимает его сразу после запуска', async () => {
    const r = rig();
    r.jobs.start({ key: 'k', label: 'Сон', script: 'true', values: [], cwd: '/tmp' });
    r.jobs.stop(1);
    await settle();
    assert.equal(r.children[0].kills, 1);
  });

  for (const [what, code, signal] of [['кодом 0', 0, null], ['кодом 143', 143, null], ['сигналом SIGTERM', null, 'SIGTERM'], ['сигналом SIGKILL', null, 'SIGKILL']] as const) {
    it(`цель п.7.2: остановленная команда, завершившаяся ${what}, - «остановлено»`, async () => {
      const r = rig();
      await r.start('Сборка');
      r.jobs.stop(1);
      r.children[0].exit(code, signal);
      assert.equal(r.jobs.list()[0].title, 'Сборка: остановлено');
    });
  }

  it('цель п.7.2: повторное «Остановить» второй раз группу не снимает, у завершённой - ничего', async () => {
    const r = rig();
    await r.start('a');
    r.jobs.stop(1);
    r.jobs.stop(1);
    assert.equal(r.children[0].kills, 1);
    r.children[0].exit(0);
    r.jobs.stop(1);
    r.jobs.stop(99);
    assert.equal(r.children[0].kills, 1);
  });

  it('цель п.7.22: второго итога нет', async () => {
    const r = rig();
    await r.start('a');
    r.children[0].exit(3);
    const n = r.emits.length;
    r.children[0].exit(null, 'SIGKILL');
    assert.equal(r.emits.length, n);
    assert.equal(r.jobs.list()[0].title, 'a: код выхода 3');
  });

  it('ST-22005 AC-4: без вывода - строка «вывода нет»', async () => {
    const r = rig();
    await r.start('a');
    r.children[0].exit(0);
    assert.deepEqual(r.jobs.list()[0].lines, ['вывода нет']);
  });

  it('ST-22005 AC-6: повтор той же записи с той же командой - «уже идёт» с номером уведомления; после итога - новый запуск', async () => {
    const r = rig();
    assert.deepEqual(await r.start('a', 'K'), { id: 1 });
    assert.deepEqual(await r.start('a', 'K'), { busy: 1 });
    assert.equal(r.spawns.length, 1);
    r.children[0].exit(0);
    assert.deepEqual(await r.start('a', 'K'), { id: 2 });
  });

  it('цель п.6.7: другой файл той же записи идёт параллельно, тот же - «уже идёт»', async () => {
    const r = rig();
    const key = (file: string, cwd = '/p') => JSON.stringify(['tree', 'Тест', `npm test ${file}`, cwd]);
    assert.deepEqual(await r.start('Тест', key('a.test.ts')), { id: 1 });
    assert.deepEqual(await r.start('Тест', key('b.test.ts')), { id: 2 });
    assert.deepEqual(await r.start('Тест', key('a.test.ts')), { busy: 1 });
    assert.deepEqual(await r.start('Тест', key('a.test.ts', '/q')), { id: 3 });
    assert.equal(r.jobs.count(), 3);
  });

  it('ST-22005 AC-7: реестр в главной части - новый вид получает «Идёт» из list(), команду это не трогает', async () => {
    const r = rig();
    await r.start('Сон');
    assert.deepEqual(r.jobs.list(), [{ id: 1, label: 'Сон', state: 'running', title: 'Идёт: Сон', lines: [] }]);
    assert.equal(r.children[0].kills, 0);
  });

  it('ST-22005 AC-9: реестр обращается только к spawn и emit', async () => {
    const touched = new Set<string>();
    const child = new FakeChild();
    const base: JobsDeps = { spawn: async () => child, emit() {} };
    const jobs = new ActionJobs(new Proxy(base, { get(t, p) { touched.add(String(p)); return t[p as keyof JobsDeps]; } }));
    jobs.start({ key: 'k', label: 'a', script: 'true', values: [], cwd: '/tmp' });
    await settle();
    child.out('x\n');
    child.exit(0);
    jobs.close(1);
    assert.deepEqual([...touched].sort(), ['emit', 'spawn']);
  });

  it('ST-22005 AC-10: десять команд с быстрым выводом - emit только на смене состояния, вывод по событиям data', async () => {
    const r = rig();
    for (let i = 0; i < 10; i++) await r.start(`j${i}`);
    assert.equal(r.emits.length, 10);
    for (const c of r.children) {
      assert.equal(c.data.length, 1);
      assert.equal(c.errors.length, 1);
      for (let k = 0; k < 2000; k++) c.out(`line ${k}\n`);
    }
    assert.equal(r.emits.length, 10);
    for (const c of r.children) c.exit(0);
    assert.equal(r.emits.length, 20);
    assert.deepEqual(r.jobs.list()[0].lines.at(-1), 'line 1999');
    assert.equal(r.jobs.list()[0].lines.length, 20);
  });

  it('цель п.7.35: в пути вывода нет синхронных вызовов - в action-jobs.ts нет «Sync(»', () => {
    assert.doesNotMatch(readFileSync(new URL('../action-jobs.ts', import.meta.url), 'utf8'), /Sync\(/);
  });

  it('цель п.7.27: spawn отказал - «не запущено: <причина>», «вывода нет»; без кода выхода - «завершено сигналом»', async () => {
    const r = rig({ failSpawn: 'нет оболочки' });
    assert.deepEqual(await r.start('a'), { id: 1 });
    assert.deepEqual(r.jobs.list(), [{ id: 1, label: 'a', state: 'done', title: 'a: не запущено: нет оболочки', lines: ['вывода нет'] }]);
    assert.equal(r.jobs.count(), 0);
    const s = rig();
    await s.start('b');
    s.children[0].exit(null, 'SIGSEGV');
    assert.equal(s.jobs.list()[0].title, 'b: завершено сигналом SIGSEGV');
  });

  it('цель п.7.28: уведомления в порядке запуска, без предела числа; «Закрыть» убирает только итог', async () => {
    const r = rig();
    for (let i = 0; i < 50; i++) await r.start(`j${i}`);
    assert.deepEqual(r.jobs.list().map((j) => j.id), Array.from({ length: 50 }, (_, i) => i + 1));
    r.jobs.close(2);
    assert.equal(r.jobs.list().length, 50);
    r.children[1].exit(0);
    r.jobs.close(2);
    assert.equal(r.jobs.list().length, 49);
    assert.ok(!r.jobs.list().some((j) => j.id === 2));
    assert.equal(r.emits.at(-1)?.length, 49);
  });

  it('цель п.7.28: команда, снятая выходом из Cyborg, итога не даёт', async () => {
    const r = rig();
    await r.start('a');
    const n = r.emits.length;
    r.jobs.killAll();
    r.children[0].exit(null, 'SIGKILL');
    assert.equal(r.emits.length, n);
  });

  it('цель п.7.29: killAll снимает все идущие группы, включая ещё запускающуюся', async () => {
    const r = rig();
    await r.start('a');
    await r.start('b');
    await r.start('c');
    r.children[2].exit(0);
    r.jobs.start({ key: 'd', label: 'd', script: 'true', values: [], cwd: '/tmp' });
    r.jobs.killAll();
    await settle();
    assert.deepEqual(r.children.map((c) => c.kills), [1, 1, 0, 1]);
  });
});

// Настоящая оболочка во временном каталоге с подставленным HOME.
const dirs: string[] = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

function home(): string {
  const d = mkdtempSync(join(tmpdir(), 'cyborg-jobs-'));
  dirs.push(d);
  return d;
}

/** Как `ctx.os.process.spawn` ядра: своя группа, выход - по закрытию вывода, `kill` - TERM группе и KILL через 2 с. */
function kernelLike(shell: string, env: Record<string, string>): JobsDeps['spawn'] {
  return (args, cwd) =>
    new Promise((resolve, reject) => {
      const child = spawn(shell, args, { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
      let closed = false;
      let timer: NodeJS.Timeout | undefined;
      const signal = (name: NodeJS.Signals) => { try { process.kill(-(child.pid as number), name); } catch { /* группы уже нет */ } };
      child.on('error', reject);
      child.on('spawn', () =>
        resolve({
          onData: (l) => child.stdout.on('data', l),
          onStderr: (l) => child.stderr.on('data', (c: Buffer) => l(c.toString())),
          onExit: (l) => child.on('close', (code, sig) => { closed = true; clearTimeout(timer); l({ code, signal: sig }); }),
          kill() {
            if (closed || timer) return;
            signal('SIGTERM');
            timer = setTimeout(() => signal('SIGKILL'), 2000);
          },
        }),
      );
    });
}

function realJobs(shell: string, h: string) {
  let wake: (() => void) | null = null;
  const jobs = new ActionJobs({ spawn: kernelLike(shell, { HOME: h, PATH: '/usr/bin:/bin', SHELL: shell }), emit: () => wake?.() });
  const done = (id: number, ms = 10_000): Promise<JobView> => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('итога нет')), ms);
    const check = (): void => {
      const v = jobs.list().find((j) => j.id === id);
      if (v?.state === 'done') { clearTimeout(t); wake = null; resolve(v); }
    };
    wake = check;
    check();
  });
  const start = (label: string, script: string, values: string[] = []) => (jobs.start({ key: label, label, script, values, cwd: h }) as { id: number }).id;
  return { jobs, done, start };
}

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const waitDead = async (pid: number, ms: number): Promise<boolean> => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (!alive(pid)) return true; await new Promise((r) => setTimeout(r, 50)); }
  return !alive(pid);
};
const pidFrom = async (file: string): Promise<number> => {
  for (let i = 0; i < 200; i++) {
    try { const pid = Number(readFileSync(file, 'utf8').trim()); if (pid > 0) return pid; } catch { /* ещё нет */ }
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`нет pid в ${file}`);
};
const present = (file: string): boolean => { try { accessSync(file); return true; } catch { return false; } };

const SHELLS = ['/bin/sh', '/bin/bash', '/bin/zsh', '/bin/dash'].filter(present);

for (const shell of SHELLS) {
  describe(`ActionJobs на настоящей оболочке ${shell}`, { skip: process.platform === 'win32', timeout: 60_000 }, () => {
    it('NFR-22001: имя с «$(echo pwned)», кавычками и «;» приходит в команду значением и не исполняется', async () => {
      const h = home();
      const name = `$(touch pwned) \`touch pwned2\`; touch pwned3 'x" *`;
      const made = toShellScript('printf "%s\\n" {name} "дважды {name}"', { name }, ['name']);
      assert.ok('script' in made);
      const r = realJobs(shell, h);
      const v = await r.done(r.start('Имя', made.script, made.args));
      assert.equal(v.title, 'Имя: код выхода 0');
      assert.deepEqual(v.lines, [name, `дважды ${name}`]);
      for (const file of ['pwned', 'pwned2', 'pwned3']) assert.equal(present(join(h, file)), false, file);
    });

    it('ST-22005 AC-1: stdout и stderr - один поток в порядке оболочки, ввод пуст, код выхода команды сохраняется', async () => {
      const h = home();
      const r = realJobs(shell, h);
      const v = await r.done(r.start('Поток', 'echo a; echo b >&2; echo c; cat; echo end; exit 7'));
      assert.deepEqual(v.lines, ['a', 'b', 'c', 'end']);
      assert.equal(v.title, 'Поток: код выхода 7');
    });

    it('ST-22005 AC-2: «Остановить» снимает всю группу, в том числе фонового потомка, игнорирующего SIGTERM, через 2 с', async () => {
      const h = home();
      const pidFile = join(h, 'pid');
      const r = realJobs(shell, h);
      const id = r.start('Сон', `trap '' TERM; sleep 60 & echo $! > '${pidFile}'; sleep 60; wait`);
      const child = await pidFrom(pidFile);
      const t0 = Date.now();
      r.jobs.stop(id);
      const v = await r.done(id);
      assert.equal(v.title, 'Сон: остановлено');
      assert.ok(await waitDead(child, 4000), 'фоновый потомок жив');
      assert.ok(Date.now() - t0 >= 1500, 'SIGKILL раньше 2 с');
    });

    it('«Остановить» обычную команду - итог сразу, без ожидания 2 с', async () => {
      const h = home();
      const pidFile = join(h, 'pid');
      const r = realJobs(shell, h);
      const id = r.start('Сон', `sleep 60 & echo $! > '${pidFile}'; wait`);
      const child = await pidFrom(pidFile);
      const t0 = Date.now();
      r.jobs.stop(id);
      assert.equal((await r.done(id)).title, 'Сон: остановлено');
      assert.ok(Date.now() - t0 < 1500);
      assert.ok(await waitDead(child, 1000));
    });

    it('цель п.7.22: команда вышла, фоновый потомок остался - итог сразу, потомок снят', async () => {
      const h = home();
      const pidFile = join(h, 'pid');
      const r = realJobs(shell, h);
      const t0 = Date.now();
      const v = await r.done(r.start('Хвост', `sleep 60 & echo $! > '${pidFile}'; echo готово`));
      assert.ok(Date.now() - t0 < 1500, 'итог ждал потомка');
      assert.equal(v.title, 'Хвост: код выхода 0');
      assert.deepEqual(v.lines, ['готово']);
      assert.ok(await waitDead(await pidFrom(pidFile), 4000), 'потомок жив');
    });

    it('цель п.7.22: оставшийся потомок глух к SIGTERM - снят SIGKILL, итог команды не меняется', async () => {
      const h = home();
      const pidFile = join(h, 'pid');
      const r = realJobs(shell, h);
      const v = await r.done(r.start('Глухой', `trap '' TERM; sleep 60 & echo $! > '${pidFile}'; echo готово`));
      assert.equal(v.title, 'Глухой: код выхода 0');
      assert.ok(await waitDead(await pidFrom(pidFile), 4000), 'потомок жив');
    });

    it('цель п.7.29: killAll снимает идущие группы', async () => {
      const h = home();
      const r = realJobs(shell, h);
      r.start('a', `sleep 60 & echo $! > '${join(h, 'a')}'; wait`);
      r.start('b', `sleep 60 & echo $! > '${join(h, 'b')}'; wait`);
      const pids = [await pidFrom(join(h, 'a')), await pidFrom(join(h, 'b'))];
      assert.equal(r.jobs.count(), 2);
      r.jobs.killAll();
      for (const p of pids) assert.ok(await waitDead(p, 3000));
    });
  });
}

describe('ActionJobs: профиль и отсутствие оболочки', { skip: process.platform === 'win32', timeout: 30_000 }, () => {
  it('ST-22004 AC-13: каталог из профиля логин-оболочки есть в итоге, шаблон - параметром', async () => {
    const h = home();
    writeFileSync(join(h, '.profile'), 'PATH="$HOME/from-profile:$PATH"; export PATH\n');
    const made = toShellScript('echo "$PATH"; echo {name}', { name: 'a b; touch x' }, ['name']);
    assert.ok('script' in made);
    const r = realJobs('/bin/sh', h);
    const v = await r.done(r.start('Путь', made.script, made.args));
    assert.equal(v.title, 'Путь: код выхода 0');
    assert.ok(v.lines[0].split(':').includes(join(h, 'from-profile')), v.lines.join('|'));
    assert.equal(v.lines[1], 'a b; touch x');
    assert.equal(present(join(h, 'x')), false);
  });

  it('цель п.7.27: оболочки нет - «не запущено: <причина>»', async () => {
    const h = home();
    const r = realJobs(join(h, 'no-shell'), h);
    assert.match((await r.done(r.start('Нет', 'true'))).title, /^Нет: не запущено: .*ENOENT/);
  });
});

// Интерфейс: поддельный DOM на уровне того, что трогает модуль.
class Node0 {
  className = '';
  textContent = '';
  type = '';
  disabled = false;
  dataset: Record<string, string> = {};
  attrs: Record<string, string> = {};
  children: Node0[] = [];
  scrolled: unknown[] = [];
  focused = 0;
  private listeners: Record<string, (() => void)[]> = {};
  readonly tag: string;
  constructor(tag: string) { this.tag = tag; }
  classList = {
    add: (c: string) => { if (!this.has(c)) this.className = `${this.className} ${c}`.trim(); },
    remove: (c: string) => { this.className = this.className.split(' ').filter((x) => x && x !== c).join(' '); },
  };
  has(c: string): boolean { return this.className.split(' ').includes(c); }
  setAttribute(k: string, v: string): void { this.attrs[k] = v; }
  append(...n: Node0[]): void { this.children.push(...n); }
  replaceChildren(...n: Node0[]): void { this.children = n; }
  addEventListener(t: string, fn: () => void): void { (this.listeners[t] ??= []).push(fn); }
  click(): void { for (const fn of this.listeners.click ?? []) fn(); }
  scrollIntoView(o: unknown): void { this.scrolled.push(o); }
  focus(): void { this.focused++; }
  all(): Node0[] { return [this, ...this.children.flatMap((c) => c.all())]; }
  find(pred: (n: Node0) => boolean): Node0 | undefined { return this.all().find(pred); }
}
(globalThis as { document?: unknown }).document = { createElement: (t: string) => new Node0(t) };

function uiRig(initial: JobView[], list?: JobsApi['list']) {
  const calls: string[] = [];
  let push: () => void = () => {};
  const current = { jobs: initial };
  const api: JobsApi = {
    list: list ?? (async () => current.jobs),
    stop: async (id) => { calls.push(`stop ${id}`); },
    close: async (id) => { calls.push(`close ${id}`); },
    onChange: (cb) => { push = cb; return { dispose() {} }; },
  };
  const host = new Node0('div');
  const ui = initJobs(host as unknown as HTMLElement, api);
  return { host, ui, calls, change: (jobs: JobView[]) => { current.jobs = jobs; push(); } };
}
const tick = () => new Promise((r) => setTimeout(r, 0));
const run1: JobView = { id: 1, label: 'Сон', state: 'running', title: 'Идёт: Сон', lines: [] };
const done2: JobView = { id: 2, label: 'Тест', state: 'done', title: 'Тест: код выхода 0', lines: ['a', 'b'] };

describe('уведомления фоновых команд в панели', () => {
  it('ST-22005 AC-1: «Идёт: <подпись>» с «Остановить», нажатие зовёт stop', async () => {
    const r = uiRig([run1]);
    await tick();
    const box = r.host.children[0];
    assert.equal(box.dataset.job, '1');
    assert.ok(box.find((n) => n.textContent === 'Идёт: Сон'));
    const stop = box.find((n) => n.tag === 'button');
    assert.equal(stop?.textContent, 'Остановить');
    stop?.click();
    await tick();
    assert.deepEqual(r.calls, ['stop 1']);
  });

  it('ST-22005 AC-7: панель после перезагрузки берёт реестр из главной части, итог - с «Закрыть» и строками', async () => {
    const r = uiRig([run1, done2]);
    await tick();
    assert.deepEqual(r.host.children.map((c) => c.dataset.job), ['1', '2']);
    const res = r.host.children[1];
    assert.ok(res.find((n) => n.textContent === 'Тест: код выхода 0'));
    assert.ok(res.find((n) => n.tag === 'pre' && n.textContent === 'a\nb'));
    const close = res.find((n) => n.tag === 'button');
    assert.equal(close?.textContent, 'Закрыть');
    close?.click();
    await tick();
    assert.deepEqual(r.calls, ['close 2']);
  });

  it('ST-22005 AC-7: запоздавший ответ на прежний запрос не затирает свежий', async () => {
    const answers: ((jobs: JobView[]) => void)[] = [];
    const r = uiRig([], () => new Promise<JobView[]>((resolve) => answers.push(resolve)));
    r.change([]);
    answers[1]([done2]);
    answers[0]([run1]);
    await tick();
    assert.deepEqual(r.host.children.map((c) => c.dataset.job), ['2']);
  });

  it('цель п.7.23: reveal прокручивает и подсвечивает уведомление, фокус не трогает', async () => {
    const r = uiRig([run1, done2]);
    await tick();
    r.ui.reveal(1);
    const box = r.host.children[0];
    assert.deepEqual(box.scrolled, [{ block: 'nearest' }]);
    assert.ok(box.has('flash'));
    assert.ok(r.host.all().every((n) => n.focused === 0));
  });

  it('цель п.7.23: reveal до прихода списка срабатывает, когда уведомление появилось', async () => {
    const r = uiRig([]);
    r.ui.reveal(1);
    r.change([run1]);
    await tick();
    assert.deepEqual(r.host.children[0].scrolled, [{ block: 'nearest' }]);
  });
});
