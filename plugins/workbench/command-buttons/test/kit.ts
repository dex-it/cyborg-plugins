// Ядро с плагином и поддельными соседями: `cyborg.sessions` (список, метки, запись в сессию), `cyborg.git` и `cyborg.pr-lookup`.

import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import type { SessionEvent } from '@cyborg-harness/contracts';
import type { PrLookupResult, SessionLabels } from '@cyborg-plugins/contracts';
import { memoryStore, startKernel, type InlinePlugin, type StartKernelOptions } from '@cyborg-harness/testing';

export const home = path.resolve(import.meta.dirname, '..');

export interface Fake {
  readonly sent: [string, string][];
  /** Каталог сессии `s1`. */
  cwd: string;
  /** Задано - сессия `s1` удалённая: клоны на SSH-хосте. */
  remote?: { resumeId: string; roots: string[] };
  readonly labels: Map<string, SessionLabels>;
  branch: string | null;
  lookup: PrLookupResult | Error;
  emit(event: SessionEvent): void;
}

export async function until(what: string, cond: () => boolean | Promise<boolean>, timeout = 8000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!(await cond())) {
    if (Date.now() > deadline) throw new Error(`не дождались: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function neighbours(fake: Fake, listeners: Set<(event: SessionEvent) => void>, withLookup: boolean): InlinePlugin[] {
  const sessions: InlinePlugin = {
    manifest: { id: 'fake-sessions', version: '1.0.0', engines: { cyborg: '^1' }, provides: { 'cyborg.sessions': '1.4' } },
    module: {
      activate(ctx) {
        ctx.contracts.provide('cyborg.sessions', '1.4', {
          onChange(listener: (event: SessionEvent) => void) {
            listeners.add(listener);
            return { dispose: () => void listeners.delete(listener) };
          },
          list: async () => [{ id: 's1', title: 'сессия', cwd: fake.cwd, ...(fake.remote && { remote: fake.remote }) }],
          labels: async (id: string) => fake.labels.get(id) ?? {},
          send: async (id: string, text: string) => void fake.sent.push([id, text]),
        } as never);
        return undefined;
      },
    },
  };
  const git: InlinePlugin = {
    manifest: { id: 'fake-git', version: '1.0.0', engines: { cyborg: '^1' }, provides: { 'cyborg.git': '1.2' } },
    module: {
      activate(ctx) {
        ctx.contracts.provide('cyborg.git', '1.2', { root: async (dir: string) => dir, branch: async () => fake.branch } as never);
        return undefined;
      },
    },
  };
  const trackers: InlinePlugin = {
    manifest: { id: 'fake-trackers', version: '1.0.0', engines: { cyborg: '^1' }, provides: { 'cyborg.pr-lookup': '1.0' } },
    module: {
      activate(ctx) {
        ctx.contracts.provide('cyborg.pr-lookup', '1.0', {
          find: async () => {
            if (fake.lookup instanceof Error) throw fake.lookup;
            return fake.lookup;
          },
        });
        return undefined;
      },
    },
  };
  return [sessions, git, ...(withLookup ? [trackers] : [])];
}

export interface RigOptions {
  /** Содержимое общего файла кнопок до запуска. */
  readonly commands?: unknown;
  readonly lookup?: boolean;
  readonly extra?: readonly (InlinePlugin | string)[];
  /** Плагины поставки среди `extra`: настоящему `projects` нужны права на корни проектов. */
  readonly bundled?: readonly string[];
  /** Каталог сессии `s1`; по умолчанию выдуманный. */
  readonly cwd?: string;
  /** Права потребителя `probe`; по умолчанию - как у `files`. */
  readonly consumer?: Record<string, string[]>;
  /** Поверх среды тест-кита: окружение, корни проектов. */
  readonly os?: StartKernelOptions['os'];
  readonly load?: StartKernelOptions['load'];
}

export async function rig(options: RigOptions = {}) {
  const listeners = new Set<(event: SessionEvent) => void>();
  const fake: Fake = {
    sent: [],
    cwd: options.cwd ?? '/work/repo',
    labels: new Map(),
    branch: 'main',
    lookup: { reason: 'у ветки main нет открытого PR/MR' },
    emit: (event) => listeners.forEach((listener) => listener(event)),
  };
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dataDir = await mkdtemp(path.join(tmpdir(), 'cyborg-buttons-'));
  if (options.commands !== undefined) {
    await mkdir(path.join(dataDir, 'command-buttons'), { recursive: true });
    await writeFile(path.join(dataDir, 'command-buttons', 'commands.json'), JSON.stringify(options.commands));
  }
  let probe: import('@cyborg-harness/contracts').PluginContext | undefined;
  const probePlugin: InlinePlugin = {
    manifest: {
      id: 'probe',
      version: '1.0.0',
      engines: { cyborg: '^1' },
      consumes: { 'cyborg.session-bar': '^1', 'cyborg.agent-tool': '^1' },
      optional: { 'cyborg.prompts': '^1', 'cyborg.launch-buttons': '^1', 'cyborg.tree-actions': '^1' },
      // Как у `files`: поставщик пунктов дерева проверяет, что корень строки открыт самому вызывающему, а для запуска - и на запись.
      permissions: options.consumer ?? { 'fs.read': ['workspace'], 'fs.write': ['workspace'] },
    },
    module: {
      activate(ctx) {
        probe = ctx;
        return undefined;
      },
    },
  };
  const kernel = await startKernel({
    plugins: [home, ...neighbours(fake, listeners, options.lookup !== false), probePlugin, ...(options.extra ?? [])],
    os: { dataDir, ...options.os },
    // Настоящему `projects` нужны разделы config и state.
    ...(options.bundled && { config: memoryStore().store, state: memoryStore().store }),
    // Сам плагин и `probe` (место других плагинов поставки: `sessions`, дерева) в поставке всегда: им открыты члены `bundledOnly`.
    load: { ...options.load, ...(options.bundled && { bundled: [...options.bundled, 'command-buttons', 'probe'] }) },
  });
  await kernel.waitForJournal({ kind: 'activated', pluginId: 'command-buttons' });
  await until('probe', () => probe !== undefined && probe.contracts.all('cyborg.session-bar', 1).length === 1);
  const bar = probe!.contracts.all('cyborg.session-bar', 1)[0]!.impl;
  const labelsOf = async (id = 's1'): Promise<string[]> => (await bar.state(id)).items.map((i) => i.label);
  return {
    kernel,
    fake,
    bar,
    probe: probe!,
    dataDir: path.join(dataDir, 'command-buttons'),
    labels: labelsOf,
    notice: async (id = 's1'): Promise<string> => (await bar.state(id)).notice?.text ?? '',
    [Symbol.asyncDispose]: async () => {
      await kernel[Symbol.asyncDispose]();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}
