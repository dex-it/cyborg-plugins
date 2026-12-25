// `cyborg.terminal` и файл окружения запуска (FR-22012, FR-21005, FR-18006). Перенос утверждений `test/action-terminal.test.ts` и части «управляемое окружение терминала» `test/run-file.test.ts` ai-cyborg:
// скрипты исполняются настоящим `sh`, окно эмулятора и Terminal.app заменены тем же разбором аргументов, что делают они.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { RunApprovals } from '../run-approvals.ts';
import { createRunner } from '../run-file.ts';
import { managedOverlay, sweepTemp, TEMP_DIR, TEMP_TTL_MS } from '../run-host.ts';
import { envFileText, MAC_SCRIPT, noTerminalMessage, RUN_SCRIPT, shQuote, terminalLaunch, terminalOrder, TERMINALS, commandText, visible } from '../run-text.ts';
import { createTerminal } from '../terminal.ts';
import { fileStore, nodeHost, type NodeHost } from './run-kit.ts';

let base: string;
let home: string;
let envDir: string;
beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cyborg-aterm-')));
  home = path.join(base, 'home');
  envDir = path.join(base, 'run env');
  fs.mkdirSync(home);
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

const childEnv = (): NodeJS.ProcessEnv => ({ PATH: '/usr/bin:/bin', HOME: home, SHELL: '/bin/sh' });
const action = (script: string, ...values: string[]): string[] => ['/bin/sh', '-lc', script, 'cyborg-action', ...values];
const mkdir = (name: string): string => {
  const dir = path.join(base, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};
const listAll = (dir: string): string[] => (fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).map(String) : []);
const hostFor = (platform: 'linux' | 'darwin', extra: { shell?: string; terminal?: { name: string } | null } = {}): NodeHost =>
  nodeHost({ roots: [base], tempDir: envDir, platform, shell: '/bin/sh', terminal: { name: 'kitty' }, ...extra });

/** Эмулятор kitty принимает argv поэлементно: тест исполняет его так же, отвечая Enter на ожидание. */
function runLinux(args: readonly string[]): string {
  const out = spawnSync(args[0] as string, args.slice(1), { input: '\n', env: childEnv(), encoding: 'utf8', cwd: base });
  return out.stdout + out.stderr;
}

/** Terminal.app исполняет «exec» и quoted form of каждого аргумента osascript в логин-оболочке. */
function runMac(args: readonly string[]): string {
  const head = MAC_SCRIPT.flatMap((line) => ['-e', line]);
  assert.deepEqual(args.slice(0, head.length), head);
  const command = ['exec', ...args.slice(head.length).map(shQuote)].join(' ');
  const out = spawnSync('/bin/sh', ['-c', command], { input: '\n', env: childEnv(), encoding: 'utf8', cwd: base });
  return out.stdout + out.stderr;
}

const last = (host: NodeHost) => host.launches.at(-1) ?? assert.fail('запуска не было');

describe('cyborg.terminal: команда действия в окне терминала', () => {
  it('ST-22004 AC-1 linux: окно эмулятора открыто в корне дерева, после команды код выхода и ожидание Enter; файла запуска нет', async () => {
    const root = mkdir('repo');
    const host = hostFor('linux');
    const terminal = createTerminal(host);
    assert.deepEqual(await terminal.run({ argv: action('pwd'), cwd: root }), { ok: true });
    assert.equal(last(host).program, 'kitty');
    assert.equal(last(host).cwd, root);
    const out = runLinux(last(host).args);
    assert.match(out, new RegExp(`^${root}$`, 'm'));
    assert.match(out, /\[Код выхода 0\] Нажмите Enter, чтобы закрыть окно/);
    await terminal.run({ argv: action('exit 3'), cwd: root });
    assert.match(runLinux(last(host).args), /\[Код выхода 3\] Нажмите Enter/);
    assert.deepEqual(host.temps, [], 'файл запуска пишется только на macOS');
  });

  it('ST-22004 AC-1 darwin: Terminal.app открыт в корне дерева; файл запуска 0600 в каталоге 0700 убирает себя после чтения', async () => {
    const root = mkdir('repo');
    const host = hostFor('darwin');
    const terminal = createTerminal(host);
    assert.deepEqual(await terminal.run({ argv: action('pwd'), cwd: root }), { ok: true });
    const launch = last(host).args.at(-1) as string;
    assert.equal(path.dirname(path.dirname(launch)), envDir);
    assert.equal(fs.statSync(launch).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(launch)).mode & 0o777, 0o700);
    const out = runMac(last(host).args);
    assert.match(out, new RegExp(`^${root}$`, 'm'));
    assert.match(out, /\[Код выхода 0\] Нажмите Enter, чтобы закрыть окно/);
    assert.deepEqual(listAll(envDir), [], 'файл запуска и его каталог убраны после чтения');
    await terminal.run({ argv: action('exit 4'), cwd: root });
    assert.match(runMac(last(host).args), /\[Код выхода 4\] Нажмите Enter/);
  });

  for (const platform of ['linux', 'darwin'] as const) {
    it(`${platform}: имя файла и каталога с обратной косой чертой, кавычкой и $(...) не становятся текстом команды, значения доходят данными`, async () => {
      const root = mkdir("we\\ir'd $(touch X1); d");
      const file = path.join(root, "a\\b'$(touch X2);\\'c \\.ts");
      const host = hostFor(platform);
      assert.deepEqual(await createTerminal(host).run({ argv: action('printf "<%s>\\n" "$1"; pwd', file), cwd: root }), { ok: true });
      if (platform === 'darwin') assert.ok(last(host).args.every((a) => !a.includes('\\') && !a.includes('X2')), 'osascript получает только путь файла запуска');
      const out = (platform === 'darwin' ? runMac : runLinux)(last(host).args);
      assert.ok(out.includes(`<${file}>\n`), out);
      assert.match(out, /\[Код выхода 0\]/);
      assert.ok(out.split('\n').includes(root), out);
      assert.deepEqual(listAll(base).filter((n) => ['X1', 'X2'].includes(path.basename(n))), [], 'текст из имени не исполнен');
    });

    it(`${platform}: управляемые переменные доходят файлом env.sh, а не аргументами; файл применён и удалён`, async () => {
      const root = mkdir('repo');
      const host = hostFor(platform);
      host.managed = { set: { ENVT_SECRET: "tok'en $x" }, unset: ['HOME'] };
      assert.deepEqual(await createTerminal(host).run({ argv: ['/bin/sh', '-c', 'echo "[$ENVT_SECRET][${HOME-unset}]"'], cwd: root }), { ok: true });
      const envFile = host.temps.find((f) => f.endsWith('/env.sh')) as string;
      assert.equal(fs.statSync(envFile).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.dirname(envFile)).mode & 0o777, 0o700);
      assert.equal(last(host).args.join(' ').includes('tok'), false, 'значения нет в аргументах');
      if (platform === 'linux') assert.equal(last(host).args[last(host).args.indexOf('cyborg-run') + 1], envFile, 'путь - первый аргумент скрипта');
      else assert.equal(fs.readFileSync(last(host).args.at(-1) as string, 'utf8').includes('tok'), false, 'в файле запуска только путь env.sh');
      const out = (platform === 'darwin' ? runMac : runLinux)(last(host).args);
      assert.match(out, /^\[tok'en \$x\]\[unset\]$/m);
      assert.deepEqual(listAll(envDir), []);
    });

    it(`${platform}: отказ эмулятора убирает временные файлы`, async () => {
      const host = hostFor(platform);
      host.managed = { set: { ENVT_A: '1' }, unset: [] };
      host.launchResult = { error: 'не открылся' };
      assert.deepEqual(await createTerminal(host).run({ argv: ['true'], cwd: mkdir('repo') }), { error: 'не открылся' });
      assert.deepEqual(listAll(envDir), []);
    });
  }

  it('то, что мешает запуску, называет unavailable до одобрения и без записи на диск: другая ОС, fish, нет эмулятора', async () => {
    const win = nodeHost({ roots: [base], tempDir: envDir, platform: 'win32' });
    assert.equal(await createTerminal(win).unavailable(), 'Запуск в терминале есть на macOS и Linux');
    assert.match((await createTerminal(hostFor('darwin', { shell: '/usr/bin/fish' })).unavailable()) ?? '', /^Логин-оболочка fish /);
    const none = hostFor('linux', { terminal: null });
    assert.equal(await createTerminal(none).unavailable(), noTerminalMessage());
    assert.deepEqual(await createTerminal(none).run({ argv: ['true'], cwd: base }), { error: noTerminalMessage() });
    assert.equal(await createTerminal(hostFor('darwin', { terminal: null })).unavailable(), null, 'на macOS эмулятор не ищется');
    assert.deepEqual([...none.temps, ...none.launches], []);
  });

  it('негодный запрос и каталог, которого нет, - отказ без запуска', async () => {
    const host = hostFor('linux');
    const terminal = createTerminal(host);
    for (const bad of [undefined, { argv: [], cwd: base }, { argv: 'ls', cwd: base }, { argv: ['a\0'], cwd: base }, { argv: ['ls'], cwd: 'rel' }, { argv: [''], cwd: base }])
      assert.ok('error' in (await terminal.run(bad as never)), JSON.stringify(bad));
    assert.ok('error' in (await terminal.run({ argv: ['ls'], cwd: path.join(base, 'gone') })));
    assert.deepEqual(host.launches, []);
  });
});

describe('cyborg.terminal: подтверждение человека перед каждым запуском', () => {
  const overlay = { set: { ENVT_SECRET: 'tok-value' }, unset: ['ENVT_GONE'] };
  const nothingStarted = (host: NodeHost): void => {
    assert.deepEqual(host.launches, []);
    assert.deepEqual(host.temps, []);
    assert.deepEqual(listAll(envDir), []);
  };

  for (const platform of ['linux', 'darwin'] as const) {
    it(`${platform}: отказ человека - не запущено и на диске ничего`, async () => {
      const host = hostFor(platform);
      host.managed = overlay;
      host.answer = false;
      assert.deepEqual(await createTerminal(host).run({ argv: ['true'], cwd: mkdir('repo') }), { error: 'Команда не запущена: запуск не подтверждён' });
      assert.equal(host.commands.length, 1);
      nothingStarted(host);
    });
  }

  it('окна нет: вопрос отклонён - не запущено; ответ не «да» (undefined) - не запущено', async () => {
    const host = hostFor('linux');
    host.answer = () => Promise.reject(new Error('окна нет'));
    assert.deepEqual(await createTerminal(host).run({ argv: ['true'], cwd: mkdir('repo') }), { error: 'Команда не запущена: окна нет' });
    host.answer = () => undefined as unknown as boolean;
    assert.ok('error' in (await createTerminal(host).run({ argv: ['true'], cwd: mkdir('repo') })));
    nothingStarted(host);
  });

  it('вопрос задаётся каждый раз, и в нём программа, аргументы, каталог и имена переменных без значений', async () => {
    const root = mkdir('repo');
    const host = hostFor('linux');
    host.managed = overlay;
    const terminal = createTerminal(host);
    await terminal.run({ argv: ['git', 'push', '--force'], cwd: root });
    await terminal.run({ argv: ['git', 'push', '--force'], cwd: root });
    assert.equal(host.commands.length, 2);
    assert.deepEqual(host.commands[0], { argv: ['git', 'push', '--force'], cwd: root, set: ['ENVT_SECRET'], unset: ['ENVT_GONE'] });
    const { detail } = commandText(host.commands[0] as never);
    for (const part of ['Программа: "git"', '1: "push"', '2: "--force"', `Каталог: "${root}"`, 'Добавляемые переменные: ENVT_SECRET', 'Снимаемые переменные: ENVT_GONE']) assert.ok(detail.includes(part), part);
    assert.equal(detail.includes('tok-value'), false);
  });

  it('запускается ровно показанное: запрос и набор переменных, изменённые во время вопроса, не действуют', async () => {
    const root = mkdir('repo');
    const host = hostFor('linux');
    host.managed = overlay;
    const argv = ['echo', 'shown'];
    host.answer = () => {
      argv[1] = 'swapped';
      host.managed = { set: { LATE: '1' }, unset: [] };
      return true;
    };
    assert.deepEqual(await createTerminal(host).run({ argv, cwd: root }), { ok: true });
    assert.deepEqual(last(host).args.slice(-2), ['echo', 'shown']);
    const text = fs.readFileSync(host.temps[0] as string, 'utf8');
    assert.ok(text.includes('ENVT_SECRET') && !text.includes('LATE'), text);
  });

  it('каталог подменён ссылкой, пока человек решал, - не запущено', async () => {
    const root = mkdir('repo');
    const other = mkdir('other');
    const host = hostFor('linux');
    host.answer = () => {
      fs.rmSync(root, { recursive: true });
      fs.symlinkSync(other, root);
      return true;
    };
    assert.deepEqual(await createTerminal(host).run({ argv: ['true'], cwd: root }), { error: 'Каталог изменился, пока вы решали: запуск отменён' });
    nothingStarted(host);
  });

  it('управляющие, невидимые и переставляющие символы показаны кодами; кавычка, черта и пробел за пробелом не сливаются', () => {
    assert.equal(visible('a\nb\u001b[31m'), '"a\\u{a}b\\u{1b}[31m"');
    assert.equal(visible('x\u202egpj.sh\u200b\u00a0\ufeff\u3164'), '"x\\u{202e}gpj.sh\\u{200b}\\u{a0}\\u{feff}\\u{3164}"');
    assert.equal(visible('a  "b" \\u{a}'), '"a \\u{20}\\"b\\" \\\\u{a}"');
    assert.equal(visible('обычный текст'), '"обычный текст"');
    const { detail } = commandText({ argv: ['sh', 'a\nКаталог: "/safe"'], cwd: '/real', set: [], unset: [] });
    assert.equal(detail.split('\n').filter((line) => line.startsWith('Каталог:')).length, 1, 'аргумент не подделывает строку окна');
  });

  it('runFile по контракту: прежнее одобрение кнопки не действует и новое не пишется; отказ - не запущено', async () => {
    const file = path.join(base, 'a.sh');
    fs.writeFileSync(file, 'echo hi\n');
    let writes = 0;
    const approvals = new RunApprovals(fileStore(path.join(base, 'approvals.json'), () => void writes++), () => undefined);
    const host = hostFor('linux');
    const runner = createRunner(host);
    assert.deepEqual(await runner.run(file, approvals), { ok: true });
    host.answer = false;
    assert.deepEqual(await runner.run(file, approvals, true), { cancelled: true });
    assert.equal(host.launches.length, 1);
    host.answer = true;
    assert.deepEqual(await runner.run(file, approvals, true), { ok: true });
    assert.deepEqual(await runner.run(file, approvals, true), { ok: true });
    assert.equal(host.commands.length, 3);
    assert.deepEqual(host.commands[0]?.argv, ['bash', file]);
    assert.equal(writes, 1, 'одобрение записано только кнопкой');
  });
});

describe('cyborg.terminal: runTrusted - согласие уже взял плагин поставки (HA-2215)', () => {
  for (const platform of ['linux', 'darwin'] as const) {
    it(`${platform}: без вопроса, запускается переданное в физическом каталоге; run после этого спрашивает`, async () => {
      const root = mkdir('repo');
      const link = path.join(base, 'link');
      fs.symlinkSync(root, link);
      const host = hostFor(platform);
      const terminal = createTerminal(host);
      assert.deepEqual(await terminal.runTrusted?.({ argv: ['echo', 'hi'], cwd: link }), { ok: true });
      assert.equal(host.commands.length, 0);
      assert.equal(last(host).cwd, root);
      await terminal.run({ argv: ['echo', 'hi'], cwd: root });
      assert.equal(host.commands.length, 1);
    });
  }

  it('проверки те же, что у run: негодная команда, нет каталога, нет эмулятора - отказ без запуска', async () => {
    const host = hostFor('linux');
    const terminal = createTerminal(host);
    for (const bad of [undefined, { argv: [], cwd: base }, { argv: ['ls'], cwd: 'rel' }, { argv: ['ls'], cwd: path.join(base, 'gone') }]) assert.ok('error' in ((await terminal.runTrusted?.(bad as never)) ?? {}), JSON.stringify(bad));
    assert.deepEqual(await createTerminal(hostFor('linux', { terminal: null })).runTrusted?.({ argv: ['true'], cwd: base }), { error: noTerminalMessage() });
    assert.deepEqual(host.launches, []);
  });
});

describe('«Запустить»: управляемое окружение терминала', () => {
  const overlay = { set: { ENVT_SECRET: "tok'en $1" }, unset: ['ENVT_GONE'] };
  const script = (): string => {
    const file = path.join(base, 'a.sh');
    fs.writeFileSync(file, 'echo hi\n');
    return file;
  };
  const approvals = (): RunApprovals => new RunApprovals(fileStore(path.join(base, 'approvals.json')), () => undefined);
  const envArg = (host: NodeHost): string => last(host).args[last(host).args.indexOf('cyborg-run') + 1] as string;

  it('файл окружения 0600 в каталоге 0700 передан скрипту первым аргументом; значение в argv не попадает', async () => {
    const host = hostFor('linux');
    host.managed = overlay;
    assert.deepEqual(await createRunner(host).run(script(), approvals()), { ok: true });
    const file = envArg(host);
    assert.equal(path.dirname(path.dirname(file)), envDir);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
    const text = fs.readFileSync(file, 'utf8');
    assert.match(text, /^unset ENVT_GONE$/m);
    assert.ok(text.includes(`export ENVT_SECRET=${shQuote("tok'en $1")}`));
    assert.equal(last(host).args.join(' ').includes('tok'), false);
    assert.equal(last(host).args.includes('ENVT_SECRET'), false);
  });

  it('без управляемых переменных файла нет, скрипту уходит пустой аргумент', async () => {
    const host = hostFor('linux');
    await createRunner(host).run(script(), approvals());
    assert.equal(envArg(host), '');
    assert.deepEqual(listAll(envDir), []);
  });

  it('файл пишется после одобрения: отказ человека не оставляет ни файла, ни каталога', async () => {
    const host = hostFor('linux');
    host.managed = overlay;
    host.answer = false;
    assert.deepEqual(await createRunner(host).run(script(), approvals()), { cancelled: true });
    assert.deepEqual(listAll(envDir), []);
  });

  it('отказ запуска эмулятора убирает файл окружения', async () => {
    const host = hostFor('linux');
    host.managed = overlay;
    host.launchResult = { error: 'нет эмулятора' };
    assert.deepEqual(await createRunner(host).run(script(), approvals()), { error: 'нет эмулятора' });
    assert.deepEqual(listAll(envDir), []);
  });

  it('файл окружения читается до запуска и удаляется вместе с каталогом; снятая переменная у команды отсутствует', () => {
    const dir = mkdir('run-env-x/1-a');
    const file = path.join(dir, 'env.sh');
    fs.writeFileSync(file, envFileText({ set: { MANAGED_A: "va'l $x" }, unset: ['GONE_B'] }), { mode: 0o600 });
    const r = spawnSync('bash', ['-c', RUN_SCRIPT, 'cyborg-run', file, base, 'bash', '-c', 'echo "a=$MANAGED_A b=${GONE_B-unset}"'], { input: '', encoding: 'utf8', env: { PATH: process.env.PATH, GONE_B: 'inherited' } });
    assert.match(r.stdout, /a=va'l \$x b=unset/);
    assert.equal(fs.existsSync(file), false);
    assert.equal(fs.existsSync(dir), false);
  });

  it('имя переменной не из sh в файл не попадает; пустой набор - пустой текст', () => {
    assert.equal(envFileText({ set: { 'A;rm': '1', '1B': '2' }, unset: ['$(x)'] }), '');
    assert.equal(envFileText({ set: {}, unset: [] }), '');
    assert.equal('error' in terminalLaunch('linux', '/bin/sh', '/d', ['x'], { name: 'kitty' }, '/e/env.sh'), false);
  });

  it('FR-21005: TERMINAL берётся с учётом «Окружения»: выбранное старше унаследованного, снятое не берётся; названный эмулятор из перечня идёт первым', async () => {
    const host = hostFor('linux');
    host.ownTerminalVar = 'xterm';
    await createTerminal(host).unavailable();
    host.managed = { set: { TERMINAL: '/usr/bin/foot' }, unset: [] };
    await createTerminal(host).unavailable();
    host.managed = { set: {}, unset: ['TERMINAL'] };
    await createTerminal(host).unavailable();
    assert.deepEqual(host.asked, ['xterm', '/usr/bin/foot', undefined]);
    assert.equal(terminalOrder('/usr/bin/foot')[0], 'foot');
    assert.deepEqual([...terminalOrder('/usr/bin/foot')].sort(), [...TERMINALS].sort());
    assert.deepEqual(terminalOrder('ghostty'), [...TERMINALS], 'чужая программа не запускается');
    assert.deepEqual(terminalOrder(undefined), [...TERMINALS]);
  });
});

describe('уборка остатков', () => {
  it('при подъёме убираются каталоги старше срока, свежие остаются', async () => {
    const dir = path.join(base, TEMP_DIR);
    const old = mkdir(`${TEMP_DIR}/run-old`);
    const fresh = mkdir(`${TEMP_DIR}/run-new`);
    const past = new Date(Date.now() - TEMP_TTL_MS - 1000);
    fs.utimesSync(old, past, past);
    const ctx = {
      os: {
        paths: { temp: base },
        fs: {
          list: async (d: string) => fs.readdirSync(d).map((name) => ({ name, kind: 'dir' })),
          stat: async (p: string) => fs.statSync(p),
          remove: async (p: string) => fs.rmSync(p, { recursive: true, force: true }),
        },
      },
    } as never;
    await sweepTemp(ctx);
    assert.deepEqual(fs.readdirSync(dir), [path.basename(fresh)]);
  });
});

describe('управляемое окружение из cyborg.env (FR-21005)', () => {
  const ctxWith = (provider: unknown) => ({ contracts: { get: () => provider } }) as unknown as Parameters<typeof managedOverlay>[0];

  it('поставщика нет - пустой слой, файла окружения не будет', async () => {
    assert.deepEqual(await managedOverlay(ctxWith(undefined)), { set: {}, unset: [] });
  });

  it('пока идёт стартовое вычисление, неполный снимок не берётся', async () => {
    let asked = 0;
    const provider = { snapshot: async () => (++asked < 3 ? { set: {}, unset: [], starting: true } : { set: { TOKEN: 'x' }, unset: ['PROXY'], starting: false }) };
    assert.deepEqual(await managedOverlay(ctxWith(provider), 1), { set: { TOKEN: 'x' }, unset: ['PROXY'] });
    assert.equal(asked, 3);
  });
});
