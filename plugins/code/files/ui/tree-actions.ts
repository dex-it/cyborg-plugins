// Строка дерева и действия фичи 22: клик и клавиша -> жест, меню или сочетание. Основа - `src/renderer/tree-actions.ts` ai-cyborg.

import { applicable, BUILTIN_LABELS, builtinReason, isBuiltin, menuEntries, sameLabel, type MenuEntry, type RowLike, type RowRef, type ScopeContext, type TreeActionItem } from '../actions.ts';

export type ClickKind = { gesture: string } | { plain: 'left' | 'middle' | 'right' };

export interface ClickLike {
  button: number;
  shiftKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}

const BUTTONS = ['left', 'middle', 'right'] as const;

/** Клик -> жест; два модификатора или модификатор вне перечня - простой клик той же кнопкой; на macOS Ctrl и левый - правый клик (FR-22006). */
export function clickKind(e: ClickLike, mac: boolean): ClickKind {
  const button = BUTTONS[e.button] ?? 'left';
  if (mac && e.ctrlKey && !e.metaKey && e.button === 0) return { plain: 'right' };
  const ctrl = mac ? e.metaKey : e.ctrlKey;
  const foreign = mac ? e.ctrlKey : e.metaKey;
  const mods = [e.shiftKey ? 'shift' : '', ctrl ? 'ctrl' : '', e.altKey ? 'alt' : ''].filter(Boolean);
  if (foreign || mods.length > 1) return { plain: button };
  if (!mods.length) return button === 'middle' ? { gesture: 'middle' } : { plain: button };
  return { gesture: `${mods[0]}+${button}` };
}

export type ClickDecision = { run: string } | { menu: true } | { default: true };

/** Запись, которой жест назначен и которая применима к строке; `runnable: false` - «Запустить в терминале» неприменим. */
function gestureOwner(gesture: string, row: RowLike, items: readonly TreeActionItem[], runnable: boolean | undefined): TreeActionItem | undefined {
  return items.find((r) => r.gesture === gesture && applicable(r, row) && !(isBuiltin(r, BUILTIN_LABELS.run) && runnable === false));
}

/** Жест без применимой записи - простой клик той же кнопкой (D-27, D-62); простой средний клик тоже жест. */
export function decideClick(kind: ClickKind, row: RowLike, items: readonly TreeActionItem[], runnable?: boolean): ClickDecision {
  let button: string;
  if ('gesture' in kind) {
    const owner = gestureOwner(kind.gesture, row, items, runnable);
    if (owner) return { run: owner.label };
    if (kind.gesture === 'middle') return { default: true };
    button = kind.gesture.slice(kind.gesture.indexOf('+') + 1);
  } else button = kind.plain;
  if (button === 'right') return { menu: true };
  if (button === 'middle') {
    const owner = gestureOwner('middle', row, items, runnable);
    if (owner) return { run: owner.label };
  }
  return { default: true };
}

export interface KeyLike {
  key: string;
  code: string;
  repeat: boolean;
  shiftKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}

/** Shift+F10 и клавиша меню: на строке дерева открывают меню раньше любого сочетания (FR-22007, D-63). */
export const isMenuKey = (e: Pick<KeyLike, 'key' | 'shiftKey' | 'ctrlKey' | 'altKey' | 'metaKey'>): boolean =>
  e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey);

const MODIFIERS: Readonly<Record<string, 'ctrl' | 'alt' | 'shift' | 'meta' | 'cmdorctrl'>> = {
  ctrl: 'ctrl',
  control: 'ctrl',
  alt: 'alt',
  option: 'alt',
  shift: 'shift',
  meta: 'meta',
  cmd: 'meta',
  command: 'meta',
  cmdorctrl: 'cmdorctrl',
  commandorcontrol: 'cmdorctrl',
  mod: 'cmdorctrl',
};

/** Нажатие совпадает с записанным сочетанием («Alt+T», «CmdOrCtrl+Shift+1», «F6»). Негодную запись отсеивает поставщик набора. */
export function hotkeyMatches(hotkey: string, e: KeyLike, mac: boolean): boolean {
  const parts = hotkey.split('+').map((p) => p.trim());
  const key = parts.pop() ?? '';
  const want = { ctrl: false, alt: false, shift: false, meta: false };
  for (const part of parts) {
    const name = MODIFIERS[part.toLowerCase()];
    if (name === undefined) return false;
    want[name === 'cmdorctrl' ? (mac ? 'meta' : 'ctrl') : name] = true;
  }
  const code = /^[A-Za-z]$/.test(key) ? `Key${key.toUpperCase()}` : /^[0-9]$/.test(key) ? `Digit${key}` : key.toUpperCase();
  return e.code === code && e.ctrlKey === want.ctrl && e.altKey === want.alt && e.shiftKey === want.shift && e.metaKey === want.meta;
}

/** Неприменимая к строке запись и чужое сочетание идут дальше. */
export function decideKey(e: KeyLike, row: RowLike, items: readonly TreeActionItem[], mac: boolean): { menu: true } | { run: string } | { pass: true } {
  if (e.repeat) return { pass: true };
  if (isMenuKey(e)) return { menu: true };
  const owner = items.find((r) => r.hotkey !== undefined && hotkeyMatches(r.hotkey, e, mac));
  return owner && applicable(owner, row) ? { run: owner.label } : { pass: true };
}

/** Что дерево просит у главной части и окна. */
export interface TreeActionsDeps {
  readonly mac: boolean;
  items(): readonly TreeActionItem[];
  ctx(): ScopeContext;
  /** Причины своих пунктов строки и запускаемость файла (в удалённой сессии и без файла «Запустить» не прячется, D-58). */
  inspect(row: RowRef): Promise<{ reasons: Readonly<Record<string, string>>; runnable: boolean }>;
  /** Меню у строки; `null` - закрыто без выбора. */
  menu(entries: readonly MenuEntry[], row: HTMLElement): Promise<string | null>;
  /** Своя запись набора (не встроенная); строка - отказ. */
  run(label: string, row: RowRef): Promise<string | null>;
  runnable(path: string): Promise<boolean>;
  copy(text: string): Promise<void>;
  paste(path: string): Promise<void>;
  openPath(path: string): Promise<void>;
  runFile(path: string): Promise<void>;
  trash(path: string): Promise<void>;
  say(text: string): void;
  rowAlive(key: string): boolean;
}

const ITEM = '[role="treeitem"]';
const SEP = '\u0001';
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export interface RowInfo {
  readonly key: string;
  readonly ref: RowRef;
  readonly name: string;
  readonly path: string;
  readonly deleted: boolean;
}

/** Строка дерева по разметке `tree.ts`: ключ «корень SEP путь», класс root/dir/file, пометка удалённого файла. */
export function rowInfo(row: HTMLElement): RowInfo | null {
  const key = row.dataset.key;
  if (key === undefined || !key.includes(SEP)) return null;
  const root = key.slice(0, key.indexOf(SEP));
  const rel = key.slice(key.indexOf(SEP) + 1);
  const kind: RowRef['kind'] = row.classList.contains('root') ? 'root' : row.classList.contains('dir') ? 'dir' : 'file';
  const base = (p: string): string => p.replace(/\/+$/, '').split('/').pop() || p;
  return { key, ref: { root, rel: rel || '.', kind }, name: base(rel || root), path: rel ? `${root}/${rel}` : root, deleted: row.dataset.deleted === '1' };
}

/** Фаза захвата: жест перехватывает клик раньше открытия файла и раскрытия каталога (FR-22006). Сочетания действуют только при фокусе на строке дерева. */
export function bindTreeActions(container: HTMLElement, deps: TreeActionsDeps): void {
  const opening = new Set<string>();
  let keyMenuAt = 0;

  const rowOf = (target: EventTarget | null): HTMLElement | null => {
    const node = target as HTMLElement | null;
    const row = node?.closest?.<HTMLElement>(ITEM) ?? null;
    if (!row || !container.contains(row)) return null;
    // Кнопка ветки внутри строки корня управляется сама.
    const button = node?.closest?.('button');
    return button && row.contains(button) ? null : row;
  };
  const stop = (e: Event): void => {
    e.preventDefault();
    e.stopPropagation();
  };
  const find = (label: string): TreeActionItem | undefined => deps.items().find((r) => sameLabel(r.label, label));

  async function builtin(label: string, info: RowInfo): Promise<void> {
    const reason = builtinReason(label, info, deps.ctx());
    if (reason) return deps.say(`${label}: ${reason}`);
    if (label === BUILTIN_LABELS.copyPath) await deps.copy(info.path);
    else if (label === BUILTIN_LABELS.copyRel) await deps.copy(info.ref.rel);
    else if (label === BUILTIN_LABELS.paste) await deps.paste(info.path);
    else if (label === BUILTIN_LABELS.open) await deps.openPath(info.path);
    else if (label === BUILTIN_LABELS.run) await deps.runFile(info.path);
    else if (label === BUILTIN_LABELS.trash) await deps.trash(info.path);
  }

  async function execute(label: string, info: RowInfo): Promise<void> {
    const item = find(label);
    try {
      if (item === undefined) return deps.say(`${label}: действия больше нет`);
      if (item.kind === 'builtin') return await builtin(item.label, info);
      // Пока по дереву проекта открывается сессия, повтор той же записи по той же строке вторую не открывает (D-54).
      const guard = item.kind === 'agent' && deps.ctx().sessionId === undefined ? JSON.stringify([item.label.toLowerCase(), info.ref.root, info.ref.rel]) : null;
      if (guard !== null) {
        if (opening.has(guard)) return;
        opening.add(guard);
      }
      try {
        const refusal = await deps.run(item.label, info.ref);
        if (refusal !== null) deps.say(`${item.label}: ${refusal}`);
      } finally {
        if (guard !== null) opening.delete(guard);
      }
    } catch (error) {
      deps.say(`${label}: ${messageOf(error)}`);
    }
  }

  async function openMenu(info: RowInfo, row: HTMLElement): Promise<void> {
    let label: string | null;
    try {
      const { reasons, runnable } = await deps.inspect(info.ref);
      const all: Record<string, string> = { ...reasons };
      for (const item of deps.items()) {
        if (item.kind !== 'builtin') continue;
        const reason = builtinReason(item.label, info, deps.ctx());
        if (reason) all[item.label] = reason;
      }
      label = await deps.menu(menuEntries(deps.items(), { kind: info.ref.kind, name: info.name }, all, runnable, deps.mac), row);
    } catch (error) {
      return deps.say(messageOf(error));
    }
    if (label === null) return;
    if (!deps.rowAlive(info.key)) return deps.say(`${label}: строки больше нет`);
    await execute(label, info);
  }

  async function apply(decision: ClickDecision, kind: ClickKind, row: HTMLElement, info: RowInfo): Promise<void> {
    if ('menu' in decision) return openMenu(info, row);
    if ('default' in decision) {
      // Клик уже перехвачен, пока проверялась запускаемость: левый отдаётся строке заново, без модификаторов.
      if (('gesture' in kind ? kind.gesture : kind.plain).endsWith('left')) row.click();
      return;
    }
    const item = find(decision.run);
    if (item && isBuiltin(item, BUILTIN_LABELS.run) && !(await deps.runnable(info.path))) {
      return apply(decideClick(kind, { kind: info.ref.kind, name: info.name }, deps.items(), false), kind, row, info);
    }
    await execute(decision.run, info);
  }

  const onMouse = (e: MouseEvent): void => {
    if (e.button > 2) return;
    const row = rowOf(e.target);
    if (e.type === 'contextmenu') {
      if (!container.contains(e.target as Node)) return;
      e.preventDefault();
      if (!row) return;
      e.stopPropagation();
    }
    if (!row) return;
    const info = rowInfo(row);
    if (!info) return;
    if (e.type === 'auxclick' && e.button !== 1) return;
    // Меню с клавиатуры уже открыто по keydown; contextmenu от той же клавиши его не дублирует.
    if (e.type === 'contextmenu' && e.button === 0 && !(deps.mac && e.ctrlKey)) {
      if (Date.now() - keyMenuAt < 1000) return;
      void openMenu(info, row);
      return;
    }
    const kind = clickKind(e, deps.mac);
    if (e.type === 'click' && 'plain' in kind && kind.plain === 'right') return stop(e);
    const decision = decideClick(kind, { kind: info.ref.kind, name: info.name }, deps.items());
    if ('default' in decision) return;
    if (e.type === 'click' && 'menu' in decision) return stop(e);
    stop(e);
    void apply(decision, kind, row, info);
  };

  const onKey = (e: KeyboardEvent): void => {
    const target = e.target as HTMLElement | null;
    if (!target?.matches?.(ITEM) || !container.contains(target)) return;
    const info = rowInfo(target);
    if (!info) return;
    const decision = decideKey(e, { kind: info.ref.kind, name: info.name }, deps.items(), deps.mac);
    if ('pass' in decision) return;
    stop(e);
    if ('menu' in decision) {
      keyMenuAt = Date.now();
      void openMenu(info, target);
      return;
    }
    const item = find(decision.run);
    if (item && isBuiltin(item, BUILTIN_LABELS.run)) {
      void deps.runnable(info.path).then((ok) => (ok ? execute(decision.run, info) : undefined));
      return;
    }
    void execute(decision.run, info);
  };

  container.addEventListener('click', onMouse, true);
  container.addEventListener('auxclick', onMouse, true);
  container.addEventListener('contextmenu', onMouse, true);
  container.addEventListener('keydown', onKey, true);
}
