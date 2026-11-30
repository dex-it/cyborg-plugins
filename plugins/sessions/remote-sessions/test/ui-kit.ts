// Окна плагина (модальные виды) на настоящем ядре: меню открывает окно, вид строится на `UiContext` поверх ядра (команды - `kernel.runOwn`, закрытие - `kernel.closeModal`),
// DOM подменён (test/dom.ts). Настоящий фрейм, CSP и элементы cy-* проверяет окно приложения.
import type { Disposable, UiContext } from '@cyborg-harness/contracts';
import { until as untilDom, FakeElement } from './dom.ts';
import type { Rig } from './kit.ts';

export { FakeElement, withDocument } from './dom.ts';

export const asRoot = (e: FakeElement): HTMLElement => e as unknown as HTMLElement;

export interface Opened {
  /** Окно закрыто: ответ вида или `undefined`. */
  readonly done: Promise<unknown>;
  readonly data: unknown;
  readonly ctx: UiContext;
  readonly closed: unknown[];
  readonly asked: { title: string; message?: string; buttons: string[] }[];
  /** Ответы на вопросы окна по порядку (id кнопки); кончились - отмена. */
  readonly answers: (string | undefined)[];
  readonly commands: { name: string; args: unknown[] }[];
}

/** Открывает окно пунктом меню плагина и собирает `UiContext` вида. */
export async function openWindow(r: Rig, item: string, view: string, answers: (string | undefined)[] = []): Promise<Opened> {
  const done = r.kernel.runMenuItem('remote-sessions', item);
  await untilDom(() => r.kernel.window.modal, `окно ${view}`);
  const data = r.kernel.modalFor('remote-sessions', view)?.data;
  const closed: unknown[] = [];
  const asked: Opened['asked'] = [];
  const commands: Opened['commands'] = [];
  const ctx = {
    pluginId: 'remote-sessions',
    view,
    commands: {
      run: (name: string, ...args: unknown[]) => {
        commands.push({ name, args });
        return r.kernel.runOwn('remote-sessions', name, ...args);
      },
    },
    contracts: { get: async () => undefined },
    theme: { tokens: {}, onChange: () => ({ dispose() {} }) },
    visible: true,
    onVisibilityChange: () => ({ dispose() {} }),
    state: { value: undefined, set: async () => undefined },
    dialogs: {
      show: async (spec: { title: string; message?: string; buttons: { id: string }[] }) => {
        asked.push({ title: spec.title, ...(spec.message !== undefined && { message: spec.message }), buttons: spec.buttons.map((b) => b.id) });
        return answers.shift();
      },
    },
    modal: {
      data,
      resize: async () => undefined,
      close: async (value?: unknown) => {
        closed.push(value);
        r.kernel.closeModal('remote-sessions', view, value);
      },
    },
  } as unknown as UiContext;
  return { done, data, ctx, closed, asked, answers, commands };
}

export interface Shown {
  readonly root: FakeElement;
  readonly view: Disposable;
}

export function show(mount: (root: HTMLElement, ctx: UiContext) => Disposable | undefined, opened: Opened): Shown {
  const root = new FakeElement('div');
  root.mounted = true;
  const view = mount(asRoot(root), opened.ctx) ?? { dispose() {} };
  return { root, view };
}

export const until = <T>(what: string, read: () => T | undefined | false | Promise<T | undefined | false>): Promise<T> => untilDom(read, what);
