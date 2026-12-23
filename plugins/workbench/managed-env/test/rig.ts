// Стенд тестов: настоящее ядро с плагином-владельцем слоя (его `ctx.os.process.run` и `ctx.os.fs`) и менеджер на каталоге данных этого плагина.
// Порт test/env-rig.ts ai-cyborg: изменения асинхронны, поэтому менеджер заводится через `await`.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import type { PluginContext } from '@cyborg-harness/contracts';
import { startKernel } from '@cyborg-harness/testing';
import { evaluate, type Run } from '../env-eval.ts';
import { ManagedEnv, type ManagedEnvDeps } from '../managed-env.ts';
import type { Candidate, Choice } from '../env-vars.ts';
import { fileStorage } from '../storage.ts';

export const FAKE_BIN = path.resolve(import.meta.dirname, 'fake-bin');
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
export const until = async (cond: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> => {
  for (let i = 0; i < ms / 10 && !(await cond()); i++) await sleep(10);
  assert.ok(await cond(), 'условие не наступило');
};
export const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export function tempDir(t: TestContext, prefix = 'cyborg-env-'): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export interface Kernel {
  ctx: PluginContext;
  run: Run;
  home: string;
  appEnv: Record<string, string>;
}

/** Ядро с окружением приложения `env` поверх PATH и HOME. */
export async function kernel(t: TestContext, env: Record<string, string> = {}): Promise<Kernel> {
  const home = tempDir(t, 'cyborg-home-');
  const appEnv = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, ENVT_INHERITED: 'from-parent', ...env };
  let ctx: PluginContext | undefined;
  const k = await startKernel({
    os: { env: appEnv },
    plugins: [
      {
        manifest: { id: 'rig', version: '1.0.0', engines: { cyborg: '^1' }, permissions: { 'env.layer': true, process: [{ program: '/bin/sh', args: ['-c'], env: ['PATH', 'SHELL'] }] } },
        module: {
          activate(c) {
            ctx = c;
          },
        },
      },
    ],
  });
  t.after(() => k[Symbol.asyncDispose]());
  assert.ok(ctx);
  const processes = ctx.os.process;
  assert.ok(processes);
  return { ctx, run: processes.run.bind(processes), home, appEnv };
}

export interface Def {
  name: string;
  candidates?: Candidate[];
  choice?: Choice;
}

export const ID = (n: number): string => n.toString(16).padStart(8, '0');
export const literal = (n: number, value: string): Candidate => ({ id: ID(n), kind: 'literal', value });
export const expr = (n: number, command: string): Candidate => ({ id: ID(n), kind: 'expr', command });
export const selected = (n: number): Choice => ({ kind: 'selected', candidate: ID(n) });

export interface Options extends Partial<Omit<ManagedEnvDeps, 'storage'>> {
  /** Добавка к окружению приложения: её видят вычисления. */
  appEnv?: Record<string, string>;
  timeoutMs?: number;
}

export interface Rig extends Kernel {
  env: ManagedEnv;
  dir: string;
  file: string;
  changes: number[];
  /** Ещё один менеджер на том же файле: второе окно или повторный запуск. */
  open(): Promise<ManagedEnv>;
}

/** Менеджер на каталоге данных: файл определений записан до создания, как при втором запуске Cyborg. */
export async function managed(t: TestContext, defs: Def[] = [], over: Options = {}): Promise<Rig> {
  const k = await kernel(t, over.appEnv);
  const dir = k.ctx.os.paths.data;
  fs.mkdirSync(dir, { recursive: true });
  const storage = fileStorage(k.ctx.os.fs, k.run, dir);
  if (defs.length) fs.writeFileSync(storage.file, JSON.stringify({ version: 1, vars: defs.map((d) => ({ candidates: [], choice: { kind: 'untouched' }, ...d })) }), { mode: 0o600 });
  const changes: number[] = [];
  const { appEnv: _, timeoutMs, ...deps } = over;
  const open = async (): Promise<ManagedEnv> => {
    const env = await ManagedEnv.open({
      storage,
      loginPath: async () => k.appEnv.PATH ?? '',
      inherited: () => ({ ENVT_INHERITED: 'from-parent' }),
      evaluate: (command, request) => evaluate(command, { run: k.run, overlay: request.overlay, path: request.path, signal: request.signal, ...(timeoutMs !== undefined && { timeoutMs }) }),
      onChange: () => void changes.push(changes.length),
      ...deps,
    });
    t.after(() => env.dispose());
    return env;
  };
  return { ...k, env: await open(), dir, file: storage.file, changes, open };
}
