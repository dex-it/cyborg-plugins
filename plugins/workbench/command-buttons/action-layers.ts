// Слои действий фичи 22: склейка слоя из двух файлов, раскладка обратно, действующий набор двух мест и владение сочетанием и жестом поверх мест.
import { shellTemplateIssues } from './action-shell.ts';
import {
  APPLIES,
  BAR_PLACEHOLDERS_ALL,
  BUILTIN_TREE,
  isGesture,
  parseMask,
  RUN_MODES,
  TREE_PLACEHOLDERS,
  type ActionEntry,
  type ActionKind,
  type ActionPlace,
  type ActionRecord,
  type Applies,
  type Gesture,
  type RunMode,
} from './actions.ts';
import {
  CONTROL,
  DEFAULT_COMMANDS,
  DESCRIPTION_MAX,
  hotkeyKey,
  isBuiltinCopy,
  LABEL_MAX,
  LAYER_RANK,
  MAX_COMMANDS,
  parseHotkey,
  parseLayer,
  placeLayer,
  PROJECT_PREFIX_REASON,
  PROJECT_SUBMIT_REASON,
  projectTurnsOnSend,
  sameHotkey,
  sameLabel,
  startsAsCommand,
  TEXT_MAX,
  type ActionsConfig,
  type BarRow,
  type ButtonIssue,
  type CommandEntry,
  type EntryField,
  type FileLayer,
  type Layer,
} from './commands.ts';

export type { ActionsConfig } from './commands.ts';

/** Запись своего файла слоя: у записи полосы - подпись записи полосы этого слоя, после которой она стоит (null - первой). */
export type StoredEntry = ActionEntry & { after?: string | null };
export interface ActionsFile {
  version: 1;
  entries: StoredEntry[];
}

export interface TreeRow {
  /** Запись как задана, с сочетанием и жестом до отдачи верхней записи. */
  record: ActionRecord;
  hotkeyLostTo?: string;
  gestureLostTo?: string;
}

export interface ActionsView {
  /** Как resolveBar: только место 'bar', прежние поля и kind/mode у консольной. */
  bar: BarRow[];
  tree: TreeRow[];
  /** Действующие и не выключенные записи обоих мест в порядке набора: сочетание и жест только у владельца. */
  records: ActionRecord[];
  issues: ButtonIssue[];
  problems: string[];
}

const ACTION_FIELDS = new Set(['place', 'label', 'text', 'submit', 'hotkey', 'description', 'disabled', 'kind', 'mode', 'applies', 'mask', 'gesture', 'after']);
const TREE_MENU_KEY = 'shift+F10';
const BAR_NAMES: readonly string[] = BAR_PLACEHOLDERS_ALL;
const TREE_ONLY = TREE_PLACEHOLDERS.filter((n) => !BAR_NAMES.includes(n));

const placeholderNames = (place: ActionPlace): readonly string[] => (place === 'tree' ? TREE_PLACEHOLDERS : BAR_PLACEHOLDERS_ALL);
const isBuiltinLabel = (label: string): boolean => BUILTIN_TREE.some((b) => sameLabel(b.label, label));
/** Правка встроенного пункта дерева: предел места она не тратит (D-21, цель п.6.4). */
const isBuiltinEdit = (e: ActionEntry): boolean => e.place === 'tree' && e.text === undefined && isBuiltinLabel(e.label);

/** Сочетание записи места: форма FR-12004 и у дерева ещё Shift+F10, занятое меню строки (D-63). */
function hotkeyProblem(text: string, place: ActionPlace, mac: boolean): string | null {
  const parsed = parseHotkey(text, mac);
  if ('error' in parsed) return parsed.error;
  if (place === 'tree' && hotkeyKey(text, mac) === TREE_MENU_KEY) return `сочетание ${text} занято меню дерева`;
  return null;
}

type Issue = (field: EntryField | undefined, reason: string, dropped?: boolean) => void;

/** Запись своего файла слоя либо черновика окна. Негодная подпись, место, вид или текст - запись пропущена; негодное необязательное поле отброшено. */
function parseActionItem(item: unknown, index: number, layer: FileLayer, mac: boolean, issues: ButtonIssue[]): { entry: ActionEntry; after?: string | null } | null {
  const raw = (typeof item === 'object' && item !== null && !Array.isArray(item) ? item : null) as Record<string, unknown> | null;
  const label = raw?.label;
  const place: ActionPlace = raw?.place === 'tree' ? 'tree' : 'bar';
  const at = `Запись ${index + 1}${typeof label === 'string' && label.trim() ? ` («${label.trim()}»)` : ''}`;
  const bad: Issue = (field, reason, dropped = false) =>
    issues.push({ place, layer, index, ...(dropped ? { dropped: true } : {}), ...(typeof label === 'string' && label.trim() ? { label: label.trim() } : {}), ...(field ? { field } : {}), message: `${at}: ${reason}` });
  if (raw === null) {
    bad(undefined, 'не объект', true);
    return null;
  }
  const { text, submit, hotkey, description, disabled, kind, mode, applies, mask, gesture, after } = raw;
  if (raw.place !== 'bar' && raw.place !== 'tree') {
    bad('place', "place - 'bar' или 'tree'", true);
    return null;
  }
  if (typeof label !== 'string' || !label.trim() || label.trim().length > LABEL_MAX || CONTROL.test(label)) {
    bad('label', `label - непустая строка до ${LABEL_MAX} знаков без управляющих символов`, true);
    return null;
  }
  if (kind === 'builtin') {
    bad('kind', 'вид «встроенное» бывает только у встроенных пунктов дерева', true);
    return null;
  }
  const entry: ActionEntry = { place, label: label.trim() };
  if (text !== undefined) {
    if (typeof text !== 'string' || !text.trim() || text.length > TEXT_MAX || CONTROL.test(text)) {
      bad('text', `text - непустая строка до ${TEXT_MAX} знаков в одну строку`, true);
      return null;
    }
    entry.text = text.trim();
  }
  if (kind !== undefined && kind !== 'agent' && kind !== 'console') {
    bad('kind', "kind - 'agent' или 'console'", true);
    return null;
  }
  if (kind !== undefined) {
    if (entry.text === undefined) bad('kind', 'вид меняется только полной записью');
    else entry.kind = kind;
  }
  const effectiveKind = entry.text === undefined ? undefined : (entry.kind ?? 'agent');
  if (mode !== undefined) {
    if (!(RUN_MODES as readonly unknown[]).includes(mode)) bad('mode', "mode - 'terminal' или 'background'");
    else if (effectiveKind === 'agent') bad('mode', 'mode: поле не применимо');
    else entry.mode = mode as RunMode;
  }
  if (effectiveKind === 'console' && entry.mode === undefined) {
    bad('mode', 'режим консольной команды не задан', true);
    return null;
  }
  if (submit !== undefined) {
    if (typeof submit !== 'boolean') {
      bad('submit', 'submit - true или false', true);
      return null;
    }
    entry.submit = submit;
  }
  if (hotkey === null) entry.hotkey = null;
  else if (typeof hotkey === 'string') {
    const problem = hotkeyProblem(hotkey.trim(), place, mac);
    if (problem) bad('hotkey', `hotkey: ${problem}`);
    else entry.hotkey = hotkey.trim();
  } else if (hotkey !== undefined) bad('hotkey', 'hotkey - строка вида «Alt+S»');
  if (typeof description === 'string' && description.trim() && description.length <= DESCRIPTION_MAX && !CONTROL.test(description)) entry.description = description.trim();
  else if (description !== undefined) bad('description', `description - непустая строка до ${DESCRIPTION_MAX} знаков в одну строку`);
  if (typeof disabled === 'boolean') entry.disabled = disabled;
  else if (disabled !== undefined) bad('disabled', 'disabled - true или false');
  for (const [field, value] of [['applies', applies], ['mask', mask], ['gesture', gesture]] as const) {
    if (value !== undefined && place === 'bar') bad(field, `${field}: поле не применимо`);
  }
  if (place === 'tree') {
    if (applies !== undefined) {
      if ((APPLIES as readonly unknown[]).includes(applies)) entry.applies = applies as Applies;
      else bad('applies', "applies - 'file', 'dir', 'root' или 'any'");
    }
    if (typeof mask === 'string' && !CONTROL.test(mask)) {
      const parsed = parseMask(mask);
      if ('issue' in parsed) bad('mask', `mask: ${parsed.issue}`);
      else if (mask !== '') entry.mask = parsed.patterns.join(', ');
    } else if (mask !== undefined) bad('mask', 'mask - строка шаблонов имени через запятую');
    if (gesture === null) entry.gesture = null;
    else if (isGesture(gesture)) entry.gesture = gesture;
    else if (gesture !== undefined) bad('gesture', 'gesture - значение из перечня жестов');
  }
  const extra = Object.keys(raw).filter((key) => !ACTION_FIELDS.has(key));
  if (extra.length) bad(undefined, `неизвестное поле ${extra.join(', ')}`);
  return { entry, ...(place === 'bar' && (after === null || typeof after === 'string') ? { after } : {}) };
}

/** Предел места считается по слою целиком; запись сверх него пропускается с замечанием. */
function capLayer(entries: ActionEntry[], layer: FileLayer, issues: ButtonIssue[]): ActionEntry[] {
  const count: Record<ActionPlace, number> = { bar: 0, tree: 0 };
  return entries.filter((e) => {
    if (isBuiltinEdit(e) || ++count[e.place] <= MAX_COMMANDS) return true;
    issues.push({ place: e.place, layer, label: e.label, dropped: true, message: `«${e.label}»: больше ${MAX_COMMANDS} записей у места` });
    return false;
  });
}

function parseActionsFile(raw: unknown, layer: FileLayer, mac: boolean, issues: ButtonIssue[]): { entry: ActionEntry; after?: string | null }[] {
  if (raw === undefined) return [];
  const file = raw as { version?: unknown; entries?: unknown } | null;
  if (typeof raw !== 'object' || file === null || Array.isArray(raw) || file.version !== 1 || !Array.isArray(file.entries)) {
    issues.push({ place: 'tree', layer, message: 'Файл действий: нужен { "version": 1, "entries": [ ... ] }' });
    return [];
  }
  return file.entries.flatMap((item, index) => parseActionItem(item, index, layer, mac, issues) ?? []);
}

/** Слой из двух файлов одним упорядоченным набором: записи commands по порядку, запись полосы своего файла - после своего якоря. */
export function mergeLayer(commands: unknown, actions: unknown, layer: FileLayer, mac: boolean): { entries: ActionEntry[]; issues: ButtonIssue[] } {
  const issues: ButtonIssue[] = [];
  const parsed = parseLayer(commands, mac, layer);
  issues.push(...parsed.issues);
  const bar: ActionEntry[] = parsed.entries.map((e) => ({ place: 'bar', ...e }));
  const fromCommands = new Set(bar);
  const tree: ActionEntry[] = [];
  const anchoredBy = new Map<ActionEntry, string>();
  for (const { entry, after } of parseActionsFile(actions, layer, mac, issues)) {
    if (entry.place === 'tree') {
      tree.push(entry);
      continue;
    }
    if (bar.some((b) => fromCommands.has(b) && sameLabel(b.label, entry.label))) {
      issues.push({ place: 'bar', layer, label: entry.label, field: 'label', message: `запись «${entry.label}» есть в обоих файлах слоя: действует запись commands` });
      continue;
    }
    let at = bar.length;
    let key: string | undefined;
    if (after === null) {
      at = 0;
      key = '';
    } else if (typeof after === 'string') {
      const anchor = bar.map((b) => sameLabel(b.label, after)).lastIndexOf(true);
      if (anchor !== -1) {
        at = anchor + 1;
        key = after.trim().toLowerCase();
      }
    }
    // Записи с одним якорем идут в порядке файла, а не в обратном.
    if (key !== undefined) while (at < bar.length && anchoredBy.get(bar[at]) === key) at++;
    bar.splice(at, 0, entry);
    if (key !== undefined) anchoredBy.set(entry, key);
  }
  return { entries: capLayer([...bar, ...tree], layer, issues), issues };
}

const commandEntry = (e: ActionEntry): CommandEntry => ({
  label: e.label,
  ...(e.text !== undefined ? { text: e.text } : {}),
  ...(e.submit !== undefined ? { submit: e.submit } : {}),
  ...(e.hotkey !== undefined ? { hotkey: e.hotkey } : {}),
  ...(e.description !== undefined ? { description: e.description } : {}),
  ...(e.disabled !== undefined ? { disabled: e.disabled } : {}),
});

const storedEntry = (e: ActionEntry): ActionEntry => ({
  ...commandEntry(e),
  place: e.place,
  ...(e.kind !== undefined ? { kind: e.kind } : {}),
  ...(e.mode !== undefined ? { mode: e.mode } : {}),
  ...(e.place === 'tree' && e.applies !== undefined ? { applies: e.applies } : {}),
  ...(e.place === 'tree' && e.mask !== undefined ? { mask: e.mask } : {}),
  ...(e.place === 'tree' && e.gesture !== undefined ? { gesture: e.gesture } : {}),
});

/** Раскладка слоя по двум файлам: в commands - только записи полосы вида agent в прежнем формате; дерево, консольные и правки над ними - в свой файл. */
export function splitLayer(entries: ActionEntry[], below: ActionRecord[]): { commands: CommandEntry[]; actions: ActionsFile } {
  const commands: CommandEntry[] = [];
  const own: StoredEntry[] = [];
  let previous: string | null = null;
  for (const e of entries) {
    if (e.place === 'tree') {
      own.push(storedEntry(e));
      continue;
    }
    const base = below.find((r) => r.place === 'bar' && sameLabel(r.label, e.label));
    if (e.kind === 'console' || (e.text === undefined && base?.kind === 'console')) own.push({ ...storedEntry(e), after: previous });
    else commands.push(commandEntry(e));
    previous = e.label;
  }
  return { commands, actions: { version: 1, entries: own } };
}

type Field = 'kind' | 'text' | 'submit' | 'mode' | 'hotkey' | 'description' | 'disabled' | 'applies' | 'mask' | 'gesture';

interface Row {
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
  disabled?: boolean;
  origin: Layer;
  from: Partial<Record<Field, Layer>>;
  hotkeyLostTo?: string;
  hotkeyTakenFrom?: string[];
  hotkeyHolder?: string;
  gestureLostTo?: string;
}

const baseRows = (): Row[] => [
  ...DEFAULT_COMMANDS.map(
    (d): Row => ({
      place: 'bar',
      label: d.label,
      kind: 'agent',
      text: d.text,
      submit: d.submit,
      applies: 'any',
      ...(d.hotkey ? { hotkey: d.hotkey } : {}),
      ...(d.description ? { description: d.description } : {}),
      origin: 'builtin',
      from: { text: 'builtin', submit: 'builtin', ...(d.hotkey ? { hotkey: 'builtin' } : {}), ...(d.description ? { description: 'builtin' } : {}) },
    }),
  ),
  ...BUILTIN_TREE.map(
    (b): Row => ({
      place: 'tree',
      label: b.label,
      kind: 'builtin',
      text: '',
      submit: false,
      applies: b.applies,
      ...(b.gesture ? { gesture: b.gesture } : {}),
      origin: 'builtin',
      from: b.gesture ? { gesture: 'builtin' } : {},
    }),
  ),
];

const BUILTIN_FIXED = ['text', 'submit', 'description', 'kind', 'mode', 'applies', 'mask'] as const;

/** Правка по полям, как у кнопок полосы; встроенный пункт меняет только выключение, сочетание и жест, частичная запись - не вид. */
function applyEntry(row: Row, e: ActionEntry, layer: FileLayer, issues: ButtonIssue[]): Row {
  if (row.place === 'bar' && e.kind === undefined && e.mode === undefined && isBuiltinCopy(commandEntry(e))) return row;
  const out: Row = { ...row, from: { ...row.from } };
  const bad = (field: EntryField, reason: string): void => {
    issues.push({ place: row.place, layer, label: e.label, field, message: `«${e.label}»: ${reason}` });
  };
  const set = <K extends Field>(field: K, value: Row[K] | undefined): void => {
    if (value === undefined) delete out[field];
    else (out as Record<Field, unknown>)[field] = value;
    out.from[field] = layer;
  };
  if (row.kind === 'builtin') {
    const fixed = BUILTIN_FIXED.filter((f) => e[f] !== undefined);
    if (fixed.length) bad(fixed[0], `у встроенного пункта меняются только выключение, порядок, сочетание и жест: ${fixed.join(', ')} не меняется`);
  } else {
    if (e.text !== undefined) {
      set('kind', e.kind ?? 'agent');
      set('text', e.text);
      set('submit', e.submit === true);
      if (out.kind === 'console') set('mode', e.mode);
      else {
        delete out.mode;
        delete out.from.mode;
      }
    } else {
      if (projectTurnsOnSend(layer, row, e)) bad('submit', PROJECT_SUBMIT_REASON);
      else if (e.submit !== undefined) set('submit', e.submit);
      if (e.mode !== undefined) {
        if (row.kind === 'console') set('mode', e.mode);
        else bad('mode', 'mode: поле не применимо');
      }
    }
    if (e.description !== undefined) set('description', e.description);
    if (e.applies !== undefined) set('applies', e.applies);
    if (e.mask !== undefined) set('mask', e.mask || undefined);
  }
  if (e.hotkey !== undefined) set('hotkey', e.hotkey ?? undefined);
  if (e.gesture !== undefined) set('gesture', e.gesture ?? undefined);
  if (e.disabled !== undefined) set('disabled', e.disabled ? true : undefined);
  return out;
}

function newRow(e: ActionEntry, layer: FileLayer): Row {
  const kind = e.kind ?? 'agent';
  return {
    place: e.place,
    label: e.label,
    kind,
    text: e.text as string,
    submit: e.submit === true,
    ...(kind === 'console' && e.mode ? { mode: e.mode } : {}),
    applies: e.applies ?? 'any',
    ...(e.mask ? { mask: e.mask } : {}),
    ...(e.gesture ? { gesture: e.gesture } : {}),
    ...(e.hotkey ? { hotkey: e.hotkey } : {}),
    ...(e.description ? { description: e.description } : {}),
    ...(e.disabled ? { disabled: true } : {}),
    origin: layer,
    from: {
      kind: layer,
      text: layer,
      submit: layer,
      ...(kind === 'console' ? { mode: layer } : {}),
      ...(e.applies ? { applies: layer } : {}),
      ...(e.mask ? { mask: layer } : {}),
      ...(e.gesture ? { gesture: layer } : {}),
      ...(e.hotkey ? { hotkey: layer } : {}),
      ...(e.description ? { description: layer } : {}),
      ...(e.disabled !== undefined ? { disabled: layer } : {}),
    },
  };
}

function applyPlace(base: Row[], entries: ActionEntry[], place: ActionPlace, layer: FileLayer, issues: ButtonIssue[]): Row[] {
  const seen = new Set<string>();
  const own: ActionEntry[] = [];
  for (const e of entries) {
    const key = e.label.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      own.push(e);
      continue;
    }
    const builtin = base.some((b) => b.origin === 'builtin' && sameLabel(b.label, e.label));
    issues.push({ place, layer, label: e.label, field: 'label', message: builtin ? `«${e.label}»: подпись встроенной кнопки повторена, действует первая запись` : `«${e.label}»: подпись повторена в слое, действует первая запись` });
  }
  return placeLayer(base, own, (b: Row, o: ActionEntry) => sameLabel(b.label, o.label)).flatMap(({ below, own: entry }) => {
    if (entry === undefined) return below ? [below] : [];
    if (below !== undefined) return [applyEntry(below, entry, layer, issues)];
    if (entry.text === undefined) {
      const what = place === 'bar' ? ['кнопку', 'кнопки'] : ['пункт', 'пункта'];
      issues.push({ place, layer, label: entry.label, field: 'text', message: `«${entry.label}»: запись без text правит ${what[0]} нижнего слоя, а ${what[1]} «${entry.label}» ниже нет` });
      return [];
    }
    return [newRow(entry, layer)];
  });
}

/** Владение значением поверх набора: достаётся записи самого верхнего слоя, при равенстве - стоящей раньше (полоса раньше дерева). */
function assignOwners(rows: Row[], keyOf: (r: Row) => string | null, field: 'hotkey' | 'gesture', duplicate: (row: Row, first: Row) => string, issues: ButtonIssue[]): Map<string, Row> {
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const key = row.disabled ? null : keyOf(row);
    if (key !== null) groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const owners = new Map<string, Row>();
  for (const [key, group] of groups) {
    const rank = (r: Row): number => LAYER_RANK[r.from[field] ?? 'builtin'];
    const top = Math.max(...group.map(rank));
    const owner = group.find((r) => rank(r) === top) as Row;
    owners.set(key, owner);
    for (const row of group) {
      if (row === owner) continue;
      if (field === 'hotkey') {
        row.hotkeyLostTo = owner.label;
        owner.hotkeyTakenFrom = [...(owner.hotkeyTakenFrom ?? []), row.label];
      } else row.gestureLostTo = owner.label;
    }
    for (const layer of ['global', 'workspace'] as const) {
      const same = group.filter((r) => r.from[field] === layer);
      for (const row of same.slice(1)) issues.push({ place: row.place, layer, label: row.label, field, message: duplicate(row, same[0]) });
    }
  }
  return owners;
}

function resolveRows(layers: { layer: FileLayer; entries: ActionEntry[] }[], mac: boolean, issues: ButtonIssue[]): Row[] {
  const base = baseRows();
  let bar = base.filter((r) => r.place === 'bar');
  let tree = base.filter((r) => r.place === 'tree');
  for (const { layer, entries } of layers) {
    bar = applyPlace(bar, entries.filter((e) => e.place === 'bar'), 'bar', layer, issues);
    tree = applyPlace(tree, entries.filter((e) => e.place === 'tree'), 'tree', layer, issues);
  }
  const rows = [...bar, ...tree];
  const hotkeyOwners = assignOwners(
    rows,
    (r) => hotkeyKey(r.hotkey, mac),
    'hotkey',
    (row, first) => (row.place === 'bar' && first.place === 'bar' ? `«${row.label}»: сочетание ${row.hotkey} уже у кнопки «${first.label}»` : `«${row.label}»: сочетание занято: «${first.label}»`),
    issues,
  );
  for (const row of rows) {
    if (!row.disabled) continue;
    const key = hotkeyKey(row.hotkey, mac);
    const owner = key === null ? undefined : hotkeyOwners.get(key);
    if (owner) row.hotkeyHolder = owner.label;
  }
  assignOwners(tree, (r) => r.gesture ?? null, 'gesture', (row, first) => `«${row.label}»: жест занят: «${first.label}»`, issues);
  for (const row of rows) {
    const layer = row.from.text;
    if (row.kind !== 'console' || layer === undefined || layer === 'builtin') continue;
    for (const message of shellTemplateIssues(row.text, placeholderNames(row.place))) issues.push({ place: row.place, layer, label: row.label, field: 'text', message: `«${row.label}»: ${message}` });
  }
  return rows;
}

const ROW_FIELDS = ['text', 'submit', 'hotkey', 'description', 'disabled'] as const;

function toBar(r: Row): BarRow {
  const isConsole = r.kind === 'console';
  const from: BarRow['from'] = {};
  for (const f of [...ROW_FIELDS, ...(isConsole ? (['kind', 'mode'] as const) : [])]) if (r.from[f] !== undefined) from[f] = r.from[f];
  return {
    label: r.label,
    text: r.text,
    submit: r.submit,
    ...(r.hotkey ? { hotkey: r.hotkey } : {}),
    ...(r.description ? { description: r.description } : {}),
    ...(r.disabled ? { disabled: true } : {}),
    origin: r.origin,
    from,
    ...(r.hotkeyLostTo ? { hotkeyLostTo: r.hotkeyLostTo } : {}),
    ...(r.hotkeyTakenFrom ? { hotkeyTakenFrom: r.hotkeyTakenFrom } : {}),
    ...(r.hotkeyHolder ? { hotkeyHolder: r.hotkeyHolder } : {}),
    ...(isConsole ? { kind: 'console' as const, ...(r.mode ? { mode: r.mode } : {}) } : {}),
  };
}

function toRecord(r: Row, effective: boolean): ActionRecord {
  const hotkey = effective && r.hotkeyLostTo ? undefined : r.hotkey;
  const gesture = effective && r.gestureLostTo ? undefined : r.gesture;
  return {
    place: r.place,
    label: r.label,
    kind: r.kind,
    text: r.text,
    submit: r.submit,
    ...(r.mode ? { mode: r.mode } : {}),
    applies: r.applies,
    ...(r.mask ? { mask: r.mask } : {}),
    ...(gesture ? { gesture } : {}),
    ...(hotkey ? { hotkey } : {}),
    ...(r.description ? { description: r.description } : {}),
    from: r.origin,
    disabled: r.disabled === true,
    ...(r.from.text === 'workspace' ? { projectText: true } : {}),
  };
}

function layersOf(config: ActionsConfig, mac: boolean, issues: ButtonIssue[], upTo: FileLayer = 'workspace'): { layer: FileLayer; entries: ActionEntry[] }[] {
  const out: { layer: FileLayer; entries: ActionEntry[] }[] = [];
  for (const layer of ['global', 'workspace'] as const) {
    const merged = mergeLayer(config[layer], layer === 'global' ? config.globalActions : config.workspaceActions, layer, mac);
    issues.push(...merged.issues);
    out.push({ layer, entries: merged.entries });
    if (layer === upTo) break;
  }
  return out;
}

/**
 * Своему тексту агенту с «!» или «#» Enter не нажимается, если без слоя проекта то же нажатие его бы не отправило: проект включил Enter,
 * дал или освободил сочетание или жест, вернул выключенную запись. `without` - действующий набор без слоя проекта.
 */
function holdProjectEnter(records: ActionRecord[], without: ActionRecord[], mac: boolean): ActionRecord[] {
  return records.map((rec) => {
    if (rec.kind !== 'agent' || !rec.submit || rec.projectText || !startsAsCommand(rec.text)) return rec;
    const same = without.some(
      (w) => w.place === rec.place && sameLabel(w.label, rec.label) && w.submit && (!rec.hotkey || sameHotkey(w.hotkey, rec.hotkey, mac)) && (!rec.gesture || w.gesture === rec.gesture),
    );
    return same ? rec : { ...rec, holdEnter: true };
  });
}

const effectiveRecords = (rows: Row[]): ActionRecord[] => rows.filter((r) => !r.disabled).map((r) => toRecord(r, true));

/** Действующий набор двух мест: встроенные, общий слой, слой воркспейса; каждый слой - из двух файлов. */
export function resolveActions(config: ActionsConfig, mac: boolean): ActionsView {
  const issues: ButtonIssue[] = [];
  const rows = resolveRows(layersOf(config, mac, issues), mac, issues);
  const without = effectiveRecords(resolveRows(layersOf(config, mac, [], 'global'), mac, []));
  const problems = [config.globalActionsProblem, config.workspaceActionsProblem].filter((p): p is string => typeof p === 'string');
  return {
    bar: rows.filter((r) => r.place === 'bar').map(toBar),
    tree: rows
      .filter((r) => r.place === 'tree')
      .map((r) => ({ record: toRecord(r, false), ...(r.hotkeyLostTo ? { hotkeyLostTo: r.hotkeyLostTo } : {}), ...(r.gestureLostTo ? { gestureLostTo: r.gestureLostTo } : {}) })),
    records: holdProjectEnter(effectiveRecords(rows), without, mac),
    issues,
    problems: [...problems, ...issues.map((i) => i.message)],
  };
}

/** Проверка слоя перед записью: любое замечание слоя - отказ; сочетания должны годиться на обеих системах; подстановки дерева у полосы - только предупреждение (D-32). */
export function checkActionsLayer(layer: FileLayer, entries: ActionEntry[], config: ActionsConfig, mac: boolean): { ok: boolean; issues: ButtonIssue[]; warnings: ButtonIssue[] } {
  const issues: ButtonIssue[] = [];
  if (!Array.isArray(entries)) return { ok: false, issues: [{ place: 'bar', layer, message: 'Нужен массив записей' }], warnings: [] };
  const own = capLayer(
    entries.flatMap((item, index) => parseActionItem(item, index, layer, mac, issues)?.entry ?? []),
    layer,
    issues,
  );
  // Слой судится сам по себе: верхний слой забрал бы сочетание, а повтор остался бы в файле.
  const lowerIssues: ButtonIssue[] = [];
  const lower = layer === 'global' ? [] : layersOf(config, mac, lowerIssues, 'global');
  const resolved: ButtonIssue[] = [];
  const rows = resolveRows([...lower, { layer, entries: own }], mac, resolved);
  issues.push(...resolved.filter((i) => i.layer === layer));
  if (layer === 'workspace') {
    for (const r of rows) {
      if (r.kind === 'agent' && r.from.text === layer && startsAsCommand(r.text)) issues.push({ place: r.place, layer, label: r.label, field: 'text', message: `«${r.label}»: ${PROJECT_PREFIX_REASON}` });
    }
  }
  for (const e of own) {
    if (typeof e.hotkey !== 'string') continue;
    const other = hotkeyProblem(e.hotkey, e.place, !mac);
    if (other) issues.push({ place: e.place, layer, label: e.label, field: 'hotkey', message: `«${e.label}»: сочетание ${e.hotkey} не годится на ${mac ? 'Linux и Windows' : 'macOS'}: ${other}` });
  }
  const warnings: ButtonIssue[] = [];
  for (const r of rows) {
    if (r.place !== 'bar' || r.from.text !== layer) continue;
    const names = TREE_ONLY.filter((n) => r.text.includes(`{${n}}`));
    if (names.length) warnings.push({ place: 'bar', layer, label: r.label, field: 'text', message: `«${r.label}»: ${names.map((n) => `{${n}}`).join(', ')} - подстановка дерева: на полосе текст уйдёт как есть` });
  }
  return { ok: issues.length === 0, issues, warnings };
}

/** Действующая включённая запись места; выключенной и несуществующей - null. */
export function findRecord(view: ActionsView, place: ActionPlace, label: string): ActionRecord | null {
  return view.records.find((r) => r.place === place && sameLabel(r.label, label)) ?? null;
}
