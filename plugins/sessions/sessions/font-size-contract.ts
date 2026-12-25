import type { PluginContext } from '@cyborg-harness/contracts';
import type { KeptState } from './kept-state.ts';
import { DEFAULT_FONT_SIZE, MAX_FONT_SIZE, MIN_FONT_SIZE } from './ui/font-size.ts';
import type { MainMessage } from './view-bridge.ts';

// Общий размер шрифта (FR-10001): хранится здесь, чтобы его читали и меняли соседние плагины (`files`, `viewer`) через `sessions.font-size`.
// Вид «Сессии» сообщает свой размер командой `sessions.font-size` и получает чужое изменение сообщением `font`.

export function provideFontSize(ctx: PluginContext, kept: KeptState): void {
  const channel = ctx.views.channel('main');
  const listeners = new Set<(size: number) => void>();
  const current = (): number => kept.get().fontSize ?? DEFAULT_FONT_SIZE;
  const valid = (size: unknown): number => {
    if (typeof size !== 'number' || !Number.isInteger(size) || size < MIN_FONT_SIZE || size > MAX_FONT_SIZE) {
      throw new Error(`размер шрифта - целое ${String(MIN_FONT_SIZE)}..${String(MAX_FONT_SIZE)}`);
    }
    return size;
  };
  const store = async (size: number): Promise<boolean> => {
    if (size === kept.get().fontSize) return false;
    const changed = size !== current();
    await kept.set({ fontSize: size });
    if (changed) for (const listener of [...listeners]) void Promise.resolve(listener(size)).catch(() => undefined);
    return changed;
  };
  // Без аргумента - сохранённый размер, `null` - ещё не сохранён: тогда вид сообщает тот, что помнит сам.
  ctx.commands.register('sessions.font-size', async (size) => {
    if (size !== undefined) await store(valid(size));
    return kept.get().fontSize ?? null;
  });
  ctx.contracts.provide('sessions.font-size', '1.0', {
    get: async () => current(),
    set: async (size: number) => {
      if (await store(valid(size))) void channel.post({ type: 'font', size } satisfies MainMessage).catch(() => undefined);
    },
    onChange: (listener: (size: number) => void) => (listeners.add(listener), { dispose: () => void listeners.delete(listener) }),
  });
}
