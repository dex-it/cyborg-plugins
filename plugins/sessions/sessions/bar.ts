// Полоса кнопок под терминалом (`cyborg.session-bar`, кратность many): рисует вид `sessions`, кнопки и их нажатие - у поставщиков (`command-buttons`).

import type { PluginContext, Subscription } from '@cyborg-harness/contracts';
import type { SessionBarItem, SessionBarState } from '@cyborg-plugins/contracts';
import { validateSessionId } from './args.ts';

/** Что получает вид: кнопки всех поставщиков по порядку и их сообщения. */
export interface BarView {
  readonly items: readonly (SessionBarItem & { readonly source: string })[];
  readonly notices: readonly (NonNullable<SessionBarState['notice']> & { readonly source: string })[];
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function registerBar(ctx: PluginContext, changed: () => void): void {
  const providers = () => ctx.contracts.all('cyborg.session-bar', 1);
  const subscriptions = new Map<string, Subscription | null>();
  let shown: string | null = null;
  const warn = (pluginId: string, error: unknown): void => ctx.log(`${pluginId}: полоса кнопок - ${messageOf(error)}`, 'warn');

  async function watch(): Promise<void> {
    const present = providers();
    for (const [pluginId, subscription] of subscriptions) {
      if (present.some((p) => p.pluginId === pluginId)) continue;
      subscriptions.delete(pluginId);
      await subscription?.dispose();
    }
    for (const provider of present) {
      if (subscriptions.has(provider.pluginId)) continue;
      subscriptions.set(provider.pluginId, null);
      try {
        subscriptions.set(provider.pluginId, await provider.impl.onChange(changed));
        await provider.impl.shown(shown);
      } catch (error) {
        subscriptions.delete(provider.pluginId);
        warn(provider.pluginId, error);
      }
    }
    changed();
  }
  ctx.subscriptions.add(ctx.contracts.onChange('cyborg.session-bar', () => void watch()));

  const idOf = (value: unknown): string => {
    const id = validateSessionId(value);
    if (id === null) throw new Error('id сессии не годится');
    return id;
  };
  ctx.commands.register('sessions.bar', async (value): Promise<BarView> => {
    const sessionId = idOf(value);
    if (providers().some((p) => !subscriptions.has(p.pluginId))) await watch();
    const items: BarView['items'][number][] = [];
    const notices: BarView['notices'][number][] = [];
    for (const provider of providers()) {
      try {
        const state = await provider.impl.state(sessionId);
        for (const item of state.items) items.push({ ...item, source: provider.pluginId });
        if (state.notice) notices.push({ ...state.notice, source: provider.pluginId });
      } catch (error) {
        warn(provider.pluginId, error);
      }
    }
    return { items, notices };
  });
  const providerOf = (source: unknown, itemId: unknown) => {
    const provider = providers().find((p) => p.pluginId === source);
    if (!provider || typeof itemId !== 'string') throw new Error('Такой кнопки нет');
    return { impl: provider.impl, itemId };
  };
  ctx.commands.register('sessions.bar-press', async (source, sessionId, itemId) => {
    const found = providerOf(source, itemId);
    await found.impl.press(idOf(sessionId), found.itemId);
  });
  ctx.commands.register('sessions.bar-seen', async (source, itemId) => {
    const found = providerOf(source, itemId);
    if (typeof found.impl.seen === 'function') await found.impl.seen(found.itemId);
  });
  // Пустая строка - на экране сессии нет.
  ctx.commands.register('sessions.bar-shown', async (value) => {
    shown = value === '' ? null : idOf(value);
    for (const provider of providers()) await provider.impl.shown(shown).catch((error: unknown) => warn(provider.pluginId, error));
  });
}
