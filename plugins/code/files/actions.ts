// Действия строки дерева (фича 22): встроенный набор, применимость, причины и подписи. Чистый файл для главной части и вида.
// Основа - `src/shared/actions.ts`, `builtinReason` (`src/renderer/tree-actions.ts`) и `menuItems` (`src/main/action-menu.ts`) ai-cyborg.

import type { TreeActionItem, TreeRowKind } from '@cyborg-plugins/contracts';

export type { TreeActionItem, TreeRowKind };

export const BUILTIN_LABELS = {
  copyPath: 'Копировать путь',
  copyRel: 'Копировать относительный путь',
  paste: 'Вставить путь в сессию',
  open: 'Открыть в системе',
  run: 'Запустить в терминале',
  trash: 'Удалить',
} as const;

/** Набор без плагина кнопок (FR-22003): жест Shift и правый клик - у «Копировать путь». */
export const BUILTIN_ITEMS: readonly TreeActionItem[] = [
  { label: BUILTIN_LABELS.copyPath, kind: 'builtin', applies: 'any', gesture: 'shift+right' },
  { label: BUILTIN_LABELS.copyRel, kind: 'builtin', applies: 'any' },
  { label: BUILTIN_LABELS.paste, kind: 'builtin', applies: 'any' },
  { label: BUILTIN_LABELS.open, kind: 'builtin', applies: 'any' },
  { label: BUILTIN_LABELS.run, kind: 'builtin', applies: 'file' },
  { label: BUILTIN_LABELS.trash, kind: 'builtin', applies: 'any' },
];

/** Строка дерева: `rel` у корня - `.`. */
export interface RowRef {
  readonly root: string;
  readonly rel: string;
  readonly kind: TreeRowKind;
}

export interface RowLike {
  readonly kind: TreeRowKind;
  readonly name: string;
}

export const isBuiltin = (item: TreeActionItem, label: string): boolean => item.kind === 'builtin' && item.label === label;
export const sameLabel = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

// Один откат на последнюю «*»: O(n·m) на любой маске.
function wildcard(pattern: readonly string[], name: readonly string[]): boolean {
  let p = 0;
  let n = 0;
  let star = -1;
  let mark = 0;
  while (n < name.length) {
    if (p < pattern.length && (pattern[p] === '?' || (pattern[p] !== '*' && pattern[p] === name[n]))) {
      p++;
      n++;
    } else if (p < pattern.length && pattern[p] === '*') {
      star = p++;
      mark = n;
    } else if (star !== -1) {
      p = star + 1;
      n = ++mark;
    } else return false;
  }
  while (p < pattern.length && pattern[p] === '*') p++;
  return p === pattern.length;
}

/** Маска - шаблоны имени через запятую; регистр не важен; негодная маска не подходит ничему. */
export function maskMatches(mask: string, name: string): boolean {
  const patterns = mask.split(',').map((p) => p.trim());
  if (patterns.some((p) => p === '' || p.includes('/'))) return false;
  const chars = Array.from(name.toLowerCase());
  return patterns.some((p) => wildcard(Array.from(p.toLowerCase()), chars));
}

/** Применимость и маска; «Запустить в терминале» ещё требует запускаемый файл - это решает вызывающий. */
export function applicable(item: TreeActionItem, row: RowLike): boolean {
  if (item.applies !== 'any' && item.applies !== row.kind) return false;
  // Корень дерева - каталог проекта или сессии: удалять его из дерева нельзя.
  if (isBuiltin(item, BUILTIN_LABELS.trash) && row.kind === 'root') return false;
  return !item.mask || maskMatches(item.mask, row.name);
}

/** Что известно о дереве для встроенных действий. */
export interface ScopeContext {
  readonly sessionId?: string | undefined;
  readonly remote?: boolean;
  readonly exited?: boolean;
}

/** Причина, по которой встроенное действие сейчас не выполнить (FR-22003); `null` - можно. */
export function builtinReason(label: string, row: { readonly deleted: boolean }, ctx: ScopeContext): string | null {
  if (label === BUILTIN_LABELS.paste) {
    if (ctx.sessionId === undefined) return 'нет открытой сессии';
    return ctx.exited ? 'сессия завершена' : null;
  }
  if (label === BUILTIN_LABELS.open || label === BUILTIN_LABELS.run || label === BUILTIN_LABELS.trash) {
    if (ctx.remote) return 'в удалённой сессии недоступно';
    if (row.deleted) return 'файла нет на диске';
  }
  return null;
}

const BUTTON_NAMES: Readonly<Record<string, string>> = { left: 'левый', middle: 'средний', right: 'правый' };

/** Подпись жеста; `ctrl+…` на macOS означает Cmd: файл слоя переносится между системами без правки. */
export function gestureLabel(gesture: string, mac: boolean): string {
  const at = gesture.indexOf('+');
  const mod = at < 0 ? null : gesture.slice(0, at);
  const click = `${BUTTON_NAMES[gesture.slice(at + 1)] ?? gesture} клик`;
  if (mod === null) return click.charAt(0).toUpperCase() + click.slice(1);
  const name = mod === 'ctrl' ? (mac ? 'Cmd' : 'Ctrl') : mod === 'alt' ? (mac ? 'Option' : 'Alt') : 'Shift';
  return `${name}+${click}`;
}

/** Пункт меню; `label: null` - «Нет действий» либо разделитель групп. Сочетание и жест - только в подсказке (D-67). */
export interface MenuEntry {
  readonly label: string | null;
  readonly text: string;
  readonly enabled: boolean;
  readonly hint?: string;
  readonly separator?: true;
}

const FILE_BUILTINS: readonly string[] = [BUILTIN_LABELS.open, BUILTIN_LABELS.run, BUILTIN_LABELS.trash];
const PATH_BUILTINS: readonly string[] = [BUILTIN_LABELS.copyPath, BUILTIN_LABELS.copyRel, BUILTIN_LABELS.paste];
const SEPARATOR: MenuEntry = { label: null, text: '', enabled: false, separator: true };

/** Группа пункта (D-68): 0 - действия с файлом, 1 - путь строки, 2 - остальное. */
function menuGroup(item: TreeActionItem): number {
  if (item.kind !== 'builtin') return item.applies === 'file' ? 0 : 2;
  return FILE_BUILTINS.includes(item.label) ? 0 : PATH_BUILTINS.includes(item.label) ? 1 : 2;
}

/** Пункты меню строки: группы через разделитель, внутри группы - порядок набора; `runnable` - показывать ли «Запустить в терминале». */
export function menuEntries(items: readonly TreeActionItem[], row: RowLike, reasons: Readonly<Record<string, string>>, runnable: boolean, mac: boolean): MenuEntry[] {
  const groups: MenuEntry[][] = [[], [], []];
  for (const item of items) {
    if (!applicable(item, row)) continue;
    if (isBuiltin(item, BUILTIN_LABELS.run) && !runnable) continue;
    const reason = reasons[item.label];
    const hint = [item.hotkey, item.gesture ? gestureLabel(item.gesture, mac) : undefined].filter(Boolean).join(' · ');
    groups[menuGroup(item)]?.push({ label: item.label, text: reason ? `${item.label} - ${reason}` : item.label, enabled: !reason, ...(hint && { hint }) });
  }
  // «Удалить» замыкает группу файла: пользовательские пункты не должны вставать после него.
  groups[0]?.sort((a, b) => Number(a.label === BUILTIN_LABELS.trash) - Number(b.label === BUILTIN_LABELS.trash));
  const entries = groups.filter((g) => g.length > 0).flatMap((g, i) => (i > 0 ? [SEPARATOR, ...g] : g));
  return entries.length ? entries : [{ label: null, text: 'Нет действий', enabled: false }];
}

const SAFE = /^[A-Za-z0-9_@%+=:,./-]+$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

/** Путь для вставки в сессию: в кавычках оболочки и с пробелом в конце; путь с управляющими символами не вставляется. */
export function pasteText(path: string): string {
  if (path === '' || CONTROL.test(path)) return '';
  return `${SAFE.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`} `;
}
