// Общее для тестов плагина viewer: ядро на тест-ките с настоящими `viewer`, `git` и `projects`, соседом-потребителем (вызывает `viewer.open` и `cyborg.editor` как чужой плагин),
// репозиториями `fixtureRepo()` и видом на `UiContext` поверх настоящего ядра (Monaco заменён портами `ui/lib/ports.ts`: окно и фрейм проверяет приложение).

import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { DialogSpec, Disposable as Sub, PluginContext, UiContext } from '@cyborg-harness/contracts';
import { memoryStore, startKernel, type InlinePlugin, type StartKernelOptions, type TestKernel } from '@cyborg-harness/testing';
import { fixtureRepo, toolbox, type FixtureRepo } from '@cyborg-plugins/fixtures';
import type { CodeFactory, CodeOptions, CodeView, MarkdownKit, MdOptions, TextEditor, TextEditorFactory, TextEditorOptions } from '../ui/lib/ports.ts';
import type { Problem } from '../protocol.ts';
import { mountViewer } from '../ui/lib/viewer-view.ts';
import { FakeElement, withDocument } from './dom.ts';

export const PLUGIN_DIR = path.resolve(import.meta.dirname, '..');
export const PLUGINS = path.resolve(PLUGIN_DIR, '..', '..');
export const GIT_DIR = path.join(PLUGINS, 'code', 'git');
export const PROJECTS_DIR = path.join(PLUGINS, 'code', 'projects');

/** Ждёт условие опросом: события проходят границу хостов, поэтому «сразу» их не увидеть. */
export async function until<T>(what: string, cond: () => T | Promise<T>, timeout = 8000): Promise<NonNullable<T>> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await cond();
    if (value) return value as NonNullable<T>;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`не дождались: ${what}`);
}

export const pause = (ms = 100): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface Repo extends Disposable {
  readonly dir: string;
  git(...args: string[]): string;
  /** Пишет файл относительно корня (каталоги создаются). */
  write(file: string, text?: string | Uint8Array): string;
}

/** Репозиторий из `fixtureRepo()` с настоящим путём (на macOS `tmpdir()` - ссылка, а git называет корень физическим путём). */
export function repo(options: Parameters<typeof fixtureRepo>[0] = {}): Repo {
  const inner: FixtureRepo = fixtureRepo(options);
  const dir = realpathSync(inner.dir);
  return {
    dir,
    git: (...args) => inner.git(...args),
    write(file, text = 'x\n') {
      const full = path.join(dir, file);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, text);
      return full;
    },
    [Symbol.dispose]: () => inner[Symbol.dispose](),
  };
}

/** Сосед-потребитель: чужой плагин, который просит у `viewer` открыть файл и редактор. `read` - право читать `workspace` (без него `guard` закрывает `viewer.open`). */
export interface Neighbor {
  readonly plugin: InlinePlugin;
  readonly ctx: () => PluginContext;
}
export function neighbor(id: string, options: { read: boolean; write?: boolean }): Neighbor {
  let captured: PluginContext | undefined;
  return {
    ctx: () => {
      assert.ok(captured, `плагин ${id} ещё не активирован`);
      return captured;
    },
    plugin: {
      manifest: {
        id,
        version: '1.0.0',
        engines: { cyborg: '^1' },
        optional: { 'cyborg.editor': '^1', 'cyborg.git': '^1', 'cyborg.terminal': '^1' },
        ...(options.read && { permissions: { 'fs.read': ['workspace'], ...(options.write && { 'fs.write': ['workspace'] }) } }),
      },
      module: {
        activate(ctx: PluginContext) {
          captured = ctx;
          return undefined;
        },
      },
    },
  };
}

export interface RigOptions {
  readonly noGit?: boolean;
  readonly os?: StartKernelOptions['os'];
  readonly extra?: readonly (string | InlinePlugin)[];
  /** Плагины поставки среди `extra`: им открыты члены `bundledOnly`. */
  readonly bundled?: readonly string[];
}

export interface Rig extends AsyncDisposable {
  readonly kernel: TestKernel;
  readonly logs: string[];
  /** Сообщения главной части виду `main`. */
  readonly sent: unknown[];
  readonly reader: Neighbor;
  readonly blind: Neighbor;
  /** Журнал ядра без отказов и сбоев (иначе падает). */
  clean(): void;
  setProject(repos: readonly string[]): Promise<void>;
  run(command: string, ...args: unknown[]): Promise<unknown>;
  onView(listener: (message: unknown) => void): Sub;
}

export async function rig(options: RigOptions = {}): Promise<Rig> {
  const box = toolbox({});
  const logs: string[] = [];
  const sent: unknown[] = [];
  const listeners = new Set<(message: unknown) => void>();
  // Запись - ради `cyborg.git.switch` (как у `files`): смене ветки мало права читать.
  const reader = neighbor('reader', { read: true, write: true });
  const blind = neighbor('blind', { read: false });
  const config = memoryStore();
  const state = memoryStore();
  const kernel = await startKernel({
    config: config.store,
    state: state.store,
    plugins: [PLUGIN_DIR, PROJECTS_DIR, ...(options.noGit ? [] : [GIT_DIR]), reader.plugin, blind.plugin, ...(options.extra ?? [])],
    os: { env: { PATH: box.env.PATH ?? '', HOME: box.root }, ...options.os },
    load: {
      bundled: ['viewer', 'projects', 'git', ...(options.bundled ?? [])],
      onLog: (pluginId, message) => void (pluginId === 'viewer' && logs.push(message)),
      onViewMessage: (pluginId, view, message) => {
        if (pluginId !== 'viewer' || view !== 'main') return;
        sent.push(message);
        for (const l of [...listeners]) l(message);
      },
    },
  });
  try {
    await kernel.waitForJournal({ kind: 'activated', pluginId: 'viewer' });
    await kernel.waitForJournal({ kind: 'activated', pluginId: 'projects' });
  } catch (error) {
    throw new Error(`${String(error)}\n${JSON.stringify(kernel.journal.filter((e) => e.kind !== 'activated'))}`);
  }
  const run = (command: string, ...args: unknown[]): Promise<unknown> => kernel.run(command, ...args);
  return {
    kernel,
    logs,
    sent,
    reader,
    blind,
    clean() {
      const bad = kernel.journal.filter((e) => !(e.pluginId === 'projects' && e.kind === 'denied') && (e.kind === 'failed' || e.kind === 'invalid' || e.kind === 'rejected' || e.kind === 'denied'));
      assert.deepEqual(bad, []);
    },
    async setProject(repos) {
      await run('projects.save', { projects: [{ id: 'p1', name: 'Проект', description: '', repos: [...repos] }], lastProjectId: 'p1' });
    },
    run,
    onView: (listener) => (listeners.add(listener), { dispose: () => void listeners.delete(listener) }),
    [Symbol.asyncDispose]: async () => {
      await kernel[Symbol.asyncDispose]();
      box[Symbol.dispose]();
    },
  };
}

// ---------- вид ----------

export interface FakeCode extends CodeView {
  readonly options: CodeOptions;
  readonly host: unknown;
  /** Что показано сейчас: текст и HEAD, как их получил `show`. */
  shown: { content: string; head: string | null } | undefined;
  readonly shows: { content: string; head: string | null }[];
  readonly reveals: number[];
  /** Порядок обращений: `show` или `reveal:<строка>`. */
  readonly calls: string[];
  dark: boolean;
  disposed: boolean;
}

export interface CodeRig {
  readonly factory: CodeFactory;
  readonly made: FakeCode[];
}

/** Подставной редактор кода: запоминает, что ему показали, и куда просили перейти. */
export function codeRig(): CodeRig {
  const made: FakeCode[] = [];
  return {
    made,
    factory(host, options) {
      const code: FakeCode = {
        options,
        host,
        shown: undefined,
        shows: [],
        reveals: [],
        calls: [],
        dark: options.dark,
        disposed: false,
        show(content, head) {
          code.shown = { content, head };
          code.shows.push({ content, head });
          code.calls.push('show');
        },
        reveal(line) {
          code.reveals.push(line);
          code.calls.push(`reveal:${String(line)}`);
        },
        setDark(dark) {
          code.dark = dark;
        },
        dispose() {
          code.disposed = true;
        },
      };
      made.push(code);
      return code;
    },
  };
}

export interface FakeText extends TextEditor {
  options: TextEditorOptions;
  value: string;
  problems: readonly Problem[];
  /** Куда просили перейти. */
  readonly reveals: number[];
  disposed: boolean;
  type(text: string): void;
  press(): void;
}
export interface TextRig {
  readonly factory: TextEditorFactory;
  readonly made: FakeText[];
}

/** Подставной редактор текста: «набор» текста вызывает слушателей изменения, Cmd+S - сохранение. */
export function textRig(): TextRig {
  const made: FakeText[] = [];
  return {
    made,
    factory(_host, options) {
      const changes = new Set<() => void>();
      let save: (() => void) | undefined;
      const editor: FakeText = {
        options,
        value: options.text,
        problems: [],
        reveals: [],
        disposed: false,
        getValue: () => editor.value,
        setValue(text) {
          editor.type(text);
        },
        reveal: (line) => void editor.reveals.push(line),
        setProblems: (list) => void (editor.problems = list),
        onChange: (listener) => (changes.add(listener), { dispose: () => void changes.delete(listener) }),
        onSave: (listener) => void (save = listener),
        focus() {},
        setDark() {},
        dispose() {
          editor.disposed = true;
        },
        type(text) {
          editor.value = text;
          for (const l of [...changes]) l();
        },
        press: () => save?.(),
      };
      made.push(editor);
      return editor;
    },
  };
}

export interface MdRig {
  readonly kit: MarkdownKit;
  /** Показанные документы: текст и параметры; ссылку «щёлкает» `follow`. */
  readonly rendered: { source: string; options: MdOptions; node: FakeElement }[];
  readonly text: TextRig;
}

/** Подставной рендер Markdown (санитайзер проверяется отдельно, `markdown.test.ts`) и редактор исходника. */
export function mdRig(): MdRig {
  const rendered: MdRig['rendered'] = [];
  const text = textRig();
  return {
    rendered,
    text,
    kit: {
      edit: text.factory,
      render(source, options) {
        const node = new FakeElement('div');
        node.className = 'md-view';
        node.textContent = source;
        rendered.push({ source, options, node });
        return { node: node as unknown as HTMLElement, dispose() {} };
      },
    },
  };
}

export interface UiRig {
  readonly ctx: UiContext;
  readonly commands: { name: string; args: unknown[] }[];
  /** Сменить тему окна. */
  setTheme(tokens: Record<string, string>): void;
  /** Показать или скрыть вид. */
  setVisible(visible: boolean): void;
  dispose(): void;
}

/** `UiContext` вида `main` поверх настоящего ядра; для окна редактора - `modal` называет данные и закрывает окно через ядро. */
export function uiRig(r: Rig, options: { view?: 'main' | 'editor'; tokens?: Record<string, string>; hold?: (command: string, args: unknown[]) => Promise<void> | undefined } = {}): UiRig {
  const view = options.view ?? 'main';
  const commands: UiRig['commands'] = [];
  const subs: Sub[] = [];
  let tokens = options.tokens ?? {};
  const themeListeners = new Set<(t: Record<string, string>) => void>();
  const visibleListeners = new Set<(v: boolean) => void>();
  const modalData = view === 'editor' ? r.kernel.modalFor('viewer', 'editor') : undefined;
  const ctx = {
    pluginId: 'viewer',
    view,
    commands: {
      run: async (command: string, ...args: unknown[]) => {
        commands.push({ name: command, args });
        const answer = await r.kernel.runOwn('viewer', command, ...args);
        // Тест может придержать ответ, чтобы воспроизвести гонку чтений.
        await options.hold?.(command, args);
        return answer;
      },
    },
    contracts: { get: async () => undefined },
    theme: {
      get tokens() {
        return tokens;
      },
      onChange: (l: (t: Record<string, string>) => void) => (themeListeners.add(l), { dispose: () => void themeListeners.delete(l) }),
    },
    visible: true,
    onVisibilityChange: (l: (v: boolean) => void) => (visibleListeners.add(l), { dispose: () => void visibleListeners.delete(l) }),
    state: { value: undefined, set: async () => undefined },
    dialogs: { show: (spec: DialogSpec) => r.kernel.showDialog('viewer', view, spec) },
    channel: {
      post: async () => undefined,
      onMessage: (listener: (m: unknown) => void) => {
        const sub = r.onView(listener);
        subs.push(sub);
        return sub;
      },
    },
    drag: { start() {}, drop: async () => null },
    modal:
      modalData === undefined
        ? undefined
        : {
            data: modalData.data,
            resize: async () => undefined,
            close: async (result?: unknown) => r.kernel.closeModal('viewer', 'editor', result),
          },
  } as unknown as UiContext;
  return {
    ctx,
    commands,
    setTheme(next) {
      tokens = next;
      for (const l of [...themeListeners]) l(next);
    },
    setVisible: (visible) => visibleListeners.forEach((l) => l(visible)),
    dispose: () => subs.forEach((s) => s.dispose()),
  };
}

// ---------- вид просмотра, смонтированный на подменённом DOM ----------

export type Tabs = FakeElement & { tabs: { id: string; label: string }[]; selected: string | undefined };

export interface Mounted {
  readonly root: FakeElement;
  readonly code: CodeRig;
  readonly md: MdRig;
  readonly ui: UiRig;
  readonly tabs: Tabs;
  open(file: string, line?: number): Promise<string>;
  dispose(): void;
}

export async function mounted(t: Rig, body: (m: Mounted) => Promise<void>, options: Parameters<typeof uiRig>[1] & { ready?: () => Promise<void> } = {}): Promise<void> {
  await withDocument(async () => {
    const root = new FakeElement('div');
    root.mounted = true;
    const ui = uiRig(t, options);
    const code = codeRig();
    const md = mdRig();
    const view: Sub | undefined = mountViewer(root as unknown as HTMLElement, ui.ctx, code.factory, md.kit, options.ready);
    const m: Mounted = {
      root,
      code,
      md,
      ui,
      tabs: root.find('tabs') as Tabs,
      open: async (file, line) => ((await t.reader.ctx().commands.run('viewer.open', { path: file, ...(line !== undefined && { line }) })) as { doc: string }).doc,
      dispose: () => view?.dispose(),
    };
    try {
      await body(m);
    } finally {
      view?.dispose();
      ui.dispose();
    }
  });
}


// ---------- вопрос приложения о несохранённом ----------

interface LossPrompt {
  readonly action: string;
  readonly message: string;
  readonly detail: string;
}
interface LossGuardLike {
  readonly pending: boolean;
  confirm(question: { action: string }, ask: (prompt: LossPrompt) => Promise<boolean>): Promise<boolean>;
}
export interface Guard {
  readonly guard: LossGuardLike;
  /** Вопросы, которые увидел бы человек. */
  readonly asked: LossPrompt[];
  /** Ответчик: нажата кнопка с этим названием («Закрыть» согласна, «Отмена» нет). */
  answer(button: string): (prompt: LossPrompt) => Promise<boolean>;
}

/**
 * Настоящий `LossGuard` приложения (вопрос при закрытии окна, выходе и смене воркспейса) над счётом ядра `kernel.unsaved`. Пакет приложения его не экспортирует,
 * поэтому модуль берётся из собранного клона ядра, на который смотрит `harness:link`; нет клона или модуля - `undefined`, тест вопроса пропускается.
 */
export async function lossGuard(t: Rig): Promise<Guard | undefined> {
  let file: string;
  try {
    file = path.join(path.dirname(fileURLToPath(import.meta.resolve('@cyborg-harness/electron/package.json'))), 'dist', 'src', 'loss-guard.js');
  } catch {
    return undefined;
  }
  let mod: { LossGuard: new (source: { readonly livePty: number; readonly unsaved: unknown }) => LossGuardLike };
  try {
    mod = (await import(pathToFileURL(file).href)) as typeof mod;
  } catch {
    return undefined;
  }
  const source = {
    livePty: 0,
    get unsaved() {
      return t.kernel.unsaved;
    },
  };
  const asked: LossPrompt[] = [];
  return {
    guard: new mod.LossGuard(source),
    asked,
    answer: (button) => async (prompt) => {
      asked.push(prompt);
      return button === prompt.action;
    },
  };
}
