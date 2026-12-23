import type { Provider, Remote, SessionPrompt } from '@cyborg-harness/contracts';

/** Место вклада без `order` (так задан порядок в `@cyborg-harness/contracts`). */
const DEFAULT_ORDER = 1000;

/**
 * Фрагменты системного промпта сессии от всех поставщиков `cyborg.session-prompt` (кратность many).
 * Порядок - по `order` вклада (меньше - раньше; без поля или не конечное число - 1000), при равных - по id плагина-поставщика: тот же набор плагинов даёт
 * тот же промпт. Так воспроизводится порядок ai-cyborg (FR-9001): `session-isolation` объявляет `order: 100` и идёт раньше кнопок следующих шагов `next-actions`.
 * Сломанный поставщик запуску не мешает: его вклад пропускается с записью в журнал. Пустой вклад (пробелы) отбрасывается.
 */
export async function collectFragments(providers: readonly Provider<Remote<SessionPrompt>>[], log: (message: string) => void): Promise<string[]> {
  const place = (order: number | undefined): number => (typeof order === 'number' && Number.isFinite(order) ? order : DEFAULT_ORDER);
  const sorted = providers.toSorted((a, b) => place(a.impl.order) - place(b.impl.order) || (a.pluginId < b.pluginId ? -1 : a.pluginId > b.pluginId ? 1 : 0));
  const texts = await Promise.all(
    sorted.map((p) =>
      p.impl.fragment().catch((error: unknown) => {
        log(`${p.pluginId}: фрагмент промпта - ${String(error)}`);
        return '';
      }),
    ),
  );
  return texts.filter((text) => typeof text === 'string' && text.trim() !== '');
}
