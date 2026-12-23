// Чистый файл без Node: запись действия фичи 22 читают и главный процесс, и интерфейс.

export type ActionPlace = 'bar' | 'tree';
export type ActionKind = 'agent' | 'console' | 'builtin';
export type RunMode = 'terminal' | 'background';
export type Applies = 'file' | 'dir' | 'root' | 'any';
export const GESTURES = ['middle', 'shift+left', 'shift+middle', 'shift+right', 'ctrl+left', 'ctrl+middle', 'ctrl+right', 'alt+left', 'alt+middle', 'alt+right'] as const;
export type Gesture = (typeof GESTURES)[number];
export const RUN_MODES: readonly RunMode[] = ['terminal', 'background'];
export const APPLIES: readonly Applies[] = ['file', 'dir', 'root', 'any'];

/** Запись файла слоя: поля кнопки (label, text?, submit?, hotkey?, description?, disabled?) и поля действия. */
export interface ActionEntry {
  place: ActionPlace;
  label: string;
  text?: string;
  submit?: boolean;
  hotkey?: string | null;
  description?: string;
  disabled?: boolean;
  /** Нет поля - текст агенту; 'builtin' в файлах пользователя - отказ. */
  kind?: 'agent' | 'console';
  mode?: RunMode;
  applies?: Applies;
  mask?: string;
  /** null - снять жест нижней записи. */
  gesture?: Gesture | null;
}

/** Действующая запись после наложения слоёв. */
export interface ActionRecord {
  place: ActionPlace;
  label: string;
  kind: ActionKind;
  text: string;
  submit: boolean;
  mode?: RunMode;
  applies: Applies;
  mask?: string;
  gesture?: Gesture;
  hotkey?: string;
  description?: string;
  from: 'builtin' | 'global' | 'workspace';
  disabled: boolean;
  /** Текст пришёл из файла проекта (`from` называет слой, заведший запись, а не слой текста). */
  projectText?: boolean;
  /** Своя запись с «!» или «#», которая без слоя проекта тем же нажатием не отправилась бы: Enter ей не нажимается. */
  holdEnter?: boolean;
}

/** Строка дерева: rel у корня - '.'. */
export interface RowRef {
  root: string;
  rel: string;
  kind: 'file' | 'dir' | 'root';
}

export const TREE_PLACEHOLDERS = ['path', 'rel', 'dir', 'name', 'root', 'branch', 'pr', 'task'] as const;
/** Совпадает с BAR_PLACEHOLDERS из src/main/commands.ts. */
export const BAR_PLACEHOLDERS_ALL = ['branch', 'pr', 'task'] as const;

export const BUILTIN_LABELS = {
  copyPath: 'Копировать путь',
  copyRel: 'Копировать относительный путь',
  paste: 'Вставить путь в сессию',
  open: 'Открыть в системе',
  run: 'Запустить в терминале',
  trash: 'Удалить',
} as const;

const builtin = (label: string, extra: Partial<ActionRecord> = {}): ActionRecord => ({ place: 'tree', label, kind: 'builtin', text: '', submit: false, applies: 'any', from: 'builtin', disabled: false, ...extra });

/** Встроенный слой дерева (FR-22003): ниже общего набора; жест Shift и правый клик - у «Копировать путь», как до фичи (D-12). */
export const BUILTIN_TREE: ActionRecord[] = [
  builtin(BUILTIN_LABELS.copyPath, { gesture: 'shift+right' }),
  builtin(BUILTIN_LABELS.copyRel),
  builtin(BUILTIN_LABELS.paste),
  builtin(BUILTIN_LABELS.open),
  builtin(BUILTIN_LABELS.run, { applies: 'file' }),
  builtin(BUILTIN_LABELS.trash),
];

export const isGesture = (v: unknown): v is Gesture => typeof v === 'string' && (GESTURES as readonly string[]).includes(v);

const BUTTON_NAMES = { left: 'левый', middle: 'средний', right: 'правый' } as const;

/** Подпись жеста; значение 'ctrl+…' на macOS означает Cmd: файл слоя переносится между системами без правки. */
export function gestureLabel(g: Gesture, mac: boolean): string {
  const [mod, button] = g.includes('+') ? (g.split('+') as [string, keyof typeof BUTTON_NAMES]) : [null, g as keyof typeof BUTTON_NAMES];
  const click = `${BUTTON_NAMES[button]} клик`;
  if (mod === null) return click[0].toUpperCase() + click.slice(1);
  const name = mod === 'ctrl' ? (mac ? 'Cmd' : 'Ctrl') : mod === 'alt' ? (mac ? 'Option' : 'Alt') : 'Shift';
  return `${name}+${click}`;
}

/** Маска имени: шаблоны через запятую, пробелы вокруг отбрасываются; пустая строка - любое имя. */
export function parseMask(mask: string): { patterns: string[] } | { issue: string } {
  if (mask === '') return { patterns: [] };
  const patterns = mask.split(',').map((p) => p.trim());
  if (patterns.some((p) => p === '')) return { issue: 'пустой шаблон в маске' };
  if (patterns.some((p) => p.includes('/'))) return { issue: 'маска сверяется с именем, без /' };
  return { patterns };
}

// Один откат на последнюю «*»: O(n·m) на любой маске, без экспоненциального перебора (ADR-6).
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

/** Имя подходит хотя бы под один шаблон; «?» - одна кодовая точка, регистр не важен. Пустой список - любое имя. */
export function maskMatches(patterns: readonly string[], name: string): boolean {
  if (!patterns.length) return true;
  const chars = Array.from(name.toLowerCase());
  return patterns.some((p) => wildcard(Array.from(p.toLowerCase()), chars));
}

/** Применимость и маска; «Запустить в терминале» ещё требует запускаемый файл - это решает вызывающий. */
export function applicable(rec: ActionRecord, row: { kind: RowRef['kind']; name: string }): boolean {
  if (rec.applies !== 'any' && rec.applies !== row.kind) return false;
  // Корень дерева - каталог проекта или сессии: удалять его из дерева нельзя.
  if (rec.kind === 'builtin' && rec.label === BUILTIN_LABELS.trash && row.kind === 'root') return false;
  if (!rec.mask) return true;
  const parsed = parseMask(rec.mask);
  return 'patterns' in parsed && maskMatches(parsed.patterns, row.name);
}
