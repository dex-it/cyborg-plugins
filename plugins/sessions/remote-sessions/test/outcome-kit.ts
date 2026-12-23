// Сценарии «чем кончилась удалённая сессия»: настоящий собранный демон на подставном хосте и всё, что увидел бы человек (уведомления, диалоги).
// Часы демона переводит тест (подмена `Date.now` и 30-секундного такта лимитов подключается к node только на «хосте», через NODE_OPTIONS в fake.env);
// обрыв канала - сигнал его процессу `ssh`; долгая уборка - `git status` на хосте, который ждёт, пока тест не отпустит.
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { realTimers } from '../host.ts';
import { CLOSE_WAIT_MS } from '../service.ts';
import { bundle, rig, until, type Rig, type RigOptions } from './kit.ts';

export interface Clock extends Disposable {
  /** Каталог подмены. */
  readonly dir: string;
  /** Переводит часы демона вперёд. */
  forward(ms: number): void;
}

export function hostClock(): Clock {
  const dir = mkdtempSync('/tmp/cyk-');
  const offset = path.join(dir, 'offset');
  writeFileSync(offset, '0');
  writeFileSync(
    path.join(dir, 'clock.cjs'),
    `const fs = require('node:fs'); const real = Date.now; const file = ${JSON.stringify(offset)};
Date.now = () => { let add = 0; try { add = Number(fs.readFileSync(file, 'utf8')) || 0; } catch {} return real() + add; };
const every = global.setInterval; global.setInterval = (fn, ms, ...rest) => every(fn, ms === 30000 ? 100 : ms, ...rest);
`,
  );
  let total = 0;
  return {
    dir,
    forward: (ms) => writeFileSync(offset, String((total += ms))),
    [Symbol.dispose]: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export interface Seen {
  /** Уведомления рабочего стола: «заголовок|текст». */
  readonly notes: string[];
  /** Диалоги окна: «заголовок|текст»; закрываются сами, как кнопкой. */
  readonly dialogs: string[];
}

export type SeenRig = Rig & Seen;

/** `rig` с настоящими `sessions`, перехватом уведомлений и диалогов; `clock` ставит часы на «хост» до первого запуска демона. */
export async function seenRig(options: RigOptions & { clock?: Clock } = {}): Promise<SeenRig> {
  const notes: string[] = [];
  const dialogs: string[] = [];
  const r = await rig({ repos: true, withSessions: true, ...options, os: { notify: (title, body) => void notes.push(`${title}|${body ?? ''}`) } });
  if (options.clock) appendFileSync(path.join(r.box.bin, 'fake.env'), `export NODE_OPTIONS='--require=${path.join(options.clock.dir, 'clock.cjs')}'\n`);
  let shown: number | undefined;
  const watch = setInterval(() => {
    const dialog = r.kernel.window.dialog;
    if (!dialog || dialog.id === shown) return;
    shown = dialog.id;
    const spec = dialog.spec as { title?: string; message?: string };
    dialogs.push(`${spec.title ?? ''}|${spec.message ?? ''}`);
    r.kernel.answerDialog(dialog.id, 'ok');
  }, 20);
  const dispose = r[Symbol.asyncDispose].bind(r);
  return Object.assign(r, {
    notes,
    dialogs,
    [Symbol.asyncDispose]: async () => {
      clearInterval(watch);
      await dispose();
    },
  });
}

/** Сессии, которые держит демон (`list`): запись вышедшей может быть только в памяти, без каталога на диске. */
export async function hostList(r: Rig): Promise<{ sid: string; exited?: boolean; asleep?: boolean }[]> {
  const { version } = await bundle();
  const res = spawnSync('sh', [`.cyborg/agentd/${version}/client.sh`, 'rpc'], { cwd: r.sshHome, env: { ...r.box.env, HOME: r.sshHome }, input: `${JSON.stringify({ type: 'list', rid: 1 })}\n`, encoding: 'utf8', timeout: 20_000 });
  assert.equal(res.status, 0, res.stderr);
  return (JSON.parse(res.stdout.trim().split('\n').pop() ?? '{}') as { sessions: { sid: string }[] }).sessions;
}

export interface Meta {
  state: string;
  pgid?: number;
  ended?: unknown;
}

export const metaOf = (r: Rig, sid: string): Meta | undefined => {
  try {
    return JSON.parse(readFileSync(r.cyborg('sessions', sid, 'meta.json'), 'utf8')) as Meta;
  } catch {
    return undefined;
  }
};

/** Демон хоста убит, а итог в записи сессии заменён: следующий демон читает его с диска. */
export function rewriteEnded(r: Rig, sid: string, ended: object): void {
  const pid = Number(readFileSync(r.cyborg('run', 'agentd.lock'), 'utf8'));
  assert.ok(pid > 1, 'демон не запускался');
  process.kill(pid, 'SIGKILL');
  writeFileSync(r.cyborg('sessions', sid, 'meta.json'), JSON.stringify({ ...metaOf(r, sid), ended }));
}

/** claude на хосте запущен: у записи сессии есть группа процессов, и подставной уже читает ввод. */
export async function launched(r: Rig, sid: string): Promise<void> {
  await until('claude на хосте запущен', () => metaOf(r, sid)?.pgid !== undefined && existsSync(r.cyborg('sessions', sid, 'events.jsonl')) && readFileSync(r.cyborg('sessions', sid, 'events.jsonl'), 'utf8').includes('SessionStart'));
}

/** claude на хосте завершился сам. */
export function endClaude(r: Rig, sid: string): void {
  const pgid = metaOf(r, sid)?.pgid;
  assert.ok(pgid, 'claude не запущен');
  process.kill(-pgid, 'SIGTERM');
}

/** Клон сессии стал грязным: уборка обязана его оставить. Ответ - имя каталога клона. */
export function dirtyClone(r: Rig, sid: string): string {
  const work = r.cyborg('work', sid);
  const repo = readdirSync(work)[0];
  assert.ok(repo, 'клона нет');
  writeFileSync(path.join(work, repo, 'не-закоммичено.txt'), 'x');
  return repo;
}

export interface Network {
  /** Хост перестаёт отвечать новым вызовам `ssh`, открытый канал обрывается. */
  cut(): void;
  restore(): void;
}

/** Связь с «хостом»: ставится до первого подключения, чтобы знать процесс канала. */
export function network(r: Rig): Network {
  const pids = path.join(r.sshHome, 'channels');
  const env = path.join(r.box.bin, 'fake.env');
  appendFileSync(env, `case "$*" in *connect.sh*) echo $$ >> '${pids}';; esac\n`);
  return {
    cut() {
      appendFileSync(env, 'FAKE_SSH_FAIL=dev1\n');
      for (const pid of readFileSync(pids, 'utf8').split('\n').filter(Boolean)) {
        try {
          process.kill(Number(pid), 'SIGKILL');
        } catch {
          // уже завершён
        }
      }
    },
    restore: () => appendFileSync(env, 'FAKE_SSH_FAIL=\n'),
  };
}

/** `git status` на «хосте» ждёт, пока не позовут возвращённую функцию: уборка клона идёт дольше, чем её ждут. */
export function slowCleanup(r: Rig): () => void {
  const hold = path.join(r.sshHome, 'hold-status');
  const git = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  writeFileSync(hold, '');
  const shim = path.join(r.shim, 'git');
  writeFileSync(shim, `#!/bin/sh\ncase " $* " in *" status "*) while [ -e '${hold}' ]; do sleep 0.05; done;; esac\nexec '${git}' "$@"\n`);
  chmodSync(shim, 0o755);
  return () => rmSync(hold, { force: true });
}

/** Таймер срока `close` (30 с) не идёт сам: тест вызывает его, когда дождался постановки. */
export function closeTimer(): Disposable & { expire(): Promise<void> } {
  const held: (() => void)[] = [];
  const set = realTimers.set;
  realTimers.set = (fn, ms) => (ms === CLOSE_WAIT_MS ? (held.push(fn), held) : set(fn, ms));
  return {
    async expire() {
      await until('close ждёт ответа хоста', () => held.length > 0);
      held.shift()?.();
    },
    [Symbol.dispose]: () => void (realTimers.set = set),
  };
}
