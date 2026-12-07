// Порт test/env-eval.test.ts ai-cyborg на `ctx.os.process.run` настоящего ядра. Отличия: окружение вычисления - окружение приложения плюс управляемое
// (`overlay`), домашний каталог берётся из HOME, паузу перед SIGKILL (2 с) держит ядро, «не запустилось» проверяется отказом `run`.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { evaluate, loginPath, type EvalOptions, type Run } from '../env-eval.ts';
import { FAKE_BIN, alive, kernel, sleep, tempDir } from './rig.ts';

const set = (values: Record<string, string>): NonNullable<EvalOptions['overlay']> => ({ set: new Map(Object.entries(values)), unset: new Set() });

async function rig(t: TestContext) {
  const k = await kernel(t, { FAKE_LOGIN_PATH: '/opt/login/bin:/usr/bin' });
  const opts = (over: Partial<EvalOptions> = {}): EvalOptions => ({ run: k.run, overlay: set({ ENVT_A: 'from-env' }), path: k.appEnv.PATH ?? '', signal: new AbortController().signal, ...over });
  return { ...k, opts };
}

const waitDead = async (pid: number): Promise<boolean> => {
  for (let i = 0; i < 100 && alive(pid); i++) await sleep(50);
  return !alive(pid);
};

describe('evaluate: значение', () => {
  it('stdout без одного завершающего перевода строки; внутренние переводы остаются', async (t) => {
    const { opts } = await rig(t);
    assert.deepEqual(await evaluate(String.raw`printf 'a\nb\n'`, opts()), { ok: true, value: 'a\nb' });
    assert.deepEqual(await evaluate(String.raw`printf 'a\n\n'`, opts()), { ok: true, value: 'a\n' });
    assert.deepEqual(await evaluate(String.raw`printf 'a\r\n'`, opts()), { ok: true, value: 'a' });
    assert.deepEqual(await evaluate(`printf 'no-newline'`, opts()), { ok: true, value: 'no-newline' });
  });

  it('окружение вычисления - управляемое, PATH - переданный, cwd - домашний каталог, stdin - /dev/null', async (t) => {
    const { opts, home } = await rig(t);
    assert.deepEqual(await evaluate('echo "$ENVT_A"', opts()), { ok: true, value: 'from-env' });
    assert.deepEqual(await evaluate('echo "$PATH"', opts({ path: '/x:/y:/usr/bin:/bin' })), { ok: true, value: '/x:/y:/usr/bin:/bin' });
    assert.deepEqual(await evaluate('pwd -P', opts()), { ok: true, value: home });
    assert.deepEqual(await evaluate('cat; echo after-eof', opts()), { ok: true, value: 'after-eof' });
  });

  it('управляемое с кавычками, переводом строки и знаками оболочки доходит как есть; снятое снято; в аргументах значений нет', async (t) => {
    const { run, opts } = await rig(t);
    const value = `a'b "c" $(echo no) \`x\`\nвторая строка`;
    const argv: string[] = [];
    const spy: Run = (program, args, options) => {
      argv.push(program, ...(args ?? []));
      return run(program, args, options);
    };
    const overlay = { set: new Map([['ENVT_A', value], ['UID', '5']]), unset: new Set(['ENVT_INHERITED']) };
    assert.deepEqual(await evaluate('printf %s "$ENVT_A|${ENVT_INHERITED-unset}"', opts({ run: spy, overlay })), { ok: true, value: `${value}|unset` });
    assert.equal(argv.join(' ').includes('вторая строка'), false);
  });

  it('утилита из каталога PATH вычисления находится: подставной pass', async (t) => {
    const { opts, appEnv } = await rig(t);
    const dir = tempDir(t, 'cyborg-pass-');
    fs.mkdirSync(path.join(dir, 'claude-agent'));
    fs.writeFileSync(path.join(dir, 'claude-agent', 'oauth'), 'sk-ant-oat01-FAKE\n');
    const over = { overlay: set({ FAKE_PASS_DIR: dir }), path: `${FAKE_BIN}:${appEnv.PATH}` };
    assert.deepEqual(await evaluate('pass show claude-agent/oauth', opts(over)), { ok: true, value: 'sk-ant-oat01-FAKE' });
    const miss = await evaluate('pass show nothing', opts(over));
    assert.equal(miss.ok, false);
    assert.match((miss as { stderr: string }).stderr, /not in the password store/);
  });
});

describe('evaluate: отказы', () => {
  it('ненулевой код - exit с хвостом stderr', async (t) => {
    const { opts } = await rig(t);
    const r = await evaluate('echo причина >&2; exit 3', opts());
    assert.deepEqual(r, { ok: false, reason: 'exit', stderr: 'причина\n' });
  });

  it('пустой вывод - empty; только перевод строки - тоже', async (t) => {
    const { opts } = await rig(t);
    assert.deepEqual(await evaluate('true', opts()), { ok: false, reason: 'empty', stderr: '' });
    assert.deepEqual(await evaluate('echo', opts()), { ok: false, reason: 'empty', stderr: '' });
  });

  it('NUL в выводе - nul', async (t) => {
    const { opts } = await rig(t);
    assert.deepEqual(await evaluate(String.raw`printf 'a\0b'`, opts()), { ok: false, reason: 'nul', stderr: '' });
  });

  it('вывод ровно 64 КиБ принят, на байт больше - overflow', async (t) => {
    const { opts } = await rig(t);
    const make = (n: number) => `head -c ${n} /dev/zero | tr '\\0' a`;
    const ok = await evaluate(make(64 * 1024), opts());
    assert.equal(ok.ok && ok.value.length, 64 * 1024);
    const over = await evaluate(make(64 * 1024 + 1), opts());
    assert.deepEqual(over, { ok: false, reason: 'overflow', stderr: '' });
  });

  it('предел вывода задаётся: больше - overflow', async (t) => {
    const { opts } = await rig(t);
    const r = await evaluate('yes | head -c 100000', opts({ maxBytes: 50 }));
    assert.equal(r.ok === false && r.reason, 'overflow');
  });

  it('таймаут: timeout, а группа процессов снята целиком, в том числе фоновый потомок', async (t) => {
    const { opts } = await rig(t);
    const pidFile = path.join(tempDir(t, 'cyborg-ev-'), 'pid');
    const started = Date.now();
    const r = await evaluate(`sleep 30 & echo $! > '${pidFile}'; wait`, opts({ timeoutMs: 500 }));
    assert.equal(r.ok === false && r.reason, 'timeout');
    assert.ok(Date.now() - started < 10_000);
    assert.equal(await waitDead(Number(fs.readFileSync(pidFile, 'utf8'))), true, 'фоновый sleep убит');
  });

  it('оболочка, игнорирующая SIGTERM, добивается SIGKILL после паузы', async (t) => {
    const { opts } = await rig(t);
    const started = Date.now();
    const r = await evaluate("trap '' TERM; sleep 30", opts({ timeoutMs: 200 }));
    assert.equal(r.ok === false && r.reason, 'timeout');
    assert.ok(Date.now() - started < 10_000);
  });

  it('отмена сигналом: cancelled, процесс снят; уже отменённый сигнал - сразу', async (t) => {
    const { opts } = await rig(t);
    const pidFile = path.join(tempDir(t, 'cyborg-ev-'), 'pid');
    const ac = new AbortController();
    const pending = evaluate(`echo $$ > '${pidFile}'; sleep 30`, opts({ signal: ac.signal }));
    for (let i = 0; i < 500 && !(fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim()); i++) await sleep(20);
    ac.abort();
    assert.equal(((await pending) as { reason?: string }).reason, 'cancelled');
    assert.equal(await waitDead(Number(fs.readFileSync(pidFile, 'utf8').trim())), true);
    assert.equal(((await evaluate('echo x', opts({ signal: ac.signal }))) as { reason?: string }).reason, 'cancelled');
  });

  it('фоновый остаток с перенаправленным выводом после выхода оболочки не задерживает ответ: значение отдано', async (t) => {
    const { opts } = await rig(t);
    const started = Date.now();
    const r = await evaluate('(sleep 30 >/dev/null 2>&1 &); echo ready', opts());
    assert.deepEqual(r, { ok: true, value: 'ready' });
    assert.ok(Date.now() - started < 10_000);
  });

  it('не запустилось - spawn с причиной, а не исключение', async (t) => {
    const { opts } = await rig(t);
    const boom: Run = () => Promise.reject(new Error('нет такой программы'));
    assert.deepEqual(await evaluate('x', opts({ run: boom })), { ok: false, reason: 'spawn', stderr: 'нет такой программы' });
  });

  it('хвост stderr ограничен 4 КиБ', async (t) => {
    const { opts } = await rig(t);
    const r = await evaluate("head -c 20000 /dev/zero | tr '\\0' e >&2; exit 1", opts());
    assert.equal(r.ok === false && r.stderr.length, 4096);
  });
});

describe('loginPath', () => {
  it('PATH логин-оболочки: последняя строка с «/» из её вывода', async (t) => {
    const { run } = await rig(t);
    assert.equal(await loginPath(run, path.join(FAKE_BIN, 'login-shell'), '/usr/bin:/bin'), '/opt/login/bin:/usr/bin');
  });

  it('оболочка не отвечает или выходит с ошибкой - унаследованный PATH', async (t) => {
    const { run } = await rig(t);
    assert.equal(await loginPath(run, '/nonexistent/shell', '/usr/bin:/bin'), '/usr/bin:/bin');
    assert.equal(await loginPath(run, '/bin/false', '/usr/bin:/bin'), '/usr/bin:/bin');
  });
});
