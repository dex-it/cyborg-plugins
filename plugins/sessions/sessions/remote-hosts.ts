// Действия на SSH-хостах ведёт плагин remote-sessions: его контракт `cyborg.remote-sessions` открыт только плагинам поставки.
import type { PluginContext, Remote } from '@cyborg-harness/contracts';
import type { RemoteSessionsControl } from '@cyborg-plugins/contracts';

/** Поставщик контракта сейчас; плагина нет - отказ: вызывающий решает, что это значит. */
export function remoteHosts(ctx: PluginContext): Remote<RemoteSessionsControl> {
  const found = ctx.contracts.all('cyborg.remote-sessions', 1)[0];
  if (!found) throw new Error('нет плагина remote-sessions');
  return found.impl;
}
