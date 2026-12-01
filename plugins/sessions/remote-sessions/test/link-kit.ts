// Подставные части для тестов канала: `ctx.os.process.spawn` без процессов и «ssh» поверх настоящего демона в памяти не нужен - канал подменяется целиком.
import type { SpawnedProcess, SpawnExit, SpawnOptions } from '@cyborg-harness/contracts';
import { PROTO } from '../limits.ts';
import type { Host, HostDeps, Msg, Timers } from '../host.ts';
import type { SshChannel } from '../ssh.ts';

export interface FakeProc {
  written: string[];
  say(line: string): void;
  err(text: string): void;
  exit(code: number | null, signal?: string | null): void;
}

/** `spawn` ядра без процессов: тест сам говорит за программу. */
export function spawnOf() {
  const calls: { program: string; args: readonly string[]; options?: SpawnOptions }[] = [];
  const procs: FakeProc[] = [];
  const spawn = (program: string, args: readonly string[], options?: SpawnOptions): Promise<SpawnedProcess> => {
    calls.push({ program, args, ...(options && { options }) });
    const lines: ((l: string) => void)[] = [];
    const errs: ((t: string) => void)[] = [];
    const exits: ((e: SpawnExit) => void)[] = [];
    const written: string[] = [];
    let done = false;
    procs.push({
      written,
      say: (l) => lines.forEach((f) => f(l)),
      err: (t) => errs.forEach((f) => f(t)),
      exit: (code, signal = null) => {
        done = true;
        exits.forEach((f) => f({ code, signal }));
      },
    });
    const sub = <T>(set: T[], f: T) => (set.push(f), { dispose: () => undefined });
    return Promise.resolve({
      get running() {
        return !done;
      },
      write: (line: string) => (written.push(line), Promise.resolve()),
      end: () => Promise.resolve(),
      onData: () => ({ dispose: () => undefined }),
      onLine: (f: (l: string) => void) => sub(lines, f),
      onStderr: (f: (t: string) => void) => sub(errs, f),
      onExit: (f: (e: SpawnExit) => void) => sub(exits, f),
      kill: () => {
        if (!done) procs.at(-1)?.exit(null, 'SIGTERM');
      },
    });
  };
  return { spawn, calls, procs };
}

export interface FakeChannel extends SshChannel {
  seen: Msg[];
  /** Обрыв: ssh вышел кодом 255. */
  cut(): void;
  /** Строка демона клиенту. */
  push(msg: Record<string, unknown>): void;
  closed: boolean;
}

/** Демон за каналом: отвечает на hello и shutdown, остальное - как скажет `reply`. */
export interface FakeSshOptions {
  hello?: (call: number) => Record<string, unknown>;
  reply?: (msg: Msg) => Record<string, unknown> | undefined;
  /** События порядка: `write:<тип>`, `close`. */
  order?: string[];
  /** Задержка записи, мс: проверка «shutdown доходит раньше закрытия». */
  writeDelayMs?: number;
}

const GOOD = 'home=/home/u\nuname=Linux\nnode=v20.1.0\ngit=/usr/bin/git\nclaude=/bin/claude\nscript=/usr/bin/script\nauth={"loggedIn":true}\nagentd=';

export function fakeSsh(version: string, options: FakeSshOptions = {}) {
  const channels: FakeChannel[] = [];
  const opens: { alias: string; cmd: string }[] = [];
  const runs: string[] = [];
  let helloCalls = 0;
  let failure: { code: number; stderr: string } | null = null;
  let installed = [version];
  const ssh = {
    canOpen: true,
    run: async (_alias: string, script: string) => {
      runs.push(script);
      if (failure) return { code: failure.code, stdout: '', stderr: failure.stderr };
      if (script.includes('echo "home=$HOME"')) return { code: 0, stdout: `${GOOD}${installed.join(' ')}\n`, stderr: '' };
      installed = [version];
      return { code: 0, stdout: 'installed\n', stderr: '' };
    },
    open: async (alias: string, cmd: string): Promise<FakeChannel> => {
      opens.push({ alias, cmd });
      const lines: ((l: string) => void)[] = [];
      const exits: ((c: number, e: string) => void)[] = [];
      let closed = false;
      const seen: Msg[] = [];
      const end = (code: number, stderr: string): void => {
        if (closed) return;
        closed = true;
        ch.closed = true;
        exits.forEach((f) => f(code, stderr));
      };
      const say = (m: Record<string, unknown>): void => void queueMicrotask(() => !closed && lines.forEach((f) => f(JSON.stringify(m))));
      const handle = (msg: Msg): void => {
        seen.push(msg);
        if (msg.type === 'hello') say({ type: 'hello', rid: msg.rid, proto: PROTO, version, sessions: 0, ...(options.hello?.(++helloCalls) ?? {}) });
        else if (msg.type === 'shutdown') say({ type: 'shutdown', rid: msg.rid });
        else {
          const r = options.reply?.(msg);
          if (r) say({ rid: msg.rid, ...r });
        }
      };
      const ch: FakeChannel = {
        seen,
        closed: false,
        write: (line) => {
          const msg = JSON.parse(line) as Msg;
          const go = (): void => {
            options.order?.push(`write:${msg.type}`);
            if (!closed) handle(msg);
          };
          if (options.writeDelayMs) setTimeout(go, options.writeDelayMs);
          else go();
        },
        onLine: (f) => void lines.push(f),
        onExit: (f) => void exits.push(f),
        close: () => {
          options.order?.push('close');
          end(0, '');
        },
        cut: () => end(255, 'Connection timed out'),
        push: say,
      };
      channels.push(ch);
      return ch;
    },
  };
  return { ssh, channels, opens, runs, fail: (f: { code: number; stderr: string } | null) => void (failure = f), install: (versions: string[]) => void (installed = versions) };
}

/** Таймеры по запросу: пауза не ждётся, тест «выстреливает» нужную. */
export function fakeTimers(): { timers: Timers; queue: { fn: () => void; ms: number; alive: boolean }[]; fire(ms: number): void } {
  const queue: { fn: () => void; ms: number; alive: boolean }[] = [];
  return {
    timers: {
      set: (fn, ms) => {
        const t = { fn, ms, alive: true };
        queue.push(t);
        return t;
      },
      clear: (h) => void (h && ((h as { alive: boolean }).alive = false)),
    },
    queue,
    fire: (ms) => queue.filter((t) => t.alive && t.ms === ms).forEach((t) => ((t.alive = false), t.fn())),
  };
}

export type { Host, HostDeps };
