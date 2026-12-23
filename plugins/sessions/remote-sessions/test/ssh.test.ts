// Транспорт ssh поверх process.run: закреплённые аргументы, проверка алиаса до запуска, сроки и окружение. Манифест называет те же аргументы в правиле process.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { ProcessOptions, ProcessResult, SpawnedProcess } from '@cyborg-harness/contracts';
import { bundleOf } from '../install.ts';
import { RUN_LIMIT_MS, Ssh, SSH_PINNED, SSH_PTY_PINNED } from '../ssh.ts';
import { manifest } from './kit.ts';
import { spawnOf } from './link-kit.ts';

interface Call {
  program: string;
  args: readonly string[];
  options: ProcessOptions | undefined;
}

function recorder(answer: Partial<ProcessResult> | (() => Promise<ProcessResult>) = {}): { calls: Call[]; run: (program: string, args: readonly string[], options?: ProcessOptions) => Promise<ProcessResult> } {
  const calls: Call[] = [];
  return {
    calls,
    run: async (program, args, options) => {
      calls.push({ program, args, options });
      if (typeof answer === 'function') return answer();
      return { code: 0, signal: null, stdout: '', stderr: '', truncated: false, ...answer };
    },
  };
}

describe('Ssh: один вызов - одна короткая программа ssh', () => {
  it('аргументы: закреплённые, затем алиас и удалённая команда; скрипт идёт в stdin `sh -s`; срок не больше 30 с', async () => {
    const r = recorder();
    const ssh = new Ssh(r.run);
    await ssh.run('dev1', 'echo привет\n');
    await ssh.exec('dev1', 'sh .cyborg/x', { timeoutMs: 999_999 });
    assert.equal(r.calls[0]?.program, 'ssh');
    assert.deepEqual(r.calls[0]?.args, [...SSH_PINNED, 'dev1', 'sh -s']);
    assert.equal(r.calls[0]?.options?.input, 'echo привет\n');
    assert.equal(r.calls[0]?.options?.timeoutMs, RUN_LIMIT_MS);
    assert.equal(r.calls[1]?.options?.timeoutMs, RUN_LIMIT_MS, 'без limitMs срок не растёт сверх 30 с');
    const long = recorder();
    await new Ssh(long.run).exec('dev1', 'x', { timeoutMs: 120_000, limitMs: 180_000 });
    assert.equal(long.calls[0]?.options?.timeoutMs, 120_000, 'долгая операция просит больше и получает');
  });

  it('алиас с ведущим «-», пробелом или управляющим символом не доходит до ssh: он принял бы его за ключ', async () => {
    const r = recorder();
    const ssh = new Ssh(r.run);
    for (const alias of ['-oProxyCommand=touch /tmp/x', '-F/etc/passwd', 'a b', 'a\nb', '', '‮dev']) {
      const res = await ssh.exec(alias, 'true');
      assert.equal(res.code, 255, JSON.stringify(alias));
      assert.match(res.stderr, /алиас хоста не годится/);
    }
    assert.deepEqual(r.calls, []);
  });

  it('окружение: только то, что отдал env() (SSH_AUTH_SOCK); пусто - поле не передаётся', async () => {
    const withSock = recorder();
    await new Ssh(withSock.run, async () => ({ SSH_AUTH_SOCK: '/tmp/agent.sock' })).exec('dev1', 'true');
    assert.deepEqual(withSock.calls[0]?.options?.env, { SSH_AUTH_SOCK: '/tmp/agent.sock' });
    const none = recorder();
    await new Ssh(none.run).exec('dev1', 'true');
    assert.equal(none.calls[0]?.options && 'env' in none.calls[0].options, false);
  });

  it('остановка по сроку - как зависшее соединение (код 255, «timed out»); сбой запуска ssh - код 255 с причиной', async () => {
    const timedOut = new Ssh(recorder({ code: null, signal: 'SIGTERM', stdout: 'часть' }).run);
    assert.deepEqual(await timedOut.exec('dev1', 'x'), { code: 255, stdout: 'часть', stderr: 'Connection timed out' });
    const missing = new Ssh(() => Promise.reject(new Error('ssh: NotFound')));
    assert.deepEqual(await missing.exec('dev1', 'x'), { code: 255, stdout: '', stderr: 'ssh: NotFound' });
    const failed = await new Ssh(recorder({ code: 255, stderr: 'user@h: Permission denied (publickey).' }).run).exec('dev1', 'x');
    assert.equal(failed.code, 255);
  });
});

describe('манифест и аргументы совпадают', () => {
  it('правило process для ssh называет SSH_PINNED, правило launch - SSH_PTY_PINNED (те же ключи, `-tt` вместо `-T`), оба с SSH_AUTH_SOCK', () => {
    const process = manifest.permissions.process.find((r) => r.program === 'ssh' && r.args.length > 1);
    assert.deepEqual(process?.args, [...SSH_PINNED]);
    assert.deepEqual(process?.env, ['SSH_AUTH_SOCK']);
    const launch = manifest.permissions.launch.find((r) => r.program === 'ssh');
    assert.deepEqual(launch?.args, [...SSH_PTY_PINNED]);
    assert.equal(SSH_PTY_PINNED[0], '-tt');
    assert.deepEqual(SSH_PTY_PINNED.slice(1), SSH_PINNED.slice(1));
  });

  it('ни одно правило не пускает шире: после «--» ключей ssh нет, другие программы - только с закреплёнными подкомандами', () => {
    assert.equal(SSH_PINNED.at(-1), '--');
    for (const rule of manifest.permissions.process) {
      if (rule.program === 'ssh') continue;
      assert.ok(rule.args.length >= 3, `${rule.program}: подкоманда закреплена`);
    }
    assert.deepEqual(manifest.permissions.process.map((r) => r.program), ['ssh', 'ssh', 'git', 'gh', 'glab']);
  });
});

describe('Ssh.open: долгоживущий канал поверх ctx.os.process.spawn', () => {
  it('закреплённые аргументы и алиас после «--», строки в обе стороны, stderr отдельно, выход с кодом; плохой алиас и ядро без spawn - отказ', async () => {
    const spawn = spawnOf();
    const ssh = new Ssh(recorder().run, () => Promise.resolve({ SSH_AUTH_SOCK: '/s' }), spawn.spawn);
    const channel = await ssh.open('dev1', 'sh .cyborg/agentd/v/connect.sh');
    assert.deepEqual(spawn.calls[0]?.args, [...SSH_PINNED, 'dev1', 'sh .cyborg/agentd/v/connect.sh']);
    assert.deepEqual(spawn.calls[0]?.options?.env, { SSH_AUTH_SOCK: '/s' });
    const lines: string[] = [];
    const exits: [number, string][] = [];
    channel.onLine((l) => lines.push(l));
    channel.onExit((c, e) => exits.push([c, e]));
    channel.write('{"a":1}');
    assert.deepEqual(spawn.procs[0]?.written, ['{"a":1}']);
    spawn.procs[0]?.say('ответ');
    spawn.procs[0]?.err('Connection timed out');
    spawn.procs[0]?.exit(255);
    assert.deepEqual(lines, ['ответ']);
    assert.deepEqual(exits, [[255, 'Connection timed out']]);
    await assert.rejects(ssh.open('-oProxyCommand=x', 'x'), /алиас хоста не годится/);
    await assert.rejects(new Ssh(recorder().run).open('dev1', 'x'), /process\.spawn/);
  });
});

describe('Ssh.open: закрытие канала', () => {
  it('строка, записанная перед close, доходит до хоста: канал закрывается EOF, а не SIGTERM', async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cyborg-ssh-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const out = path.join(dir, 'got');
    // Как OpenSSH: по SIGTERM выходит сразу, а stdin читает не мгновенно.
    const fake = `process.on('SIGTERM', () => process.exit(0));\nprocess.stdout.write('готов\\n');\nsetTimeout(() => { let d = ''; process.stdin.on('data', (c) => (d += c)); process.stdin.on('end', () => { require('fs').writeFileSync(${JSON.stringify(out)}, d); process.exit(0); }); }, 300);\n`;
    writeFileSync(path.join(dir, 'ssh.cjs'), fake);
    // Вместо `ctx.os.process.spawn` - настоящий процесс с тем же смыслом write, end и kill.
    const real = (): Promise<SpawnedProcess> => {
      const child = spawn(process.execPath, [path.join(dir, 'ssh.cjs')], { stdio: ['pipe', 'pipe', 'ignore'] });
      const idle = { dispose: () => undefined };
      return Promise.resolve({
        get running() {
          return child.exitCode === null && child.signalCode === null;
        },
        write: (line: string) => new Promise<void>((done) => void child.stdin.write(`${line}\n`, () => done())),
        end: () => new Promise<void>((done) => void child.stdin.end(done)),
        kill: () => void child.kill('SIGTERM'),
        onData: () => idle,
        onStderr: () => idle,
        onLine: (f: (line: string) => void) => (child.stdout.on('data', (d: Buffer) => f(d.toString().trim())), idle),
        onExit: (f: (e: { code: number | null; signal: null }) => void) => (child.once('close', (code) => f({ code, signal: null })), idle),
      });
    };
    const channel = await new Ssh(recorder().run, undefined, real).open('dev1', 'sh connect.sh');
    const exited = new Promise((resolve) => channel.onExit(resolve));
    await new Promise((resolve) => channel.onLine(resolve));
    channel.write('{"type":"ack","sid":"s1"}');
    channel.close();
    await exited;
    assert.equal(readFileSync(out, 'utf8'), '{"type":"ack","sid":"s1"}\n');
  });
});
