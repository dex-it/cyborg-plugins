// Окно «Кнопки»: одна форма на встроенные, общие и свои кнопки проекта (фича 12). Правки копятся в черновике, главный процесс проверяет и пишет слой целиком.

import {
  actionCtx,
  addAction,
  approvalTexts,
  keptTexts,
  buttonsView,
  addLaunchButton,
  composeBar,
  giveBackHotkey,
  layerCtx,
  moveButton,
  patchAt,
  removeAction,
  removeAt,
  removeButton,
  renameAction,
  resetActionField,
  setActionDisabled,
  setActionFields,
  removeLaunchButton,
  renameButton,
  resetField,
  setBuiltinPrompt,
  setDisabled,
  setFields,
  updateLaunchButton,
  LAUNCH_ONLY,
  LAYER_NAMES,
  type ActionCtx,
  type ActionOp,
  type ActionPatch,
  type ButtonRow,
  type ButtonsState,
  type OpResult,
  type RowField,
} from '../buttons.ts';
import { BAR_PLACEHOLDERS, canonicalJson, sameHotkey, sameLabel, type ActionsConfig, type ButtonIssue, type ButtonPlace, type CommandsConfig, type FileLayer } from '../commands.ts';
import { splitLayer } from '../action-layers.ts';
import type { ButtonsSaveReply, ButtonsSaveRequest } from '../service.ts';
import type { LayerSnapshot } from '../service.ts';
import { GESTURES, TREE_PLACEHOLDERS, gestureLabel, type ActionEntry, type ActionKind, type ActionPlace, type Applies, type Gesture, type RunMode } from '../actions.ts';
import { PLACE_PLACEHOLDERS, type LaunchPlace } from '../prompts.ts';
import { byId, el } from './dom.ts';

// ---------- фича 22: чистые части окна (FR-22018) ----------

export const BUILTIN_MARK = 'встроенное';
export const NOT_APPROVED_MARK = 'не одобрена: спросит при первом запуске или одобрится сохранением';
/** Команда слоя проекта, пришедшая из репозитория: сохранение слоя её не одобряет. */
export const NOT_APPROVED_REPO_MARK = 'не одобрена: из файла проекта, спросит при первом запуске';
/** Команда, уже лежавшая в общем файле: сохранение любого слоя без её изменения не одобряет. */
export const NOT_APPROVED_SAVED_MARK = 'не одобрена: спросит при первом запуске';
const unapprovedMark = (text: string, repoTexts: ReadonlySet<string>, savedTexts: ReadonlySet<string>): string =>
  repoTexts.has(text) ? NOT_APPROVED_REPO_MARK : savedTexts.has(text) ? NOT_APPROVED_SAVED_MARK : NOT_APPROVED_MARK;
export const APPROVALS_NOT_SAVED = 'Кнопки сохранены, а одобрение команд не записано: пометка «не одобрена» осталась, первый запуск спросит согласия';
export const BAR_FIX_FIRST = 'Сначала поправьте или удалите негодные записи полосы: иначе они пропадут из файла';
export const KIND_LABELS: Record<'agent' | 'console', string> = { agent: 'Текст агенту', console: 'Консольная команда' };
export const MODE_LABELS: Record<RunMode, string> = { terminal: 'В окне терминала', background: 'В фоне' };
export const APPLIES_LABELS: Record<Applies, string> = { file: 'файл', dir: 'каталог', root: 'корень', any: 'любая строка' };

/** Ответ commands:load с полями фичи 22; snapshots - тексты обоих файлов слоя, прочитанные тем же вызовом. */
export type LoadedCommands = CommandsConfig & Partial<ActionsConfig> & { projectName?: string | null; projectId?: string; workspaceProblem?: string; snapshots?: Partial<Record<FileLayer, LayerSnapshot>> };

export type ActionFormField = 'label' | 'kind' | 'text' | 'mode' | 'submit' | 'applies' | 'mask' | 'gesture' | 'hotkey' | 'description';

/** Состав формы записи действия по месту и виду: режим только у консольной, Enter только у текста агенту, применимость, маска и жест только у дерева; встроенный пункт - только сочетание и жест. */
export function actionFormFields(place: ActionPlace, kind: ActionKind): ActionFormField[] {
  if (kind === 'builtin') return ['label', 'hotkey', 'gesture'];
  return [
    'label',
    'kind',
    'text',
    ...(kind === 'console' ? (['mode'] as const) : (['submit'] as const)),
    ...(place === 'tree' ? (['applies', 'mask', 'gesture'] as const) : []),
    'hotkey',
    'description',
  ];
}

/** Подстановки, которые вставляют кнопки под полем текста: у дерева восемь, у полосы три, у кнопок запуска - свои. */
export function chipNames(place: ButtonPlace): readonly string[] {
  if (place === 'tree') return TREE_PLACEHOLDERS;
  if (place === 'bar') return BAR_PLACEHOLDERS;
  return PLACE_PLACEHOLDERS[place];
}

/** Смена вида полной записи: у консольной режим обязателен, у текста агенту режима нет. */
export function kindPatch(kind: 'agent' | 'console', mode?: RunMode): ActionPatch {
  return kind === 'console' ? { kind: 'console', mode: mode ?? 'terminal', submit: undefined } : { kind: undefined, mode: undefined };
}

/** Перечень жестов для выбора: занятый другой действующей записью дерева подписан «занят: <подпись>». */
export function gestureChoices(tree: readonly ButtonRow[], self: string | null, mac: boolean): { value: Gesture; text: string; takenBy?: string }[] {
  return GESTURES.map((g) => {
    const holder = tree.find((r) => !r.disabled && r.action?.gesture === g && !r.action.gestureLostTo && !(self !== null && sameLabel(r.label, self)));
    return { value: g, text: holder ? `${gestureLabel(g, mac)} - занят: ${holder.label}` : gestureLabel(g, mac), ...(holder ? { takenBy: holder.label } : {}) };
  });
}

const isConsoleRow = (row: ButtonRow): boolean => row.action?.kind === 'console';

/** Жест нижней записи, отданный записи верхнего слоя (ST-22002 AC-6); «занят: <подпись>» - только у второй записи одного слоя (gestureChoices). */
export const gestureLostText = (owner: string): string => `жест отдан «${owner}»`;

const PLACE_NAMES: Record<ActionPlace, string> = { bar: 'полоса', tree: 'дерево' };

/** Сочетание, отданное записи верхнего слоя: у записи другого места владелец назван с местом - «сочетание отдано «X» (полоса)» (ST-22002 AC-12, AC-13). */
export function hotkeyLostText(row: ButtonRow, rows: readonly ButtonRow[], mac: boolean): string {
  if (!row.hotkeyLostTo) return '';
  const owner = rows.find((r) => r !== row && !r.disabled && !r.hotkeyLostTo && sameLabel(r.label, row.hotkeyLostTo as string) && r.hotkey !== undefined && row.hotkey !== undefined && sameHotkey(r.hotkey, row.hotkey, mac));
  const place = owner && owner.place !== row.place && (owner.place === 'bar' || owner.place === 'tree') ? ` (${PLACE_NAMES[owner.place]})` : '';
  return `сочетание отдано «${row.hotkeyLostTo}»${place}`;
}

/** Подпись слоя поля под ним: «из: <слой>» либо «не задано» (ST-22006 AC-10). */
export function sourceText(row: ButtonRow, field: RowField): string {
  const from = row.from[field];
  return from ? `из: ${LAYER_NAMES[from]}` : 'не задано';
}

/** Пометки строки фичи 22: встроенный пункт, вид и режим, жест, занятый жест, неодобренная команда. approved null - признак одобрения не известен (канала нет). */
export function actionMarks(row: ButtonRow, approved: ReadonlyMap<string, boolean> | null, mac: boolean, repoTexts: ReadonlySet<string> = new Set(), savedTexts: ReadonlySet<string> = new Set()): string[] {
  const a = row.action;
  if (!a) return [];
  return [
    a.kind === 'builtin' ? BUILTIN_MARK : '',
    a.kind === 'console' ? `консольная, ${MODE_LABELS[a.mode ?? 'terminal'].toLowerCase()}` : '',
    a.gesture ? (a.gestureLostTo ? `${gestureLabel(a.gesture, mac)} - ${gestureLostText(a.gestureLostTo)}` : gestureLabel(a.gesture, mac)) : '',
    approved !== null && isConsoleRow(row) && row.text && approved.get(row.text) !== true ? unapprovedMark(row.text, repoTexts, savedTexts) : '',
  ].filter(Boolean);
}

/** Неодобренные тексты, которые одобрит «Сохранить» слоя: действующие тексты консольных записей слоя, включая выключенные, кроме лежавших в файлах (`kept`, см. `keptTexts`). */
export function unapprovedToSave(state: ButtonsState, layer: FileLayer, approved: ReadonlyMap<string, boolean>, kept: ReadonlySet<string> = new Set()): string[] {
  if (!state.actions) return [];
  return approvalTexts(state, layer).filter((t) => approved.get(t) !== true && !kept.has(t));
}

export const approveCountText = (count: number): string => (count > 0 ? `Сохранение одобрит неодобренных команд: ${count}` : '');

/** Исход успешного «Сохранить»: окно закрывается, только если нечего сказать; сбой одобрения - сообщение в окне (цель п.7.15). */
export function saveOutcome(reply: ButtonsSaveReply): { close: boolean; message: string } {
  const lines = [
    ...(reply.approvalsFailed ? [APPROVALS_NOT_SAVED] : []),
    ...(reply.warnings?.length ? [`Сохранено с предупреждениями:\n${reply.warnings.map((w) => w.message).join('\n')}`] : []),
  ];
  return { close: lines.length === 0, message: lines.join('\n') };
}

/** Записи слоя обоих мест после операции - обратно в два файла; commands переписывается, только если правка его касается: негодные записи полосы не теряются молча. */
export function writeActionEntries(state: ButtonsState, layer: FileLayer, entries: ActionEntry[]): { commands: unknown; actions: unknown } | { error: string } {
  const ctx = actionCtx(state, layer);
  const next = splitLayer(entries, ctx.below);
  const now = splitLayer(ctx.entries, ctx.below);
  const raw = state.actions?.[layer];
  const actions = next.actions.entries.length || raw !== undefined ? next.actions : undefined;
  if (canonicalJson(next.commands) === canonicalJson(now.commands)) return { commands: state.commands[layer], actions };
  if (ctx.issues.some((i) => i.place === 'bar')) return { error: BAR_FIX_FIRST };
  return { commands: next.commands, actions };
}

/** Порядок места в слое: каждая нижняя запись, чьё место сменилось, получает запись слоя. */
export function moveActionRow(ctx: ActionCtx, place: ActionPlace, from: number, to: number): ActionOp {
  const labels = ctx.rows.filter((r) => r.place === place).map((r) => r.label);
  if (from === to || from < 0 || to < 0 || from >= labels.length || to >= labels.length) return { ok: true, entries: ctx.entries };
  const order = [...labels];
  const [item] = order.splice(from, 1);
  order.splice(to, 0, item);
  const own = (label: string): ActionEntry | undefined => ctx.entries.find((e) => e.place === place && sameLabel(e.label, label));
  const moved = order.map((label): ActionEntry => own(label) ?? { place, label });
  const rest = ctx.entries.filter((e) => e.place === place && !order.some((l) => sameLabel(l, e.label)));
  const bar = ctx.entries.filter((e) => e.place === 'bar');
  const tree = ctx.entries.filter((e) => e.place === 'tree');
  return { ok: true, entries: place === 'bar' ? [...moved, ...rest, ...tree] : [...bar, ...moved, ...rest] };
}

/** Запрос «Сохранить»: при своих файлах слоя - их записи и снимок обоих файлов, без них - прежний запрос. */
export function saveRequest(state: ButtonsState, layer: FileLayer, base: { commands: unknown; prompts?: unknown; actions?: LayerSnapshot }): ButtonsSaveRequest {
  const entries = state.commands[layer];
  const own = state.actions?.[layer] as { entries?: unknown } | undefined;
  const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
  return {
    scope: layer,
    commands: Array.isArray(entries) ? entries : [],
    ...(state.actions && base.actions ? { actions: (Array.isArray(own?.entries) ? own.entries : []) as ButtonsSaveRequest['actions'] } : {}),
    ...(layer === 'global' && isObj(state.prompts) ? { prompts: state.prompts } : layer === 'global' ? { prompts: {} } : {}),
    base,
  };
}

interface Compose {
  place: ButtonRow['place'];
  replace?: string;
  label: string;
  text: string;
  submit: boolean;
  description: string;
  hotkey: string;
  kind: 'agent' | 'console';
  mode: RunMode;
  applies: Applies;
  mask: string;
  gesture: Gesture | '';
}

/** Каналы окна: команды плагина вместо preload ai-cyborg; `confirm` - вопрос диалогом ядра (во фрейме вида `window.confirm` закрыт). */
export interface DialogApi {
  loadCommands(): Promise<LoadedCommands>;
  loadPrompts(): Promise<{ raw: unknown; problem?: string }>;
  workspaceInfo(): Promise<{ file: string | null }>;
  saveButtons(request: ButtonsSaveRequest): Promise<ButtonsSaveReply>;
  confirm: (message: string) => Promise<boolean>;
  actionsApproved?(texts: string[]): Promise<boolean[]>;
}

export interface ButtonsDialogDeps {
  api: DialogApi;
  /** Окно перерисовано: черновик мог измениться. */
  rendered?(): void;
  mac: boolean;
  /** Кнопки записаны: полоса перечитывает файлы. */
  saved(): void;
  /** Кнопку (место:подпись) добавила или изменила сессия, и человек её ещё не видел. */
  isFresh(key: string): boolean;
  /** Человек открыл кнопку: пометка «новая» снимается. */
  seen(key: string): void;
}

export interface OpenRequest {
  layer?: FileLayer;
  /** Несохранённая правка, с которой окно открывают заново. */
  restore?: Draft;
  place?: ButtonRow['place'];
  label?: string;
  /** Новая кнопка из предложенной моделью: подпись, текст, Enter. */
  draft?: { label: string; text: string; submit: boolean; description?: string };
}

export interface Draft {
  layer: FileLayer;
  commands: ButtonsState['commands'];
  prompts: unknown;
}

export interface ButtonsDialog {
  /** Несохранённая правка или null. */
  draft(): Draft | null;
  open(request?: OpenRequest): Promise<void>;
  /** Файлы поменялись снаружи: открытое окно перечитывает их, при несохранённой правке - после подтверждения. */
  refresh(): Promise<void>;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

export function initButtonsDialog(deps: ButtonsDialogDeps): ButtonsDialog {
  const api = deps.api;
  const dialog = byId<HTMLDialogElement>('buttons-dialog');
  const listEl = byId('buttons-list');
  const formEl = byId('buttons-form');
  const problemsEl = byId('buttons-problems');
  const errorEl = byId('buttons-error');
  const saveButton = byId<HTMLButtonElement>('buttons-save');
  const countEl = byId('buttons-approve-count');
  const tabs: Record<FileLayer, HTMLElement> = { global: byId('buttons-layer-global'), workspace: byId('buttons-layer-workspace') };
  const state: ButtonsState = { commands: { global: undefined, workspace: undefined }, prompts: undefined, hasWorkspace: false, mac: deps.mac };
  let layer: FileLayer = 'workspace';
  let selected: string | null = null;
  let initial = '';
  let base: { commands: unknown; prompts?: unknown; actions?: LayerSnapshot; project?: string } = { commands: undefined };
  let loadProblem = '';
  /** Одобрены ли тексты консольных записей: один запрос при чтении с диска (FR-22018); null - канала нет. */
  let approved: Map<string, boolean> | null = null;
  let compose: Compose | null = null;
  /** Отказы главного процесса при последнем сохранении: показываются у кнопки и поля, пока человек не правит. */
  let saveIssues: ButtonIssue[] = [];
  /** Строка, перетаскиваемая сейчас. */
  let dragFrom: number | null = null;
  let dragPlace: ButtonPlace | null = null;
  /** Состояние файлов, от перечитывания которого человек уже отказался: заново об одном и том же не спрашиваем. */
  let declined = '';
  /** Всё, что окно прочитало с диска в последний раз: файлы обоих слоёв, prompts.json и текущий проект. */
  let seenDisk = '';
  /** `keptTexts` каждого слоя по прочитанному с диска: сохранение слоя их не одобряет (FR-22017). */
  let kept: Record<FileLayer, ReadonlySet<string>> = { global: new Set(), workspace: new Set() };
  /** Пометки неодобренных: текст только из файла проекта - «из репозитория», лежащий в общем файле - «спросит при первом запуске». */
  const repoMarked = (): ReadonlySet<string> => new Set(layer === 'workspace' ? [...kept.workspace].filter((t) => !kept.global.has(t)) : []);

  const draftText = (): string => JSON.stringify([state.commands[layer] ?? null, state.actions?.[layer] ?? null, layer === 'global' ? (state.prompts ?? null) : null]);
  const actionsMode = (): boolean => state.actions !== undefined;
  const dirty = (): boolean => dialog.open && draftText() !== initial;
  const discardable = async (): Promise<boolean> => !dirty() || (await api.confirm('Закрыть без сохранения?'));
  const showError = (text: string): void => {
    errorEl.textContent = text;
    errorEl.hidden = !text;
  };

  interface Disk {
    config: Awaited<ReturnType<typeof api.loadCommands>>;
    prompts: Awaited<ReturnType<typeof api.loadPrompts>>;
    file: string | null;
  }
  const readDisk = async (): Promise<Disk> => {
    const [config, prompts, info] = await Promise.all([api.loadCommands(), api.loadPrompts(), api.workspaceInfo()]);
    return { config, prompts, file: info.file };
  };
  const baseOf = (disk: Disk, which: FileLayer): typeof base => {
    const snap = disk.config.snapshots?.[which];
    const own = which === 'global' ? { prompts: disk.prompts.raw } : disk.config.projectId !== undefined ? { project: disk.config.projectId } : {};
    return { commands: which === 'global' ? disk.config.global : disk.config.workspace, ...own, ...(snap ? { actions: snap } : {}) };
  };

  function apply(disk: Disk): void {
    state.commands = { global: disk.config.global, workspace: disk.config.workspace };
    state.prompts = disk.prompts.raw;
    state.hasWorkspace = disk.config.projectName !== undefined ? disk.config.projectName !== null : disk.file !== null;
    tabs.workspace.textContent = disk.config.projectName ? `Проект «${disk.config.projectName}»` : 'Проект';
    if (disk.config.snapshots) state.actions = { global: disk.config.globalActions, workspace: disk.config.workspaceActions };
    else delete state.actions;
    loadProblem = [disk.config.globalProblem, disk.config.globalActionsProblem, disk.config.workspaceProblem, disk.config.workspaceActionsProblem, disk.prompts.problem].filter(Boolean).join('\n');
    if (!state.hasWorkspace && layer === 'workspace') layer = 'global';
    kept = {
      global: state.actions ? keptTexts(state, 'global') : new Set(),
      workspace: state.actions && state.hasWorkspace ? keptTexts(state, 'workspace') : new Set(),
    };
    base = baseOf(disk, layer);
    seenDisk = JSON.stringify(disk);
    initial = draftText();
    saveIssues = [];
    declined = '';
    showError('');
  }

  /** Тексты консольных записей, видимых в окне: признак одобрения спрашивается одним запросом. */
  async function queryApprovals(): Promise<void> {
    const texts = [...new Set(view().groups.flatMap((g) => g.rows).filter((r) => isConsoleRow(r) && r.text).map((r) => r.text))].slice(0, 200);
    if (!api.actionsApproved || !actionsMode()) {
      approved = null;
      return;
    }
    try {
      const flags = texts.length ? await api.actionsApproved(texts) : [];
      approved = new Map(texts.map((t, i) => [t, flags[i] === true]));
    } catch {
      approved = null;
    }
  }

  const load = async (): Promise<void> => {
    apply(await readDisk());
    await queryApprovals();
  };

  const ctx = () => layerCtx(state, layer);
  const view = () => buttonsView(state, layer);
  const rowOf = (key: string | null): ButtonRow | undefined => view().groups.flatMap((g) => g.rows).find((r) => r.key === key);

  /** Отказы сохранения, адресованные этой кнопке (и полю, если названо). */
  const issuesOf = (row: ButtonRow, field?: string): ButtonIssue[] =>
    saveIssues.filter((i) => (field === undefined || i.field === field) && ((row.rawIndex !== undefined && i.place === 'bar' && i.index === row.rawIndex) || (i.label !== undefined && i.place === row.place && sameLabel(i.label, row.label))));

  function select(key: string | null): void {
    selected = key;
    if (key) deps.seen(key);
  }

  function applyOp(result: OpResult): boolean {
    if (!result.ok) {
      showError(result.error);
      return false;
    }
    showError('');
    saveIssues = [];
    state.commands = { ...state.commands, [layer]: result.entries };
    render();
    return true;
  }

  function applyActionOp(result: ActionOp): boolean {
    if (!result.ok) {
      showError(result.error);
      return false;
    }
    const next = writeActionEntries(state, layer, result.entries);
    if ('error' in next) {
      showError(next.error);
      return false;
    }
    showError('');
    saveIssues = [];
    state.commands = { ...state.commands, [layer]: next.commands };
    state.actions = { ...(state.actions ?? { global: undefined, workspace: undefined }), [layer]: next.actions };
    render();
    return true;
  }

  const actx = (): ActionCtx => actionCtx(state, layer);

  function setPrompts(next: Record<string, unknown> | null): void {
    if (!next) {
      showError('Кнопка не найдена');
      return;
    }
    showError('');
    saveIssues = [];
    state.prompts = next;
    render();
  }

  function render(): void {
    for (const key of ['global', 'workspace'] as const) {
      tabs[key].setAttribute('aria-pressed', String(key === layer));
      (tabs[key] as HTMLButtonElement).disabled = key === 'workspace' && !state.hasWorkspace;
      if (key === 'workspace') tabs[key].title = state.hasWorkspace ? '' : 'Проект не выбран';
    }
    const current = view();
    const treeRows = current.groups.find((g) => g.place === 'tree')?.rows ?? [];
    const loose = actionsMode() ? actx().issues.filter((i) => i.place === 'tree' && !(i.label !== undefined && treeRows.some((r) => sameLabel(r.label, i.label as string)))).map((i) => i.message) : [];
    const problems = [...(loadProblem ? [loadProblem] : []), ...current.issues, ...loose];
    const count = approved && actionsMode() ? unapprovedToSave(state, layer, approved, kept[layer]).length : 0;
    countEl.textContent = approveCountText(count);
    countEl.hidden = count === 0;
    problemsEl.textContent = problems.length ? `Замечания:\n${problems.join('\n')}` : '';
    problemsEl.hidden = !problems.length;
    listEl.replaceChildren();
    const rows = current.groups.flatMap((g) => g.rows);
    if (selected && !rows.some((r) => r.key === selected)) selected = null;
    for (const group of current.groups) {
      const head = el('h3', 'buttons-group', group.title);
      const add = el('button', 'buttons-add', '+ Кнопка') as HTMLButtonElement;
      add.type = 'button';
      add.disabled = LAUNCH_ONLY.includes(group.place) && layer === 'workspace';
      add.addEventListener('click', () => addNew(group.place));
      head.append(add);
      head.dataset.place = group.place;
      listEl.append(head);
      const movable = group.place === 'bar' || (group.place === 'tree' && actionsMode());
      group.rows.forEach((row, index) => listEl.append(rowNode(row, movable && row.rawIndex === undefined ? index : -1)));
    }
    renderForm(rowOf(selected));
    deps.rendered?.();
  }

  /** Подписи слоя у строки: откуда кнопка, изменена ли и выключена ли в каком слое. */
  function marksOf(row: ButtonRow): string[] {
    const here = layer === 'global' ? 'в общих' : 'здесь';
    const fromGlobal = row.kind === 'launch' && row.builtinId !== undefined && row.from.text === 'global';
    return [
      row.action?.kind === 'builtin' ? '' : LAYER_NAMES[row.origin],
      ...actionMarks(row, approved, deps.mac, repoMarked(), kept.global),
      row.hotkey ? row.hotkey : '',
      row.changed && row.origin !== layer && row.rawIndex === undefined ? `изменена ${here}` : fromGlobal && layer !== 'global' ? 'изменена в общих' : '',
      row.disabled ? (row.disabledIn ? `выключена ${row.disabledIn === layer ? here : 'в общих'}` : 'выключена') : '',
      hotkeyLostText(row, view().groups.flatMap((g) => g.rows), deps.mac),
      row.replacedBy ? `заменена «${row.replacedBy}»` : '',
      row.replaces ? `вместо «${row.replaces}»` : '',
      row.readOnly ?? '',
      deps.isFresh(row.key) ? 'новая' : '',
      row.issue ?? '',
      ...issuesOf(row).map((i) => i.message),
    ].filter(Boolean);
  }

  /** Порядок места: при своих файлах слоя - по записям обоих мест, консольные кнопки полосы стоят среди прочих. */
  function move(place: ButtonPlace, from: number, to: number): void {
    if (actionsMode() && (place === 'bar' || place === 'tree')) applyActionOp(moveActionRow(actx(), place, from, to));
    else applyOp(moveButton(ctx(), from, to));
  }

  function rowNode(row: ButtonRow, index: number): HTMLElement {
    const bad = row.issue || issuesOf(row).length;
    const node = el('div', `buttons-row${row.key === selected ? ' selected' : ''}${row.disabled ? ' off' : ''}${bad ? ' bad' : ''}`);
    node.tabIndex = 0;
    node.setAttribute('role', 'button');
    node.dataset.key = row.key;
    if (index >= 0) {
      const grip = el('span', 'buttons-grip', '⋮⋮');
      grip.title = 'Перетащить: порядок задаёт выбранный слой';
      node.append(grip);
      node.draggable = true;
      node.addEventListener('dragstart', (event) => {
        dragFrom = index;
        dragPlace = row.place;
        event.dataTransfer?.setData('text/plain', String(index));
        if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
      });
      node.addEventListener('dragover', (event) => {
        if (dragFrom !== null) event.preventDefault();
      });
      node.addEventListener('drop', (event) => {
        event.preventDefault();
        const from = dragFrom;
        dragFrom = null;
        if (from !== null && from !== index && dragPlace === row.place) {
          select(row.key);
          move(row.place, from, index);
        }
      });
      node.addEventListener('dragend', () => void (dragFrom = null));
    }
    node.append(el('span', 'buttons-label', row.card && row.card !== row.label ? `${row.label} (${row.card})` : row.label));
    node.append(el('span', 'buttons-marks', marksOf(row).join(' · ')));
    if (index >= 0) {
      for (const [text, delta] of [['↑', -1], ['↓', 1]] as const) {
        const shift = el('button', 'buttons-move', text) as HTMLButtonElement;
        shift.type = 'button';
        shift.title = delta < 0 ? 'Выше' : 'Ниже';
        shift.addEventListener('click', (event) => {
          event.stopPropagation();
          select(row.key);
          move(row.place, index, index + delta);
        });
        node.append(shift);
      }
    }
    const pick = (): void => {
      select(row.key);
      render();
    };
    node.addEventListener('click', pick);
    node.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && event.target === node) pick();
    });
    return node;
  }

  function sourceNote(row: ButtonRow, field: RowField, reset: () => void): HTMLElement {
    const from = row.from[field];
    const note = el('span', 'buttons-from', sourceText(row, field));
    if (from === layer && row.origin !== layer && !row.readOnly) {
      const button = el('button', 'buttons-reset', 'сбросить') as HTMLButtonElement;
      button.type = 'button';
      button.addEventListener('click', reset);
      note.append(' ', button);
    }
    return note;
  }

  /** Отказ сохранения у поля: текст причины под ним. */
  const fieldIssue = (row: ButtonRow, field: string): HTMLElement[] => issuesOf(row, field).map((i) => el('span', 'buttons-field-error', i.message));

  function field(name: string, input: HTMLElement, ...notes: (HTMLElement | undefined)[]): HTMLElement {
    const wrap = el('label', 'buttons-field');
    wrap.append(el('span', 'buttons-field-name', name), input);
    for (const note of notes) if (note) wrap.append(note);
    return wrap;
  }

  function textInput(value: string, readOnly: boolean, commit: (value: string) => void): HTMLInputElement {
    const input = el('input') as HTMLInputElement;
    input.type = 'text';
    input.value = value;
    input.readOnly = readOnly;
    input.addEventListener('change', () => commit(input.value));
    return input;
  }

  /** Поле промпта: строка и под ней подстановки своего места, щелчок вставляет подстановку в позицию курсора. */
  function promptInput(value: string, readOnly: boolean, place: ButtonRow['place'], commit: (value: string) => void): HTMLElement {
    const input = textInput(value, readOnly, commit);
    const names = chipNames(place);
    const box = el('div', 'buttons-prompt');
    box.append(input);
    if (!readOnly) {
      const chips = el('div', 'buttons-chips');
      for (const name of names) {
        const chip = el('button', 'buttons-chip', `{${name}}`) as HTMLButtonElement;
        chip.type = 'button';
        chip.title = `Вставить {${name}} в позицию курсора`;
        // Фокус остаётся в поле: иначе позиция курсора теряется раньше щелчка.
        chip.addEventListener('mousedown', (event) => event.preventDefault());
        chip.addEventListener('click', () => {
          const from = input.selectionStart ?? input.value.length;
          const to = input.selectionEnd ?? from;
          input.value = `${input.value.slice(0, from)}{${name}}${input.value.slice(to)}`;
          const caret = from + name.length + 2;
          input.setSelectionRange(caret, caret);
          commit(input.value);
        });
        chips.append(chip);
      }
      box.append(chips);
    }
    return box;
  }

  function renderForm(row: ButtonRow | undefined): void {
    formEl.replaceChildren();
    if (compose) {
      renderCompose(compose);
      return;
    }
    if (!row) {
      formEl.append(el('p', 'hint', 'Выберите кнопку слева или добавьте новую.'));
      return;
    }
    if (row.rawIndex !== undefined) renderRawForm(row);
    else if (row.kind === 'tree' || (row.kind === 'bar' && isConsoleRow(row))) renderActionForm(row);
    else if (row.kind === 'bar') renderBarForm(row, !!row.readOnly);
    else renderLaunchForm(row, !!row.readOnly);
  }

  /** Негодная запись файла: поля как записаны, поправить их либо удалить запись целиком. */
  function renderRawForm(row: ButtonRow): void {
    const index = row.rawIndex as number;
    formEl.append(el('p', 'buttons-field-error', row.issue ?? 'Запись негодна'));
    const edit = (patch: Record<string, unknown>): void => {
      // Пока запись негодна, её ключ - номер; когда стала годной, ключом стала подпись.
      if (applyOp(patchAt(ctx(), index, patch)) && !rowOf(selected) && typeof patch.label === 'string') select(`bar:${patch.label.trim().toLowerCase()}`);
      render();
    };
    formEl.append(field('Подпись', textInput(row.label, false, (value) => edit({ label: value.trim() || undefined }))));
    formEl.append(field('Текст', promptInput(row.text, false, 'bar', (value) => edit({ text: value.trim() || undefined }))));
    const submit = el('input') as HTMLInputElement;
    submit.type = 'checkbox';
    submit.checked = row.submit;
    submit.addEventListener('change', () => edit({ submit: submit.checked }));
    formEl.append(field('Отправлять с Enter', submit));
    formEl.append(field('Сочетание', textInput(row.hotkey ?? '', false, (value) => edit({ hotkey: value.trim() || undefined }))));
    formEl.append(field('Описание', textInput(row.description ?? '', false, (value) => edit({ description: value.trim() || undefined }))));
    const remove = el('button', '', 'Удалить запись') as HTMLButtonElement;
    remove.type = 'button';
    remove.addEventListener('click', () => void applyOp(removeAt(ctx(), index)));
    const actions = el('div', 'buttons-actions');
    actions.append(remove);
    formEl.append(actions);
  }

  function renderBarForm(row: ButtonRow, locked: boolean): void {
    const own = row.origin === layer;
    const patch = (fields: Parameters<typeof setFields>[2]): void => void applyOp(setFields(ctx(), row.label, fields));
    const reset = (name: RowField): void => void applyOp(resetField(ctx(), row.label, name));
    const label = textInput(row.label, locked || !own, (value) => {
      const next = value.trim();
      if (applyOp(renameButton(ctx(), row.label, next))) {
        select(`bar:${next.toLowerCase()}`);
        render();
      }
    });
    formEl.append(field('Подпись', label, el('span', 'buttons-from', `${LAYER_NAMES[row.origin]}${own ? '' : ': подпись унаследованной кнопки не меняется'}`), ...fieldIssue(row, 'label')));
    if (actionsMode() && own && !locked) formEl.append(kindField(row));
    formEl.append(field('Текст', promptInput(row.text, locked, 'bar', (value) => patch({ text: value, submit: row.submit })), sourceNote(row, 'text', () => reset('text')), ...fieldIssue(row, 'text')));
    const submit = el('input') as HTMLInputElement;
    submit.type = 'checkbox';
    submit.checked = row.submit;
    submit.disabled = locked;
    submit.addEventListener('change', () => patch({ submit: submit.checked }));
    formEl.append(field('Отправлять с Enter', submit, sourceNote(row, 'submit', () => reset('submit')), ...fieldIssue(row, 'submit')));
    formEl.append(field('Сочетание', textInput(row.hotkey ?? '', locked, (value) => patch({ hotkey: value.trim() || (row.hotkey ? null : undefined) })), sourceNote(row, 'hotkey', () => reset('hotkey')), ...fieldIssue(row, 'hotkey')));
    formEl.append(field('Описание', textInput(row.description ?? '', locked, (value) => patch({ description: value.trim() || undefined })), sourceNote(row, 'description', () => reset('description')), ...fieldIssue(row, 'description')));
    if (row.hotkeyLostTo) {
      const back = el('button', '', `Вернуть сочетание этой кнопке (у «${row.hotkeyLostTo}» оно снимется)`) as HTMLButtonElement;
      back.type = 'button';
      back.addEventListener('click', () => void applyOp(giveBackHotkey(ctx(), row.label)));
      formEl.append(back);
    }
    const actions = el('div', 'buttons-actions');
    const act = (text: string, run: () => void): void => {
      const button = el('button', '', text) as HTMLButtonElement;
      button.type = 'button';
      button.disabled = locked;
      button.addEventListener('click', run);
      actions.append(button);
    };
    act(row.disabled ? 'Включить' : 'Выключить', () => void applyOp(setDisabled(ctx(), row.label, !row.disabled)));
    if (!own) {
      act('Заменить другой кнопкой…', () => {
        compose = blank('bar', { replace: row.label, text: row.text, submit: row.submit });
        render();
      });
    } else {
      act('Удалить', () => void applyOp(removeButton(ctx(), row.label)));
    }
    formEl.append(actions);
  }

  function selectInput<T extends string>(options: readonly { value: T; text: string }[], value: T | '', disabled: boolean, commit: (value: T | '') => void, empty?: string): HTMLSelectElement {
    const select = el('select') as HTMLSelectElement;
    const all = empty === undefined ? options : [{ value: '' as T, text: empty }, ...options];
    for (const option of all) {
      const node = el('option', '', option.text) as HTMLOptionElement;
      node.value = option.value;
      node.selected = option.value === value;
      select.append(node);
    }
    select.disabled = disabled;
    select.addEventListener('change', () => commit(select.value as T | ''));
    return select;
  }

  const kindOptions = (['agent', 'console'] as const).map((value) => ({ value, text: KIND_LABELS[value] }));
  const modeOptions = (['terminal', 'background'] as const).map((value) => ({ value, text: MODE_LABELS[value] }));
  const appliesOptions = (['file', 'dir', 'root', 'any'] as const).map((value) => ({ value, text: APPLIES_LABELS[value] }));

  /** Вид меняется только у своей полной записи (цель п.6.8): у унаследованной поле показано, но закрыто. */
  function kindField(row: ButtonRow): HTMLElement {
    const kind = row.action?.kind === 'console' ? 'console' : 'agent';
    const own = row.origin === layer;
    const input = selectInput(kindOptions, kind, !own, (value) => {
      if (value) applyActionOp(setActionFields(actx(), row.place as ActionPlace, row.label, kindPatch(value, row.action?.mode)));
    });
    return field('Вид', input, own ? undefined : el('span', 'buttons-from', 'вид меняется только полной записью: у унаследованной - заменой'), ...fieldIssue(row, 'kind'));
  }

  /** Форма записи действия: строка дерева либо консольная кнопка полосы. */
  function renderActionForm(row: ButtonRow): void {
    const place = row.place as ActionPlace;
    const a = row.action ?? { kind: 'agent' as ActionKind, applies: 'any' as Applies };
    const own = row.origin === layer;
    const builtin = a.kind === 'builtin';
    const fields = actionFormFields(place, a.kind);
    const patch = (p: ActionPatch): void => void applyActionOp(setActionFields(actx(), place, row.label, p));
    const label = textInput(row.label, !own || builtin, (value) => {
      const next = value.trim();
      if (applyActionOp(renameAction(actx(), place, row.label, next))) {
        select(`${place}:${next.toLowerCase()}`);
        render();
      }
    });
    formEl.append(field('Подпись', label, el('span', 'buttons-from', builtin ? `${BUILTIN_MARK}: правятся выключение, порядок, сочетание и жест` : `${LAYER_NAMES[row.origin]}${own ? '' : ': подпись унаследованной записи не меняется'}`), ...fieldIssue(row, 'label')));
    if (fields.includes('kind')) formEl.append(kindField(row));
    if (fields.includes('text')) {
      // Текст без вида сделал бы полную запись текстом агенту: вид и режим идут вместе с текстом.
      const withText = (text: string): ActionPatch => (a.kind === 'console' ? { text, kind: 'console', mode: a.mode ?? 'terminal' } : { text, submit: row.submit });
      formEl.append(field(a.kind === 'console' ? 'Команда' : 'Текст', promptInput(row.text, false, place, (value) => patch(withText(value))), sourceNote(row, 'text', () => void applyActionOp(resetActionField(actx(), place, row.label, 'text'))), ...fieldIssue(row, 'text')));
    }
    if (fields.includes('mode')) formEl.append(field('Режим', selectInput(modeOptions, a.mode ?? 'terminal', false, (value) => value && patch({ mode: value })), ...fieldIssue(row, 'mode')));
    if (fields.includes('submit')) {
      const submit = el('input') as HTMLInputElement;
      submit.type = 'checkbox';
      submit.checked = row.submit;
      submit.addEventListener('change', () => patch({ submit: submit.checked }));
      formEl.append(field('Отправлять с Enter', submit, ...fieldIssue(row, 'submit')));
    }
    if (fields.includes('applies')) formEl.append(field('Применимость', selectInput(appliesOptions, a.applies ?? 'any', false, (value) => value && patch({ applies: value })), ...fieldIssue(row, 'applies')));
    if (fields.includes('mask')) {
      const mask = textInput(a.mask ?? '', false, (value) => patch({ mask: value.trim() || (a.mask && !own ? '' : undefined) }));
      mask.placeholder = '*.ts, Makefile';
      formEl.append(field('Маска имени', mask, el('span', 'buttons-from', 'шаблоны через запятую, * и ?, без /; пусто - любое имя'), ...fieldIssue(row, 'mask')));
    }
    if (fields.includes('gesture')) {
      const tree = view().groups.find((g) => g.place === 'tree')?.rows ?? [];
      const gesture = selectInput(gestureChoices(tree, row.label, deps.mac), a.gesture ?? '', false, (value) => patch({ gesture: value || (a.gesture ? null : undefined) }), 'нет');
      formEl.append(field('Жест', gesture, a.gestureLostTo ? el('span', 'buttons-from', gestureLostText(a.gestureLostTo)) : undefined, ...fieldIssue(row, 'gesture')));
    }
    if (fields.includes('hotkey')) formEl.append(field('Сочетание', textInput(row.hotkey ?? '', false, (value) => patch({ hotkey: value.trim() || (row.hotkey ? null : undefined) })), row.hotkeyLostTo ? el('span', 'buttons-from', hotkeyLostText(row, view().groups.flatMap((g) => g.rows), deps.mac)) : undefined, ...fieldIssue(row, 'hotkey')));
    if (fields.includes('description')) formEl.append(field('Описание', textInput(row.description ?? '', false, (value) => patch({ description: value.trim() || undefined })), ...fieldIssue(row, 'description')));
    if (isConsoleRow(row) && approved && row.text && approved.get(row.text) !== true) formEl.append(el('p', 'hint buttons-unapproved', unapprovedMark(row.text, repoMarked(), kept.global)));
    const actions = el('div', 'buttons-actions');
    const act = (text: string, run: () => void): void => {
      const button = el('button', '', text) as HTMLButtonElement;
      button.type = 'button';
      button.addEventListener('click', run);
      actions.append(button);
    };
    act(row.disabled ? 'Включить' : 'Выключить', () => void applyActionOp(setActionDisabled(actx(), place, row.label, !row.disabled)));
    if (own && !builtin) act('Удалить', () => void applyActionOp(removeAction(actx(), place, row.label)));
    else if (row.changed) act('Убрать правку этого слоя', () => void applyActionOp(removeAction(actx(), place, row.label)));
    formEl.append(actions);
  }

  function renderLaunchForm(row: ButtonRow, locked: boolean): void {
    const place = row.place as LaunchPlace;
    const custom = row.builtinId === undefined;
    formEl.append(field('Подпись', textInput(row.label, locked || !custom, (value) => void setPromptsFor(row, { label: value.trim() })), el('span', 'buttons-from', LAYER_NAMES[row.origin]), ...fieldIssue(row, 'label')));
    formEl.append(field('Промпт', promptInput(row.text, locked, row.place, (value) => void setPromptsFor(row, { text: value })), sourceNote(row, 'text', () => setPrompts(setBuiltinPrompt(state.prompts, row.builtinId as never, null))), ...fieldIssue(row, 'text')));
    formEl.append(field('Описание', textInput(row.description ?? '', locked, (value) => void setPromptsFor(row, { description: value.trim() || undefined })), ...fieldIssue(row, 'description')));
    if (row.readOnly) formEl.append(el('p', 'hint', `Кнопки запуска сессий ${row.readOnly}.`));
    const actions = el('div', 'buttons-actions');
    if (custom && !locked) {
      const toggle = el('button', '', row.disabled ? 'Включить' : 'Выключить') as HTMLButtonElement;
      toggle.type = 'button';
      toggle.addEventListener('click', () => setPrompts(updateLaunchButton(state.prompts, place, row.label, { disabled: !row.disabled })));
      const remove = el('button', '', 'Удалить') as HTMLButtonElement;
      remove.type = 'button';
      remove.addEventListener('click', () => setPrompts(removeLaunchButton(state.prompts, place, row.label)));
      actions.append(toggle, remove);
    } else if (!locked && row.changed) {
      const back = el('button', '', 'Вернуть встроенный промпт') as HTMLButtonElement;
      back.type = 'button';
      back.addEventListener('click', () => setPrompts(setBuiltinPrompt(state.prompts, row.builtinId as never, null)));
      actions.append(back);
    }
    formEl.append(actions);
  }

  function setPromptsFor(row: ButtonRow, patch: { label?: string; text?: string; description?: string }): void {
    if (row.builtinId) {
      setPrompts(setBuiltinPrompt(state.prompts, row.builtinId, { ...(patch.text !== undefined ? { text: patch.text } : {}), ...('description' in patch ? { description: patch.description } : {}) }));
      return;
    }
    if (patch.label) select(`${row.place}:${patch.label.toLowerCase()}`);
    setPrompts(updateLaunchButton(state.prompts, row.place as LaunchPlace, row.label, patch));
  }

  const blank = (place: ButtonRow['place'], over: Partial<Compose> = {}): Compose => ({ place, label: '', text: '', submit: false, description: '', hotkey: '', kind: 'agent', mode: 'terminal', applies: 'any', mask: '', gesture: '', ...over });

  function addNew(place: ButtonRow['place'], draft?: { label: string; text: string; submit: boolean; description?: string }): void {
    compose = blank(place, draft ? { label: draft.label, text: draft.text, submit: draft.submit, description: draft.description ?? '' } : {});
    select(null);
    render();
  }

  /** Новая запись действия: консольная кнопка полосы, пункт дерева, а при своих файлах слоя и кнопка полосы текстом агенту. */
  function composedEntry(form: Compose): ActionEntry {
    const place = form.place as ActionPlace;
    const console = form.kind === 'console';
    return {
      place,
      label: form.label,
      text: form.text,
      ...(console ? { kind: 'console' as const, mode: form.mode } : form.submit ? { submit: true } : {}),
      ...(place === 'tree' && form.applies !== 'any' ? { applies: form.applies } : {}),
      ...(place === 'tree' && form.mask ? { mask: form.mask } : {}),
      ...(place === 'tree' && form.gesture ? { gesture: form.gesture } : {}),
      ...(form.hotkey ? { hotkey: form.hotkey } : {}),
      ...(form.description ? { description: form.description } : {}),
    };
  }

  function renderCompose(form: Compose): void {
    const action = form.place === 'tree' || (form.place === 'bar' && actionsMode() && !form.replace);
    const fields = action ? actionFormFields(form.place as ActionPlace, form.kind) : [];
    const again = (): void => renderForm(undefined);
    formEl.append(el('h3', '', form.replace ? `Заменить «${form.replace}»` : form.place === 'tree' ? 'Новый пункт дерева' : 'Новая кнопка'));
    formEl.append(field('Подпись', textInput(form.label, false, (value) => void (form.label = value.trim()))));
    if (fields.includes('kind'))
      formEl.append(
        field(
          'Вид',
          selectInput(kindOptions, form.kind, false, (value) => {
            if (!value) return;
            form.kind = value;
            again();
          }),
        ),
      );
    formEl.append(field(form.place === 'bar' || form.place === 'tree' ? (form.kind === 'console' ? 'Команда' : 'Текст') : 'Промпт', promptInput(form.text, false, form.place, (value) => void (form.text = value))));
    if (fields.includes('mode')) formEl.append(field('Режим', selectInput(modeOptions, form.mode, false, (value) => void (value && (form.mode = value)))));
    if (form.place === 'bar' ? form.kind === 'agent' : fields.includes('submit')) {
      const submit = el('input') as HTMLInputElement;
      submit.type = 'checkbox';
      submit.checked = form.submit;
      submit.addEventListener('change', () => void (form.submit = submit.checked));
      formEl.append(field('Отправлять с Enter', submit));
    }
    if (fields.includes('applies')) formEl.append(field('Применимость', selectInput(appliesOptions, form.applies, false, (value) => void (value && (form.applies = value)))));
    if (fields.includes('mask')) formEl.append(field('Маска имени', textInput(form.mask, false, (value) => void (form.mask = value.trim())), el('span', 'buttons-from', 'шаблоны через запятую, * и ?, без /; пусто - любое имя')));
    if (fields.includes('gesture')) {
      const tree = view().groups.find((g) => g.place === 'tree')?.rows ?? [];
      formEl.append(field('Жест', selectInput(gestureChoices(tree, null, deps.mac), form.gesture, false, (value) => void (form.gesture = value), 'нет')));
    }
    if (form.place === 'bar' || form.place === 'tree') formEl.append(field('Сочетание', textInput(form.hotkey, false, (value) => void (form.hotkey = value.trim())), el('span', 'buttons-from', form.replace ? 'пусто - сочетание заменяемой кнопки' : 'можно не задавать')));
    formEl.append(field('Описание', textInput(form.description, false, (value) => void (form.description = value.trim()))));
    const create = el('button', 'primary', form.replace ? 'Заменить' : 'Создать') as HTMLButtonElement;
    create.id = 'buttons-compose-create';
    create.type = 'button';
    create.addEventListener('click', () => {
      const { place, label, text, submit, replace, description, hotkey } = form;
      if (!label || !text) {
        showError('Нужны подпись и текст');
        return;
      }
      compose = null;
      if (action) {
        if (!applyActionOp(addAction(actx(), composedEntry(form)))) compose = form;
        else select(`${place}:${label.toLowerCase()}`);
      } else if (place === 'bar') {
        const done = applyOp(composeBar(ctx(), { label, text, submit, ...(description ? { description } : {}), ...(hotkey ? { hotkey } : {}), ...(replace ? { replace } : {}) }));
        if (!done) compose = form;
        else select(`bar:${label.toLowerCase()}`);
      } else if (place !== 'tree') {
        setPrompts(addLaunchButton(state.prompts, { place, label, text, ...(description ? { description } : {}) }));
        select(`${place}:${label.toLowerCase()}`);
      }
      render();
    });
    const cancel = el('button', '', 'Отмена') as HTMLButtonElement;
    cancel.type = 'button';
    cancel.addEventListener('click', () => {
      compose = null;
      showError('');
      render();
    });
    const actions = el('div', 'buttons-actions');
    actions.append(create, cancel);
    formEl.append(actions);
  }

  async function save(): Promise<void> {
    showError('');
    saveButton.disabled = true;
    try {
      const reply = await api.saveButtons(saveRequest(state, layer, base));
      if (reply.error) {
        saveIssues = reply.issues ?? [];
        const first = saveIssues.length ? view().groups.flatMap((g) => g.rows).find((r) => issuesOf(r).length > 0) : undefined;
        if (first) selected = first.key;
        compose = null;
        render();
        showError(reply.error);
        return;
      }
      const outcome = saveOutcome(reply);
      initial = draftText();
      deps.saved();
      if (outcome.close) {
        dialog.close();
        return;
      }
      // Слой записан: окно перечитывает диск и одобрения, пометка остаётся, если одобрение не записано.
      await load();
      render();
      showError(outcome.message);
    } catch (error) {
      showError((error as Error).message);
    } finally {
      saveButton.disabled = false;
    }
  }

  async function switchLayer(next: FileLayer): Promise<void> {
    if (next === layer || !(await discardable())) return;
    layer = next;
    selected = null;
    compose = null;
    await load();
    render();
  }

  saveButton.addEventListener('click', () => void save());
  tabs.global.addEventListener('click', () => void switchLayer('global'));
  tabs.workspace.addEventListener('click', () => void switchLayer('workspace'));
  const dismiss = (): void =>
    void discardable().then((yes) => {
      if (yes) dialog.close();
    });
  byId('buttons-cancel').addEventListener('click', dismiss);
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    dismiss();
  });

  return {
    draft: () => (dirty() ? { layer, commands: state.commands, prompts: state.prompts } : null),
    async open(request = {}): Promise<void> {
      if (dialog.open && !(await discardable())) return;
      layer = request.restore?.layer ?? request.layer ?? layer;
      await load();
      compose = null;
      selected = null;
      if (request.label) select(`${request.place ?? 'bar'}:${request.label.trim().toLowerCase()}`);
      if (!dialog.open) dialog.showModal();
      if (request.restore) {
        state.commands = request.restore.commands;
        state.prompts = request.restore.prompts;
      }
      render();
      if (request.place && !request.label && !request.draft) listEl.querySelector(`[data-place="${request.place}"]`)?.scrollIntoView?.({ block: 'start' });
      if (request.draft) addNew('bar', request.draft);
    },
    async refresh(): Promise<void> {
      if (!dialog.open) return;
      const disk = await readDisk();
      const onDisk = JSON.stringify(disk);
      if (onDisk === seenDisk) {
        declined = '';
        return;
      }
      if (dirty()) {
        if (onDisk === declined) return;
        if (!(await api.confirm('Кнопки изменились снаружи. Перечитать их и потерять несохранённую правку?'))) {
          declined = onDisk;
          return;
        }
      }
      apply(disk);
      await queryApprovals();
      render();
    },
  };
}
