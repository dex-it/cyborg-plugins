import type { UiContext } from '@cyborg-harness/contracts';

// Настройки видов «Задачи» и «MR и PR» (src/renderer/prefs.ts ai-cyborg: readChoice): в ai-cyborg они лежали в localStorage окна, здесь - в памяти вида (`ctx.state`) под теми же ключами
// (`cyborg.tasks.assigned`, `cyborg.tasks.sort`, `cyborg.tasks.labels:<проект>`, `cyborg.mrs.filter`, `cyborg.mrs.sort`).

/** Настройки вида: хранилище может быть недоступно - тогда значение живёт до закрытия окна. */
export interface Prefs {
  read(key: string): string | null;
  write(key: string, value: string): void;
}

/** Сохранённое значение, если оно из допустимых, иначе fallback: прежняя версия могла записать снятый вариант. */
export const readChoice = <T extends string>(prefs: Prefs, key: string, allowed: readonly T[], fallback: T): T => {
  const raw = prefs.read(key);
  return allowed.includes(raw as T) ? (raw as T) : fallback;
};

/** Настройки в памяти воркспейса: читаются при монтировании, запись обновляет значение сразу, а сохранение, не удавшееся, не мешает виду. */
export function statePrefs(ctx: Pick<UiContext, 'state'>): Prefs {
  const stored = ctx.state.value;
  const values: Record<string, string> = {};
  if (typeof stored === 'object' && stored !== null) {
    for (const [key, value] of Object.entries(stored)) if (typeof value === 'string') values[key] = value;
  }
  return {
    read: (key) => values[key] ?? null,
    write(key, value) {
      values[key] = value;
      void ctx.state.set({ ...values }).catch(() => undefined);
    },
  };
}
