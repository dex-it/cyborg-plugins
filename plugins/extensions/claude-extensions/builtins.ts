// Встроенные плагины Cyborg (T-39, ai-cyborg#108): список и переключатель отдают плагины-владельцы (список - командой, переключатель - членом своего контракта), их файлы отсюда не читаются.
// Владельца нет или он не отвечает - его плагинов в группе нет.

import type { BuiltinPlugin } from './shared.ts';

export const OWNERS = ['sessions', 'agent-claude-code'] as const;
const UNKNOWN = 'Такого встроенного плагина нет';

export function createBuiltins(
  run: (command: string, ...args: unknown[]) => Promise<unknown>,
  toggle: (owner: (typeof OWNERS)[number], name: string, enabled: boolean) => Promise<unknown>,
  warn: (message: string) => void,
) {
  async function byOwner(): Promise<{ owner: (typeof OWNERS)[number]; plugin: BuiltinPlugin }[]> {
    const lists = await Promise.all(
      OWNERS.map(async (owner) => {
        try {
          return ((await run(`${owner}.builtins.list`)) as BuiltinPlugin[]).map((plugin) => ({ owner, plugin }));
        } catch (error) {
          warn(`встроенные плагины ${owner} не получены: ${error instanceof Error ? error.message : String(error)}`);
          return [];
        }
      }),
    );
    // Ядро первым, остальные по алфавиту, как в ai-cyborg.
    return lists.flat().sort((a, b) => Number(b.plugin.core) - Number(a.plugin.core) || a.plugin.name.localeCompare(b.plugin.name));
  }

  const list = async (): Promise<BuiltinPlugin[]> => (await byOwner()).map((x) => x.plugin);

  return {
    list,
    async set(name: unknown, enabled: unknown): Promise<BuiltinPlugin[]> {
      const found = (await byOwner()).find((x) => x.plugin.name === name);
      if (!found || typeof enabled !== 'boolean') throw new Error(UNKNOWN);
      await toggle(found.owner, found.plugin.name, enabled);
      return list();
    },
  };
}
