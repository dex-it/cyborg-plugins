import type { MenuEntry } from '../actions.ts';
import { el } from './dom.ts';
import { asMenuItem, bindList, rove } from './list-keys.ts';

// Меню строки дерева в виде: стрелки, Home и End (list-keys.ts), Enter и пробел выбирают, Escape и уход фокуса закрывают и возвращают фокус строке.
// Выключенный пункт виден, называет причину в тексте и не выбирается; группы пунктов разделены чертой.

export interface RowMenu {
  readonly element: HTMLElement;
  /** Показывает меню под строкой; повторный вызов закрывает прежнее без выбора. */
  open(entries: readonly MenuEntry[], row: HTMLElement): Promise<string | null>;
  close(): void;
}

export function rowMenu(): RowMenu {
  const menu = el('div', { id: 'row-menu' });
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', 'Действия строки');
  menu.hidden = true;
  bindList(menu, '.menu-item');
  let done: ((label: string | null) => void) | null = null;
  let anchor: HTMLElement | null = null;

  const finish = (label: string | null): void => {
    const resolve = done;
    if (resolve === null) return;
    done = null;
    menu.hidden = true;
    menu.replaceChildren();
    if (anchor?.isConnected) anchor.focus();
    resolve(label);
  };
  menu.addEventListener('keydown', (event) => {
    const e = event as KeyboardEvent;
    if (e.key !== 'Escape' && e.key !== 'Tab') return;
    e.preventDefault();
    finish(null);
  });
  menu.addEventListener('focusout', (event) => {
    const next = (event as FocusEvent).relatedTarget as Node | null;
    if (next !== null && !menu.contains(next)) finish(null);
  });

  return {
    element: menu,
    open(entries, row) {
      finish(null);
      anchor = row;
      menu.replaceChildren(
        ...entries.map((entry) => {
          if (entry.separator) {
            // Черта между группами: не пункт, стрелки и фокус её обходят.
            const line = el('div', { className: 'menu-separator' });
            line.setAttribute('role', 'separator');
            return line;
          }
          const item = asMenuItem(el('div', { className: `menu-item${entry.enabled ? '' : ' disabled'}`, textContent: entry.text }), 'menuitem');
          if (!entry.enabled) item.setAttribute('aria-disabled', 'true');
          if (entry.hint !== undefined) item.title = entry.hint;
          item.addEventListener('click', () => {
            if (entry.enabled) finish(entry.label);
          });
          return item;
        }),
      );
      const box = row.getBoundingClientRect?.();
      if (box) {
        menu.style.top = `${box.bottom}px`;
        menu.style.left = `${box.left + 16}px`;
      }
      menu.hidden = false;
      rove(menu, '.menu-item');
      return new Promise((resolve) => {
        done = resolve;
        (menu.querySelectorAll<HTMLElement>('.menu-item')[0] as HTMLElement | undefined)?.focus();
      });
    },
    close: () => finish(null),
  };
}
