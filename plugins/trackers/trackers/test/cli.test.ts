// Запуск gh и glab: пределы вызова, пул на 6 процессов, тайм-аут и отмена без процессов-сирот (NFR-1003, FR-1016).
// Перенос test/cli-limits.test.ts ai-cyborg: раннер там запускал `node` напрямую, здесь - тот же `createCliRunner` плагина поверх настоящего `ctx.os.process.run` ядра
// (права, закреплённые аргументы, срок, предел вывода, убийство группы), а подставной `gh` - скрипт в PATH, который пишет pid, держит внука и считает живых.
// Утверждения о сиротах - по образцу core/test/os-lifetime.test.ts ядра: проверяется `kill(pid, 0)` программы и её внука.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { PluginContext } from '@cyborg-harness/contracts';
import { startKernel, memoryStore, type InlinePlugin } from '@cyborg-harness/testing';
import { CLI_LIMITS, createCliRunner, type CliResult } from '../cli.ts';
import { Pool, POOL_SIZE } from '../pool.ts';
import { alive, onlyTools, scratch, until } from './kit.ts';

const ARGS = ['api', '--hostname', 'github.com'];

/** Подставной gh: режим - первый аргумент после `api --hostname github.com`. */
const SHIM = (dir: string): string => `#!/bin/sh
D='${dir}'
mode="$4"
mkdir -p "$D/live"
echo $$ > "$D/live/$$"
ls "$D/live" | wc -l | tr -d ' ' >> "$D/peak.log"
case "$mode" in
  hang) sleep 60 & echo "$$ $!" >> "$D/pids.log"; wait;;
  sleep) sleep "$5";;
  flood) head -c 100000 /dev/zero | tr '\\0' x;;
  ok) printf ok;;
esac
rm -f "$D/live/$$"
`;

interface Probe {
  readonly kernel: Awaited<ReturnType<typeof startKernel>>;
  readonly dir: string;
  call(args: readonly string[], options?: { cmd?: 'gh' | 'glab'; id?: string; timeoutMs?: number; maxBuffer?: number }): Promise<CliResult>;
  cancel(id: string): Promise<boolean>;
  stats(): Promise<{ limit: number; running: number; queued: number; peak: number }>;
  pids(): number[];
  peaks(): number[];
}

const manifest = {
  id: 'probe',
  version: '1.0.0',
  engines: { cyborg: '^1' },
  commands: { 'probe.call': { args: ['record'] }, 'probe.cancel': { args: ['string'] }, 'probe.stats': {} },
  permissions: {
    process: [
      { program: 'gh', args: ARGS, env: ['GH_PROMPT_DISABLED', 'NO_COLOR'], deny: ['-X', '--method', '-f', '-F', '--field', '--raw-field', '--input', '-H', '--header'] },
      { program: 'glab', args: ['api', '--hostname'], env: ['GH_PROMPT_DISABLED', 'NO_COLOR'] },
    ],
  },
};

async function probe(files: ReturnType<typeof scratch>): Promise<Probe & AsyncDisposable> {
  files.file('bin/gh', SHIM(files.dir), 0o755);
  const pool = new Pool(POOL_SIZE);
  const byId = new Map<string, AbortController>();
  const plugin: InlinePlugin = {
    manifest,
    module: {
      async activate(ctx: PluginContext) {
        const proc = ctx.os.process;
        if (!proc) throw new Error('нет process');
        await ctx.os.fs.mkdir(ctx.os.paths.temp);
        ctx.commands.register('probe.call', async (raw) => {
          const o = raw as { args: string[]; cmd?: 'gh' | 'glab'; id?: string; timeoutMs?: number; maxBuffer?: number };
          const run = createCliRunner(proc.run, { cwd: ctx.os.paths.temp, pool, limits: { timeoutMs: o.timeoutMs ?? CLI_LIMITS.timeoutMs, maxBuffer: o.maxBuffer ?? CLI_LIMITS.maxBuffer } });
          const controller = new AbortController();
          if (o.id !== undefined) byId.set(o.id, controller);
          try {
            return await run(o.cmd ?? 'gh', o.cmd === 'glab' ? o.args : [...ARGS, ...o.args], controller.signal);
          } finally {
            if (o.id !== undefined) byId.delete(o.id);
          }
        });
        ctx.commands.register('probe.cancel', (id) => {
          const c = byId.get(String(id));
          c?.abort();
          return c !== undefined;
        });
        ctx.commands.register('probe.stats', () => ({ limit: pool.limit, running: pool.running, queued: pool.queued, peak: pool.peak }));
        return undefined;
      },
    },
  };
  const kernel = await startKernel({
    config: memoryStore().store,
    state: memoryStore().store,
    plugins: [plugin],
    // PATH только с нужными скрипту программами: настоящих gh и glab в нём нет (на раннере Linux gh лежит в /usr/bin), «не установлена» - только то, чего не подложил тест.
    os: { env: { PATH: [path.join(files.dir, 'bin'), onlyTools(files.dir, ['sh', 'sleep', 'head', 'tr', 'ls', 'wc', 'mkdir', 'rm'])].join(path.delimiter), HOME: files.dir } },
  });
  await kernel.waitForJournal({ kind: 'activated', pluginId: 'probe' });
  const read = (name: string): string[] => {
    try {
      return readFileSync(path.join(files.dir, name), 'utf8').split('\n').filter(Boolean);
    } catch {
      return [];
    }
  };
  return {
    kernel,
    dir: files.dir,
    call: (args, options = {}) => kernel.runOwn('probe', 'probe.call', { args, ...options }) as Promise<CliResult>,
    cancel: (id) => kernel.runOwn('probe', 'probe.cancel', id) as Promise<boolean>,
    stats: () => kernel.runOwn('probe', 'probe.stats') as Promise<{ limit: number; running: number; queued: number; peak: number }>,
    pids: () => read('pids.log').flatMap((l) => l.split(' ').map(Number)),
    peaks: () => read('peak.log').map(Number),
    [Symbol.asyncDispose]: () => kernel[Symbol.asyncDispose](),
  };
}

const gone = (pids: readonly number[]): Promise<unknown> => until('процессы завершены', () => pids.length > 0 && pids.every((p) => !alive(p)), 8000);

describe('NFR-1003: пределы одного вызова gh и glab', () => {
  it('не больше 120 с ожидания и 64 МБ ответа', () => {
    assert.deepEqual(CLI_LIMITS, { timeoutMs: 120_000, maxBuffer: 64 * 1024 * 1024 });
  });

  it('вызов дольше предела - failure timeout, программа и её внук завершены', async () => {
    using files = scratch();
    await using p = await probe(files);
    const result = await p.call(['hang'], { timeoutMs: 300 });
    assert.equal(result.failure, 'timeout');
    await gone(p.pids());
    assert.equal(p.pids().length, 2, 'программа и внук');
  });

  it('ответ больше предела - failure overflow', async () => {
    using files = scratch();
    await using p = await probe(files);
    const result = await p.call(['flood'], { maxBuffer: 1024 });
    assert.equal(result.failure, 'overflow');
  });

  it('вызов в пределах - ответ без failure', async () => {
    using files = scratch();
    await using p = await probe(files);
    const result = await p.call(['ok']);
    assert.equal(result.failure, undefined);
    assert.equal(result.code, 0);
    assert.equal(result.stdout, 'ok');
  });

  it('программы нет в PATH - missing, а не падение', async () => {
    using files = scratch();
    await using p = await probe(files);
    const result = await p.call(['api', '--hostname', 'git.example', 'projects/x'], { cmd: 'glab' });
    assert.deepEqual([result.missing, result.code], [true, null]);
  });
});

describe('FR-1016: только чтение - изменяющие флаги шлюз не пускает', () => {
  it('-X, --method, -f, -F, --field, --raw-field, --input, -H: процесс не запускается, причина - в тексте', async () => {
    using files = scratch();
    await using p = await probe(files);
    for (const flag of ['-X', '--method', '-f', '-F', '--field', '--raw-field', '--input', '-H', '--header', '--method=POST']) {
      const result = await p.call(['ok', flag, 'x']);
      assert.equal(result.code, null, flag);
      assert.notEqual(result.stderr, '', flag);
      assert.equal(result.failure, undefined);
    }
    assert.deepEqual(p.peaks(), [], 'ни один процесс не запущен');
  });
});

describe('пул запросов: не больше 6 процессов', () => {
  it('12 вызовов идут по 6: пик по журналу самих программ равен 6, остальные ждут в очереди', async () => {
    using files = scratch();
    await using p = await probe(files);
    const results = await Promise.all(Array.from({ length: 12 }, () => p.call(['sleep', '0.3'])));
    assert.ok(results.every((r) => r.code === 0));
    assert.equal(Math.max(...p.peaks()), 6);
    assert.equal(p.peaks().length, 12);
    const stats = await p.stats();
    assert.deepEqual([stats.limit, stats.peak, stats.running, stats.queued], [6, 6, 0, 0]);
  });
});

describe('отмена устаревшего запроса: сирот нет', () => {
  it('отмена идущего запроса - failure cancelled, программа и внук завершены', async () => {
    using files = scratch();
    await using p = await probe(files);
    const running = p.call(['hang'], { id: 'a' });
    await until('программа запущена', () => p.pids().length === 2);
    const asked = Date.now();
    assert.equal(await p.cancel('a'), true);
    const result = await Promise.race([running, new Promise<'late'>((resolve) => setTimeout(() => resolve('late'), 5000))]);
    assert.notEqual(result, 'late', 'отмена не вернула ответ: процесс не остановлен');
    assert.equal((result as CliResult).failure, 'cancelled');
    assert.ok(Date.now() - asked < 5000);
    await gone(p.pids());
  });

  it('отмена в очереди: программа не запускается, места не занимает', async () => {
    using files = scratch();
    await using p = await probe(files);
    const busy = Array.from({ length: 6 }, (_, i) => p.call(['hang'], { id: `b${i}` }));
    await until('шесть программ запущены', () => p.pids().length === 12);
    const queued = p.call(['hang'], { id: 'q' });
    await until('запрос в очереди', async () => (await p.stats()).queued === 1);
    assert.equal(await p.cancel('q'), true);
    assert.equal((await queued).failure, 'cancelled');
    assert.equal(p.peaks().length, 6, 'седьмая программа не запускалась');
    assert.equal((await p.stats()).queued, 0);
    for (let i = 0; i < 6; i++) await p.cancel(`b${i}`);
    await Promise.all(busy);
    await gone(p.pids());
  });

  it('выгрузка плагина при 6 работающих программах: все и их внуки завершены, очередь новых не запускает', async () => {
    using files = scratch();
    const p = await probe(files);
    const calls = Array.from({ length: 9 }, () => p.call(['hang']).catch(() => undefined));
    await until('шесть программ запущены', () => p.pids().length === 12);
    await p[Symbol.asyncDispose]();
    await Promise.allSettled(calls);
    await gone(p.pids());
    assert.equal(p.peaks().length, 6, 'после выгрузки из очереди ничего не запущено');
  });
});
