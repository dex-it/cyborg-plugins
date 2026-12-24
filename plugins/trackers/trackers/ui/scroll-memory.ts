// Прокрутка списка между уходом из вида и возвратом (scrolls панели трекеров src/renderer/panel.ts ai-cyborg). Фрейм скрытой области не отмонтируется, но без разметки
// положение прокрутки не держится: вид запоминает его, пока показан, и возвращает при показе.

/** Показ области и прокрутка фрейма идут разными путями: возврат повторяется, когда окно уже выбрало вкладку. */
export const SHOW_AGAIN_MS = 80;

export interface ScrollMemory {
  /** Область снова показана. */
  restore(): void;
  /** Запомненное положение больше не нужно: другой проект или просьба показать строку. */
  forget(): void;
}

export function scrollMemory(list: Pick<HTMLElement, 'scrollTop' | 'addEventListener'>, visible: () => boolean): ScrollMemory {
  let top: number | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  list.addEventListener('scroll', () => {
    if (visible()) top = list.scrollTop;
  });
  return {
    restore() {
      const saved = top;
      if (saved === null) return;
      clearTimeout(timer);
      list.scrollTop = saved;
      timer = setTimeout(() => void (list.scrollTop = saved), SHOW_AGAIN_MS);
    },
    forget() {
      clearTimeout(timer);
      top = null;
    },
  };
}
