// Привязка к шлюзу без ядра: хэш без срока (FR-18004) и окно терминала Linux вне группы процессов плагина (FR-18006).
// `process.run` заменён запуском, какой делает ядро (своя группа процессов, вывод трубами), скрипты исполняет настоящий `sh`; эмуляторы подставные.
// `setsid` на Linux настоящий, на macOS его нет в системе - подставной делает тот же `setsid(2)`.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { PluginContext } from '@cyborg-harness/contracts';
import { hostOf } from '../run-host.ts';

let base: string;
let bin: string;
const groups: number[] = [];
const strays: number[] = [];

const script = (name: string, ...lines: string[]): void => {
  fs.writeFileSync(path.join(bin, name), ['#!/bin/sh', ...lines, ''].join('\n'), { mode: 0o755 });
};

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cyborg-rhost-')));
  bin = path.join(base, 'bin');
  fs.mkdirSync(bin);
  if (process.platform !== 'linux')
    fs.writeFileSync(
      path.join(bin, 'setsid'),
      ['#!/usr/bin/perl', 'use POSIX qw(setsid);', 'setsid();', 'exec { $ARGV[0] } @ARGV;', 'print STDERR "setsid: failed to execute $ARGV[0]: $!\\n";', 'exit 127;', ''].join('\n'),
      { mode: 0o755 },
    );
});
afterEach(() => {
  for (const pid of strays.splice(0)) if (alive(pid)) process.kill(pid, 'SIGKILL');
  for (const pid of groups.splice(0)) killGroup(pid);
  fs.rmSync(base, { recursive: true, force: true });
});

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const killGroup = (pid: number): void => {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // Группы уже нет.
  }
};

interface Call {
  readonly program: string;
  readonly options: { cwd?: string; env?: Record<string, string>; timeoutMs?: number };
  done: boolean;
}

function fakeContext(reply?: { code: number; stdout: string; stderr: string }) {
  const calls: Call[] = [];
  const run = (program: string, args: readonly string[], options: Call['options'] = {}) => {
    const call: Call = { program, options, done: false };
    calls.push(call);
    if (reply) return Promise.resolve(reply);
    return new Promise((resolve, reject) => {
      const child = spawn(program, args, { cwd: options.cwd, env: { PATH: `${bin}:/usr/bin:/bin`, ...options.env }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      if (child.pid !== undefined) groups.push(child.pid);
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => (stdout += String(chunk)));
      child.stderr.on('data', (chunk) => (stderr += String(chunk)));
      child.once('error', reject);
      child.once('close', (code) => {
        call.done = true;
        resolve({ code, stdout, stderr });
      });
    });
  };
  const ctx = { os: { process: { run }, env: { get: async () => undefined } } } as unknown as PluginContext;
  return { ctx, calls };
}

const waitFor = async (what: string, cond: () => boolean): Promise<void> => {
  const end = Date.now() + 10_000;
  while (!cond()) {
    assert.ok(Date.now() < end, `не дождались: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

describe('хэш файла (FR-18004)', () => {
  it('считается без срока: большой файл не получает отказ по времени', async () => {
    const fake = fakeContext({ code: 0, stdout: `${'a'.repeat(64)}  /r/big.bin\n`, stderr: '' });
    assert.equal(await hostOf(fake.ctx, 'linux').hash('/r/big.bin'), 'a'.repeat(64));
    assert.equal(fake.calls[0]?.options.timeoutMs, undefined);
  });
});

describe('окно терминала Linux (FR-18006)', () => {
  it('эмулятор не в группе процессов запуска: выгрузка плагина и выход приложения, гасящие группу, окно не закрывают', async () => {
    const pidFile = path.join(base, 'pid');
    script('xterm', 'echo $$ > "$1.tmp"; mv "$1.tmp" "$1"', 'exec sleep 30');
    const fake = fakeContext();
    assert.deepEqual(await hostOf(fake.ctx, 'linux').launch('xterm', [pidFile], base), {});
    await waitFor('эмулятор записал pid', () => fs.existsSync(pidFile));
    const emulator = Number(fs.readFileSync(pidFile, 'utf8'));
    strays.push(emulator);
    killGroup(groups[0] as number);
    // Вывод запуска эмулятор не держит: вызов ядра завершается и освобождает место в пределе программ.
    await waitFor('запуск завершён', () => fake.calls[0]?.done === true);
    assert.equal(alive(emulator), true, 'эмулятор жив после гибели группы запуска');
  });

  it('ошибка старта - отказ с причиной из stderr; Ctrl-C эмулятору не отключён', async () => {
    const signal = path.join(base, 'signal');
    script('konsole', 'echo "cannot open display" >&2', 'exit 1');
    script('foot', `/bin/sh -c 'kill -INT $$; echo ignored' > "$1"`, 'exit 0');
    const host = hostOf(fakeContext().ctx, 'linux');
    assert.deepEqual(await host.launch('konsole', ['-e', 'true'], base), { error: 'cannot open display' });
    assert.deepEqual(await host.launch('foot', [signal], base), {});
    assert.equal(fs.readFileSync(signal, 'utf8'), '', 'SIGINT не унаследован отключённым');
    assert.match((await host.launch('alacritty', [], base)).error ?? '', /alacritty/);
  });

  it('программа не из перечня эмуляторов не запускается', async () => {
    const victim = path.join(base, 'victim');
    fs.writeFileSync(victim, 'x');
    const reply = await hostOf(fakeContext().ctx, 'linux').launch('rm', [victim], base);
    assert.ok('error' in reply && reply.error, JSON.stringify(reply));
    assert.equal(fs.existsSync(victim), true);
  });
});
