// Псевдотерминал проигрывателя: настоящий процесс на каналах вместо node-pty (он требует сборки под Node и в проверку не входит). Подставным `claude` и `ssh` терминал
// не нужен - они читают строки; из дисциплины tty повторён только перевод Enter (\r) в \n. Изменение размера никуда не идёт.

import { spawn } from 'node:child_process';
import type { PtyBackend, PtyProcess } from '@cyborg-harness/core';

export interface Spawned {
  readonly file: string;
  readonly args: readonly string[];
  readonly cwd: string | undefined;
  readonly env: Readonly<Record<string, string>>;
  readonly pid: number;
  /** Ввод, как его прислал вид (до перевода \r). */
  readonly writes: string[];
  output: string;
  exitCode: number | undefined;
  /** Подтолкнуть программу мимо окна: что она выведет, пока вида нет. В `writes` не попадает. */
  feed(data: string): void;
  /** Оборвать связь: процесс со всей группой убит, код выхода 255, как у `ssh` без связи. */
  cut(): void;
}

export interface PipePty extends PtyBackend {
  readonly procs: Spawned[];
  drain(): Promise<void>;
}

export function pipePty(): PipePty {
  const procs: Spawned[] = [];
  const closing: Promise<void>[] = [];
  const signal = (pid: number, name: NodeJS.Signals): void => {
    try {
      process.kill(-pid, name);
    } catch {
      // группа уже ушла
    }
  };
  return {
    procs,
    spawn(file, args, options): PtyProcess {
      const child = spawn(file, args, { ...(options.cwd !== undefined && { cwd: options.cwd }), env: options.env, stdio: 'pipe', detached: true });
      const pid = child.pid;
      if (pid === undefined) throw new Error(`pty: ${file} не запустился`);
      const data = new Set<(chunk: string) => void>();
      const exits = new Set<(e: { exitCode: number }) => void>();
      // Вывод до подписки ядра не теряется.
      let early = '';
      let lost = false;
      const entry: Spawned = { file, args, cwd: options.cwd, env: options.env, pid, writes: [], output: '', exitCode: undefined, cut: () => ((lost = true), signal(pid, 'SIGKILL')), feed: (data_) => void child.stdin.write(data_) };
      procs.push(entry);
      const take = (chunk: string): void => {
        entry.output += chunk;
        if (data.size === 0) early += chunk;
        else for (const l of data) l(chunk);
      };
      for (const stream of [child.stdout, child.stderr]) {
        stream.setEncoding('utf8');
        stream.on('data', take);
      }
      child.stdin.on('error', () => undefined);
      closing.push(
        new Promise<void>((resolve) =>
          child.on('close', (code) => {
            entry.exitCode = lost ? 255 : (code ?? 129);
            for (const l of exits) l({ exitCode: entry.exitCode });
            resolve();
          }),
        ),
      );
      return {
        pid,
        onData(listener) {
          data.add(listener);
          if (early !== '') {
            listener(early);
            early = '';
          }
          return { dispose: () => void data.delete(listener) };
        },
        onExit: (listener) => (exits.add(listener), { dispose: () => void exits.delete(listener) }),
        write(chunk) {
          entry.writes.push(chunk);
          child.stdin.write(chunk.replaceAll('\r', '\n'));
        },
        resize: () => undefined,
        kill: (name) => signal(pid, (name ?? 'SIGHUP') as NodeJS.Signals),
      };
    },
    async drain() {
      for (const p of procs) if (p.exitCode === undefined) signal(p.pid, 'SIGKILL');
      // Внук, унаследовавший канал вывода (демон хоста), не должен держать выгрузку.
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([Promise.all(closing), new Promise((resolve) => (timer = setTimeout(resolve, 2000)))]);
      clearTimeout(timer);
    },
  };
}
