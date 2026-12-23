// Окно «Расширения Claude Code» в сценариях S10 и S11: открытие пунктом меню, строки дерева и то, что вид спросил у плагина, по именам каналов ai-cyborg.

import { CHANNELS } from '../../plugins/extensions/claude-extensions/index.ts';
import type { OpenData } from '../../plugins/extensions/claude-extensions/protocol.ts';
import { mount } from '../../plugins/extensions/claude-extensions/ui/extensions.ts';
import { all, textOf, until } from './dom.ts';
import { INVOKED } from './source.ts';
import type { Mounted, World } from './world.ts';

const PLUGIN = 'claude-extensions';
const VIEW = 'extensions';

export async function openExtensions(w: World, item: string): Promise<{ view: Mounted; data: OpenData; close(): Promise<void> }> {
  const done = w.menu(PLUGIN, item);
  const modal = await until('окно расширений', () => w.kernel.modalFor(PLUGIN, VIEW));
  const view = w.mount(PLUGIN, VIEW, mount);
  return {
    view,
    data: modal.data as OpenData,
    close: async () => {
      view.dispose();
      w.kernel.closeModal(PLUGIN, VIEW, undefined);
      await done;
    },
  };
}

const rows = (root: HTMLElement): HTMLElement[] => all(root, '#ext-tree [role=treeitem]');
const labelOf = (row: HTMLElement): string => textOf(row.querySelector('.ext-label'));
export const labels = (root: HTMLElement): string[] => rows(root).map(labelOf);

export const rowButton = (root: HTMLElement, row: string, text: string): HTMLElement | undefined => {
  const found = rows(root).find((r) => labelOf(r) === row);
  return found && all(found, 'button').find((b) => textOf(b) === text);
};

/** Отвеченные вызовы вида по каналам ai-cyborg, в порядке отправки. */
export function channels(w: World): Record<string, { args: readonly unknown[]; result: unknown }[]> {
  const out: Record<string, { args: readonly unknown[]; result: unknown }[]> = {};
  for (const channel of INVOKED) {
    const command: string = CHANNELS[channel as keyof typeof CHANNELS];
    const calls = w.viewCalls.filter((c) => c.plugin === PLUGIN && c.command === command && c.result !== undefined);
    if (calls.length > 0) out[channel] = calls.map((c) => ({ args: c.args, result: c.result }));
  }
  return out;
}
