// Порядок и отбор вида «Сессии проекта». Перенос src/renderer/history-model.ts ai-cyborg.

export const basename = (path: string): string => path.replace(/\/+$/, '').split('/').pop() ?? path;

/** Избранные первыми, внутри групп свежие первыми: снятая звезда возвращает сессию на её место по времени. */
export function historyOrder<T extends { readonly favorite?: boolean; readonly updated: number }>(entries: readonly T[]): T[] {
  const byTime = [...entries].sort((a, b) => b.updated - a.updated);
  return [...byTime.filter((e) => e.favorite), ...byTime.filter((e) => !e.favorite)];
}

/** Отбор: каждое слово запроса без учёта регистра есть в заголовке, имени репозитория или хосте. */
export function historyMatch(entry: { readonly title: string; readonly repo: string; readonly host?: string }, query: string): boolean {
  const words = query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = [entry.title, basename(entry.repo), entry.host ?? ''].join('\n').toLocaleLowerCase();
  return words.every((w) => hay.includes(w));
}
