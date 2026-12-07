// Дерево окна как WAI-ARIA tree: перенос src/renderer/tree.ts (markItem, bindTree, replaceTree) и tree-keys.ts ai-cyborg.

export interface KeyRow {
  level: number;
  expandable: boolean;
  expanded: boolean;
}

export type TreeKeyAction = { kind: 'focus' | 'click'; index: number } | { kind: 'none' };

const NONE: TreeKeyAction = { kind: 'none' };

/** Что делать по клавише на строке index; null - клавиша не для дерева. */
export function treeKeyAction(key: string, rows: readonly KeyRow[], index: number): TreeKeyAction | null {
  const row = rows[index];
  if (!row) return null;
  const focus = (target: number): TreeKeyAction => (target >= 0 && target < rows.length && target !== index ? { kind: 'focus', index: target } : NONE);
  switch (key) {
    case 'ArrowDown':
      return focus(index + 1);
    case 'ArrowUp':
      return focus(index - 1);
    case 'Home':
      return focus(0);
    case 'End':
      return focus(rows.length - 1);
    case 'ArrowRight': {
      if (!row.expandable) return NONE;
      if (!row.expanded) return { kind: 'click', index };
      const next = rows[index + 1];
      return next && next.level > row.level ? focus(index + 1) : NONE;
    }
    case 'ArrowLeft': {
      if (row.expandable && row.expanded) return { kind: 'click', index };
      for (let i = index - 1; i >= 0; i--) if ((rows[i] as KeyRow).level < row.level) return focus(i);
      return NONE;
    }
    case 'Enter':
    case ' ':
      return { kind: 'click', index };
    default:
      return null;
  }
}

/** Строка, на которую вернуть фокус после перерисовки: та же, иначе ближайший предок по ключу, иначе первая; -1 при пустом дереве. */
export function restoreIndex(keys: readonly string[], wanted: string | null): number {
  if (!keys.length) return -1;
  for (let key = wanted; key; key = key.slice(0, Math.max(0, key.lastIndexOf('/')))) {
    const found = keys.indexOf(key);
    if (found >= 0) return found;
  }
  return 0;
}

const ITEM = '[role="treeitem"]';

/** Роль и состояние строки для чтения с экрана; ключ нужен, чтобы после перерисовки найти ту же строку. */
export function markItem(row: HTMLElement, key: string, level: number, expanded: boolean | null): void {
  row.setAttribute('role', 'treeitem');
  row.setAttribute('aria-level', String(level));
  if (expanded !== null) row.setAttribute('aria-expanded', String(expanded));
  row.dataset.key = key;
  // В порядке табуляции остаётся одна строка; replaceTree выбирает её после отрисовки.
  row.tabIndex = -1;
}

const itemsOf = (container: HTMLElement): HTMLElement[] => [...container.querySelectorAll<HTMLElement>(ITEM)];

/** Стрелки, Home и End переводят фокус, вправо и влево раскрывают и сворачивают, Enter и пробел нажимают строку. */
export function bindTree(container: HTMLElement): void {
  container.setAttribute('role', 'tree');
  container.addEventListener('focusin', (event) => {
    const row = (event.target as HTMLElement).closest?.<HTMLElement>(ITEM);
    if (row && container.contains(row)) for (const item of itemsOf(container)) item.tabIndex = item === row ? 0 : -1;
  });
  container.addEventListener('keydown', (event) => {
    // Кнопки внутри строки управляются сами.
    if (event.altKey || event.ctrlKey || event.metaKey || !(event.target as HTMLElement).matches?.(ITEM)) return;
    const items = itemsOf(container);
    const rows: KeyRow[] = items.map((item) => ({
      level: Number(item.getAttribute('aria-level')),
      expandable: item.getAttribute('aria-expanded') !== null,
      expanded: item.getAttribute('aria-expanded') === 'true',
    }));
    const action = treeKeyAction(event.key, rows, items.indexOf(event.target as HTMLElement));
    if (!action) return;
    event.preventDefault();
    if (action.kind === 'focus') items[action.index]?.focus();
    else if (action.kind === 'click') items[action.index]?.click();
  });
}

/** Подменяет строки дерева готовыми; прокрутка и фокус клавиатуры остаются там, где были. */
export function replaceTree(container: HTMLElement, rows: HTMLElement[]): void {
  const scroll = container.scrollTop;
  const focused = container.contains(document.activeElement) ? ((document.activeElement as HTMLElement).closest<HTMLElement>(ITEM) ?? null) : null;
  const wanted = focused?.dataset.key ?? null;
  container.replaceChildren(...rows);
  container.scrollTop = scroll;
  const items = itemsOf(container);
  if (items[0]) items[0].tabIndex = 0;
  if (focused) items[restoreIndex(items.map((item) => item.dataset.key ?? ''), wanted)]?.focus({ preventScroll: true });
}
