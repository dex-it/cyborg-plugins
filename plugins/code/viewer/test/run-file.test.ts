// Фича 18 «Запуск файла»: тесты `run-file.test.ts` ai-cyborg с теми же утверждениями. Меняются способ доступа (путь, бит исполнения, хэш и запуск идут через `RunHost`, окно - через `ctx.dialogs`)
// и то, чего в плагине нет: `$TERMINAL` и поиск эмулятора по PATH с проверкой бита (ядро запускает только программы из манифеста, эмулятор ищет `sh -c 'command -v'`).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { CHANNELS } from '../index.ts';
import { RunApprovals } from '../run-approvals.ts';
import { createRunner, runnableOf, type RunReply } from '../run-file.ts';
import { hostOf, LAUNCH_GRACE_MS, showNotRun } from '../run-host.ts';
import { displayCommand, noTerminalMessage, RUN_SCRIPT, shellQuote, shQuote, termArgs, terminalLaunch, TERMINALS, warningText, type RunWarning } from '../run-text.ts';
import { shQuote as sessionsShQuote } from '../../../sessions/sessions/ui/shell-quote.ts';
import { shQuote as agentdShQuote } from '../../../../companions/agentd/src/shared/shell-quote.ts';
import { fileStore, isRoot, nodeHost, type NodeHost } from './run-kit.ts';

let base: string;
beforeEach(() => void (base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cyborg-run-')))));
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

const write = (name: string, content: string | Buffer, mode = 0o644): string => {
  const file = path.join(base, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  fs.chmodSync(file, mode);
  return file;
};
const runnable = (file: string, host: NodeHost = nodeHost({ roots: [base] })) => runnableOf(host, file);

describe('runnableOf', () => {
  it('бит исполнения: запускается сам файл', { skip: isRoot }, async () => {
    const f = write('a.txt', 'x', 0o755);
    assert.deepEqual(await runnable(f), [f]);
  });

  it('бит и shebang: исполняет ядро, argv - сам файл', { skip: isRoot }, async () => {
    const f = write('a', '#!/bin/sh\n', 0o755);
    assert.deepEqual(await runnable(f), [f]);
  });

  it('без бита, shebang: интерпретатор из shebang', async () => {
    const f = write('a', '#!/usr/bin/env python3\nprint(1)\n');
    assert.deepEqual(await runnable(f), ['/usr/bin/env', 'python3', f]);
  });

  it('shebang с аргументами - один аргумент, как в Linux', async () => {
    const f = write('a', '#!/bin/bash -e -x\n');
    assert.deepEqual(await runnable(f), ['/bin/bash', '-e -x', f]);
  });

  it('shebang из одной строки без перевода строки', async () => {
    const f = write('a', '#!/bin/sh');
    assert.deepEqual(await runnable(f), ['/bin/sh', f]);
  });

  it('негодный shebang: относительный, пустой, управляющие символы, не UTF-8, длинный', async () => {
    for (const [i, head] of ['#!python3\n', '#!\n', '#!/bin/sh\r\n', '#!/bin/sh\t-e\n', '#!/bin/sh‮\n'].entries()) {
      assert.equal(await runnable(write(`s${i}.sh`, head)), null, JSON.stringify(head));
    }
    assert.equal(await runnable(write('bin.sh', Buffer.from([0x23, 0x21, 0x2f, 0xff, 0xfe, 0x0a]))), null);
    assert.equal(await runnable(write('long.sh', `#!/${'a'.repeat(300)}\n`)), null);
  });

  it('вторая строка с #! не читается', async () => {
    const f = write('a', '#!/bin/sh\n#!/bin/evil\n');
    assert.deepEqual(await runnable(f), ['/bin/sh', f]);
  });

  it('без бита и shebang - по расширению', async () => {
    for (const [name, cmd] of [['a.sh', 'bash'], ['a.py', 'python3'], ['a.js', 'node'], ['a.mjs', 'node'], ['a.cjs', 'node'], ['A.CJS', 'node']] as const) {
      const f = write(name, 'x');
      assert.deepEqual(await runnable(f), [cmd, f], name);
    }
  });

  it('.ts, .txt, без расширения и каталог - не запускаются', async () => {
    for (const name of ['a.ts', 'a.txt', 'Makefile']) assert.equal(await runnable(write(name, 'x')), null, name);
    const dir = path.join(base, 'dir.sh');
    fs.mkdirSync(dir);
    fs.chmodSync(dir, 0o755);
    assert.equal(await runnable(dir), null);
  });

  it('имя с переводом строки - не запускаемый', async () => {
    assert.equal(await runnable(write('a\nb.sh', 'x')), null);
  });

  it('двоичный файл больше 5 МБ с битом - запускаемый, без бита - нет', { skip: isRoot }, async () => {
    const big = write('big', Buffer.alloc(6 * 1024 * 1024), 0o755);
    assert.deepEqual(await runnable(big), [big]);
    assert.equal(await runnable(write('big2', Buffer.alloc(6 * 1024 * 1024))), null);
  });

  it('точка в имени каталога не делает расширением хвост пути', async () => {
    assert.equal(await runnable(write('v1.2/Makefile', 'x')), null);
  });
});

describe('RunApprovals', () => {
  const H1 = 'a'.repeat(64);
  const H2 = 'b'.repeat(64);
  const A1 = { sha256: H1, command: ['bash', '/x'] };
  const A2 = { sha256: H2, command: ['/x'] };
  const store = () => new RunApprovals(fileStore(path.join(base, 'ap.json')));

  it('нет записи, тот же хэш, другой хэш заменяет прежний', async () => {
    const a = store();
    assert.equal(await a.get('/x'), undefined);
    assert.equal(await a.set('/x', A1), true);
    assert.deepEqual(await a.get('/x'), A1);
    await a.set('/x', A2);
    assert.deepEqual(await a.get('/x'), A2);
    assert.equal(fs.readFileSync(path.join(base, 'ap.json'), 'utf8').includes(H1), false);
  });

  it('переживает пересоздание', async () => {
    await store().set('/x', A1);
    assert.deepEqual(await store().get('/x'), A1);
  });

  it('битый файл, не объект, плохие записи - пусто', async () => {
    const file = path.join(base, 'ap.json');
    const a = store();
    for (const text of ['{oops', '[]', 'null', '"x"']) {
      fs.writeFileSync(file, text);
      assert.equal(await a.get('/x'), undefined, text);
    }
    fs.writeFileSync(file, JSON.stringify({ '/x': { sha256: 'zz', command: ['a'] }, rel: A1, '/y': A1, '/old': H1, '/nocmd': { sha256: H1, command: [] }, '/badcmd': { sha256: H1, command: [1] } }));
    for (const key of ['/x', 'rel', '/old', '/nocmd', '/badcmd']) assert.equal(await a.get(key), undefined, key);
    assert.deepEqual(await a.get('/y'), A1);
    await a.set('/z', A2);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')) as object), ['/y', '/z']);
  });

  it('сбой записи: false, не бросает, причина в журнал', async () => {
    const logged: string[] = [];
    const a = new RunApprovals({ read: async () => undefined, write: async () => Promise.reject(new Error('EACCES')) }, (m) => logged.push(m));
    assert.equal(await a.set('/x', A1), false);
    assert.equal(await a.get('/x'), undefined);
    assert.match(logged[0] ?? '', /EACCES/);
  });

  it('предел 1000 записей вытесняет самую давнюю', async () => {
    const a = store();
    for (let i = 0; i < 1001; i++) await a.set(`/f${i}`, A1);
    assert.equal(await a.get('/f0'), undefined);
    assert.deepEqual(await a.get('/f1000'), A1);
  });
});

describe('поиск эмулятора и terminalLaunch', () => {
  /** `ctx` с подставным `process.run`: `command -v` находит только названные программы (имя -> настоящий путь). */
  const ctxWith = (found: Record<string, string>) =>
    ({
      os: {
        fs: {},
        env: { get: async () => undefined },
        process: {
          run: async (_p: string, args: readonly string[]) => {
            const real = found[args[3] ?? ''];
            return real === undefined ? { code: 1, signal: null, stdout: '', stderr: '', truncated: false } : { code: 0, signal: null, stdout: `${real}\n`, stderr: '', truncated: false };
          },
        },
      },
    }) as never;

  it('первый найденный по порядку перечня', async () => {
    const host = hostOf(ctxWith({ konsole: '/b/konsole', xterm: '/a/xterm', 'gnome-terminal': '/b/gnome-terminal' }), 'linux');
    assert.deepEqual(await host.findTerminal(), { name: 'gnome-terminal', target: 'gnome-terminal' });
    assert.deepEqual(await hostOf(ctxWith({}), 'linux').findTerminal(), null);
  });

  it('x-terminal-emulator: форма по имени цели ссылки, не по имени ссылки', async () => {
    const host = hostOf(ctxWith({ 'x-terminal-emulator': '/usr/bin/kitty' }), 'linux');
    assert.deepEqual(await host.findTerminal(), { name: 'x-terminal-emulator', target: 'kitty' });
    for (const [target, head] of [['kitty', []], ['wezterm', ['start', '--']], ['gnome-terminal', ['--']]] as const) {
      const r = terminalLaunch('linux', '/bin/sh', '/d', ['/d/f'], { name: 'x-terminal-emulator', target });
      assert.deepEqual(r, { program: 'x-terminal-emulator', args: [...head, '/bin/sh', '-lc', RUN_SCRIPT, 'cyborg-run', '', '/d', '/d/f'] }, target);
    }
  });

  it('ни одного: сообщение с перечнем', () => {
    const r = terminalLaunch('linux', '/bin/zsh', '/d', ['/d/f'], undefined);
    assert.ok('error' in r);
    for (const name of TERMINALS) assert.ok(r.error.includes(name), name);
    assert.equal(r.error, noTerminalMessage());
  });

  it('форма передачи команды по эмулятору, argv поэлементно', () => {
    const forms: Record<string, string[]> = {
      'gnome-terminal': ['--'],
      konsole: ['-e'],
      alacritty: ['-e'],
      xterm: ['-e'],
      'xfce4-terminal': ['-x'],
      kitty: [],
      foot: [],
      wezterm: ['start', '--'],
    };
    assert.deepEqual(Object.keys(forms).sort(), TERMINALS.filter((t) => t !== 'x-terminal-emulator').sort());
    for (const [name, head] of Object.entries(forms)) {
      const r = terminalLaunch('linux', '/bin/zsh', '/d', ['/d/f'], { name });
      assert.deepEqual(r, { program: name, args: [...head, '/bin/zsh', '-lc', RUN_SCRIPT, 'cyborg-run', '', '/d', '/d/f'] }, name);
    }
    assert.deepEqual(termArgs('xterm', ['a']), ['-e', 'a']);
  });

  it('логин-оболочка не семейства sh - отказ с её именем на обеих ОС, эмулятор не нужен', () => {
    for (const shell of ['/usr/bin/fish', '/bin/tcsh', '/bin/csh']) {
      for (const platform of ['linux', 'darwin'] as const) {
        const r = terminalLaunch(platform, shell, '/d', ['/d/f'], { name: 'xterm' });
        assert.ok('error' in r && r.error.includes(`Логин-оболочка ${path.basename(shell)} `), JSON.stringify(r));
      }
    }
    assert.ok('args' in terminalLaunch('darwin', '/bin/zsh', '/d', ['/d/f']));
    assert.ok('args' in terminalLaunch('linux', '/usr/bin/dash', '/d', ['/d/f'], { name: 'xterm' }));
  });

  it('SHELL не задан - /bin/bash', () => {
    const r = terminalLaunch('linux', undefined, '/d', ['/d/f'], { name: 'xterm' });
    assert.ok('args' in r);
    assert.equal(r.args[1], '/bin/bash');
  });

  it('darwin: скрипт AppleScript постоянен, каталог и файл - отдельными элементами', () => {
    const file = "/we ir'd $x; d/a b'$(touch PWNED);c.sh";
    const r = terminalLaunch('darwin', undefined, path.dirname(file), ['bash', file]);
    assert.ok('args' in r);
    assert.equal(r.program, 'osascript');
    assert.deepEqual(r.args.slice(-7), ['-c', RUN_SCRIPT, 'cyborg-run', '', path.dirname(file), 'bash', file]);
    assert.equal(r.args.filter((a) => a.includes('PWNED')).length, 1);
  });

  it('darwin: обратная косая черта в каталоге или команде - отказ, linux её пропускает', () => {
    for (const [dir, command] of [['/d', ['bash', "/d/a\\';touch PWNED;'.sh"]], ['/d\\', ['/d\\/f']], ['/d', ['/bin/sh', 'a\\b', '/d/f']]] as const) {
      const r = terminalLaunch('darwin', undefined, dir, [...command]);
      assert.ok('error' in r && /обратной косой чертой/.test(r.error), JSON.stringify(r));
    }
    assert.ok('args' in terminalLaunch('linux', '/bin/sh', '/d', ['/d/a\\b'], { name: 'xterm' }));
  });

  it('win32 - не поддерживается', () => {
    assert.ok('error' in terminalLaunch('win32', undefined, '/d', ['x']));
  });
});

describe('RUN_SCRIPT', () => {
  const sh = (dir: string, command: string[], env: NodeJS.ProcessEnv = {}, envFile = '') =>
    spawnSync('bash', ['-c', RUN_SCRIPT, 'cyborg-run', envFile, dir, ...command], { input: '', encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });

  it('unset всех переменных сессии', () => {
    const inherited = ['CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_EFFORT', 'CLAUDE_PID', 'CYBORG_CWD', 'CYBORG_MCP', 'CYBORG_PLUGIN'];
    for (const name of [...inherited, 'CYBORG_EVENTS', 'CYBORG_SETTINGS', 'CYBORG_MCP_TOKEN']) assert.ok(RUN_SCRIPT.includes(name), name);
    assert.equal(RUN_SCRIPT.includes("'"), false);
    assert.equal(RUN_SCRIPT.includes('\\'), false);
  });

  it('код выхода и приглашение; переменные сессии вычищены; каталог - каталог файла', () => {
    const f = write('x/e.sh', 'echo "cwd=$PWD claude=${CLAUDECODE-unset} token=${CYBORG_MCP_TOKEN-unset}"\nexit 3\n');
    const r = sh(path.dirname(f), ['bash', f], { CLAUDECODE: '1', CYBORG_MCP_TOKEN: 'secret' });
    assert.match(r.stdout, /\[Код выхода 3\] Нажмите Enter/);
    assert.match(r.stdout, new RegExp(`cwd=${path.dirname(f)} claude=unset token=unset`));
  });

  it('имя файла и каталога со спецсимволами: исполняется этот файл, текст из имени - нет', () => {
    const dirName = `we ir'd $x; d`;
    const f = write(path.join(dirName, `a b'$(touch PWNED);c.sh`), 'echo ran-ok\n');
    const dir = path.join(base, dirName);
    const r = sh(dir, ['bash', f]);
    assert.match(r.stdout, /ran-ok/);
    assert.equal(fs.existsSync(path.join(dir, 'PWNED')), false);
  });

  it('Ctrl-C завершает файл, но не оболочку: код 130 и ожидание Enter (под pty)', { skip: spawnSync('python3', ['--version']).status !== 0 }, () => {
    const probe = [
      'import os, pty, select, sys, time',
      'script, cwd = sys.argv[1], sys.argv[2]',
      'pid, fd = pty.fork()',
      'if pid == 0:',
      "    os.execvp('bash', ['bash', '-c', script, 'cyborg-run', '', cwd, 'bash', '-c', 'echo started; sleep 30'])",
      "out = b''",
      'def pump(marker):',
      '    global out',
      '    end = time.time() + 8',
      '    while marker not in out and time.time() < end:',
      '        if select.select([fd], [], [], 0.1)[0]:',
      '            try:',
      '                chunk = os.read(fd, 4096)',
      '            except OSError:',
      '                return',
      '            if not chunk:',
      '                return',
      '            out += chunk',
      "pump(b'started')",
      "os.write(fd, b'\\x03')",
      "pump('Enter'.encode())",
      'alive = os.waitpid(pid, os.WNOHANG)[0] == 0',
      "os.write(fd, b'\\n') if alive else None",
      'closed = False',
      'end = time.time() + 8',
      // На macOS процесс не выйдет, пока его вывод из pty не вычитан.
      'while alive and not closed and time.time() < end:',
      '    if select.select([fd], [], [], 0.1)[0]:',
      '        try:',
      '            os.read(fd, 4096)',
      '        except OSError:',
      '            pass',
      '    closed = os.waitpid(pid, os.WNOHANG)[0] != 0',
      "sys.stdout.write(out.decode('utf8', 'replace') + '\\nALIVE=%s CLOSED=%s' % (alive, closed))",
    ].join('\n');
    const r = spawnSync('python3', ['-I', '-c', probe, RUN_SCRIPT, base], { encoding: 'utf8', timeout: 30_000, env: { PATH: process.env.PATH } });
    assert.match(r.stdout, /\[Код выхода 130\]/, r.stdout + r.stderr);
    assert.match(r.stdout, /ALIVE=True CLOSED=True/);
  });

  it('каталога нет - сообщение, не запуск', () => {
    const r = sh(path.join(base, 'gone'), ['bash', '-c', 'echo ran']);
    assert.match(r.stdout, /Каталог недоступен/);
    assert.doesNotMatch(r.stdout, /ran\n/);
  });
});

describe('warningText', () => {
  const p: RunWarning = { file: "/d/a b'c.sh", dir: '/d', command: ['bash', "/d/a b'c.sh"], changed: false };

  it('путь, точная команда, права пользователя и риск изменения или удаления', () => {
    const { detail } = warningText(p);
    assert.ok(detail.includes("Файл: /d/a b'c.sh"));
    assert.ok(detail.includes(`Команда: bash '/d/a b'\\''c.sh'`));
    assert.match(detail, /правами вашего пользователя/);
    assert.match(detail, /изменить или удалить/);
    assert.doesNotMatch(detail, /изменён с прошлого одобрения/);
  });

  it('изменённый файл помечен', () => {
    assert.match(warningText({ ...p, changed: true }).detail, /Файл изменён с прошлого одобрения/);
  });

  it('displayCommand: простые элементы без кавычек', () => {
    assert.equal(displayCommand(['/usr/bin/env', 'python3', '/d/a.py']), '/usr/bin/env python3 /d/a.py');
  });
});

describe('createRunner (createRunHandlers ai-cyborg)', () => {
  let repo: string;
  let host: NodeHost;
  let approvals: RunApprovals;
  let writes: number;

  const runner = (extra: Partial<NodeHost> = {}) => {
    Object.assign(host, extra);
    return createRunner(host);
  };

  beforeEach(() => {
    repo = path.join(base, 'repo');
    fs.mkdirSync(repo);
    host = nodeHost({ roots: [repo] });
    writes = 0;
    approvals = new RunApprovals(fileStore(path.join(base, 'userData', 'ap.json'), () => void writes++));
  });

  const script = (content = 'echo hi\n') => write('repo/s.sh', content);
  const stored = () => fs.existsSync(path.join(base, 'userData', 'ap.json'));

  it('неодобренный: предупреждение, одобрение сохранено, запуск с cwd', async () => {
    const f = script();
    assert.deepEqual(await runner().run(f, approvals), { ok: true });
    assert.equal(host.confirms.length, 1);
    assert.equal(host.confirms[0]?.changed, false);
    assert.deepEqual(host.confirms[0]?.command, ['bash', f]);
    assert.equal(host.launches.length, 1);
    assert.equal(host.launches[0]?.cwd, repo);
    assert.equal(host.launches[0]?.program, 'xterm');
    // Окружение запуска плагин не задаёт (у `launch` его нет): переменные сессии снимает сам скрипт, который получает терминал.
    assert.match(host.launches[0]?.args.find((a) => a.startsWith('unset ')) ?? '', /^unset CLAUDECODE /);
    assert.match(fs.readFileSync(path.join(base, 'userData', 'ap.json'), 'utf8'), /[0-9a-f]{64}/);
  });

  it('тот же хэш - без предупреждения', async () => {
    const f = script();
    const r = runner();
    await r.run(f, approvals);
    host.confirms.length = 0;
    assert.deepEqual(await r.run(f, approvals), { ok: true });
    assert.equal(host.confirms.length, 0);
    assert.equal(host.launches.length, 2);
  });

  it('другой хэш - предупреждение с пометкой об изменении; возврат к старому спрашивает снова', async () => {
    const f = script('echo 1\n');
    const r = runner();
    await r.run(f, approvals);
    host.confirms.length = 0;
    fs.writeFileSync(f, 'echo 2\n');
    await r.run(f, approvals);
    assert.equal(host.confirms[0]?.changed, true);
    fs.writeFileSync(f, 'echo 1\n');
    await r.run(f, approvals);
    assert.equal(host.confirms.length, 2);
    assert.equal(host.confirms[1]?.changed, true);
  });

  it('хэш тот же, команда другая (после одобрения выставлен бит): спрашивает снова с новой командой', { skip: isRoot }, async () => {
    const f = script();
    const r = runner();
    await r.run(f, approvals);
    host.confirms.length = 0;
    fs.chmodSync(f, 0o755);
    assert.deepEqual(await r.run(f, approvals), { ok: true });
    assert.equal(host.confirms.length, 1);
    assert.equal(host.confirms[0]?.changed, true);
    assert.deepEqual(host.confirms[0]?.command, [f]);
    assert.deepEqual((await approvals.get(f))?.command, [f]);
    host.confirms.length = 0;
    await r.run(f, approvals);
    assert.equal(host.confirms.length, 0);
  });

  it('отмена: ни запуска, ни файла одобрений', async () => {
    assert.deepEqual(await runner({ answer: false }).run(script(), approvals), { cancelled: true });
    assert.equal(host.launches.length, 0);
    assert.equal(stored(), false);
  });

  it('файл переписан, пока открыт диалог: отказ, без запуска и одобрения', async () => {
    const f = script('echo 1\n');
    const r = runner({
      answer: () => {
        fs.writeFileSync(f, 'echo 2\n');
        return true;
      },
    });
    assert.deepEqual(await r.run(f, approvals), { error: 'Файл изменился, пока вы решали: запуск отменён' });
    assert.equal(host.launches.length, 0);
    assert.equal(stored(), false);
  });

  it('содержимое то же, команда другая (снят бит): отказ, без запуска и одобрения', { skip: isRoot }, async () => {
    const f = write('repo/s.sh', 'echo hi\n', 0o755);
    const r = runner({
      answer: () => {
        fs.chmodSync(f, 0o644);
        return true;
      },
    });
    const reply = await r.run(f, approvals);
    assert.deepEqual(host.confirms[0]?.command, [f]);
    assert.deepEqual(reply, { error: 'Файл изменился, пока вы решали: запуск отменён' });
    assert.equal(host.launches.length, 0);
    assert.equal(stored(), false);
  });

  it('файл подменён ссылкой на другой файл, пока открыт диалог: отказ (тот же текст по другому пути не одобрен)', async () => {
    const f = script('echo 1\n');
    const other = write('repo/other.sh', 'echo 1\n');
    const r = runner({
      answer: () => {
        fs.rmSync(f);
        fs.symlinkSync(other, f);
        return true;
      },
    });
    assert.deepEqual(await r.run(f, approvals), { error: 'Файл изменился, пока вы решали: запуск отменён' });
    assert.equal(host.launches.length, 0);
    assert.equal(stored(), false);
  });

  it('бит есть, права чтения нет: «Файл не прочитан», без диалога, запуска и одобрения', { skip: isRoot }, async () => {
    const f = write('repo/n', 'x', 0o111);
    const reply = await runner().run(f, approvals);
    assert.ok('error' in reply && /^Файл не прочитан/.test(reply.error), JSON.stringify(reply));
    assert.equal(host.confirms.length + host.launches.length, 0);
    assert.equal(stored(), false);
  });

  it('путь вне разрешённых и ссылка наружу - отказ без диалога и запуска', async () => {
    const outside = write('outside.sh', 'echo');
    const r = runner();
    await assert.rejects(r.run(outside, approvals), /Путь вне репозиториев/);
    await assert.rejects(r.runnable(outside), /Путь вне репозиториев/);
    fs.symlinkSync(outside, path.join(repo, 'link.sh'));
    await assert.rejects(r.run(path.join(repo, 'link.sh'), approvals), /Путь вне репозиториев/);
    await assert.rejects(r.run(42, approvals), /viewer\.run/);
    await assert.rejects(r.run('rel.sh', approvals), /viewer\.run/);
    assert.equal(host.confirms.length + host.launches.length, 0);
  });

  it('ссылка внутри репозитория: ключ - цель, одобрение общее', async () => {
    const f = script();
    fs.symlinkSync(f, path.join(repo, 'link.sh'));
    const r = runner();
    await r.run(f, approvals);
    host.confirms.length = 0;
    await r.run(path.join(repo, 'link.sh'), approvals);
    assert.equal(host.confirms.length, 0);
    assert.deepEqual(host.launches[1]?.args.slice(-2), ['bash', f]);
  });

  it('удалённый, ставший незапускаемым файл: ошибка без запуска', async () => {
    const f = script();
    const r = runner();
    await assert.rejects(r.run(path.join(repo, 'gone.sh'), approvals));
    const txt = write('repo/t.txt', 'x');
    assert.match(((await r.run(txt, approvals)) as { error: string }).error, /больше не запускается/);
    fs.rmSync(f);
    await assert.rejects(r.run(f, approvals));
    assert.equal(host.launches.length, 0);
  });

  it('эмулятора нет: сообщение, без диалога', async () => {
    const reply = await runner({ terminal: null }).run(script(), approvals);
    assert.deepEqual(reply, { error: noTerminalMessage() });
    assert.equal(host.confirms.length + host.launches.length, 0);
  });

  it('сбой записи одобрения: запуск идёт, в следующий раз спросят снова', async () => {
    const f = script();
    const broken = new RunApprovals({ read: async () => undefined, write: async () => Promise.reject(new Error('EROFS')) });
    const r = runner();
    await r.run(f, broken);
    await r.run(f, broken);
    assert.equal(host.launches.length, 2);
    assert.equal(host.confirms.length, 2);
  });

  it('повторное нажатие, пока идёт запуск того же файла - один диалог', async () => {
    const f = script();
    let release!: () => void;
    const r = runner({ answer: () => new Promise<boolean>((resolve) => (release = () => resolve(true))) });
    const first = r.run(f, approvals);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(await r.run(f, approvals), { cancelled: true });
    release();
    assert.deepEqual(await first, { ok: true });
    assert.equal(host.confirms.length, 1);
  });

  it('ошибка запуска эмулятора возвращается', async () => {
    assert.deepEqual(await runner({ launchResult: { error: 'ENOENT' } }).run(script(), approvals), { error: 'ENOENT' });
  });

  it('win32: runnable false, run - ошибка', async () => {
    const win = createRunner(nodeHost({ roots: [repo], platform: 'win32' }));
    assert.equal(await win.runnable(script()), false);
    assert.ok('error' in ((await win.run(script(), approvals)) as RunReply));
  });

  it('runnable: boolean, бит не нужен для .sh, нет для .ts, каталог - false', async () => {
    const r = runner();
    assert.equal(await r.runnable(script()), true);
    assert.equal(await r.runnable(write('repo/a.ts', 'x')), false);
    assert.equal(await r.runnable(repo), false);
  });
});

describe('окно подтверждения и «Файл не запущен»', () => {
  const warning: RunWarning = { file: '/d/a.sh', dir: '/d', command: ['bash', '/d/a.sh'], changed: false };
  const ctxAnswering = (choice: string | undefined, calls: unknown[] = []) =>
    ({
      os: { fs: {}, env: { get: async () => undefined }, process: { run: async () => ({}) } },
      dialogs: {
        show: async (spec: unknown) => {
          calls.push(spec);
          return choice;
        },
      },
    }) as never;

  it('true только при «Запустить»; «Отмена» и Esc - false; первой стоит «Отмена»', async () => {
    const calls: { kind: string; title: string; message: string; buttons: { id: string; label: string }[] }[] = [];
    assert.equal(await hostOf(ctxAnswering('run', calls), 'linux').confirm(warning), true);
    assert.equal(await hostOf(ctxAnswering('cancel'), 'linux').confirm(warning), false);
    assert.equal(await hostOf(ctxAnswering(undefined), 'linux').confirm(warning), false);
    assert.equal(await hostOf(ctxAnswering('что-то другое'), 'linux').confirm(warning), false);
    assert.equal(calls[0]?.kind, 'ask');
    assert.equal(calls[0]?.title, 'Запустить файл в терминале?');
    assert.deepEqual(calls[0]?.buttons.map((b) => [b.id, b.label]), [['cancel', 'Отмена'], ['run', 'Запустить']]);
    assert.ok(calls[0]?.message.includes('/d/a.sh'));
  });

  it('текст длиннее окна ядра не обрезается молча: запуска нет', async () => {
    const long = { ...warning, file: `/d/${'a'.repeat(4000)}.sh` };
    await assert.rejects(hostOf(ctxAnswering('run'), 'linux').confirm(long), /слишком длинные/);
  });

  it('«Файл не запущен» показывает причину; отказ окна не бросает', async () => {
    const calls: { title: string; message: string }[] = [];
    await showNotRun(ctxAnswering('ok', calls), 'плохо');
    assert.deepEqual([calls[0]?.title, calls[0]?.message], ['Файл не запущен', 'плохо']);
    await showNotRun({ dialogs: { show: async () => Promise.reject(new Error('закрыто')) } } as never, 'плохо');
  });
});

describe('запуск окна терминала (launchAndWait ai-cyborg)', () => {
  const procCtx = (run: (program: string, args: readonly string[]) => Promise<unknown>) =>
    ({ os: { fs: {}, env: { get: async (n: string) => (n === 'DISPLAY' ? ':0' : undefined) }, process: { run } } }) as never;
  const result = (code: number | null, stderr = '') => ({ code, signal: null, stdout: '', stderr, truncated: false });

  it('macOS: stderr osascript попадает в ошибку, успех - пустой ответ, молчаливый отказ - код', async () => {
    assert.deepEqual(await hostOf(procCtx(async () => result(1, '\nнет разрешения\n')), 'darwin').launch('osascript', [], '/d'), { error: 'нет разрешения' });
    assert.deepEqual(await hostOf(procCtx(async () => result(0)), 'darwin').launch('osascript', [], '/d'), {});
    assert.match((await hostOf(procCtx(async () => result(3)), 'darwin').launch('osascript', [], '/d')).error ?? '', /кодом 3/);
    assert.deepEqual(await hostOf(procCtx(async () => Promise.reject(new Error('нет программы'))), 'darwin').launch('osascript', [], '/d'), { error: 'нет программы' });
  });

  it('Linux: эмулятор отрывается - ждём только раннюю ошибку; живой эмулятор не ошибка и не ждёт конца', async () => {
    const started = Date.now();
    const alive = await hostOf(procCtx(() => new Promise(() => undefined)), 'linux').launch('xterm', [], '/d');
    assert.deepEqual(alive, {});
    assert.ok(Date.now() - started < LAUNCH_GRACE_MS * 3, 'вернулся по сроку, а не по концу процесса');
    assert.deepEqual(await hostOf(procCtx(async () => result(0)), 'linux').launch('xterm', [], '/d'), {});
    assert.deepEqual(await hostOf(procCtx(async () => result(1, 'cannot open display')), 'linux').launch('xterm', [], '/d'), { error: 'cannot open display' });
    assert.deepEqual(await hostOf(procCtx(async () => Promise.reject(new Error('NotFound'))), 'linux').launch('xterm', [], '/d'), { error: 'NotFound' });
  });

  it('Linux: переменные показа уходят эмулятору (базовое окружение шлюза их не передаёт)', async () => {
    let seen: unknown;
    const ctx = { os: { fs: {}, env: { get: async (n: string) => (n === 'DISPLAY' ? ':0' : undefined) }, process: { run: async (_p: string, _a: readonly string[], o: unknown) => ((seen = o), result(0)) } } } as never;
    await hostOf(ctx, 'linux').launch('xterm', [], '/d');
    assert.deepEqual(seen, { cwd: '/d', env: { DISPLAY: ':0' } });
  });
});

describe('кавычение слова для sh в одном месте и каналы', () => {
  it('displayCommand, shellQuote и shQuote дают одно кавычение, как у sessions', () => {
    assert.equal(shQuote("it's"), "'it'\\''s'");
    assert.equal(sessionsShQuote("it's"), shQuote("it's"));
    assert.equal(agentdShQuote("it's"), shQuote("it's"));
    assert.equal(shellQuote("a b'c"), shQuote("a b'c"));
    assert.equal(displayCommand(['bash', "/d/a b'c.sh"]), `bash ${shQuote("/d/a b'c.sh")}`);
    assert.equal(displayCommand(['bash', '/d/a.sh']), 'bash /d/a.sh');
  });

  it('каналы file:runnable и file:run - команды плагина, у каждой один аргумент-путь (регистрирует CHANNELS)', () => {
    assert.equal(CHANNELS['file:runnable'], 'viewer.runnable');
    assert.equal(CHANNELS['file:run'], 'viewer.run');
  });
});
