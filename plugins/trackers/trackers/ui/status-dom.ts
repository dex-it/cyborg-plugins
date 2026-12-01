// Мелкие помощники разметки видов «Статуса»: стандартный элемент и элемент ядра `cy-*` (его определила оболочка вида до `mount`). Текст чужих данных только через textContent.

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}): HTMLElementTagNameMap[K] {
  return Object.assign(document.createElement(tag), props);
}

export function cy(tag: `cy-${string}`, props: Record<string, unknown> = {}): HTMLElement & { disabled: boolean } {
  return Object.assign(document.createElement(tag), props) as unknown as HTMLElement & { disabled: boolean };
}

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
